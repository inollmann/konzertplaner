// ══════════════════════════════════════════════════════════════════════
// schedule-parse.js — aus gelesenem Text wird ein Festival-Spielplan
//
// Reine Regeln ohne DOM. Eingabe sind Textzeilen mit Position im Bild
// (schedule-ocr.js). Fest steht nur: Zu einem Auftritt gehört eine Uhrzeit,
// der Name steht darüber, darunter oder daneben, die Bühne über der Spalte.
// Was unsicher ist, bekommt einen Hinweis in `warn`, geprüft wird von Hand.
// ══════════════════════════════════════════════════════════════════════

/** @typedef {{text: string, conf: number, x0: number, y0: number, x1: number, y1: number}} Line */
/** @typedef {{day: string, stage: string, band: string, start: string, end: string, warn: string[]}} Act `day` ist ein ISO-Datum; leer heißt überall: nicht erkannt */

const MONTHS = [
  'januar january jan jän jänner', 'februar february feb', 'märz marz march mär mar mrz', 'april apr', 'mai may', 'juni june jun',
  'juli july jul', 'august aug', 'september sept sep', 'oktober october okt oct', 'november nov', 'dezember december dez dec',
].map(names => names.split(' '));
/** Wie bei `Date.getDay()`: Sonntag zuerst. */
const WEEKDAYS = [
  'sonntag sunday so sun', 'montag monday mo mon', 'dienstag tuesday di tue', 'mittwoch wednesday mi wed',
  'donnerstag thursday do thu', 'freitag friday fr fri', 'samstag sonnabend saturday sa sat',
].map(names => names.split(' '));

/** Unter dieser Sicherheit der Texterkennung wird gewarnt. */
const UNSURE = 0.85;
/** Darunter ist es meist nur Muster im Hintergrund. */
const NOISE = 0.5;
/** Vor dieser Stunde zählt ein Auftritt noch zum Festivaltag davor. */
const NIGHT_ENDS = 8;

const centerX = b => (b.x0 + b.x1) / 2;
const centerY = b => (b.y0 + b.y1) / 2;
const height = b => b.y1 - b.y0;
const median = list => [...list].sort((a, b) => a - b)[list.length >> 1];
const pad = n => String(n).padStart(2, '0');
const indexOfWord = (lists, word) => lists.findIndex(words => words.includes(word.toLowerCase()));

/** Minuten seit Mitternacht des Festivaltags. @param {string} time */
function minutes(time) {
  const [h, m] = time.split(':').map(Number);
  return (h < NIGHT_ENDS ? h + 24 : h) * 60 + m;
}

// ── Uhrzeiten ─────────────────────────────────────────────────────────

// O statt 0 und I oder l statt 1 sind typische Lesefehler, Trenner fehlen oft.
const TIME = '([\\dOoIl|]{1,2})\\s?[:.]?\\s?([\\dOoIl|]{2})';
const RANGE = new RegExp(`(?:^|[^\\p{L}\\d])${TIME}(?:\\s?uhr)?\\s*(?:[-–—~]+|bis|to)?\\s*(?:${TIME}|(ende|end|late|open end))(?:\\s?uhr)?(?![\\p{L}\\d])`, 'iu');
const SINGLE = /^(\d{1,2})[:.](\d{2})(?:\s?uhr)?(?![\d.])/i;

/** „HH:MM“ oder leer, wenn es keine Uhrzeit ist. @param {string} h @param {string} m */
function clock(h, m) {
  const digits = s => Number(s.replace(/o/gi, '0').replace(/[il|]/gi, '1'));
  const [hour, minute] = [digits(h), digits(m)];
  return hour <= 24 && minute < 60 ? `${pad(hour % 24)}:${pad(minute)}` : '';
}

/**
 * Uhrzeit in einer Zeile, `rest` ist der übrige Text (der Name in Listen).
 * Sieht die Zeile nach einer Uhrzeit aus, ohne lesbar zu sein, sind beide leer.
 * @param {string} text
 * @returns {{start: string, end: string, rest: string}|null}
 */
