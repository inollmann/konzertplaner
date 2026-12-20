import { cropRect, panCrop } from './avatar-editor.js';
import { fmtBytes } from './admin.js';

const c = { w: 400, h: 200, cx: 200, cy: 100, zoom: 1 };

describe('avatar crop', () => {
  it('starts centred and square', () => expect(cropRect(c)).toEqual({ x: 100, y: 0, side: 200 }));
  it('never leaves the image', () => {
    expect(cropRect({ ...c, cx: 9999, cy: -50 })).toEqual({ x: 200, y: 0, side: 200 });
    expect(cropRect({ ...c, zoom: 99 }).side).toBe(50);
    expect(cropRect({ ...c, zoom: 0 }).side).toBe(200);
  });
  it('follows the finger and does not overshoot', () => {
    expect(cropRect(panCrop(c, 50, 0, 100))).toEqual({ x: 0, y: 0, side: 200 });
    const far = panCrop(c, -100000, 0, 100);
    expect(cropRect(far).x).toBe(200);
    expect(cropRect(panCrop(far, 10, 0, 100)).x).toBe(180); // reagiert sofort wieder
  });
});

describe('fmtBytes', () => {
  it.each([[0, '0 B'], [999, '999 B'], [1400000, '1,4 MB'], [2e9, '2 GB'], [null, 'unbekannt'], ['<b>', 'unbekannt']])(
    '%j → %s', (v, out) => expect(fmtBytes(v)).toBe(out));
});
