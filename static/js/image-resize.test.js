// Tests für das Verkleinern vor dem Hochladen. jsdom kann weder Bilder
// dekodieren noch zeichnen, deshalb sind Canvas und Dekoder hier Attrappen.
import { fitSize, shrinkImage, sniffImage } from './image-resize.js';

const bytes = (...parts) => Uint8Array.from(parts.flatMap(p => typeof p === 'string' ? [...p].map(c => c.charCodeAt(0)) : p));
const PNG = '\x89PNG\r\n\x1a\n';
const chunk = (name, len = 0) => [0, 0, 0, len, ...bytes(name), ...Array(len + 4).fill(0)];
const JPEG = '\xff\xd8\xff';
const big = (head, type) => new Blob([bytes(head), new Uint8Array(400 * 1024)], { type });

let encoded, calls, size, alpha;

beforeEach(() => {
  encoded = { 'image/webp': 1000, 'image/jpeg': 2000, 'image/png': 3000 };
  calls = [];
  size = { width: 4000, height: 3000 };
  alpha = 255;
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ ...size, close() {} })));
  const proto = HTMLCanvasElement.prototype;
  vi.spyOn(proto, 'getContext').mockReturnValue(/** @type {any} */ ({
    drawImage: (img, x, y, w, h) => calls.push([w, h]),
    getImageData: () => ({ data: [0, 0, 0, alpha] }),
  }));
  vi.spyOn(proto, 'toBlob').mockImplementation(function (done, type) {
    // Wie Safari: ein nicht unterstützter Typ wird zu PNG.
    const real = encoded[type] ? type : 'image/png';
    done(new Blob([new Uint8Array(encoded[real])], { type: real }));
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('sniffImage', () => {
  it('erkennt Typ und Animation am Inhalt', () => {
    expect(sniffImage(bytes(PNG, chunk('IHDR', 13), chunk('IDAT')))).toEqual({ type: 'image/png', animated: false });
    expect(sniffImage(bytes(PNG, chunk('IHDR', 13), chunk('acTL', 8), chunk('IDAT')))).toEqual({ type: 'image/png', animated: true });
    expect(sniffImage(bytes(JPEG))).toEqual({ type: 'image/jpeg', animated: false });
    expect(sniffImage(bytes('GIF89a')).animated).toBe(true);
    const webp = flags => bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8X', [10, 0, 0, 0, flags]);
    expect(sniffImage(webp(0x02))).toEqual({ type: 'image/webp', animated: true });
    expect(sniffImage(webp(0x10))).toEqual({ type: 'image/webp', animated: false });
    expect(sniffImage(bytes('<svg'))).toEqual({ type: '', animated: false });
    expect(sniffImage(bytes('')).type).toBe('');
  });
});

describe('fitSize', () => {
  it('verkleinert auf die längste Seite und vergrößert nie', () => {
    expect(fitSize(4000, 3000, 1600)).toEqual({ w: 1600, h: 1200 });
    expect(fitSize(3000, 4000, 1600)).toEqual({ w: 1200, h: 1600 });
    expect(fitSize(800, 600, 1600)).toEqual({ w: 800, h: 600 });
    expect(fitSize(10000, 2, 1000)).toEqual({ w: 1000, h: 1 });
  });
});

describe('shrinkImage', () => {
  it('macht aus großen Fotos ein kleines WebP', async () => {
    const out = await shrinkImage(big(JPEG, 'image/jpeg'), 'poster');
    expect([out.type, out.size]).toEqual(['image/webp', 1000]);
    expect(calls).toEqual([[1600, 1200]]);
    expect(createImageBitmap).toHaveBeenCalledWith(expect.anything(), { imageOrientation: 'from-image' });
  });

  it('nimmt ohne WebP JPEG, bei Transparenz PNG', async () => {
    delete encoded['image/webp'];
    expect((await shrinkImage(big(PNG, 'image/png'), 'logo')).type).toBe('image/jpeg');
    alpha = 0;
    expect((await shrinkImage(big(PNG, 'image/png'), 'logo')).type).toBe('image/png');
    expect((await shrinkImage(big(JPEG, 'image/jpeg'), 'photo')).type).toBe('image/jpeg');
  });

  it('speichert das einfarbige Logo immer als PNG', async () => {
    expect((await shrinkImage(big(PNG, 'image/png'), 'logo-mono')).type).toBe('image/png');
    expect(calls).toEqual([[1200, 900]]);
  });

  it('lässt kleine und animierte Bilder unverändert', async () => {
    const small = new Blob([bytes(JPEG)], { type: 'image/jpeg' });
    const gif = big('GIF89a', 'image/gif');
    expect(await shrinkImage(small, 'poster')).toBe(small);
    expect(await shrinkImage(gif, 'poster')).toBe(gif);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it('wandelt fremde Typen auch dann um, wenn sie klein sind oder größer werden', async () => {
    const avif = new Blob([bytes([0, 0, 0, 0], 'ftypavif')], { type: 'image/avif' });
    expect((await shrinkImage(avif, 'photo')).type).toBe('image/webp');
  });

  it('bleibt beim Original, wenn das Ergebnis größer ist', async () => {
    encoded['image/webp'] = 900 * 1024;
    const file = big(JPEG, 'image/jpeg');
    expect(await shrinkImage(file, 'poster')).toBe(file);
  });

  it('bleibt beim Original, wenn etwas schiefgeht', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('kaputt'); }));
    vi.stubGlobal('Image', class { decode() { return Promise.reject(new Error('kaputt')); } });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL() {} });
    const file = big(JPEG, 'image/jpeg');
    expect(await shrinkImage(file, 'poster')).toBe(file);
  });
});
