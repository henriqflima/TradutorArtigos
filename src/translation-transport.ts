import { abortIfNeeded } from './structured-document';

function fail(message: string): never { throw new Error(message); }

async function pause(ms: number, signal: AbortSignal) {
  abortIfNeeded(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Operação cancelada.', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// The translation functions accept 30 requests per minute per client. Requests
// now run in parallel, so reserve start times in a sliding window below that
// limit instead of relying on 429 retries alone.
const WINDOW_MS = 60_000;
const WINDOW_REQUESTS = 28;
// Once the window is full, queued requests start one at a time at this pace
// (with a small margin) instead of all together when the window frees up.
const QUEUED_SPACING_MS = Math.ceil(WINDOW_MS / WINDOW_REQUESTS) + 100;
const starts = new Map<string, number[]>();

// Returns a promise only when a wait is needed, so a free slot sends at once.
function waitForSlot(path: string, signal: AbortSignal): Promise<void> | undefined {
  abortIfNeeded(signal);
  const now = Date.now();
  const window = (starts.get(path) || []).filter(time => time > now - WINDOW_MS);
  // Reserve synchronously so concurrent callers never take the same slot.
  // Start times stay in order, so the window holds at most WINDOW_REQUESTS starts.
  const last = window.at(-1);
  let startAt = Math.max(now, last ?? now,
    window.length < WINDOW_REQUESTS ? now : window[window.length - WINDOW_REQUESTS] + WINDOW_MS);
  // A queued request never shares its start time with the one before it.
  if (startAt > now && last !== undefined) startAt = Math.max(startAt, last + QUEUED_SPACING_MS);
  window.push(startAt);
  starts.set(path, window);
  if (startAt <= now) return;
  return pause(startAt - now, signal).catch(error => {
    const current = starts.get(path) || [];
    const index = current.indexOf(startAt);
    if (index >= 0) current.splice(index, 1);
    throw error;
  });
}

/** Test hook: forget the request history used for pacing. */
export function resetTranslationPacing() { starts.clear(); }

export async function requestTranslations(body: object, code: string, signal: AbortSignal, path = '/api/translate-text'): Promise<string[]> {
  const requestReference = (response: Response) => {
    const id = response.headers.get('x-nf-request-id')?.trim() || '';
    return /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? ` Referência da solicitação: ${id}.` : '';
  };
  const retryAfter = (response: Response, result: Record<string, unknown> | null) => {
    const value = response.headers.get('retry-after')?.trim();
    let headerDelay: number | undefined;
    if (value) {
      const seconds = Number(value);
      const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : Date.parse(value) - Date.now();
      if (Number.isFinite(delay)) headerDelay = Math.max(0, delay);
    }
    const bodyDelay = typeof result?.retryAfterMs === 'number' && Number.isFinite(result.retryAfterMs) && result.retryAfterMs >= 0
      ? result.retryAfterMs : undefined;
    return headerDelay === undefined ? bodyDelay : Math.max(headerDelay, bodyDelay || 0);
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = waitForSlot(path, signal);
    if (wait) await wait;
    abortIfNeeded(signal);
    let response: Response;
    try {
      response = await fetch(path, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json', ...(code ? { 'X-Access-Code': code } : {}) },
        body: JSON.stringify(body),
      });
    } catch (cause) {
      if (signal.aborted) throw new DOMException('Operação cancelada.', 'AbortError');
      throw new Error('Não foi possível confirmar se o serviço de tradução recebeu este lote. Confira a conexão antes de repetir a tradução.');
    }
    const reference = requestReference(response);
    let raw: string;
    try { raw = await response.text(); }
    catch {
      abortIfNeeded(signal);
      throw new Error(`Não foi possível ler a resposta deste lote (HTTP ${response.status}). Não é possível confirmar se o processamento foi concluído.${reference}`);
    }
    abortIfNeeded(signal);
    let result: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) result = parsed as Record<string, unknown>;
    } catch { /* Infrastructure errors can return plain text or HTML. Never display that body. */ }
    if (response.ok) {
      if (!Array.isArray(result?.translations) || !result.translations.every((item: unknown) => typeof item === 'string')) {
        fail(`O servidor devolveu uma resposta de tradução inválida (HTTP ${response.status}).${reference}`);
      }
      return result.translations;
    }
    const rateLimited = response.status === 429 && (result?.retryable === true || !result);
    if (rateLimited && attempt < 2) {
      const backoff = retryAfter(response, result) ?? 1_000 * 2 ** attempt + Math.floor(Math.random() * 300);
      // A larger delay overflows setTimeout; leave such a wait to an explicit resume.
      if (backoff > 2_147_483_647) fail(`O limite de solicitações foi atingido (HTTP 429). Aguarde antes de retomar.${reference}`);
      await pause(backoff, signal);
      continue;
    }
    if (typeof result?.error === 'string' && result.error.trim()) throw new Error(result.error);
    if (response.status === 429) fail(`O limite de solicitações foi atingido (HTTP 429). Aguarde antes de retomar.${reference}`);
    if ([502, 503, 504].includes(response.status)) {
      fail(`O servidor não confirmou a conclusão deste lote (HTTP ${response.status}). Os trechos anteriores continuam nesta sessão. Confira antes de retomar.${reference}`);
    }
    fail(`Não foi possível concluir este lote (HTTP ${response.status}).${reference}`);
  }
  return fail('A tradução deste lote falhou.');
}

