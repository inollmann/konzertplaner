// ══════════════════════════════════════════════════════════════════════
// ticket-detect.js — das Ticket in einem Foto finden (reine Rechnung, ohne DOM)
//
// Arbeitet auf einem kleinen Bild (WORK_SIDE) und braucht kein Modell:
//   1. Was hebt sich vom Bildrand ab? Der Rand zeigt fast immer den Tisch.
//   2. Gerade Kanten suchen (Hough) und zu Vierecken kombinieren, dazu die
//      Ecken der abgehobenen Fläche; die trifft auch gebogene Tickets.
//   3. Jede Seite des Vierecks folgt der sichtbaren Kante. Bewertet wird, wie
//      durchgehend die Kante ist und ob innen und außen verschieden sind.
// Punkte sind [x, y] als Anteil von Breite und Höhe (0 bis 1).
// ══════════════════════════════════════════════════════════════════════

/** Längste Seite des Bildes, auf dem gesucht wird. */
export const WORK_SIDE = 400;
/** Stützstellen je Seite für Knick und Biegung. */
export const SIDE_POINTS = 33;

/** @typedef {[number, number]} Point */
/** @typedef {{data: Uint8ClampedArray|Uint8Array, width: number, height: number}} Pixels RGBA */
/** @typedef {{w: number, h: number, lab: Float32Array, mag: Float32Array, gx: Float32Array, gy: Float32Array, fg: Float32Array, colour: Float32Array, barrier: Float32Array}} Maps */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

// ── Bildmerkmale ──────────────────────────────────────────────────────

/** Helligkeit und zwei Farbachsen; Wurzel statt echtem Lab genügt hier. @param {Pixels} img */
function toLab({ data, width: w, height: h }) {
  const n = w * h, lab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt(data[i * 4] / 255), g = Math.sqrt(data[i * 4 + 1] / 255), b = Math.sqrt(data[i * 4 + 2] / 255);
    lab[i * 3] = 100 * (0.3 * r + 0.59 * g + 0.11 * b);
    lab[i * 3 + 1] = 160 * (r - g);
    lab[i * 3 + 2] = 110 * ((r + g) / 2 - b);
  }
  return lab;
}

/** Weichzeichnen mit 1-2-1, je Kanal. */
function smooth(src, w, h, channels) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < channels; c++) {
    const l = (y * w + Math.max(0, x - 1)) * channels + c, m = (y * w + x) * channels + c, r = (y * w + Math.min(w - 1, x + 1)) * channels + c;
    tmp[m] = (src[l] + 2 * src[m] + src[r]) / 4;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < channels; c++) {
    const u = (Math.max(0, y - 1) * w + x) * channels + c, m = (y * w + x) * channels + c, d = (Math.min(h - 1, y + 1) * w + x) * channels + c;
    out[m] = (tmp[u] + 2 * tmp[m] + tmp[d]) / 4;
  }
  return out;
}

/** Stärkster Farbsprung je Bildpunkt mit Richtung. */
function gradients(lab, w, h) {
  const n = w * h, mag = new Float32Array(n), gx = new Float32Array(n), gy = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    let best = 0;
    for (let c = 0; c < 3; c++) {
      const p = (dx, dy) => lab[(i + dy * w + dx) * 3 + c];
      const dx = (p(1, -1) + 2 * p(1, 0) + p(1, 1) - p(-1, -1) - 2 * p(-1, 0) - p(-1, 1)) / 8;
      const dy = (p(-1, 1) + 2 * p(0, 1) + p(1, 1) - p(-1, -1) - 2 * p(0, -1) - p(1, -1)) / 8;
      const m = dx * dx + dy * dy;
      if (m > best) { best = m; gx[i] = dx; gy[i] = dy; }
    }
    mag[i] = Math.sqrt(best);
    if (best) { gx[i] /= mag[i]; gy[i] /= mag[i]; }
  }
  return { mag, gx, gy };
}

/** Quadrierter Farbabstand; Helligkeit zählt weniger, weil Licht und Schatten sie ändern. */
const colourGap = (lab, p, c) => (0.8 * (lab[p] - c[0])) ** 2 + (lab[p + 1] - c[1]) ** 2 + (lab[p + 2] - c[2]) ** 2;

function nearest(lab, p, centres) {
  let gap = Infinity, at = 0;
  for (let i = 0; i < centres.length; i++) {
    const d = colourGap(lab, p, centres[i]);
    if (d < gap) { gap = d; at = i; }
  }
  return { gap, at };
}

