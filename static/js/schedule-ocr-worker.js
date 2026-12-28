// ══════════════════════════════════════════════════════════════════════
// schedule-ocr-worker.js — Texterkennung, läuft als eigener Worker
//
// Zwei kleine Modelle von PaddleOCR (static/vendor/ocr-…): eines findet
// Textzeilen, das andere liest sie. Das Bild verlässt das Gerät nicht. Gestartet
// und beendet wird der Worker von schedule-ocr.js; mit ihm verschwindet der
// ganze Speicher, den WebAssembly nie von selbst zurückgibt.
// ══════════════════════════════════════════════════════════════════════

const VENDOR = '/static/vendor/ocr-1.0.0/';
const WASM = 'ort-wasm-simd-threaded.wasm';

/** Lange Seite, auf der Text gesucht wird. Größer kostet nur Speicher. */
const DETECT_SIDE = 1920;
/**
 * Gesucht wird in waagerechten Streifen von höchstens so vielen Punkten, denn
 * davon hängt der Speicherbedarf ab. Sie überlappen sich um `OVERLAP` Zeilen.
 */
const STRIP_PIXELS = 700_000;
const OVERLAP = 96;
/** Größere Bilder werden vorher verkleinert. */
const MAX_SIDE = 4096;
/** Zeilenhöhe, die das Lesemodell erwartet. */
const LINE_HEIGHT = 48;
/** Ab dieser Wahrscheinlichkeit gehört ein Punkt zu Text. */
const TEXT = 0.3;
/** Rand um den gefundenen Kern einer Zeile, im Verhältnis zu ihrer Größe. */
const MARGINS = [1.6, 2, 1.3];

// Schont den Speicher, vor allem auf dem Handy; langsamer wird es kaum.
const SESSION = { enableCpuMemArena: false, enableMemPattern: false };

/** @typedef {{x0: number, y0: number, x1: number, y1: number}} Box */

let pixels = new Float32Array(0);

/** Bildpunkte als Tensor: Kanäle nacheinander (BGR), Werte von -1 bis 1. */
function toTensor(ort, ctx, width, height, top = 0) {
  const { data } = ctx.getImageData(0, top, width, height);
  const n = width * height;
  // Ein Puffer für alle Zeilen: Hunderte einzelne blieben lange im Speicher liegen.
  if (pixels.length < 3 * n) pixels = new Float32Array(3 * n);
  const out = pixels.subarray(0, 3 * n);
  for (let i = 0; i < n; i++) {
    out[i] = data[4 * i + 2] / 127.5 - 1;
    out[n + i] = data[4 * i + 1] / 127.5 - 1;
    out[2 * n + i] = data[4 * i] / 127.5 - 1;
  }
  return new ort.Tensor('float32', out, [1, 3, height, width]);
}

const newCanvas = (width, height) => /** @type {any} */ (new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true }));

/** Ausschnitt eines Bildes in neuer Größe. @param {any} source @param {Box} box @param {any} [ctx] vorhandene Zeichenfläche */
function drawn(source, box, width, height, ctx = newCanvas(width, height)) {
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0, 0, 0, width, height);
  return ctx;
}

/**
 * Zusammenhängende Textflächen in der Karte des Suchmodells.
 * @param {ArrayLike<number>} map Wahrscheinlichkeit je Punkt
 * @param {number} width @param {number} height
 * @returns {Box[]}
 */
export function findBoxes(map, width, height) {
  const seen = new Uint8Array(width * height), boxes = [];
  for (let i = 0; i < seen.length; i++) {
    if (seen[i] || map[i] < TEXT) continue;
    const open = [i];
    seen[i] = 1;
    let x0 = width, x1 = 0, y0 = height, y1 = 0, count = 0, sum = 0;
    const visit = k => { if (!seen[k] && map[k] >= TEXT) { seen[k] = 1; open.push(k); } };
    while (open.length) {
      const j = open.pop(), x = j % width, y = (j - x) / width;
      count++;
      sum += map[j];
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      if (x > 0) visit(j - 1);
      if (x < width - 1) visit(j + 1);
      if (y > 0) visit(j - width);
      if (y < height - 1) visit(j + width);
    }
    if (count >= 12 && y1 - y0 >= 3 && sum / count >= 0.5) boxes.push({ x0, y0, x1: x1 + 1, y1: y1 + 1 });
  }
  return boxes;
}

