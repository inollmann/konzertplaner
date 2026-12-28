// ══════════════════════════════════════════════════════════════════════
// recap-image.js — „Mein Konzertjahr“ als Bild zum Teilen (Story-Format)
//
// Gezeichnet wird von unten nach oben: Was unter der Jahreszahl steht, bekommt
// den Platz, den es braucht, der Rest gehört dem Poster. Farben und Schriften
// kommen aus dem aktuellen Theme. Ausgaben stehen nur auf Wunsch im Bild.
// ══════════════════════════════════════════════════════════════════════

import { fmtDateShort, imgUrl, pipColor } from './utils.js';

/** @typedef {import('./recap-data.js').Recap} Recap */
/** @typedef {import('./recap-data.js').RecapShow} RecapShow */
/** @typedef {{bg: string, surface: string, text: string, muted: string, accent: string, onAccent: string}} Colors */
/** @typedef {{height: number, draw: (top: number) => void}} Block Abschnitt unter der Jahreszahl */

const WIDTH = 1080, HEIGHT = 1920;
const LEFT = 72, CONTENT = WIDTH - 2 * LEFT;
/** Oben und unten liegt in Storys die Bedienung über dem Bild. */
const SAFE = 120;
const DISPLAY = "'Bebas Neue', sans-serif", BODY = "'DM Sans', sans-serif";
/** Höhe der Großbuchstaben und Ziffern je Schriftgröße, in beiden Schriften gleich. */
const CAP = 0.7;
/** Kleinster Abstand zwischen zwei Abschnitten. */
const GAP = 68;
/** Tiefer rutscht die Jahreszahl nicht, auch wenn darunter wenig steht. */
const YEAR_LOWEST = 1240;
const MAX_CITIES = 5;

/** @param {CanvasRenderingContext2D} ctx @param {number} size @param {string} family */
function setFont(ctx, size, family) {
  ctx.font = `400 ${size}px ${family}`;
}

/** Kürzt `text` mit „…“, bis er passt. @param {CanvasRenderingContext2D} ctx @param {string} text @param {number} maxWidth */
function cutText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = [...text];
  while (chars.length && ctx.measureText(chars.join('').trimEnd() + '…').width > maxWidth) chars.pop();
  return chars.join('').trimEnd() + '…';
}

/**
 * Bricht an Wortgrenzen um. Was nicht in `maxLines` passt, fehlt hinter „…“;
 * auch ein einzelnes zu langes Wort wird gekürzt. Es gilt die Schrift von `ctx`.
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} text
 * @param {number} maxWidth
 * @param {number} maxLines
 * @returns {string[]}
 */
export function wrapText(ctx, text, maxWidth, maxLines) {
  /** @type {string[]} */
  const lines = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const longer = lines.length ? `${lines[lines.length - 1]} ${word}` : word;
    if (lines.length && ctx.measureText(longer).width <= maxWidth) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  if (lines.length > maxLines) lines.push(lines.splice(maxLines - 1).join(' '));
  return lines.map(line => cutText(ctx, line, maxWidth));
}

/**
 * Größte Schrift von `size` abwärts, in der `text` in eine Zeile passt, sonst
 * `min`. Die Schrift ist danach eingestellt.
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} text
 * @param {string} family
 * @param {number} size
 * @param {number} min
 * @param {number} maxWidth
 * @returns {number}
 */
export function fitFont(ctx, text, family, size, min, maxWidth) {
  setFont(ctx, size, family);
  while (size > min && ctx.measureText(text).width > maxWidth) setFont(ctx, size = Math.max(min, size - 2), family);
  return size;
}

/** Text zeichnen; `top` ist die Oberkante der Großbuchstaben. */
function drawText(ctx, text, x, top, size, family, color) {
  setFont(ctx, size, family);
  ctx.fillStyle = color;
  ctx.fillText(text, x, top + size * CAP);
}