/** Typische Farben an den Stellen `points` (k-Means), mit ihrem Anteil. */
function typicalColours(lab, points, k) {
  let centres = Array.from({ length: k }, (_, i) => {
    const p = points[Math.floor((i + 0.5) * points.length / k)];
    return [lab[p], lab[p + 1], lab[p + 2], 0];
  });
  for (let round = 0; round < 8; round++) {
    const sums = centres.map(() => [0, 0, 0, 0]);
    for (const p of points) {
      const s = sums[nearest(lab, p, centres).at];
      s[0] += lab[p]; s[1] += lab[p + 1]; s[2] += lab[p + 2]; s[3]++;
    }
    centres = centres.map((c, i) => (sums[i][3] ? [sums[i][0] / sums[i][3], sums[i][1] / sums[i][3], sums[i][2] / sums[i][3], sums[i][3] / points.length] : [...c.slice(0, 3), 0]));
  }
  return centres.filter(c => c[3] > 0.03);
}

function borderColours(lab, w, h) {
  const strip = Math.max(3, Math.round(Math.min(w, h) * 0.03)), points = [];
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
    if (x < strip || y < strip || x >= w - strip || y >= h - strip) points.push((y * w + x) * 3);
  }
  return typicalColours(lab, points, 8);
}

/**
 * Wie sehr sich jeder Punkt vom Rand abhebt: Farbabstand zum Rand und der
 * kleinste Farbsprung auf dem Weg dorthin (Minimum Barrier Distance).
 */
function foreground(lab, w, h) {
  const n = w * h, centres = borderColours(lab, w, h), colour = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    colour[i] = Math.sqrt(nearest(lab, i * 3, centres).gap);
  }
  const barrier = new Float32Array(n);
  for (let c = 0; c < 3; c++) {
    const dist = new Float32Array(n).fill(1e6), hi = new Float32Array(n), lo = new Float32Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      hi[i] = lo[i] = lab[i * 3 + c];
      if (!x || !y || x === w - 1 || y === h - 1) dist[i] = 0;
    }
    const relax = (i, j) => {
      const v = lab[i * 3 + c], up = Math.max(hi[j], v), down = Math.min(lo[j], v);
      if (up - down < dist[i]) { dist[i] = up - down; hi[i] = up; lo[i] = down; }
    };
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x; relax(i, i - 1); relax(i, i - w); }
      for (let y = h - 2; y > 0; y--) for (let x = w - 2; x > 0; x--) { const i = y * w + x; relax(i, i + 1); relax(i, i + w); }
    }
    for (let i = 0; i < n; i++) barrier[i] += dist[i] * (c ? 1 : 0.7);
  }
  // Beide Karten auf ihren hohen Bereich beziehen, damit helle Tickets auf hellem Tisch zählen.
  const scale = map => Math.max(6, percentile(map, 0.9));
  const sc = scale(colour), sb = scale(barrier), fg = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    colour[i] = Math.min(1, colour[i] / sc);
    barrier[i] = Math.min(1, barrier[i] / sb);
    fg[i] = (colour[i] + barrier[i]) / 2;
  }
  return { fg, colour, barrier };
}

function percentile(values, q) {
  const sample = [];
  for (let i = 0; i < values.length; i += 7) sample.push(values[i]);
  sample.sort((a, b) => a - b);
  return sample[Math.min(sample.length - 1, Math.floor(q * sample.length))];
}

/** @param {Pixels} img @returns {Maps} */
export function analyse(img) {
  const { width: w, height: h } = img;
  const lab = smooth(toLab(img), w, h, 3);
  const { mag, gx, gy } = gradients(lab, w, h);
  const { fg, colour, barrier } = foreground(lab, w, h);
  // Kantenstärke auf 0 bis 1; schwache Kanten zählen, starke Schrift nicht mehr als sie.
  const half = clamp(percentile(mag, 0.8), 0.8, 2.5);
  for (let i = 0; i < mag.length; i++) mag[i] = mag[i] / (mag[i] + half);
  return { w, h, lab, mag, gx, gy, fg, colour, barrier };
}

// ── Linien und Vierecke ───────────────────────────────────────────────

const ANGLES = 180;
const COS = Float32Array.from({ length: ANGLES }, (_, i) => Math.cos(i * Math.PI / ANGLES));
const SIN = Float32Array.from({ length: ANGLES }, (_, i) => Math.sin(i * Math.PI / ANGLES));

