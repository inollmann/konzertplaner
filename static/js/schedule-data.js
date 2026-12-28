// ══════════════════════════════════════════════════════════════════════
// schedule-data.js — Regeln für den Spielplan eines Festivals, ohne DOM und Server
//
// Ein Auftritt gehört zum Festivaltag, an dem der Abend begonnen hat: alles vor
// 08:00 Uhr ist die Nacht danach. Zeiten sind hier Minuten ab Mitternacht dieses
// Tages, 00:30 also 1470.
// ══════════════════════════════════════════════════════════════════════

import { artistKey } from './utils.js';

/** @typedef {{id: string, day: string, stage: string, band: string, start: string, end: string}} Act */
/** @typedef {{from: number, to: number, open: boolean}} Span `open`: Das Ende fehlt und ist geschätzt. */

const DAY = 24 * 60;
/** Vorher zählt eine Uhrzeit noch zum Vortag. */
export const DAY_STARTS = 8 * 60;
/** Angenommene Spielzeit, wenn das Ende fehlt. */
const DEFAULT_LENGTH = 60;

/** Uhrzeit in Minuten; `null`, wenn sie fehlt oder keine ist. @param {string} time */
export function minutes(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time || '');
  if (!m) return null;
  const t = Number(m[1]) * 60 + Number(m[2]);
  if (Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return t < DAY_STARTS ? t + DAY : t;
}

/**
 * Beginn und Ende aller Auftritte. Ohne Ende gilt eine Stunde, aber höchstens bis
 * zum nächsten Auftritt auf derselben Bühne.
 * @param {Act[]} acts
 * @returns {Map<string, Span>}
 */
export function spans(acts) {
  const result = new Map();
  for (const act of acts) {
    const from = minutes(act.start);
    if (from === null) continue;
    let to = minutes(act.end);
    const open = to === null || to === from;
    if (open) {
      const next = acts.filter(a => a.day === act.day && a.stage === act.stage)
        .map(a => minutes(a.start)).filter(t => t !== null && t > from);
      to = Math.min(from + DEFAULT_LENGTH, ...next);
    } else if (to < from) to += DAY;
    result.set(act.id, { from, to, open });
  }
  return result;
}

/** Festivaltage, aufsteigend. @param {{day: string}[]} acts */
export const daysOf = acts => [...new Set(acts.map(a => a.day))].sort();

/** Bühnen in der Reihenfolge, in der sie im Plan stehen. @param {{stage: string}[]} acts */
export const stagesOf = acts => [...new Set(acts.map(a => a.stage))];

/** So viele Bühnenfarben gibt es: `--stage-1` bis `--stage-7` in style.css. */
const STAGE_COLORS = 7;

/**
 * CSS-Klasse mit der Farbe jeder Bühne. Mit allen Tagen aufrufen, damit eine Bühne an jedem
 * Tag dieselbe hat. Ohne Bühne und ab der achten bleibt es neutral: Eine doppelt
 * vergebene Farbe würde zwei Bühnen verwechseln.
 * @param {{stage: string}[]} acts ganzer Spielplan
 * @returns {(stage: string) => string}
 */
export function stageColors(acts) {
  const stages = stagesOf(acts).filter(Boolean);
  return stage => {
    const i = stages.indexOf(stage);
    return i >= 0 && i < STAGE_COLORS ? `stage-${i + 1}` : 'stage-none';
  };
}

/** Nach Tag und Beginn, bei gleichem Beginn in der Reihenfolge der Bühnen. @template {Act} T @param {T[]} acts @returns {T[]} */
export function byTime(acts) {
  const stages = stagesOf(acts);
  return [...acts].sort((a, b) => a.day.localeCompare(b.day)
    || (minutes(a.start) ?? 0) - (minutes(b.start) ?? 0)
    || stages.indexOf(a.stage) - stages.indexOf(b.stage));
}

/**
 * Welche der gewählten Auftritte sich überschneiden. Nahtlose Wechsel zählen nicht.
 * @param {Act[]} acts ganzer Spielplan
 * @param {string[]} picks IDs der gewählten Auftritte
 * @returns {{a: Act, b: Act, from: number, to: number}[]} nach Zeit
 */