/** Zeichenabstand; ältere Browser kennen ihn nicht und zeichnen dann ohne. @param {number} px */
function setSpacing(ctx, px) {
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${px}px`;
}

/** @returns {Colors} */
function themeColors() {
  const css = getComputedStyle(document.documentElement);
  const read = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  return {
    bg: read('--bg', '#0d0d0d'),
    surface: read('--surface', '#161616'),
    text: read('--text', '#f0f0f0'),
    muted: read('--muted', '#777'),
    accent: read('--accent', '#e8ff47'),
    onAccent: read('--btn-text', '#000'),
  };
}

/** Zeichen über Latin hinaus liegen in eigenen Dateien, deshalb mit Text laden. @param {string} text */
async function loadFonts(text) {
  try {
    await Promise.allSettled([DISPLAY, BODY].map(family => document.fonts.load(`400 40px ${family}`, text)));
  } catch { /* dann eben mit der Ersatzschrift */ }
}

/** @param {string} id @returns {Promise<HTMLImageElement|null>} */
function loadImage(id) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth && img.naturalHeight ? img : null);
    img.onerror = () => resolve(null);
    img.src = imgUrl(id);
  });
}

/** Poster des besten Abends, sonst das erste, das sich laden lässt. @param {Recap} recap */
async function loadPoster(recap) {
  const ids = new Set([recap.best, ...recap.shows].map(show => show?.ev.poster).filter(Boolean));
  for (const id of ids) {
    const img = await loadImage(id);
    if (img) return img;
  }
  return null;
}

/** Füllt die Breite bis `height`; der Ausschnitt sitzt weit oben, da steht meist der Name. */
function drawPoster(ctx, img, height, colors) {
  ctx.fillStyle = colors.surface; // hinter durchsichtigen Bildern
  ctx.fillRect(0, 0, WIDTH, height);
  const scale = Math.max(WIDTH / img.naturalWidth, height / img.naturalHeight);
  const w = WIDTH / scale, h = height / scale;
  ctx.drawImage(img, (img.naturalWidth - w) / 2, (img.naturalHeight - h) * 0.1, w, h, 0, 0, WIDTH, height);
}

/**
 * Blendet das Poster in den Hintergrund über. Ab `textTop` ist es so weit
 * abgedeckt, dass Text auf jedem Poster lesbar ist. Zeilenweise statt mit einem
 * Farbverlauf, weil der die Theme-Farbe in Kanäle zerlegt bräuchte.
 */
function drawFade(ctx, textTop, bottom, colors) {
  const start = textTop - 300, covered = 0.82;
  ctx.fillStyle = colors.bg;
  for (let y = start; y < bottom; y++) {
    const t = Math.min(1, (y - start) / (textTop - start));
    ctx.globalAlpha = y < textTop ? covered * t * t * (3 - 2 * t)
      : covered + (1 - covered) * (y - textTop) / (bottom - textTop);
    ctx.fillRect(0, y, WIDTH, 1);
  }
  ctx.globalAlpha = 1;
}

/** Jahreszahl über die ganze Breite: Größe und Versatz bis zum sichtbaren Rand der Ziffern. */
function measureYear(ctx, year) {
  setFont(ctx, 500, DISPLAY);
  const m = ctx.measureText(year);
  const left = m.actualBoundingBoxLeft ?? 0, ink = left + (m.actualBoundingBoxRight ?? m.width);
  const size = Math.min(640, 500 * CONTENT / ink);
  return { size, x: LEFT + left * size / 500 };
}

/** @param {Recap} recap @param {boolean} spent @returns {{value: string, label: string}[]} */
function recapFigures(recap, spent) {
  const shows = recap.shows.length, cities = recap.cities.length;
  const figures = [{ value: String(shows), label: shows === 1 ? 'Show' : 'Shows' }];
  if (cities) figures.push({ value: String(cities), label: cities === 1 ? 'Stadt' : 'Städte' });
  if (spent && recap.spent) {
    figures.push({ value: `${Math.round(recap.spent.total).toLocaleString('de-DE')}\u00a0€`, label: 'für Tickets' });
  }
  return figures;
}

/** @param {{value: string, label: string}[]} figures @param {Colors} colors @returns {Block} */
function figuresBlock(ctx, figures, colors) {
  const labelSize = 38, space = 84;
  setFont(ctx, labelSize, BODY);
  const labels = figures.map(f => ctx.measureText(f.label).width);
  const widths = () => figures.map((f, i) => Math.max(labels[i], ctx.measureText(f.value).width));
  const total = () => widths().reduce((sum, w) => sum + w, space * (figures.length - 1));
  let size = 160;
  setFont(ctx, size, DISPLAY);
  while (size > 60 && total() > CONTENT) setFont(ctx, size -= 4, DISPLAY);
  const columns = widths(), labelTop = size * CAP + 26;
  return {
    height: labelTop + labelSize * CAP,
    draw(top) {
      let x = LEFT;
      figures.forEach((f, i) => {
        drawText(ctx, f.value, x, top, size, DISPLAY, colors.text);
        drawText(ctx, f.label, x, top + labelTop, labelSize, BODY, colors.muted);
        x += columns[i] + space;
      });
    },
  };
}

/** @param {RecapShow} best @param {Colors} colors @returns {Block} */
function bestBlock(ctx, best, colors) {
  const tile = 176, small = 38, titleTop = small * CAP + 36;
  const width = CONTENT - tile - 48;
  const title = best.title.trim().replace(/\s+/g, ' ');
  let size = 128, lines;
  do {
    setFont(ctx, size -= 8, DISPLAY);
    lines = wrapText(ctx, title, width, 2);
  } while (size > 64 && lines.join(' ') !== title);
  const pitch = size * 1.02; // Platz für Umlautpunkte
  const metaTop = titleTop + pitch * (lines.length - 1) + size * CAP + 32;
  setFont(ctx, small, BODY);
  const place = [fmtDateShort(best.c.date), (best.c.city || '').trim()].filter(Boolean).join(' · ');
  const meta = cutText(ctx, place, width);
  const rating = best.acts[0]?.rating;
  return {
    height: Math.max(tile, metaTop + small * CAP),
    draw(top) {
      drawText(ctx, 'Bester Abend', LEFT, top, small, BODY, colors.muted);
      lines.forEach((line, i) => drawText(ctx, line, LEFT, top + titleTop + i * pitch, size, DISPLAY, colors.text));
      drawText(ctx, meta, LEFT, top + metaTop, small, BODY, colors.text);
      if (rating == null) return;
      const x = LEFT + CONTENT - tile;
      ctx.fillStyle = pipColor(rating, rating);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, top, tile, tile, 28);
      else ctx.rect(x, top, tile, tile);
      ctx.fill();
      ctx.textAlign = 'center';
      drawText(ctx, String(rating), x + tile / 2, top + (tile - 124 * CAP) / 2, 124, DISPLAY, '#fff');
      ctx.textAlign = 'left';
    },
  };
}

/** So viele Städte, wie lesbar in eine Zeile passen, dahinter die Zahl der übrigen. @returns {Block} */
function citiesBlock(ctx, cities, colors) {
  const names = cities.map(c => c.name);
  let shown = Math.min(MAX_CITIES, names.length), line, size;
  do {
    const rest = names.length - shown;
    line = names.slice(0, shown).join(' · ') + (rest ? ` +${rest}` : '');
    size = fitFont(ctx, line, DISPLAY, 60, 46, CONTENT);
  } while (ctx.measureText(line).width > CONTENT && --shown);
  line = cutText(ctx, line, CONTENT);
  return {
    height: size * CAP,
    draw: top => drawText(ctx, line, LEFT, top, size, DISPLAY, colors.text),
  };
}

/** Wie das Logo in der App. @param {number} top */
function drawFooter(ctx, top, size, colors) {
  setSpacing(ctx, 3);
  drawText(ctx, 'KONZERT', LEFT, top, size, DISPLAY, colors.accent);
  const x = LEFT + ctx.measureText('KONZERT').width;
  drawText(ctx, 'PLANER', x, top, size, DISPLAY, colors.text);
  setSpacing(ctx, 0);
}

/** @param {CanvasRenderingContext2D} ctx @param {Recap} recap @param {boolean} spent @param {HTMLImageElement|null} poster */
function draw(ctx, recap, spent, poster) {
  const colors = themeColors();
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  const blocks = [figuresBlock(ctx, recapFigures(recap, spent), colors)];
  if (recap.best) blocks.push(bestBlock(ctx, recap.best, colors));
  if (recap.cities.length) blocks.push(citiesBlock(ctx, recap.cities, colors));

  const footerSize = 48, footerTop = HEIGHT - SAFE - footerSize * CAP;
  const heights = blocks.reduce((sum, b) => sum + b.height, 0);
  // Ohne Poster endet unter der Jahreszahl eine Farbfläche, die etwas Rand braucht.
  const pad = poster ? 0 : 64;
  const yearBase = Math.min(YEAR_LOWEST, footerTop - heights - GAP * (blocks.length + 1) - pad);
  const gap = (footerTop - yearBase - pad - heights) / (blocks.length + 1);

  const year = measureYear(ctx, String(recap.year));
  const yearTop = yearBase - year.size * CAP;
  const labelSize = 64, labelTop = yearTop - 36 - labelSize * CAP;
  if (poster) {
    const bottom = Math.round(yearBase - year.size * CAP * 0.2);
    drawPoster(ctx, poster, bottom, colors);
    drawFade(ctx, Math.round(labelTop - 24), bottom, colors);
  } else {
    ctx.fillStyle = colors.accent;
    ctx.fillRect(0, 0, WIDTH, yearBase + pad);
  }
  setSpacing(ctx, 8);
  drawText(ctx, 'MEIN KONZERTJAHR', LEFT, labelTop, labelSize, DISPLAY, poster ? colors.text : colors.onAccent);
  setSpacing(ctx, 0);
  drawText(ctx, String(recap.year), year.x, yearTop, year.size, DISPLAY, poster ? colors.accent : colors.onAccent);

  let top = yearBase + pad + gap;
  for (const block of blocks) {
    block.draw(top);
    top += block.height + gap;
  }
  drawFooter(ctx, footerTop, footerSize, colors);
}

/**
 * Zeichnet den Jahresrückblick als PNG, 1080 × 1920.
 * @param {Recap} recap
 * @param {{spent?: boolean}} [options] `spent`: Ausgaben für Tickets zeigen
 * @returns {Promise<Blob>}
 */
export async function drawRecapImage(recap, { spent = false } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas nicht verfügbar');
    const names = [recap.best?.title, recap.best?.c.city, ...recap.cities.map(c => c.name)].filter(Boolean).join(' ');
    const [poster] = await Promise.all([loadPoster(recap), loadFonts(`${names} KONZERTJAHR 0123456789 €·…+`)]);
    draw(ctx, recap, spent, poster);
    return await new Promise((resolve, reject) => {
      canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Bild konnte nicht erstellt werden'))), 'image/png');
    });
  } finally {
    canvas.width = canvas.height = 0; // Speicher sofort freigeben (iOS)
  }
}