/** Längste gerade Kanten: x·cos + y·sin = rho. @param {Maps} m */
function findLines(m, count = 50) {
  const { w, h } = m, reach = Math.ceil(Math.hypot(w, h)), bins = reach + 1; // rho in Schritten von 2
  const votes = new Float32Array(ANGLES * bins);
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x;
    if (m.mag[i] < 0.4) continue;
    const angle = Math.round(Math.atan2(m.gy[i], m.gx[i]) * ANGLES / Math.PI);
    for (let d = -4; d <= 4; d++) {
      const a = ((angle + d) % ANGLES + ANGLES) % ANGLES;
      votes[a * bins + Math.round((x * COS[a] + y * SIN[a] + reach) / 2)] += m.mag[i];
    }
  }
  const lines = [];
  while (lines.length < count) {
    let best = 0, at = -1;
    for (let i = 0; i < votes.length; i++) if (votes[i] > best) { best = votes[i]; at = i; }
    if (at < 0 || best < 12) break;
    const a = Math.floor(at / bins), r = at % bins;
    lines.push({ cos: COS[a], sin: SIN[a], rho: r * 2 - reach, deg: a, border: false });
    for (let da = -6; da <= 6; da++) for (let dr = -3; dr <= 3; dr++) {
      // Über 180° hinaus dreht sich das Vorzeichen von rho.
      const wrapped = a + da < 0 || a + da >= ANGLES;
      const a2 = (a + da + ANGLES) % ANGLES, r2 = wrapped ? reach - (r + dr) : r + dr;
      if (r2 >= 0 && r2 < bins) votes[a2 * bins + r2] = 0;
    }
  }
  return lines;
}

/** Laufende Summen entlang einer Geraden: Kante, Abhebung links und rechts. */
function profile(m, line) {
  const { w, h } = m, reach = Math.ceil(Math.hypot(w, h));
  const size = 2 * reach + 2, edge = new Float32Array(size), plus = new Float32Array(size), minus = new Float32Array(size);
  const at = (map, x, y) => map[clamp(Math.round(y), 0, h - 1) * w + clamp(Math.round(x), 0, w - 1)];
  for (let i = 0; i < size - 1; i++) {
    const t = i - reach, x = line.rho * line.cos - t * line.sin, y = line.rho * line.sin + t * line.cos;
    let e = 0, p = 0, q = 0;
    if (x >= -4 && y >= -4 && x < w + 4 && y < h + 4) {
      if (line.border) e = 0.3;
      else for (let d = -2; d <= 2; d++) {
        const px = Math.round(x + d * line.cos), py = Math.round(y + d * line.sin);
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        const j = py * w + px, v = m.mag[j] * Math.abs(m.gx[j] * line.cos + m.gy[j] * line.sin);
        if (v > e) e = v;
      }
      p = at(m.fg, x + 5 * line.cos, y + 5 * line.sin);
      q = at(m.fg, x - 5 * line.cos, y - 5 * line.sin);
    }
    edge[i + 1] = edge[i] + e; plus[i + 1] = plus[i] + p; minus[i + 1] = minus[i] + q;
  }
  return { ...line, edge, plus, minus, reach };
}

function crossing(a, b) {
  const det = a.cos * b.sin - a.sin * b.cos;
  if (Math.abs(det) < 0.3) return null;
  return [(a.rho * b.sin - b.rho * a.sin) / det, (a.cos * b.rho - b.cos * a.rho) / det];
}

/** Mittelwerte zwischen zwei Punkten einer Geraden; `centre` sagt, wo innen ist. */
function along(line, p, q, centre) {
  const pos = pt => clamp(Math.round(-pt[0] * line.sin + pt[1] * line.cos) + line.reach, 0, line.edge.length - 1);
  let a = pos(p), b = pos(q);
  if (a > b) [a, b] = [b, a];
  const n = Math.max(1, b - a), plus = (line.plus[b] - line.plus[a]) / n, minus = (line.minus[b] - line.minus[a]) / n;
  const inside = centre[0] * line.cos + centre[1] * line.sin > line.rho;
  return { edge: (line.edge[b] - line.edge[a]) / n, inner: inside ? plus : minus, outer: line.border ? 0.3 : inside ? minus : plus };
}