export function parseTimes(text) {
  const m = text.match(RANGE);
  if (m && (m[0].match(/\d/g) || []).length >= 3) {
    const rest = (text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length)).replace(/^[\s|·:,–—-]+|[\s|·:,–—-]+$/g, '');
    if (/^\d{1,2}$/.test(rest)) return { start: '', end: '', rest: '' }; // übrige Ziffern: verlesen, kein Name
    return { start: clock(m[1], m[2]), end: m[5] ? '' : clock(m[3], m[4]), rest };
  }
  const digits = (text.match(/\d/g) || []).length;
  if (digits >= 6 && /^[\d\s:.,–—~-]+$/.test(text) && !parseDate(text)) return { start: '', end: '', rest: '' };
  const single = text.match(SINGLE);
  if (!single) return null;
  const rest = text.slice(single[0].length).replace(/^[\s|·:–—-]+/, '');
  return clock(single[1], single[2]) ? { start: clock(single[1], single[2]), end: '', rest } : null;
}

// ── Tage ──────────────────────────────────────────────────────────────

/**
 * Datum in einer Überschrift, ohne Jahr mit `year: 0`.
 * @param {string} text
 * @returns {{year: number, month: number, day: number}|null}
 */
function parseDate(text) {
  const found = (year, month, day) => (month >= 1 && month <= 12 && day >= 1 && day <= 31 ? { year: Number(year) || 0, month, day: Number(day) } : null);
  const numeric = text.match(/(?<!\d)(\d{1,2})\.\s?(\d{1,2})\.\s?(20\d\d)?/);
  if (numeric) return found(numeric[3], Number(numeric[2]), numeric[1]);
  const year = text.match(/20\d\d(?!\d)/)?.[0];
  for (const m of text.matchAll(/(?<!\p{L})\p{L}{3,}/gu)) {
    const month = indexOfWord(MONTHS, m[0]) + 1;
    if (!month) continue;
    const before = text.slice(0, m.index).match(/(?<!\d)(\d{1,2})(?:\.|st|nd|rd|th)?\s*$/i);
    const after = text.slice(m.index + m[0].length).match(/^\.?\s*(\d{1,2})(?!\d)/);
    if (before || after) return found(year, month, (before || after)[1]);
  }
  return null;
}

/** ISO-Datum um Tage verschieben. */
function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Überschrift eines Tages als ISO-Datum, leer wenn sie nicht zum Zeitraum passt.
 * `null`, wenn die Zeile gar keine ist.
 * @param {string} text
 * @param {string} start @param {string} end Zeitraum des Festivals
 * @returns {string|null}
 */
export function parseDay(text, start, end) {
  const date = parseDate(text);
  if (date) {
    const iso = year => `${year}-${pad(date.month)}-${pad(date.day)}`;
    if (date.year) return iso(date.year);
    if (!start) return '';
    // Ohne Jahr: das des Festivals, über Silvester das nächste.
    return iso(start.slice(0, 4)) < addDays(start, -7) && end > start ? iso(end.slice(0, 4)) : iso(start.slice(0, 4));
  }
  const nth = text.match(/^\s*(?:tag|day)\s*(\d)\W*$/i);
  if (nth) return start ? addDays(start, Number(nth[1]) - 1) : '';
  const weekday = indexOfWord(WEEKDAYS, text.replace(/[^\p{L}]/gu, ''));
  if (weekday < 0) return null;
  if (!start) return '';
  const day = addDays(start, (weekday - new Date(`${start}T00:00:00Z`).getUTCDay() + 7) % 7);
  return day <= (end || start) ? day : '';
}

// ── Namen ─────────────────────────────────────────────────────────────

const nameKey = s => s.normalize('NFD').replace(/[^\p{L}\d]/gu, '').toLowerCase();

/** Zahl der Tippfehler zwischen zwei Texten (Levenshtein). */
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

/**
 * Bekannte Schreibweise eines gelesenen Namens; Leerzeichen und Satzzeichen
 * zählen nicht, kurze Namen müssen sonst genau stimmen.
 * @param {string} band
 * @param {string[]} names
 */
export function knownName(band, names) {
  const key = nameKey(band);
  let best = '', errors = Math.floor(key.length / 5) + 1;
  for (const name of key ? names : []) {
    const other = nameKey(name);
    if (Math.abs(other.length - key.length) >= errors) continue;
    const d = distance(key, other);
    if (d < errors) { errors = d; best = name; }
  }
  return best || band;
}

