import { createHash } from 'node:crypto';
import { env } from './http.js';

/**
 * Per-IP fixed-window limiter for the Vercel entry point, which does not get
 * Netlify's declarative `config.rateLimit`. The limits are read from the same
 * `config` each function exports, so both platforms enforce the same numbers.
 *
 * With UPSTASH_REDIS_REST_URL/TOKEN (or Vercel's KV_REST_API_URL/TOKEN) the
 * counters are shared by every instance. Without them the counters live in the
 * memory of one instance: a best-effort brake, not a guarantee. Keep a Vercel
 * Firewall rate limit rule in front of /api/ in either case.
 */
export type RateLimit = { windowLimit: number; windowSize: number };
export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

const memory = new Map<string, { count: number; reset: number }>();
const MAX_MEMORY_KEYS = 10_000;
const STORE_TIMEOUT_MS = 1_500;

export function clientAddress(request: Request) {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0];
  // Vercel sets x-vercel-forwarded-for and x-real-ip itself; clients cannot override them there.
  return (request.headers.get('x-vercel-forwarded-for')?.split(',')[0] || request.headers.get('x-real-ip') || forwarded || 'unknown').trim();
}

function store() {
  const url = env('UPSTASH_REDIS_REST_URL') || env('KV_REST_API_URL');
  const token = env('UPSTASH_REDIS_REST_TOKEN') || env('KV_REST_API_TOKEN');
  if (!url || !token) return;
  try { if (new URL(url).protocol === 'https:') return { url: url.replace(/\/+$/, ''), token }; }
  catch { /* An invalid URL falls back to the in-memory limiter. */ }
}

function countInMemory(key: string, windowMs: number, now: number) {
  const entry = memory.get(key);
  if (entry && entry.reset > now) { entry.count++; return entry.count; }
  if (memory.size >= MAX_MEMORY_KEYS) {
    for (const [stored, value] of memory) if (value.reset <= now) memory.delete(stored);
    if (memory.size >= MAX_MEMORY_KEYS) memory.clear();
  }
  memory.set(key, { count: 1, reset: now + windowMs });
  return 1;
}

async function countInStore(settings: { url: string; token: string }, key: string, windowSeconds: number) {
  const response = await fetch(`${settings.url}/pipeline`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${settings.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([['INCR', key], ['EXPIRE', key, String(windowSeconds * 2)]]),
  });
  if (!response.ok) throw new Error(`rate limit store ${response.status}`);
  const result: unknown = await response.json();
  const count = Array.isArray(result) ? (result[0] as { result?: unknown } | undefined)?.result : undefined;
  if (typeof count !== 'number' || !Number.isFinite(count)) throw new Error('rate limit store response');
  return count;
}

export async function checkRateLimit(route: string, request: Request, limit: RateLimit, now = Date.now()): Promise<RateLimitResult> {
  const windowMs = limit.windowSize * 1_000;
  const window = Math.floor(now / windowMs);
  // Hash the address so the shared store never holds raw IPs.
  const client = createHash('sha256').update(clientAddress(request)).digest('base64url').slice(0, 22);
  const key = `lume:rl:${route}:${client}:${window}`;
  const retryAfterSeconds = Math.max(1, Math.ceil(((window + 1) * windowMs - now) / 1_000));
  const settings = store();
  let count: number;
  if (settings) {
    try { count = await countInStore(settings, key, limit.windowSize); }
    catch (error) {
      // An unavailable store must not take the whole app down; fall back to this instance.
      console.warn('Rate limit store unavailable; using in-memory limit.', error instanceof Error ? error.message : '');
      count = countInMemory(key, windowMs, now);
    }
  } else count = countInMemory(key, windowMs, now);
  return count > limit.windowLimit ? { allowed: false, retryAfterSeconds } : { allowed: true };
}

/** Test helper. */
export function resetRateLimitMemory() { memory.clear(); }
