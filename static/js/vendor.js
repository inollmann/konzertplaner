// ══════════════════════════════════════════════════════════════════════
// vendor.js — lädt Leaflet und Three.js erst, wenn sie gebraucht werden
//
// Beide liegen unter static/vendor/<name>-<version>/. Der Service Worker
// cacht sie dauerhaft: eine neue Version braucht einen neuen Ordner.
// Die Skripte setzen die Globals `L` und `THREE`.
// ══════════════════════════════════════════════════════════════════════

const LEAFLET = '/static/vendor/leaflet-1.9.4/';
const THREE_JS = '/static/vendor/three-0.160.0/three.min.js';

/** Laufende und fertige Ladevorgänge. @type {Map<string, Promise<void>>} */
const files = new Map();

/**
 * Eine Datei höchstens einmal einbinden. Nach einem Fehler wird sie wieder
 * entfernt, damit der nächste Aufruf es erneut versucht.
 * @param {string} url
 * @param {() => HTMLElement} insert bindet das Element ein und gibt es zurück
 * @param {string} [global] Name, den das Skript auf `window` setzen muss
 */
function loadFile(url, insert, global) {
  let file = files.get(url);
  if (!file) {
    file = new Promise((resolve, reject) => {
      const el = insert();
      const fail = () => {
        el.remove();
        files.delete(url);
        reject(new Error(`${url} konnte nicht geladen werden`));
      };
      el.onerror = fail;
      // „load“ kommt auch, wenn statt des Skripts etwas anderes ankam.
      el.onload = () => (global && !window[global] ? fail() : resolve());
    });
    files.set(url, file);
  }
  return file;
}

function loadScript(url, global) {
  return loadFile(url, () => {
    const el = document.createElement('script');
    el.src = url;
    document.head.append(el);
    return el;
  }, global);
}

/** Vor style.css einbinden: dessen Regeln sollen die der Bibliothek überschreiben. */
function loadStyle(url) {
  return loadFile(url, () => {
    const el = document.createElement('link');
    el.rel = 'stylesheet';
    el.href = url;
    document.head.insertBefore(el, document.head.querySelector('link[href^="/static/style.css"]'));
    return el;
  });
}

/** Leaflet samt CSS laden, danach gibt es das Global `L`. */
export async function loadLeaflet() {
  await Promise.all([loadStyle(LEAFLET + 'leaflet.css'), loadScript(LEAFLET + 'leaflet.js', 'L')]);
}

/** Three.js laden, danach gibt es das Global `THREE`. */
export async function loadThree() {
  await loadScript(THREE_JS, 'THREE');
}

/**
 * Inhalt eines Bereichs durch eine kurze Meldung ersetzen.
 * @param {HTMLElement} el
 * @param {string} text
 */
export function showNotice(el, text) {
  const box = document.createElement('div');
  box.className = 'empty-state';
  const p = document.createElement('p');
  p.textContent = text;
  box.append(p);
  el.replaceChildren(box);
}
