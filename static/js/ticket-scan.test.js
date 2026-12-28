import { describe, it, expect } from 'vitest';
import { analyse, detectTicket, followSides, isConvex, outline, SIDE_POINTS } from './ticket-detect.js';
import { flatSize, flatten, trueRatio, turnRight } from './ticket-warp.js';

const W = 320, H = 240;
const TABLE = [96, 64, 40], PAPER = [238, 236, 228], INK = [30, 30, 40];

/** Foto malen: `colour(x, y)` liefert die Farbe eines Punkts. */
function paint(colour) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const noise = ((x * 7 + y * 13) % 5) - 2;
    data.set([...colour(x, y).map(c => c + noise), 255], (y * W + x) * 4);
  }
  return { data, width: W, height: H };
}

/** Liegt der Punkt im Viereck (Uhrzeigersinn)? */
const inside = (quad, x, y) => quad.every(([ax, ay], i) => {
  const [bx, by] = quad[(i + 1) % 4];
  return (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= 0;
});
const farthest = (corners, quad) => Math.max(...corners.map(([x, y], i) => Math.hypot(x * W - quad[i][0], y * H - quad[i][1])));

describe('detectTicket', () => {
  it('finds a ticket seen at an angle, with print on it', () => {
    const quad = [[60, 60], [270, 82], [258, 176], [48, 150]];
    const photo = paint((x, y) => (!inside(quad, x, y) ? TABLE : x > 80 && x < 150 && y % 14 < 4 && y > 90 && y < 140 ? INK : PAPER));
    const found = detectTicket(analyse(photo));
    expect(farthest(found.corners, quad)).toBeLessThan(5);
    expect(found.score).toBeGreaterThan(1.1);
  });

  it('follows the edges of a bent ticket', () => {
    const bow = x => 14 * (1 - ((x - 160) / 110) ** 2);
    const photo = paint((x, y) => (x >= 50 && x <= 270 && y >= 90 - bow(x) && y <= 170 - bow(x) ? PAPER : TABLE));
    const found = detectTicket(analyse(photo));
    expect(farthest(found.corners, [[50, 90], [270, 90], [270, 170], [50, 170]])).toBeLessThan(6);
    const middle = outline(found.corners, found.sides, W, H)[(SIDE_POINTS - 1) / 2];
    expect(Math.abs(middle[1] - 76)).toBeLessThan(3);
    // Nach dem Verschieben von Hand kommt derselbe Verlauf heraus.
    expect(followSides(analyse(photo), found.corners)[0][16]).toBeCloseTo(found.sides[0][16], 2);
  });

  it('survives a photo without any edge', () => {
    expect(() => detectTicket(analyse(paint(() => TABLE)))).not.toThrow();
  });
});

describe('isConvex', () => {
  it('rejects folded over and flat quads', () => {
    expect(isConvex([[0, 0], [10, 0], [10, 10], [0, 10]])).toBe(true);
    expect(isConvex([[0, 0], [10, 0], [3, 3], [0, 10]])).toBe(false);
    expect(isConvex([[0, 0], [10, 10], [10, 0], [0, 10]])).toBe(false);
  });
});

describe('flatten', () => {
  it('straightens perspective and bending', () => {
    const bow = x => 14 * (1 - ((x - 160) / 110) ** 2);
    const photo = paint((x, y) => (x >= 50 && x <= 270 && y >= 90 - bow(x) && y <= 170 - bow(x) ? PAPER : TABLE));
    const corners = /** @type {any} */ ([[50, 90], [270, 90], [270, 170], [50, 170]].map(([x, y]) => [x / W, y / H]));
    const share = sides => {
      const data = flatten(photo, corners, sides, { w: 110, h: 40 });
      let paper = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] > 170) paper++;
      return paper / (data.length / 4);
    };
    expect(share(null)).toBeLessThan(0.93);
    expect(share(followSides(analyse(photo), corners))).toBeGreaterThan(0.96);
  });

  it('turns the result to the right', () => {
    const photo = paint((x, y) => (x < W / 2 && y < H / 2 ? PAPER : TABLE)); // hell oben links
    const corners = /** @type {any} */ ([[0, 0], [1, 0], [1, 1], [0, 1]]);
    const data = flatten(photo, turnRight(corners), null, { w: 24, h: 32 });
    expect(data[0]).toBeLessThan(120);
    expect(data[23 * 4]).toBeGreaterThan(200); // jetzt oben rechts
  });

  it('knows the proportions of a ticket photographed at an angle', () => {
    // 2,5 : 1, um 40° nach hinten gekippt, Kamera mit Brennweite 0,75 der langen Seite.
    const w = 1200, h = 900, tilt = 40 * Math.PI / 180;
    const quad = [[-1.25, -0.5], [1.25, -0.5], [1.25, 0.5], [-1.25, 0.5]].map(([x, y]) => {
      const z = 3 - y * Math.sin(tilt);
      return [w / 2 + 900 * x / z, h / 2 + 900 * y * Math.cos(tilt) / z];
    });
    expect(trueRatio(quad, w, h)).toBeCloseTo(2.5, 5);
    const size = flatSize(/** @type {any} */ (quad.map(([x, y]) => [x / w, y / h])), w, h, 500);
    expect(size).toEqual({ w: 500, h: 200 });
  });
});