/** Dieselbe Bühne wird an jedem Tag gleich geschrieben: die häufigste Lesart gilt. */
function unifyStages(acts) {
  const count = new Map();
  for (const a of acts) count.set(a.stage, (count.get(a.stage) || 0) + 1);
  const spellings = [...count.keys()].filter(Boolean).sort((a, b) => count.get(b) - count.get(a) || b.length - a.length);
  for (const a of acts) {
    const key = nameKey(a.stage);
    // Ziffern unterscheiden Bühnen („Stage 1“, „Stage 2“), dort zählt nur Gleiches.
    a.stage = spellings.find(s => nameKey(s) === key || (key.length > 5 && !/\d/.test(key + s) && distance(nameKey(s), key) < 2)) || a.stage;
  }
}

// ── Aufbau des Plans ──────────────────────────────────────────────────

/** Zeilen, die zusammen eine Überschrift oder einen Namen bilden, von oben nach unten. */
const joined = lines => [...lines].sort((a, b) => a.y0 - b.y0).map(l => l.text).join(' ');

/**
 * Wo steht der Name? Auf einem Plan ist es immer dieselbe Stelle, also gewinnt
 * die Richtung mit den meisten Treffern, bei Gleichstand die nähere.
 * @param {any[]} times @param {any[]} texts @param {number} h Höhe einer Uhrzeit @param {number} w Breite
 */
function nameFinder(times, texts, h, w) {
  const inColumn = (l, t) => Math.abs(centerX(l) - centerX(t)) < w / 2 || (l.x0 < centerX(t) && l.x1 > centerX(t));
  const gaps = {
    above: (l, t) => (inColumn(l, t) && centerY(l) < t.y0 ? t.y0 - l.y1 : NaN),
    below: (l, t) => (inColumn(l, t) && centerY(l) > t.y1 ? l.y0 - t.y1 : NaN),
    right: (l, t) => (Math.abs(centerY(l) - centerY(t)) < h * 0.6 && l.x0 > centerX(t) ? (l.x0 - t.x1) / 2 : NaN),
    left: (l, t) => (Math.abs(centerY(l) - centerY(t)) < h * 0.6 && l.x1 < centerX(t) ? (t.x0 - l.x1) / 2 : NaN),
  };
  const nearest = side => t => {
    let best = null, gap = h * 1.2;
    for (const l of texts) {
      const g = gaps[side](l, t);
      if (g < gap) { gap = g; best = l; }
    }
    return best && { line: best, gap };
  };
  const open = times.filter(t => !t.rest);
  const score = side => {
    const hits = open.map(nearest(side)).filter(Boolean);
    return { side, hits: hits.length, gap: hits.reduce((sum, hit) => sum + Math.abs(hit.gap), 0) };
  };
  const [{ side }] = Object.keys(gaps).map(score).sort((a, b) => b.hits - a.hits || a.gap - b.gap);
  /** Alle Zeilen des Namens zu einer Uhrzeit. */
  return t => {
    const first = nearest(side)(t)?.line;
    if (!first) return [];
    const lines = [first];
    for (let last = first; side === 'above' || side === 'below';) {
      const dir = side === 'above' ? -1 : 1;
      const next = texts.find(l => !lines.includes(l) && inColumn(l, t) && Math.abs(height(l) - height(first)) < height(first) * 0.3
        && (centerY(l) - centerY(last)) * dir > 0 && (dir < 0 ? last.y0 - l.y1 : l.y0 - last.y1) < height(first) * 0.35);
      if (!next) break;
      lines.push(next);
      last = next;
    }
    return lines;
  };
}

/** Auftritte nach Spalten. Uhrzeiten einer Spalte liegen genau untereinander. */
function toColumns(entries, w) {
  const columns = [];
  for (const e of [...entries].sort((a, b) => centerX(a.box) - centerX(b.box))) {
    const last = columns.at(-1);
    if (last && centerX(e.box) - last.x < w * 0.6) {
      last.entries.push(e);
      last.x = median(last.entries.map(o => centerX(o.box)));
    } else columns.push({ x: centerX(e.box), entries: [e], stage: '', top: 0 });
  }
  for (const c of columns) c.entries.sort((a, b) => a.box.y0 - b.box.y0);
  return columns;
}