function area(q) {
  let sum = 0;
  q.forEach(([x, y], i) => { const [x2, y2] = q[(i + 1) % q.length]; sum += x * y2 - x2 * y; });
  return sum / 2;
}

/** Vierecke aus je zwei ungefähr parallelen Linien. @param {Maps} m */
function lineQuads(m, keep = 200) {
  const { w, h } = m;
  const border = [[1, 0, 0, 0], [1, 0, w - 1, 0], [0, 1, 0, 90], [0, 1, h - 1, 90]].map(([cos, sin, rho, deg]) => ({ cos, sin, rho, deg, border: true }));
  const lines = [...findLines(m), ...border].map(l => profile(m, l));
  const strips = [];
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
    const diff = Math.abs(lines[i].deg - lines[j].deg), turn = Math.min(diff, 180 - diff);
    if (turn > 25) continue;
    const mid = diff > 90 ? ((lines[i].deg + lines[j].deg + 180) / 2) % 180 : (lines[i].deg + lines[j].deg) / 2;
    strips.push({ a: lines[i], b: lines[j], mid });
  }
  const found = [], minArea = w * h * 0.03, slack = 0.04 * Math.max(w, h);
  for (let i = 0; i < strips.length; i++) for (let j = i + 1; j < strips.length; j++) {
    const s = strips[i], t = strips[j], diff = Math.abs(s.mid - t.mid);
    if (Math.min(diff, 180 - diff) < 55) continue;
    const q = [crossing(s.a, t.a), crossing(t.a, s.b), crossing(s.b, t.b), crossing(t.b, s.a)];
    if (q.some(p => !p || p[0] < -slack || p[1] < -slack || p[0] > w + slack || p[1] > h + slack)) continue;
    const size = Math.abs(area(q));
    if (size < minArea) continue;
    const centre = [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4];
    const sides = [along(t.a, q[0], q[1], centre), along(s.b, q[1], q[2], centre), along(t.b, q[2], q[3], centre), along(s.a, q[3], q[0], centre)];
    const score = rate(sides) + shape(q);
    if (found.length < keep || score > found[found.length - 1].score) {
      found.push({ quad: q, score });
      found.sort((a, b) => b.score - a.score);
      if (found.length > keep) found.pop();
    }
  }
  return found.map(f => f.quad);
}

/** Note der Seiten: durchgehende Kanten, innen anders als außen. */
function rate(sides) {
  let edge = 0, low = 1, contrast = 0;
  for (const s of sides) { edge += s.edge / 4; low = Math.min(low, s.edge); contrast += (0.6 * s.inner - 0.9 * s.outer) / 4; }
  return edge * 0.85 + low * 0.05 + contrast;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Abzug für Formen, die kein Ticket hat: schmale Streifen (Kopfzeile, Barcode) und schiefe Ecken. */
function shape(q) {
  const [a, b, c, d] = q.map((p, i) => dist(p, q[(i + 1) % 4]) || 1);
  const ratio = (a + c) / (b + d), long = Math.max(ratio, 1 / ratio);
  let skew = 0;
  q.forEach((p, i) => {
    const n = q[(i + 1) % 4], l = q[(i + 3) % 4];
    const cos = Math.abs((n[0] - p[0]) * (l[0] - p[0]) + (n[1] - p[1]) * (l[1] - p[1])) / ((dist(p, n) * dist(p, l)) || 1);
    skew += Math.max(0, cos - 0.15) / 4;
  });
  return -0.15 * clamp(long - 3.4, 0, 3) - 0.6 * skew;
}

/** Laufende Zeilensummen dessen, was sich vom Rand abhebt. */
function rowSums({ w, h, fg }) {
  const rows = new Float32Array((w + 1) * h);
  let total = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = Math.max(0, fg[y * w + x] - 0.2);
    rows[y * (w + 1) + x + 1] = rows[y * (w + 1) + x] + v;
    total += v;
  }
  return { rows, total: total || 1 };
}

