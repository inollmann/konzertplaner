// Tests für das Bild zum Jahresrückblick. jsdom kann weder zeichnen noch Bilder
// laden, deshalb sind Canvas und Image hier Attrappen; jedes Zeichen ist halb so
// breit wie die Schrift groß.
import { drawRecapImage, fitFont, wrapText } from './recap-image.js';

const fontSize = ctx => Number(/(\d+(?:\.\d+)?)px/.exec(ctx.font)[1]);

function fakeCtx() {
  return /** @type {any} */ ({
    font: '400 20px x',
    textAlign: 'left',
    texts: [],
    images: [],
    measureText(text) { return { width: [...text].length * fontSize(this) / 2 }; },
    fillText(text, x, y) {
      const { width } = this.measureText(text);
      this.texts.push({ text, y, x: this.textAlign === 'center' ? x - width / 2 : x, width, color: this.fillStyle });
    },
    drawImage(img) { this.images.push(img.src); },
    fillRect() {}, beginPath() {}, roundRect() {}, fill() {},
  });
}

const show = (over = {}) => ({
  ev: { poster: null }, fest: false, c: { date: '2026-05-14', city: 'Köln' }, title: 'Muse',
  acts: [{ act: 'Muse', rating: 9 }], price: null, ticket: true, ...over,
});
const city = name => ({ name, count: 1 });
const makeRecap = (over = {}) => {
  const shows = over.shows || [show(), show()];
  return /** @type {any} */ ({
    year: 2026, running: false, shows, concerts: shows.length, festivals: 0, months: Array(12).fill(0),
    best: shows[0], cities: [city('Köln'), city('Berlin')],
    spent: { total: 1234.4, count: 2, missing: 0, top: shows[0] }, ...over,
  });
};

let ctx, png, broken, requested;
const texts = () => ctx.texts.map(t => t.text);

beforeEach(() => {
  ctx = fakeCtx();
  png = new Blob(['x'], { type: 'image/png' });
  broken = [];
  requested = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(done => done(png));
  vi.stubGlobal('Image', class {
    naturalWidth = 800;
    naturalHeight = 1200;
    set src(url) {
      this.url = url;
      requested.push(url);
      queueMicrotask(() => (broken.includes(url) ? this.onerror() : this.onload()));
    }
    get src() { return this.url; }
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('wrapText', () => {
  // 20px: 10 px je Zeichen
  it('wraps at word boundaries', () => {
    expect(wrapText(ctx, 'Rock am Ring', 80, 2)).toEqual(['Rock am', 'Ring']);
  });
  it('ends the last line with an ellipsis when text is left over', () => {
    expect(wrapText(ctx, 'Rock am Ring und im Park', 80, 2)).toEqual(['Rock am', 'Ring un…']);
  });
  it('cuts a single overlong word', () => {
    expect(wrapText(ctx, 'Donaudampfschiff', 80, 2)).toEqual(['Donauda…']);
  });
  it('returns nothing for empty text', () => {
    expect(wrapText(ctx, '  ', 80, 2)).toEqual([]);
  });
});

describe('fitFont', () => {
  it('keeps the size when the text fits', () => {
    expect(fitFont(ctx, 'abcd', 'x', 40, 10, 80)).toBe(40);
  });
  it('shrinks until the text fits', () => {
    expect(fitFont(ctx, 'abcd', 'x', 40, 10, 60)).toBe(30);
    expect(fontSize(ctx)).toBe(30);
  });
  it('stops at the minimum', () => {
    expect(fitFont(ctx, 'abcdefgh', 'x', 41, 32, 10)).toBe(32);
  });
});

describe('drawRecapImage', () => {
  it('returns the PNG', async () => {
    expect(await drawRecapImage(makeRecap())).toBe(png);
    expect(texts()).toEqual(expect.arrayContaining(['MEIN KONZERTJAHR', '2026', 'Bester Abend', 'Muse', '9', 'Köln · Berlin']));
  });

  it('rejects without a blob or a context', async () => {
    png = null;
    await expect(drawRecapImage(makeRecap())).rejects.toThrow();
    ctx = null;
    await expect(drawRecapImage(makeRecap())).rejects.toThrow();
  });

  it('shows the spending only when asked to', async () => {
    await drawRecapImage(makeRecap());
    expect(texts().join()).not.toMatch(/€|Tickets|1\.234/);
    await drawRecapImage(makeRecap(), { spent: true });
    expect(texts()).toEqual(expect.arrayContaining(['1.234\u00a0€', 'für Tickets']));
  });

  it('skips the spending when nothing is known about it', async () => {
    await drawRecapImage(makeRecap({ spent: null }), { spent: true });
    expect(texts()).not.toContain('für Tickets');
  });

  it('uses singular and plural labels', async () => {
    await drawRecapImage(makeRecap());
    expect(texts()).toEqual(expect.arrayContaining(['Shows', 'Städte']));
    ctx = fakeCtx();
    await drawRecapImage(makeRecap({ shows: [show()], cities: [city('Köln')] }));
    expect(texts()).toEqual(expect.arrayContaining(['Show', 'Stadt']));
  });

  it('prefers the poster of the best evening', async () => {
    const best = show({ ev: { poster: 'best' } });
    await drawRecapImage(makeRecap({ shows: [show({ ev: { poster: 'first' } }), best], best }));
    expect(ctx.images).toEqual(['/api/img/best']);
  });

  it('tries the next poster when one fails to load', async () => {
    broken = ['/api/img/a'];
    await drawRecapImage(makeRecap({ shows: ['a', 'a', 'b'].map(poster => show({ ev: { poster } })) }));
    expect(requested).toEqual(['/api/img/a', '/api/img/b']);
    expect(ctx.images).toEqual(['/api/img/b']);
  });

  it('puts the year on the accent colour when no poster loads', async () => {
    const colorOfYear = () => ctx.texts.find(t => t.text === '2026').color;
    const recap = makeRecap({ shows: [show({ ev: { poster: 'a' } })] });
    await drawRecapImage(recap);
    expect(colorOfYear()).toBe('#e8ff47');
    ctx = fakeCtx();
    broken = ['/api/img/a'];
    await drawRecapImage(recap);
    expect(ctx.images).toEqual([]);
    expect(colorOfYear()).toBe('#000');
  });

  it('leaves out the best evening and the cities when there are none', async () => {
    await drawRecapImage(makeRecap({ best: null, cities: [] }));
    expect(texts()).toEqual(['MEIN KONZERTJAHR', '2026', '2', 'Shows', 'KONZERT', 'PLANER']);
  });

  it('counts the cities that are not named', async () => {
    await drawRecapImage(makeRecap({ cities: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(city) }));
    expect(texts()).toContain('A · B · C · D · E +3');
  });

  it.each([
    ['many words', 'The Extraordinarily Long Festival Name With Very Many Words In It 2026'],
    ['one word', 'Donaudampfschifffahrtsgesellschaftskapitänsmützenfestivalwochenende'],
  ])('keeps long texts inside the margins: %s', async (_, title) => {
    const best = show({ title, c: { date: '2026-05-14', city: 'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch' } });
    await drawRecapImage(makeRecap({
      shows: Array(234).fill(best), cities: Array(123).fill(city(best.c.city)), spent: { total: 123456 },
    }), { spent: true });
    for (const t of ctx.texts) {
      expect(t.x, t.text).toBeGreaterThanOrEqual(72);
      expect(t.x + t.width, t.text).toBeLessThanOrEqual(1008.01);
      expect(t.y, t.text).toBeLessThanOrEqual(1800);
      expect(t.y, t.text).toBeGreaterThan(120);
    }
  });
});
