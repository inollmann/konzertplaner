import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readScheduleImage } from './schedule-ocr.js';
import { agree, decode, findBoxes, toStrips } from './schedule-ocr-worker.js';

/** @type {any[]} */
let workers;

beforeEach(() => {
  workers = [];
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', class {
    constructor() { workers.push(this); this.terminate = vi.fn(); this.postMessage = vi.fn(); }
  });
});
afterEach(() => vi.unstubAllGlobals());

const LINE = { text: 'A', conf: 1, x0: 0, y0: 0, x1: 1, y1: 1 };

describe('readScheduleImage', () => {
  it('meldet den Fortschritt, liefert die Zeilen und beendet den Worker', async () => {
    const onProgress = vi.fn();
    const reading = readScheduleImage(new Blob(), { onProgress });
    workers[0].onmessage({ data: { progress: { step: 'read', done: 1, total: 2 } } });
    expect(workers[0].terminate).not.toHaveBeenCalled();
    workers[0].onmessage({ data: { lines: [LINE] } });
    expect(await reading).toEqual([LINE]);
    expect(onProgress).toHaveBeenCalledWith({ step: 'read', done: 1, total: 2 });
    expect(workers[0].terminate).toHaveBeenCalledOnce();
  });

  it('beendet den Worker beim Abbruch', async () => {
    const abort = new AbortController();
    const reading = readScheduleImage(new Blob(), { signal: abort.signal });
    abort.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers[0].terminate).toHaveBeenCalledOnce();
  });

  it.each([
    [{ lines: [] }, 'kein Text'],
    [{ error: 'x', kind: 'load' }, 'nicht geladen'],
    [{ error: 'Out of memory', kind: '' }, 'Speicher'],
    [{ error: 'no available backend found: WebAssembly SIMD is not supported', kind: '' }, 'Browser'],
  ])('erklärt Fehler verständlich: %o', async (data, text) => {
    const reading = readScheduleImage(new Blob());
    workers[0].onmessage({ data });
    await expect(reading).rejects.toThrow(text);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
  });
});

describe('Bausteine des Workers', () => {
  it('findet getrennte Flächen und übergeht einzelne Punkte', () => {
    const map = new Float32Array(20 * 20);
    for (let y = 2; y < 6; y++) for (let x = 3; x < 13; x++) map[y * 20 + x] = 0.9;
    map[15 * 20 + 15] = 0.9;
    expect(findBoxes(map, 20, 20)).toEqual([{ x0: 3, y0: 2, x1: 13, y1: 6 }]);
  });

  it('deckt mit überlappenden Streifen die ganze Höhe ab', () => {
    const strips = toStrips(1920, 1088);
    expect(strips[0].top).toBe(0);
    expect(strips.at(-1).top + strips.at(-1).height).toBe(1088);
    strips.slice(1).forEach((s, i) => expect(strips[i].top + strips[i].height - s.top).toBeGreaterThanOrEqual(96));
    expect(strips.every(s => s.height % 32 === 0)).toBe(true);
    expect(toStrips(640, 320)).toEqual([{ top: 0, height: 320 }]);
  });

  it('fasst Wiederholungen zusammen und trennt an leeren Stellen', () => {
    const classes = [1, 1, 0, 1, 2]; // A A – A B
    const data = classes.flatMap(c => [0, 1, 2].map(k => (k === c ? 0.8 : 0.1)));
    expect(decode(data, ['', 'A', 'B'])).toEqual({ text: 'AAB', conf: expect.closeTo(0.8) });
  });

  it('hält widersprüchliche Lesarten für unsicher', () => {
    expect(agree([{ text: '18:10', conf: 0.9 }, { text: '18: 10', conf: 0.95 }]).conf).toBe(0.95);
    expect(agree([{ text: '18:10', conf: 0.99 }, { text: '16:10', conf: 0.8 }, { text: '16:10', conf: 0.9 }]))
      .toEqual({ text: '16:10', conf: 0.5 });
  });
});