/** Welcher Anteil davon im Viereck liegt. Ein Teilstück des Tickets lässt viel draußen. */
function coverage({ w, h }, { rows, total }, q) {
  let sum = 0;
  const from = Math.max(0, Math.ceil(Math.min(...q.map(p => p[1])))), to = Math.min(h - 1, Math.floor(Math.max(...q.map(p => p[1]))));
  for (let y = from; y <= to; y++) {
    let left = Infinity, right = -Infinity;
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4];
      if (y1 === y2 || y < Math.min(y1, y2) || y > Math.max(y1, y2)) continue;
      const x = x1 + (x2 - x1) * (y - y1) / (y2 - y1);
      left = Math.min(left, x); right = Math.max(right, x);
    }
    if (right > left) sum += rows[y * (w + 1) + clamp(Math.round(right), 0, w)] - rows[y * (w + 1) + clamp(Math.round(left), 0, w)];
  }
  return sum / total;
}

// ── Vierecke aus der abgehobenen Fläche ───────────────────────────────

/** Größte zusammenhängende Fläche über der Schwelle, als konvexe Hülle. */
function largestBlob(map, w, h, limit) {
  const seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
  let best = null;
  for (let start = 0; start < seen.length; start++) {
    if (seen[start] || map[start] < limit) continue;
    let top = 0, size = 0;
    const left = new Int32Array(h).fill(w), right = new Int32Array(h).fill(-1);
    stack[top++] = start; seen[start] = 1;
    while (top) {
      const i = stack[--top], x = i % w, y = (i - x) / w;
      size++;
      if (x < left[y]) left[y] = x;
      if (x > right[y]) right[y] = x;
      if (x && !seen[i - 1] && map[i - 1] >= limit) { seen[i - 1] = 1; stack[top++] = i - 1; }
      if (x < w - 1 && !seen[i + 1] && map[i + 1] >= limit) { seen[i + 1] = 1; stack[top++] = i + 1; }
      if (y && !seen[i - w] && map[i - w] >= limit) { seen[i - w] = 1; stack[top++] = i - w; }
      if (y < h - 1 && !seen[i + w] && map[i + w] >= limit) { seen[i + w] = 1; stack[top++] = i + w; }
    }
    if (!best || size > best.size) best = { size, left, right };
  }
  if (!best || best.size < w * h * 0.03) return null;
  const points = [];
  for (let y = 0; y < h; y++) if (best.right[y] >= 0) points.push([best.left[y], y], [best.right[y], y]);
  return hull(points);
}

