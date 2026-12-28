// ══════════════════════════════════════════════════════════════════════
// schedule-ocr.js — Text aus dem Bild eines Festival-Zeitplans lesen
//
// Die Arbeit macht schedule-ocr-worker.js im Hintergrund, auf diesem Gerät.
// Der Worker lebt nur so lange wie ein Bild, danach ist der Speicher wieder
// frei. Was die Zeilen bedeuten, entscheidet schedule-parse.js.
// ══════════════════════════════════════════════════════════════════════

const WORKER = '/static/js/schedule-ocr-worker.js';

/** @typedef {{step: 'load'|'detect'|'read', done: number, total: number}} OcrProgress */

const MESSAGES = {
  unsupported: 'Dieser Browser kann keine Bilder auslesen. Aktualisiere ihn oder trage den Spielplan von Hand ein.',
  load: 'Die Texterkennung konnte nicht geladen werden. Prüfe die Verbindung und versuche es noch einmal.',
  image: 'Das Bild lässt sich nicht öffnen. Versuche es mit einem PNG oder JPEG.',
  memory: 'Der Speicher reicht für dieses Bild nicht. Schließe andere Apps oder versuche es an einem Computer.',
  empty: 'Im Bild wurde kein Text gefunden.',
  failed: 'Das Bild konnte nicht ausgelesen werden.',
};

/** Art eines Fehlers aus dem Worker. @param {string} kind @param {string} message */
function errorText(kind, message) {
  if (Object.hasOwn(MESSAGES, kind)) return MESSAGES[kind];
  if (/memory|bad_alloc|allocat/i.test(message)) return MESSAGES.memory;
  if (/WebAssembly|wasm|SIMD|OffscreenCanvas/i.test(message)) return MESSAGES.unsupported;
  return MESSAGES.failed;
}

/** Kann dieser Browser Bilder auslesen? */
export function ocrSupported() {
  return typeof Worker === 'function' && typeof OffscreenCanvas === 'function' && typeof WebAssembly === 'object';
}

/**
 * Alle Textzeilen eines Bildes mit ihrer Position in Bildpunkten.
 * @param {Blob} blob
 * @param {{onProgress?: (progress: OcrProgress) => void, signal?: AbortSignal}} [options]
 * @returns {Promise<import('./schedule-parse.js').Line[]>}
 * @throws {Error} mit deutscher Meldung; bei Abbruch über `signal` ein `AbortError`
 */
export function readScheduleImage(blob, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    if (!ocrSupported()) { reject(new Error(MESSAGES.unsupported)); return; }
    const worker = new Worker(WORKER, { type: 'module' });
    const finish = settle => {
      worker.terminate();
      signal?.removeEventListener('abort', abort);
      settle();
    };
    const abort = () => finish(() => reject(signal.reason));
    signal?.addEventListener('abort', abort);
    worker.onmessage = ({ data }) => {
      if (data.progress) onProgress?.(data.progress);
      else if (data.lines?.length) finish(() => resolve(data.lines));
      else finish(() => reject(new Error(data.lines ? MESSAGES.empty : errorText(data.kind, data.error))));
    };
    // Kommt, wenn schon das Skript des Workers nicht lädt.
    worker.onerror = e => { e.preventDefault?.(); finish(() => reject(new Error(e.message ? errorText('', e.message) : MESSAGES.load))); };
    worker.postMessage(blob);
  });
}