/**
 * Streifen über die ganze Höhe; alle Maße müssen durch 32 teilbar sein.
 * @param {number} width @param {number} height
 * @returns {{top: number, height: number}[]}
 */
export function toStrips(width, height) {
  const size = Math.min(height, Math.max(2 * OVERLAP, Math.floor(STRIP_PIXELS / width / 32) * 32));
  const strips = [];
  for (let top = 0; ; top += size - OVERLAP) {
    if (top + size >= height) { strips.push({ top: height - size, height: size }); return strips; }
    strips.push({ top, height: size });
  }
}

/** Das Suchmodell markiert nur den Kern einer Zeile: rundum erweitern. */
function widen(box, ratio, width, height) {
  const w = box.x1 - box.x0, h = box.y1 - box.y0, d = w * h * ratio / (2 * (w + h));
  return { x0: Math.max(0, box.x0 - d), y0: Math.max(0, box.y0 - d), x1: Math.min(width, box.x1 + d), y1: Math.min(height, box.y1 + d) };
}

/**
 * Ausgabe des Lesemodells als Text: je Stelle das wahrscheinlichste Zeichen,
 * Wiederholungen zählen einmal, Klasse 0 trennt.
 * @param {ArrayLike<number>} data @param {string[]} characters
 */
export function decode(data, characters) {
  const classes = characters.length;
  let text = '', sum = 0, count = 0, last = 0;
  for (let at = 0; at < data.length; at += classes) {
    let best = 0;
    for (let k = 1; k < classes; k++) if (data[at + k] > data[at + best]) best = k;
    if (best && best !== last) { text += characters[best]; sum += data[at + best]; count++; }
    last = best;
  }
  return { text: text.trim(), conf: count ? sum / count : 0 };
}

/**
 * Mehrere Lesarten derselben Zeile: die häufigste gilt, sonst die sicherste.
 * Sind sie sich nicht einig, ist das Ergebnis unsicher.
 * @param {{text: string, conf: number}[]} readings
 */
export function agree(readings) {
  const key = r => r.text.replace(/\s/g, '');
  const votes = r => readings.filter(o => key(o) === key(r)).length;
  const best = [...readings].sort((a, b) => votes(b) - votes(a) || b.conf - a.conf)[0];
  return votes(best) === readings.length ? best : { ...best, conf: Math.min(best.conf, 0.5) };
}

/** Datei laden und den Fortschritt melden. */
async function download(name, onBytes) {
  const response = await fetch(VENDOR + name);
  if (!response.ok) throw new Error(`${name}: ${response.status}`);
  const chunks = [];
  let size = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    onBytes(value.length);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.length; }
  return all;
}

/** Fehler mit einer Art, aus der schedule-ocr.js die Meldung macht. */
const failure = (kind, err) => Object.assign(new Error(err?.message || kind), { kind });

async function load(report) {
  let ort, model, files;
  try {
    ort = await import(VENDOR + 'ort.wasm.min.mjs');
    model = await (await fetch(VENDOR + 'model.json')).json();
    const names = [WASM, 'detect.onnx', 'recognise.onnx'];
    const total = names.reduce((sum, name) => sum + model.sizes[name], 0);
    let done = 0;
    files = await Promise.all(names.map(name => download(`${name}.gz`, n => report('load', done += n, total))));
  } catch (err) { throw failure('load', err); }
  ort.env.wasm.numThreads = 1; // mehr erlaubt der Browser nur mit besonderen Kopfzeilen
  ort.env.wasm.wasmPaths = VENDOR;
  ort.env.wasm.wasmBinary = files[0];
  return { ort, characters: model.characters, detect: files[1], recognise: files[2] };
}