function hull(points) {
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const turn = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = list => {
    const out = [];
    for (const p of list) {
      while (out.length > 1 && turn(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(points), ...half([...points].reverse())];
}

/** Größtes Viereck mit Ecken auf der Hülle. */
function largestQuad(points) {
  while (points.length > 36) {
    // Den Punkt weglassen, der am wenigsten Fläche kostet.
    let least = Infinity, at = 0;
    points.forEach((p, i) => {
      const loss = Math.abs(area([points[(i || points.length) - 1], p, points[(i + 1) % points.length]]));
      if (loss < least) { least = loss; at = i; }
    });
    points.splice(at, 1);
  }
  const n = points.length;
  let best = 0, quad = null;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) {
    const size = Math.abs((points[c][0] - points[a][0]) * (points[d][1] - points[b][1]) - (points[c][1] - points[a][1]) * (points[d][0] - points[b][0])) / 2;
    if (size > best) { best = size; quad = [points[a], points[b], points[c], points[d]]; }
  }
  return quad;
}

/** Schmale Anhängsel wie Finger und Schatten abtrennen: Minimum, dann Maximum im Fenster. */
function open(map, w, h, r) {
  const pass = (src, pick, stepX, stepY) => {
    const out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = src[y * w + x];
      for (let d = -r; d <= r; d++) v = pick(v, src[clamp(y + d * stepY, 0, h - 1) * w + clamp(x + d * stepX, 0, w - 1)]);
      out[y * w + x] = v;
    }
    return out;
  };
  const low = pass(pass(map, Math.min, 1, 0), Math.min, 0, 1);
  return pass(pass(low, Math.max, 1, 0), Math.max, 0, 1);
}

function blobQuads(m) {
  const quads = [], add = (map, limits) => {
    for (const limit of limits) {
      const outline = largestBlob(map, m.w, m.h, limit);
      const quad = outline && outline.length > 3 && largestQuad(outline);
      if (quad) quads.push(quad);
    }
  };
  for (const map of [m.fg, m.colour, m.barrier, open(m.fg, m.w, m.h, 8)]) add(map, [0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.88]);
  return quads;
}

// ── Seiten verfolgen ──────────────────────────────────────────────────

/**
 * Der sichtbaren Kante von p nach q folgen, höchstens `band` (Anteil der Länge)
 * neben der Geraden. `offsets` steht quer zur Seite, als Anteil ihrer Länge.
 * @param {Maps} m @param {number[]} p @param {number[]} q @param {number} [band]
 */
function traceSide(m, p, q, band = 0.14) {
  const { w, h } = m, dx = q[0] - p[0], dy = q[1] - p[1], len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len, ny = dx / len, reach = Math.max(2, Math.min(40, Math.round(band * len))), size = 2 * reach + 1;
  const steps = SIDE_POINTS - 1, sub = Math.max(1, Math.round(len / steps / 2)), stepLen = len / (steps * sub), count = steps * sub + 1;
  const edgeAt = (i, o) => {
    const x = Math.round(p[0] + dx * i / (count - 1) + nx * o), y = Math.round(p[1] + dy * i / (count - 1) + ny * o);
    if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return 0.15;
    const j = y * w + x;
    return m.mag[j] * Math.max(0, Math.abs(m.gx[j] * nx + m.gy[j] * ny) * 1.6 - 0.6);
  };
  const cost = new Float32Array(count * size).fill(-1e6), from = new Int16Array(count * size), jump = Math.max(1, Math.round(stepLen * 0.5));
  for (let o = -2; o <= 2; o++) cost[o + reach] = edgeAt(0, o);
  for (let i = 1; i < count; i++) {
    const room = Math.min(reach, 2 + Math.ceil(0.35 * stepLen * Math.min(i, count - 1 - i)));
    for (let o = -room; o <= room; o++) {
      let best = -1e6, at = 0;
      for (let d = -jump; d <= jump; d++) {
        const k = o + d + reach;
        if (k < 0 || k >= size) continue;
        const v = cost[(i - 1) * size + k] - 0.12 * Math.abs(d);
        if (v > best) { best = v; at = k; }
      }
      cost[i * size + o + reach] = best + edgeAt(i, o) - 0.15 * Math.abs(o) / len;
      from[i * size + o + reach] = at;
    }
  }
  let k = reach, end = -1e6;
  for (let o = -2; o <= 2; o++) if (cost[(count - 1) * size + o + reach] > end) { end = cost[(count - 1) * size + o + reach]; k = o + reach; }
  const path = new Float32Array(count), seen = new Float32Array(count);
  let inner = 0, outer = 0;
  const near = (i, o) => clamp(Math.round(p[1] + dy * i / (count - 1) + ny * o), 0, h - 1) * w + clamp(Math.round(p[0] + dx * i / (count - 1) + nx * o), 0, w - 1);
  for (let i = count - 1; i >= 0; i--) {
    path[i] = k - reach;
    seen[i] = edgeAt(i, k - reach);
    inner += m.fg[near(i, k - reach + 5)];
    outer += m.fg[near(i, k - reach - 5)];
    k = from[i * size + k];
  }
  return { path, seen, len, edge: steady(seen), inner: inner / count, outer: outer / count };
}

/** Mittlere Kantenstärke; das schlechteste Fünftel (Finger, abgerissene Ecke) zählt nur halb. */
function steady(seen) {
  const sorted = Float32Array.from(seen).sort(), skip = Math.floor(sorted.length * 0.2);
  let all = 0, best = 0;
  sorted.forEach((v, i) => { all += v; if (i >= skip) best += v; });
  return (all / sorted.length + best / (sorted.length - skip)) / 2;
}

/** Bausteine eines Seitenverlaufs: zwei für die Biegung, einer für einen Knick bei `at`; an den Ecken 0. */
const curveParts = (t, at) => [t * (1 - t) * 4, t * (1 - t) * (t - 0.5) * 8, t < at ? t / at : (1 - t) / (1 - at)];

/** Kleines Gleichungssystem lösen (symmetrisch, positiv). */
function solve(rows) {
  const n = rows.length;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const k = rows[j][i] / rows[i][i];
    for (let c = i; c <= n; c++) rows[j][c] -= k * rows[i][c];
  }
  const out = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let v = rows[i][n];
    for (let c = i + 1; c < n; c++) v -= rows[i][c] * out[c];
    out[i] = v / rows[i][i];
  }
  return out;
}

/**
 * Verlauf einer Seite als Abstände von der Geraden (Anteil der Länge) an
 * SIDE_POINTS Stellen: eine Biegung und höchstens ein Knick. Ausreißer wie
 * Finger, Risse und abgerissene Ecken verlieren dabei ihr Gewicht.
 */
