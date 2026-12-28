// ══════════════════════════════════════════════════════════════════════
// image-resize.js — Bilder vor dem Hochladen verkleinern
//
// Fotos vom Handy haben oft 5 bis 10 MB, angezeigt werden sie höchstens
// bildschirmgroß. Klappt etwas nicht, bleibt es immer beim Original; ob es
// brauchbar ist, entscheidet der Server.
// ══════════════════════════════════════════════════════════════════════

/** @typedef {'poster'|'photo'|'logo'|'logo-mono'|'ticket'} ImageUse */

/** Längste Seite in Pixeln. */
export const MAX_SIDE = { poster: 1600, photo: 1600, logo: 1200, 'logo-mono': 1200, ticket: 2000 };
/** Bis zu dieser Größe lohnt sich das Verkleinern nicht. */
const SMALL = 300 * 1024;
/** Typen, die der Server annimmt. Alles andere wird immer umgewandelt. */
const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/**
 * Typ am Inhalt erkennen: `File.type` kommt nur von der Dateiendung.
 * @param {Uint8Array} head Anfang der Datei
 * @returns {{type: string, animated: boolean}}
 */
export function sniffImage(head) {
  const text = (from, to) => String.fromCharCode(...head.subarray(from, to));
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return { type: 'image/png', animated: isApng(head) };
  if (text(0, 3) === '\xff\xd8\xff') return { type: 'image/jpeg', animated: false };
  // GIFs zählen immer als animiert; große unbewegte sind selten.
  if (text(0, 4) === 'GIF8') return { type: 'image/gif', animated: true };
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') {
    return { type: 'image/webp', animated: text(12, 16) === 'VP8X' && (head[20] & 2) !== 0 };
  }
  return { type: '', animated: false };
}

/** Ein PNG ist animiert, wenn vor den Bilddaten ein `acTL`-Block steht. @param {Uint8Array} head */
function isApng(head) {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  for (let pos = 8; pos + 8 <= head.length; pos += 12 + view.getUint32(pos)) {
    const name = String.fromCharCode(...head.subarray(pos + 4, pos + 8));
    if (name === 'acTL') return true;
    if (name === 'IDAT') return false;
  }
  return false;
}

/**
 * Größe, in der das Bild gespeichert wird; nie größer als das Original.
 * @param {number} w @param {number} h @param {number} max längste Seite
 */
export function fitSize(w, h, max) {
  const scale = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

/** Bild mit korrekter EXIF-Drehung dekodieren. @param {Blob} blob */
export async function decode(blob) {
  try {
    const img = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    return { img, w: img.width, h: img.height, close: () => img.close() };
  } catch { /* ältere Browser und SVG: <img> dreht selbst */ }
  const url = URL.createObjectURL(blob);
  const close = () => URL.revokeObjectURL(url);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { img, w: img.naturalWidth, h: img.naturalHeight, close };
  } catch (err) { close(); throw err; }
}

/** @param {CanvasRenderingContext2D} g @param {number} w @param {number} h */
function hasAlpha(g, w, h) {
  const { data } = g.getImageData(0, 0, w, h);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

/** @param {HTMLCanvasElement} canvas @param {string} type @param {number} [quality] @returns {Promise<Blob|null>} */
async function encode(canvas, type, quality) {
  /** @type {Blob|null} */
  const out = await new Promise(resolve => canvas.toBlob(resolve, type, quality));
  // Safari kann kein WebP schreiben und liefert dann stillschweigend PNG.
  return out?.type === type ? out : null;
}

/** Fertig gezeichnetes Foto als Datei. @param {HTMLCanvasElement} canvas */
export const encodePhoto = async canvas => await encode(canvas, 'image/webp', 0.88) ?? encode(canvas, 'image/jpeg', 0.88);

/**
 * Verkleinerte Fassung von `blob`, oder `blob` selbst, wenn es klein genug oder
 * animiert ist oder sich nicht umwandeln lässt.
 * @param {Blob} blob
 * @param {ImageUse} use
 * @returns {Promise<Blob>}
 */
export async function shrinkImage(blob, use) {
  try {
    const { type, animated } = sniffImage(new Uint8Array(await blob.slice(0, 64 * 1024).arrayBuffer()));
    const accepted = ACCEPTED.includes(type);
    if (accepted && (animated || blob.size <= SMALL)) return blob;

    const source = await decode(blob);
    const canvas = document.createElement('canvas');
    try {
      if (!source.w || !source.h) return blob;
      const { w, h } = fitSize(source.w, source.h, MAX_SIDE[use]);
      canvas.width = w;
      canvas.height = h;
      const g = canvas.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(source.img, 0, 0, w, h);
      const quality = use === 'logo' ? 0.92 : 0.85;
      // Das einfarbige Logo hat harte Kanten und wird deshalb verlustfrei gespeichert.
      const out = use === 'logo-mono' ? await encode(canvas, 'image/png')
        : await encode(canvas, 'image/webp', quality)
          ?? await encode(canvas, type !== 'image/jpeg' && hasAlpha(g, w, h) ? 'image/png' : 'image/jpeg', quality);
      return out && (!accepted || out.size < blob.size) ? out : blob;
    } finally {
      source.close();
      canvas.width = canvas.height = 0; // Speicher sofort freigeben (iOS)
    }
  } catch {
    return blob;
  }
}
