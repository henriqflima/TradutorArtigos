import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runConcurrently } from '../src/concurrency';
import { requestTranslations, resetTranslationPacing } from '../src/translation-transport';
import { translatePlainText, type PlainTextState } from '../src/plain-text-translation';
import { splitPlainText } from '../src/plain-text';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('runConcurrently', () => {
  it('never runs more than the limit at once and covers every item', async () => {
    let active = 0, peak = 0;
    const seen: number[] = [];
    await runConcurrently(Array.from({ length: 10 }, (_, i) => i), 3, new AbortController().signal, async item => {
      active++; peak = Math.max(peak, active);
      await tick();
      seen.push(item); active--;
    });
    expect(peak).toBe(3);
    expect(seen.sort((a, b) => a - b)).toEqual([...Array(10).keys()]);
  });

  it('stops new work after a failure, cancels the work in flight and rethrows the first error', async () => {
    const started: number[] = [], cancelled: number[] = [];
    await expect(runConcurrently([0, 1, 2, 3, 4, 5], 2, new AbortController().signal, async (item, _index, signal) => {
      started.push(item);
      if (item === 1) throw new Error('boom');
      await new Promise<void>(resolve => signal.addEventListener('abort', () => { cancelled.push(item); resolve(); }, { once: true }));
    })).rejects.toThrow('boom');
    expect(started).toEqual([0, 1]);
    expect(cancelled).toEqual([0]);
  });

  it('reports an external abort as an AbortError', async () => {
    const controller = new AbortController();
    await expect(runConcurrently([0, 1], 2, controller.signal, async (_item, _index, signal) => {
      controller.abort();
      signal.throwIfAborted();
    })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('translation pacing', () => {
  beforeEach(() => {
    resetTranslationPacing();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => Response.json({ translations: [JSON.parse(String(init.body)).text] })));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('holds the 29th request of a minute until the window frees a slot', async () => {
    const signal = new AbortController().signal;
    for (let i = 0; i < 28; i++) await requestTranslations({ text: `t${i}` }, '', signal);
    expect(fetch).toHaveBeenCalledTimes(28);
    const late = requestTranslations({ text: 'late' }, '', signal);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(fetch).toHaveBeenCalledTimes(28);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(late).resolves.toEqual(['late']);
    expect(fetch).toHaveBeenCalledTimes(29);
  });

  it('spaces queued requests instead of releasing them together, keeping any minute under 30', async () => {
    const signal = new AbortController().signal;
    const startedAt: number[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      startedAt.push(Date.now());
      return Response.json({ translations: [JSON.parse(String(init!.body)).text] });
    });
    const all = Promise.all(Array.from({ length: 70 }, (_, i) => requestTranslations({ text: `t${i}` }, '', signal)));
    await vi.advanceTimersByTimeAsync(300_000);
    await all;
    expect(startedAt).toHaveLength(70);
    expect(new Set(startedAt.slice(28)).size).toBe(42);
    for (const time of startedAt) {
      expect(startedAt.filter(other => other >= time && other < time + 60_000).length).toBeLessThanOrEqual(28);
    }
  });

  it('paces each endpoint separately', async () => {
    const signal = new AbortController().signal;
    for (let i = 0; i < 28; i++) await requestTranslations({ text: `t${i}` }, '', signal);
    await expect(requestTranslations({ text: 'other' }, '', signal, '/api/translate-plain-text')).resolves.toEqual(['other']);
  });
});

describe('parallel plain text translation', () => {
  beforeEach(() => resetTranslationPacing());
  afterEach(() => vi.unstubAllGlobals());

  it('sends chunks three at a time and keeps the result in order when they finish out of order', async () => {
    const text = 'One paragraph. '.repeat(1_000);
    const chunks = splitPlainText(text);
    expect(chunks.length).toBeGreaterThan(3);
    let active = 0, peak = 0, call = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const delay = [30, 10, 0][call++ % 3];
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, delay));
      active--;
      return Response.json({ translations: [JSON.parse(String(init.body)).text] });
    }));
    const state: PlainTextState = { completed: [] };
    const progress: number[] = [];
    expect(await translatePlainText(text, { source: 'EN', target: 'PT-BR', code: '' }, state, p => progress.push(p.completed), new AbortController().signal)).toBe(text);
    expect(peak).toBe(3);
    expect(state.completed).toHaveLength(chunks.length);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
  });
});