/** Textzeilen im Bild lesen. @param {Blob} blob */
async function readImage(blob, report) {
  let image;
  try { image = await createImageBitmap(blob); } catch (err) { throw failure('image', err); }
  const { ort, characters, detect, recognise } = await load(report);
  const shrink = Math.min(1, MAX_SIDE / Math.max(image.width, image.height));
  const width = Math.round(image.width * shrink), height = Math.round(image.height * shrink);
  const source = drawn(image, { x0: 0, y0: 0, x1: image.width, y1: image.height }, width, height).canvas;
  image.close();

  const scale = DETECT_SIDE / Math.max(width, height);
  const w = Math.max(32, Math.round(width * scale / 32) * 32), h = Math.max(32, Math.round(height * scale / 32) * 32);
  const strips = toStrips(w, h), map = new Float32Array(w * h);
  report('detect', 0, strips.length);
  let session = await ort.InferenceSession.create(detect, SESSION);
  const search = drawn(source, { x0: 0, y0: 0, x1: width, y1: height }, w, h);
  for (const [i, { top, height: rows }] of strips.entries()) {
    const input = toTensor(ort, search, w, rows, top);
    const found = (await session.run({ [session.inputNames[0]]: input }))[session.outputNames[0]].data;
    // Am Rand eines Streifens ist Text abgeschnitten: ab der Mitte der Überlappung gilt der nächste.
    const skip = i ? (strips[i - 1].top + strips[i - 1].height - top) >> 1 : 0;
    map.set(found.subarray(skip * w), (top + skip) * w);
    report('detect', i + 1, strips.length);
  }
  const boxes = findBoxes(map, w, h);
  await session.release(); // erst aufräumen, dann das zweite Modell

  session = await ort.InferenceSession.create(recognise, SESSION);
  let canvas = newCanvas(1024, LINE_HEIGHT);
  const read = async box => {
    const lineWidth = Math.max(LINE_HEIGHT, Math.ceil(LINE_HEIGHT * (box.x1 - box.x0) / (box.y1 - box.y0)));
    if (canvas.canvas.width < lineWidth) canvas = newCanvas(lineWidth, LINE_HEIGHT);
    canvas.clearRect(0, 0, lineWidth, LINE_HEIGHT); // durchsichtige Bilder dürfen nicht auf der Zeile davor landen
    const line = toTensor(ort, drawn(source, box, lineWidth, LINE_HEIGHT, canvas), lineWidth, LINE_HEIGHT);
    const result = (await session.run({ [session.inputNames[0]]: line }))[session.outputNames[0]];
    return decode(result.data, characters);
  };
  const lines = [];
  for (const [i, core] of boxes.entries()) {
    const cuts = MARGINS.map(ratio => {
      const b = widen(core, ratio, w, h);
      return { x0: b.x0 / w * width, x1: b.x1 / w * width, y0: b.y0 / h * height, y1: b.y1 / h * height };
    });
    const readings = [await read(cuts[0])];
    // Ein Lesefehler in einer Uhrzeit fällt niemandem auf: zur Probe mit anderem Rand.
    if (readings[0].text && ((readings[0].text.match(/\d/g) || []).length > 3 || readings[0].conf < 0.9)) {
      readings.push(await read(cuts[1]));
      if (agree(readings).conf <= 0.5) readings.push(await read(cuts[2]));
    }
    const line = agree(readings);
    if (line.text) lines.push({ ...line, ...cuts[0] });
    report('read', i + 1, boxes.length);
  }
  return lines;
}

const scope = /** @type {any} */ (globalThis);
if (scope.WorkerGlobalScope && scope instanceof scope.WorkerGlobalScope) {
  scope.onmessage = async e => {
    try {
      const lines = await readImage(e.data, (step, done, total) => scope.postMessage({ progress: { step, done, total } }));
      scope.postMessage({ lines });
    } catch (err) {
      scope.postMessage({ error: String(err?.message || err), kind: err?.kind || '' });
    }
  };
}
