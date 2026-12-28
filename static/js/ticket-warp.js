// ══════════════════════════════════════════════════════════════════════
// ticket-warp.js — das Ticket gerade ziehen (reine Rechnung, ohne DOM)
//
// Die vier Ecken legen die Perspektive fest. Für Knick und Biegung wird das
// Ergebnis zusätzlich zwischen den verfolgten Seiten verschoben (Coons-Fläche).
// Ecken und Seiten wie in ticket-detect.js.
// ══════════════════════════════════════════════════════════════════════

/** @typedef {import('./ticket-detect.js').Point} Point */
/** @typedef {import('./ticket-detect.js').Pixels} Pixels */

/** Brennweite üblicher Handykameras, bezogen auf die lange Seite des Fotos. */
const FOCAL = 0.75;

/** Perspektive vom Einheitsquadrat auf vier Punkte, als [a, b, c, d, e, f, g, h]. @param {number[][]} quad */
function perspective(quad) {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad.flat();
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1 || 1e-9, g = (dx3 * dy2 - dx2 * dy3) / det, h = (dx1 * dy3 - dx3 * dy1) / det;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
}

/**
 * Breite geteilt durch Höhe des flach liegenden Tickets. Schräg fotografiert
 * erscheint eine Seite verkürzt; das lässt sich mit der Brennweite zurückrechnen.
 * @param {number[][]} quad in Bildpunkten @param {number} w @param {number} h
 */
export function trueRatio(quad, w, h) {
  const f = FOCAL * Math.max(w, h);
  const [a, b, , d, e, , g, i] = perspective(quad.map(([x, y]) => [(x - w / 2) / f, (y - h / 2) / f]));
  return Math.hypot(a, d, g) / Math.hypot(b, e, i);
}

/**
 * Größe des ausgeschnittenen Tickets, nie feiner als im Foto.
 * @param {Point[]} corners @param {number} w @param {number} h Größe des Fotos @param {number} max längste Seite
 */
export function flatSize(corners, w, h, max) {
  const q = corners.map(([x, y]) => [x * w, y * h]);
  const side = i => Math.hypot(q[(i + 1) % 4][0] - q[i][0], q[(i + 1) % 4][1] - q[i][1]);
  const ratio = Math.min(12, Math.max(1 / 12, trueRatio(q, w, h) || 1));
  const long = Math.min(max, ratio > 1 ? Math.max(side(0), side(2), ratio * Math.max(side(1), side(3))) : Math.max(side(1), side(3), Math.max(side(0), side(2)) / ratio));
  return { w: Math.max(1, Math.round(ratio > 1 ? long : long * ratio)), h: Math.max(1, Math.round(ratio > 1 ? long / ratio : long)) };
}

/**
 * Verschiebung in Bildpunkten entlang einer Seite, je Stelle des Ergebnisses.
 * @param {number[]} offsets @param {number[]} p @param {number[]} q Anfang und Ende der Seite
 * @param {number} count @param {(t: number) => number[]} at Punkt auf der Geraden zur Stelle 0 bis 1
 */
function shifts(offsets, p, q, count, at) {
  const dx = q[0] - p[0], dy = q[1] - p[1], len2 = dx * dx + dy * dy || 1, out = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const [x, y] = at((i + 0.5) / count);
    const t = Math.min(1, Math.max(0, ((x - p[0]) * dx + (y - p[1]) * dy) / len2)) * (offsets.length - 1);
    const k = Math.min(offsets.length - 2, Math.floor(t)), o = offsets[k] + (offsets[k + 1] - offsets[k]) * (t - k);
    out[i * 2] = -dy * o;
    out[i * 2 + 1] = dx * o;
  }
  return out;
}

/**
 * Ticket ausschneiden und gerade ziehen.
 * @param {Pixels} photo
 * @param {Point[]} corners im Uhrzeigersinn ab oben links
 * @param {number[][]|null} sides Seitenverläufe; ohne sie nur Perspektive
 * @param {{w: number, h: number}} size
 * @returns {Uint8ClampedArray<ArrayBuffer>} RGBA
 */
export function flatten(photo, corners, sides, size) {
  const { data, width, height } = photo, out = new Uint8ClampedArray(size.w * size.h * 4);
  const q = corners.map(([x, y]) => [x * width, y * height]);
  const [a, b, c, d, e, f, g, h] = perspective(q);
  const point = (u, v) => { const z = g * u + h * v + 1; return [(a * u + b * v + c) / z, (d * u + e * v + f) / z]; };
  const none = [0, 0], [s0, s1, s2, s3] = sides || [none, none, none, none];
  const top = shifts(s0, q[0], q[1], size.w, t => point(t, 0)), right = shifts(s1, q[1], q[2], size.h, t => point(1, t));
  const bottom = shifts(s2, q[2], q[3], size.w, t => point(t, 1)), left = shifts(s3, q[3], q[0], size.h, t => point(0, t));
  for (let y = 0, at = 0; y < size.h; y++) {
    const v = (y + 0.5) / size.h;
    for (let x = 0; x < size.w; x++, at += 4) {
      const u = (x + 0.5) / size.w, z = g * u + h * v + 1;
      let px = (a * u + b * v + c) / z + (1 - v) * top[x * 2] + v * bottom[x * 2] + u * right[y * 2] + (1 - u) * left[y * 2] - 0.5;
      let py = (d * u + e * v + f) / z + (1 - v) * top[x * 2 + 1] + v * bottom[x * 2 + 1] + u * right[y * 2 + 1] + (1 - u) * left[y * 2 + 1] - 0.5;
      px = px < 0 ? 0 : px > width - 1.001 ? width - 1.001 : px;
      py = py < 0 ? 0 : py > height - 1.001 ? height - 1.001 : py;
      const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0, i = (y0 * width + x0) * 4, j = i + width * 4;
      for (let k = 0; k < 3; k++) {
        out[at + k] = (data[i + k] * (1 - fx) + data[i + 4 + k] * fx) * (1 - fy) + (data[j + k] * (1 - fx) + data[j + 4 + k] * fx) * fy;
      }
      out[at + 3] = 255;
    }
  }
  return out;
}

/** Ecken oder Seiten so weiterzählen, dass das Ergebnis um 90° nach rechts gedreht ist. @template T @param {T[]} list */
export const turnRight = list => [list[3], list[0], list[1], list[2]];