function sideCurve({ path, seen, len, edge }) {
  const flat = new Array(SIDE_POINTS).fill(0);
  if (edge < 0.3) return flat;
  let best = null;
  for (let at = 0.2; at < 0.81; at += 0.1) {
    let model = [0, 0, 0], error = 0;
    const off = path.map(() => 0);
    for (let round = 0; round < 6; round++) {
      const rows = [[4, 0, 0, 0], [0, 4, 0, 0], [0, 0, 4, 0]];
      error = 0;
      path.forEach((v, i) => {
        const parts = curveParts(i / (path.length - 1), at);
        const weight = seen[i] / (1 + (round ? off[i] / 1.2 : 0) ** 2);
        parts.forEach((a, r) => { parts.forEach((b, c) => { rows[r][c] += weight * a * b; }); rows[r][3] += weight * a * v; });
      });
      model = solve(rows);
      path.forEach((v, i) => {
        off[i] = v - curveParts(i / (path.length - 1), at).reduce((sum, a, r) => sum + a * model[r], 0);
        error += seen[i] * Math.min(9, off[i] ** 2);
      });
    }
    if (!best || error < best.error) best = { error, model, at };
  }
  const curve = flat.map((_, i) => curveParts(i / (SIDE_POINTS - 1), best.at).reduce((sum, a, r) => sum + a * best.model[r], 0));
  // Unter einem Bildpunkt ist es Rauschen, keine Biegung.
  return Math.max(...curve.map(Math.abs)) < 1 ? flat : curve.map(v => v / len);
}

/** Im Uhrzeigersinn, beginnend mit der Ecke, die oben links am nächsten ist. */
function orderCorners(quad) {
  const q = area(quad) < 0 ? [...quad].reverse() : [...quad];
  let at = 0;
  q.forEach((p, i) => { if (p[0] + p[1] < q[at][0] + q[at][1]) at = i; });
  return [...q.slice(at), ...q.slice(0, at)];
}

/** Alle vier Winkel deutlich unter 180°. */
export function isConvex(q) {
  return q.every((p, i) => {
    const a = q[(i + 3) % 4], b = q[(i + 1) % 4];
    const cross = (b[0] - p[0]) * (a[1] - p[1]) - (b[1] - p[1]) * (a[0] - p[0]);
    return cross > 0.25 * Math.hypot(b[0] - p[0], b[1] - p[1]) * Math.hypot(a[0] - p[0], a[1] - p[1]);
  });
}

/** Wie stark zwei gegenüberliegende Seiten gemeinsam gebogen sind und wie sehr sie sich unterscheiden. */
function pair(a, b) {
  let bent = 0, apart = 0;
  for (let i = 1; i < 16; i++) {
    const u = a.path[Math.round(i / 16 * (a.path.length - 1))] / a.len, v = -b.path[Math.round((1 - i / 16) * (b.path.length - 1))] / b.len;
    bent += Math.abs(u + v) / 30; apart += Math.abs(u - v) / 15;
  }
  return [bent, apart];
}

/**
 * Papier biegt sich nur in eine Richtung: Gegenüberliegende Seiten laufen gleich,
 * das andere Paar bleibt gerade. Abzug für alles, was davon abweicht.
 */
function warp(sides) {
  const [b1, a1] = pair(sides[0], sides[2]), [b2, a2] = pair(sides[1], sides[3]);
  return 0.55 * (a1 + a2) + 0.5 * Math.min(b1, b2) + 0.2 * Math.max(b1, b2);
}

/** @param {any} [known] schon verfolgte Seiten, `null` an geänderten Stellen */
function rateTraced(m, sums, quad, known = null) {
  const sides = quad.map((p, i) => known?.[i] || traceSide(m, p, quad[(i + 1) % 4]));
  // Eine Seite am Bildrand ist selten die Kante des Tickets.
  const cut = quad.filter((p, i) => {
    const q = quad[(i + 1) % 4];
    return Math.max(p[0], q[0]) < 5 || Math.max(p[1], q[1]) < 5 || Math.min(p[0], q[0]) > m.w - 6 || Math.min(p[1], q[1]) > m.h - 6;
  }).length;
  return { quad, score: rate(sides) + shape(quad) - warp(sides) - 0.1 * cut + 0.45 * coverage(m, sums, quad), sides };
}