export function conflicts(acts, picks) {
  const chosen = byTime(acts.filter(a => picks.includes(a.id)));
  const times = spans(acts);
  return chosen.flatMap((a, i) => chosen.slice(i + 1).flatMap(b => {
    const x = times.get(a.id), y = times.get(b.id);
    if (a.day !== b.day || !x || !y) return [];
    const from = Math.max(x.from, y.from), to = Math.min(x.to, y.to);
    return from < to ? [{ a, b, from, to }] : [];
  }));
}

/**
 * Die eigene Auswahl neben der einer anderen Person. Getrennt seid ihr, wo sich zwei
 * Auftritte überschneiden, von denen jeder nur einen gewählt hat.
 * @param {Act[]} acts ganzer Spielplan
 * @param {string[]} mine
 * @param {string[]} theirs
 * @returns {{together: Act[], splits: {mine: Act, theirs: Act, from: number, to: number}[]}} nach Zeit
 */
export function comparePicks(acts, mine, theirs) {
  const onlyMine = mine.filter(id => !theirs.includes(id)), onlyTheirs = theirs.filter(id => !mine.includes(id));
  return {
    together: byTime(acts.filter(a => mine.includes(a.id) && theirs.includes(a.id))),
    splits: conflicts(acts, [...onlyMine, ...onlyTheirs]).flatMap(({ a, b, from, to }) =>
      (onlyMine.includes(a.id) === onlyMine.includes(b.id) ? []
        : onlyMine.includes(a.id) ? [{ mine: a, theirs: b, from, to }] : [{ mine: b, theirs: a, from, to }])),
  };
}

/** Uhrzeit zu Minuten seit Mitternacht. @param {number} t */
export const clock = t => `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;

/**
 * Tag, der beim Öffnen zu sehen ist: der laufende Festivaltag, sonst der erste.
 * @param {string[]} days
 * @param {Date} now
 */
export function currentDay(days, now) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes() - DAY_STARTS);
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return days.includes(today) ? today : days[0];
}

// ── Bearbeiten und Import ─────────────────────────────────────────────

const actKey = a => `${a.day}|${artistKey(a.band).normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '')}`;

/**
 * Auftritten ohne ID die ihres Vorgängers geben, damit die eigene Auswahl und die
 * der anderen einen neuen Import übersteht. Derselbe ist er bei gleichem Tag und Namen.
 * @param {any[]} acts
 * @param {Act[]} old gespeicherter Spielplan
 */
export function keepIds(acts, old) {
  const taken = new Set(acts.map(a => a.id).filter(Boolean));
  return acts.map(act => {
    if (act.id) return act;
    const same = old.filter(o => !taken.has(o.id) && actKey(o) === actKey(act));
    const match = same.find(o => o.start === act.start) || same[0];
    if (!match) return act;
    taken.add(match.id);
    return { ...act, id: match.id };
  });
}

/**
 * Erkannte Auftritte in den Plan übernehmen.
 * @param {any[]} acts bisherige Auftritte
 * @param {any[]} found erkannte
 * @param {'replace'|'add'} mode `replace` ersetzt die Tage aus dem Bild, `add` ergänzt nur, was fehlt
 */
export function applyImport(acts, found, mode) {
  if (mode === 'replace') {
    const days = new Set(found.map(a => a.day));
    return [...acts.filter(a => !days.has(a.day)), ...found];
  }
  const known = new Set(acts.map(actKey));
  return [...acts, ...found.filter(a => !known.has(actKey(a)))];
}

/** Was an einem Auftritt fehlt oder keine Uhrzeit ist; der Server verlangt dasselbe. @param {any} act */
export function missing(act) {
  return [act.band.trim() ? '' : 'Band', act.day ? '' : 'Tag', minutes(act.start) === null ? 'Beginn' : '',
    act.end && minutes(act.end) === null ? 'Ende' : ''].filter(Boolean);
}

/** Eingetippte Uhrzeit als HH:MM, auch aus „1730“, „17.30“ oder „17“. Unverständliches bleibt stehen. @param {string} text */
export function toClock(text) {
  const m = /^(\d{1,2})(?:\s*[:.,h]?\s*(\d{2}))?$/.exec(text.trim());
  return m && Number(m[1]) < 24 && Number(m[2] || 0) < 60 ? `${m[1].padStart(2, '0')}:${m[2] || '00'}` : text.trim();
}