/**
 * Bühnen über den Spalten. Sie stehen alle auf einer Höhe; so wird ein Name,
 * dessen Uhrzeit fehlt, nicht für eine Bühne gehalten.
 */
function findStages(columns, texts, from, w) {
  const headings = columns.map(c => {
    const above = texts.filter(l => l.y0 >= from && centerY(l) < c.entries[0].box.y0 && Math.abs(centerX(l) - c.x) < w / 2).sort((a, b) => b.y1 - a.y1);
    const groups = [];
    for (const l of above) {
      const group = groups.at(-1);
      if (group && group.at(-1).y0 - l.y1 < height(l) * 0.8) group.push(l);
      else groups.push([l]);
    }
    return groups;
  });
  const rows = headings.flat().map(g => g[0]);
  const near = (a, b) => Math.abs(centerY(a) - centerY(b)) < height(a) + 0.04 * Math.abs(centerX(a) - centerX(b)); // Fotos sind oft schief
  const support = row => headings.filter(groups => groups.some(g => near(g[0], row))).length;
  const row = rows.sort((a, b) => support(b) - support(a) || centerY(b) - centerY(a))[0];
  columns.forEach((c, i) => {
    const group = headings[i].find(g => row && near(g[0], row)) || (support(row || {}) > 1 ? null : headings[i][0]);
    if (!group) return;
    c.stage = joined(group);
    c.top = group[0].y1;
    c.heading = group;
  });
}

// ── Prüfen ────────────────────────────────────────────────────────────

/**
 * Auf vielen Plänen entspricht die Höhe im Bild der Uhrzeit. Ist das so, fällt
 * eine falsch gelesene Zeit dort auf.
 * @param {any[]} entries Auftritte eines Tages
 */
function checkPositions(entries) {
  const timed = entries.filter(e => e.start && e.end && minutes(e.end) > minutes(e.start));
  if (timed.length < 8) return;
  const fits = [e => minutes(e.start), e => (minutes(e.start) + minutes(e.end)) / 2].map(time => {
    const points = timed.map(e => [centerY(e.box), time(e)]);
    const slopes = [];
    for (const [y1, t1] of points) for (const [y2, t2] of points) if (y2 - y1 > 60) slopes.push((t2 - t1) / (y2 - y1));
    if (!slopes.length) return null;
    const slope = median(slopes), offset = median(points.map(([y, t]) => t - slope * y));
    const off = points.map(([y, t]) => Math.abs(t - slope * y - offset));
    return { off, typical: median(off) };
  }).filter(Boolean).sort((a, b) => a.typical - b.typical);
  if (!fits.length || fits[0].typical > 5) return; // kein maßstäblicher Plan
  timed.forEach((e, i) => { if (fits[0].off[i] > Math.max(9, fits[0].typical * 5)) e.warn.push('Zeit passt nicht zur Stelle im Bild'); });
}

/** Unplausible Zeiten einer Spalte markieren. */
function checkColumn(entries) {
  let prev = null;
  for (const e of entries) {
    if (!e.band) e.warn.push('Name fehlt');
    if (!e.start) { e.warn.push('Beginn fehlt'); continue; }
    if (!e.end) e.warn.push('Ende fehlt');
    const start = minutes(e.start), end = e.end ? minutes(e.end) : start;
    if (e.end && (end - start < 10 || end - start > 180)) e.warn.push('Ungewöhnliche Dauer');
    if (start % 5 || end % 5) e.warn.push('Ungewöhnliche Uhrzeit');
    if (prev && start < prev.until) {
      for (const [one, other] of [[e, prev.entry], [prev.entry, e]]) one.warn.push(`Überschneidet sich mit ${other.band || 'dem Auftritt daneben'}`);
    }
    if (!prev || end > prev.until) prev = { entry: e, until: end };
  }
}

/**
 * Textzeilen eines Plakats zu Auftritten zusammensetzen, nach Tag, Bühne und
 * Reihenfolge im Bild.
 * @param {Line[]} lines
 * @param {{start?: string, end?: string|null, names?: string[]}} [festival] Zeitraum (ISO) und bekannte Bandnamen
 * @returns {Act[]}
 */
