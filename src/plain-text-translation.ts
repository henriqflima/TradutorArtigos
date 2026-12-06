import { SOURCE_LANGUAGES, TARGET_LANGUAGES } from './shared';
import { splitPlainText, validatePlainText } from './plain-text';
import { requestTranslations } from './translation-transport';
import { runConcurrently } from './concurrency';

// Chunks in flight at once; translation-transport paces request starts.
const CONCURRENT_CHUNKS = 3;

export type PlainTextState = { text?: string; source?: string; target?: string; completed: string[] };
type Options = { source: string; target: string; code: string };
export type TextProgress = { text: string; completed: number; total: number };

export async function translatePlainText(
  text: string, options: Options, state: PlainTextState,
  onProgress: (progress: TextProgress) => void, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const invalid = validatePlainText(text);
  if (invalid) throw new Error(invalid);
  if (!TARGET_LANGUAGES.some(([code]) => code === options.target) ||
      (options.source && !SOURCE_LANGUAGES.some(([code]) => code === options.source)) ||
      (options.source && options.target.split('-')[0] === options.source)) {
    throw new Error('Selecione idiomas válidos e diferentes para a tradução.');
  }
  const chunks = splitPlainText(text);
  if (state.source !== options.source || state.target !== options.target) state.completed = [];
  else if (state.text !== text) {
    // Live edits usually change only the final chunk. Reuse the unchanged prefix.
    const previous = splitPlainText(state.text || '');
    let reusable = 0;
    while (reusable < state.completed.length && reusable < chunks.length) {
      const before = previous[reusable], after = chunks[reusable];
      if (!before || before.text !== after.text || before.before !== after.before || before.after !== after.after) break;
      reusable++;
    }
    state.completed = state.completed.slice(0, reusable);
  }
  Object.assign(state, { text, source: options.source, target: options.target });
  const progress = () => ({ text: state.completed.join(''), completed: state.completed.length, total: chunks.length });
  onProgress(progress());
  // Chunks are translated a few at a time, but only a contiguous prefix is
  // stored, so live edits and resumes keep reusing it exactly as before.
  const start = state.completed.length;
  const results: (string | undefined)[] = [];
  await runConcurrently(chunks.slice(start), CONCURRENT_CHUNKS, signal, async (chunk, offset, laneSignal) => {
    laneSignal.throwIfAborted();
    let translated = '';
    if (chunk.text) {
      const result = await requestTranslations({
        text: chunk.text, target_lang: options.target,
        ...(options.source ? { source_lang: options.source } : {}),
      }, options.code, laneSignal, '/api/translate-plain-text');
      if (result.length !== 1 || !result[0].trim()) throw new Error('O serviço devolveu uma tradução incompleta. Tente retomar a tradução.');
      translated = result[0].trim();
    }
    laneSignal.throwIfAborted();
    results[offset] = chunk.before + translated + chunk.after;
    let advanced = false;
    while (results[state.completed.length - start] !== undefined) {
      state.completed.push(results[state.completed.length - start]!);
      advanced = true;
    }
    if (advanced) onProgress(progress());
  });
  return state.completed.join('');
}
