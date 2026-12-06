/**
 * Runs `worker` over `items` with at most `limit` calls in flight.
 * The first failure stops new work, cancels the calls in flight through the
 * signal passed to `worker`, waits for them to settle and is then rethrown.
 * An external abort is reported as the abort itself, never as a worker error.
 */
export async function runConcurrently<T>(
  items: readonly T[], limit: number, signal: AbortSignal,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const forward = () => controller.abort(signal.reason);
  signal.addEventListener('abort', forward, { once: true });
  let next = 0, failure: { error: unknown } | undefined;
  const lane = async () => {
    while (!failure && !controller.signal.aborted && next < items.length) {
      const index = next++;
      try { await worker(items[index], index, controller.signal); }
      catch (error) {
        if (!failure) failure = { error };
        controller.abort();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  } finally { signal.removeEventListener('abort', forward); }
  signal.throwIfAborted();
  if (failure) throw failure.error;
}