/** Ecken dorthin setzen, wo sich die verfolgten Kanten treffen; höchstens zwei Bildpunkte je Runde. */
function settle(m, sums, start) {
  let best = start;
  for (let round = 0; round < 2; round++) {
    const quad = best.quad.map((p, i) => {
      const next = best.quad[(i + 1) % 4], prev = best.quad[(i + 3) % 4], a = best.sides[(i + 3) % 4], b = best.sides[i];
      const end = a.path[a.path.length - 1] / a.len, begin = b.path[0] / b.len;
      return [
        clamp(p[0] - (p[1] - prev[1]) * end - (next[1] - p[1]) * begin, 0, m.w - 1),
        clamp(p[1] + (p[0] - prev[0]) * end + (next[0] - p[0]) * begin, 0, m.h - 1),
      ];
    });
    if (!isConvex(quad)) break;
    best = rateTraced(m, sums, quad);
  }
  return best;
}

const byScore = (a, b) => b.score - a.score;

/** Fast gleiche Vierecke nur einmal. */
function distinct(quads) {
  const kept = [];
  for (const q of quads) if (!kept.some(k => k.every((p, i) => dist(p, q[i]) < 4))) kept.push(q);
  return kept;
}

/** Ecken schrittweise verschieben, solange die Note steigt. */
function refine(m, sums, start) {
  let best = start;
  for (const step of [6, 3, 1.5, 0.75]) {
    for (let i = 0; i < 4; i++) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
      const quad = [...best.quad], p = best.quad[i];
      quad[i] = [clamp(p[0] + dx * step, 0, m.w - 1), clamp(p[1] + dy * step, 0, m.h - 1)];
      if (!isConvex(quad)) continue;
      const rated = rateTraced(m, sums, quad, best.sides.map((s, k) => (k === i || k === (i + 3) % 4 ? null : s)));
      if (rated.score > best.score) best = rated;
    }
  }
  return best;
}

/**
 * Das Ticket im Foto suchen.
 * @param {Maps} m aus `analyse()`
 * @returns {{corners: Point[], sides: number[][], score: number}|null}
 */
export function detectTicket(m) {
  const sums = rowSums(m);
  const quads = distinct([...blobQuads(m), ...lineQuads(m)].map(orderCorners).filter(isConvex));
  const first = quads.map(q => rateTraced(m, sums, q)).sort(byScore);
  // Ist eine Ecke abgerissen, ergänzen die drei anderen sie zum Parallelogramm.
  const completed = first.slice(0, 8).flatMap(({ quad }) => quad.map((_, i) => quad.map((p, k) => (k === i
    ? [0, 1].map(c => quad[(i + 1) % 4][c] + quad[(i + 3) % 4][c] - quad[(i + 2) % 4][c]) : p))))
    .filter(q => isConvex(q) && q.every(([x, y]) => x >= 0 && y >= 0 && x < m.w && y < m.h));
  const rated = [...first.slice(0, 8), ...completed.map(q => rateTraced(m, sums, q))].sort(byScore).slice(0, 1).map(r => refine(m, sums, r));
  if (!rated.length) return null;
  const best = settle(m, sums, rated.sort(byScore)[0]);
  return {
    corners: best.quad.map(([x, y]) => /** @type {Point} */ ([clamp(x / m.w, 0, 1), clamp(y / m.h, 0, 1)])),
    sides: best.sides.map(sideCurve),
    score: best.score,
  };
}

/**
 * Seitenverläufe zu Ecken, die von Hand gesetzt wurden.
 * @param {Maps} m @param {Point[]} corners im Uhrzeigersinn
 * @returns {number[][]}
 */
export function followSides(m, corners) {
  const quad = corners.map(([x, y]) => [x * m.w, y * m.h]);
  return quad.map((p, i) => sideCurve(traceSide(m, p, quad[(i + 1) % 4])));
}

/**
 * Umriss aus Ecken und Seitenverläufen in Bildpunkten.
 * @param {Point[]} corners @param {number[][]} sides @param {number} w @param {number} h
 */
export function outline(corners, sides, w, h) {
  return corners.flatMap(([cx, cy], i) => {
    const [ex, ey] = corners[(i + 1) % 4], x = cx * w, y = cy * h, dx = ex * w - x, dy = ey * h - y;
    return sides[i].slice(0, -1).map((o, k) => {
      const t = k / (sides[i].length - 1);
      return [x + dx * t - dy * o, y + dy * t + dx * o];
    });
  });
}