export function parseSchedule(lines, { start = '', end = '', names = [] } = {}) {
  const until = end || start;
  let times = [];
  const days = [], texts = [];
  for (const line of lines) {
    const time = parseTimes(line.text);
    const day = time ? null : parseDay(line.text, start, until);
    if (time) times.push({ ...line, ...time });
    else if (line.conf < NOISE) continue;
    else if (day !== null) days.push({ ...line, day });
    else if (/\p{L}|\d{3}/u.test(line.text)) texts.push(line);
  }
  // Einzelne Uhrzeiten sind neben Zeiträumen nur die Skala am Rand.
  if (times.some(t => t.end)) times = times.filter(t => t.end || t.rest || !SINGLE.test(t.text));
  if (!times.length) return [];

  const h = median(times.map(height)), w = median(times.map(t => t.x1 - t.x0));
  const findName = nameFinder(times, texts, h, w);
  const used = new Set();
  const entries = times.map(t => {
    const lines = t.rest ? [] : findName(t).filter(l => !used.has(l));
    lines.forEach(l => used.add(l));
    return {
      band: t.rest || joined(lines), start: t.start, end: t.end, nameHeight: lines[0] ? height(lines[0]) : 0,
      warn: Math.min(t.conf, ...lines.map(l => l.conf)) < UNSURE ? ['Schlecht lesbar'] : [],
      box: { x0: t.x0, x1: t.x1, y0: Math.min(t.y0, ...lines.map(l => l.y0)), y1: Math.max(t.y1, ...lines.map(l => l.y1)) },
    };
  });

  // Der Tag steht über den Auftritten. Liegt zwischen zwei Tagen kein Auftritt,
  // stehen sie nebeneinander, und es gilt der nächste.
  const sections = new Map();
  for (const e of entries) {
    const above = days.filter(d => centerY(d) < e.box.y0);
    const lowest = Math.max(...above.map(centerY));
    const row = above.length ? above.filter(d => !entries.some(o => o.box.y0 > centerY(d) && o.box.y0 < lowest)) : days;
    const heading = [...row].sort((a, b) => Math.abs(centerX(a) - centerX(e.box)) - Math.abs(centerX(b) - centerX(e.box)))[0] || null;
    sections.set(heading, [...(sections.get(heading) || []), e]);
  }

  const free = () => texts.filter(l => !used.has(l));
  const result = [];
  let before = [];
  for (const [heading, inSection] of [...sections].sort(([a], [b]) => (a && b ? centerY(a) - centerY(b) || a.x0 - b.x0 : 0))) {
    const columns = toColumns(inSection, w);
    const from = heading && centerY(heading) < Math.min(...inSection.map(e => e.box.y0)) ? heading.y0 : -Infinity;
    findStages(columns, free(), from, w);
    for (const c of columns) {
      c.heading?.forEach(l => used.add(l));
      // Tage untereinander nennen die Bühnen oft nur einmal.
      c.stage ||= before.find(o => Math.abs(o.x - c.x) < w / 2)?.stage || '';
    }
    const nameHeight = median(inSection.map(e => e.nameHeight).filter(Boolean)) || h;
    for (const c of columns) {
      const last = c.entries.at(-1).box.y1 + 4 * nameHeight;
      for (const l of free()) {
        // Ein Name ohne Uhrzeit darf nicht unbemerkt fehlen.
        if (l.conf < 0.6 || !/\p{L}{2}/u.test(l.text) || Math.abs(centerX(l) - c.x) > w / 2 || Math.abs(height(l) - nameHeight) > nameHeight * 0.35) continue;
        if (centerY(l) < (c.heading ? c.top : c.entries[0].box.y0) || l.y1 > last) continue;
        used.add(l);
        c.entries.push({ band: l.text, start: '', end: '', nameHeight, warn: [], box: l });
      }
      c.entries.sort((a, b) => a.box.y0 - b.box.y0);
      checkColumn(c.entries);
    }
    checkPositions(inSection);
    const day = heading ? heading.day : start && start === until ? start : '';
    for (const c of columns) for (const e of c.entries) {
      result.push({
        day, stage: c.stage, band: knownName(e.band, names), start: e.start, end: e.end,
        warn: [...new Set([...(day ? [] : ['Tag fehlt']), ...e.warn])],
      });
    }
    before = columns;
  }
  unifyStages(result);
  return result.sort((a, b) => a.day.localeCompare(b.day));
}
