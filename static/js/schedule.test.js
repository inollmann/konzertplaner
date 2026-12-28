import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { state, getEvent } from './state.js';
import * as schedule from './schedule.js';
import * as editor from './schedule-editor.js';
import * as ui from './ui.js';
import { readScheduleImage } from './schedule-ocr.js';
import { parseSchedule } from './schedule-parse.js';

vi.mock('./schedule-ocr.js', () => ({ readScheduleImage: vi.fn() }));
vi.mock('./schedule-parse.js', () => ({ parseSchedule: vi.fn() }));

const page = new DOMParser().parseFromString(readFileSync('static/index.html', 'utf8'), 'text/html');
const $ = id => document.getElementById(id);
const flush = () => new Promise(r => setTimeout(r));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const evil = '"><img src=x onerror=1>';
const D1 = '2099-06-05', D2 = '2099-06-06';
const act = (id, day, stage, band, start, end) => ({ id, day, stage, band, start, end });
const fest = (extra = {}) => ({
  id: 'f', event_type: 'festival', name: 'Fest', date: D1, end_date: D2, rev: 'r1', bands_to_watch: ['Finch'], schedule_picks: [],
  schedule: [act('a', D1, 'Utopia', 'Finch', '17:00', '18:00'), act('b', D1, 'Orbit', evil, '17:30', '18:30'), act('c', D2, 'Utopia', 'Late', '00:30', '')],
  ...extra,
});

let calls, answer;
beforeEach(() => {
  calls = [];
  answer = (method, url, body) => (method === 'GET' ? json(state.allEvents) : json({ ...getEvent('f'), schedule_picks: body.picks ?? getEvent('f').schedule_picks, schedule: body.schedule ?? getEvent('f').schedule }));
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = init?.method || 'GET', body = init?.body && JSON.parse(init.body);
    calls.push([method, url, body]);
    return answer(method, url, body);
  }));
  URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
  Object.assign(globalThis.jsdom.window, ui, schedule, editor); // für die Inline-Handler
  localStorage.clear();
  state.artists = [{ id: '1', name: 'Finch', city: '', followed: true }];
  state.allEvents = [fest()];
  document.body.innerHTML = page.getElementById('schedule-modal').outerHTML + page.getElementById('schedule-editor-modal').outerHTML;
});
afterEach(() => { schedule.closeSchedule(); vi.unstubAllGlobals(); });

const actBtn = id => document.querySelector(`[data-act="${id}"]`);
const pressed = id => actBtn(id).getAttribute('aria-pressed') === 'true';
const field = (name, i = 0) => document.querySelectorAll(`#schedule-groups [data-field="${name}"]`)[i];
const change = (el, value) => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
const puts = () => calls.filter(c => c[0] === 'PUT');

describe('detail panel', () => {
  it('offers to create a schedule, but not for past festivals', () => {
    expect(schedule.scheduleHtml(fest({ schedule: [] }))).toContain('Spielplan anlegen');
    expect(schedule.scheduleHtml(fest({ schedule: [], date: '2020-01-01', end_date: null }))).toBe('');
  });
  it('lists the own picks and names overlaps, escaped', () => {
    const html = schedule.scheduleHtml(fest({ schedule_picks: ['b', 'a', 'gone'] }));
    expect(html).not.toContain('<img');
    expect(html).toContain('überschneiden sich von 17:30 bis 18:00 Uhr');
    expect(html.indexOf('Finch')).toBeLessThan(html.indexOf('onerror'));
    expect(html).not.toContain('Late');
  });
});

describe('schedule window', () => {
  it('shows one day at a time with stages, favourites and labels', () => {
    schedule.openSchedule('f');
    expect([...document.querySelectorAll('#schedule-body h3')].map(h => h.textContent)).toEqual(['Utopia', 'Orbit']);
    expect(actBtn('a').getAttribute('aria-label')).toBe('Finch, 17:00 bis 18:00 Uhr, Utopia, in deinen Favoriten');
    expect(document.querySelector('#schedule-body img')).toBe(null);
    expect([actBtn('a').classList.contains('stage-1'), actBtn('b').classList.contains('stage-2')]).toEqual([true, true]);
    document.querySelector(`[data-day="${D2}"]`).click();
    expect(actBtn('a')).toBe(null);
    expect(actBtn('c').classList.contains('stage-1')).toBe(true);
    expect(actBtn('c').getAttribute('aria-label')).toContain('ab 00:30 Uhr');
  });

  it('sends quick taps one after the other without losing any', async () => {
    let release;
    const real = answer;
    answer = async (...args) => { if (puts().length === 1) await new Promise(r => { release = r; }); return real(...args); };
    schedule.openSchedule('f');
    actBtn('a').focus();
    actBtn('a').click(); await flush(); actBtn('b').click();
    expect([pressed('a'), pressed('b')]).toEqual([true, true]);
    expect(document.activeElement).toBe(actBtn('a'));
    expect(actBtn('a').getAttribute('aria-label')).toContain('Überschneidung mit');
    expect($('schedule-conflicts').textContent).toContain('überschneiden sich');
    await flush(); release(); await flush(); await flush();
    expect(puts().map(c => c[2].picks)).toEqual([['a'], ['a', 'b']]);
    expect(getEvent('f').schedule_picks).toEqual(['a', 'b']);
  });

  it('takes a failed pick back', async () => {
    answer = method => (method === 'GET' ? json(state.allEvents) : json({ error: 'Nein' }, 500));
    schedule.openSchedule('f');
    actBtn('a').click();
    expect(pressed('a')).toBe(true);
    await flush(); await flush();
    expect(pressed('a')).toBe(false);
    expect($('alert-dialog-msg').textContent).toBe('Nein');
  });
});

describe('friends', () => {
  const bo = { id: 'u2', name: `Bo${evil}`, avatar: null, picks: ['b', 'c'], missing: [act(undefined, D1, 'X', evil, '21:00', '')] };
  let friends;
  beforeEach(() => {
    friends = () => json([bo]);
    const real = answer;
    answer = (method, url, body) => {
      if (url.endsWith('/schedule-friends')) return friends();
      if (url.endsWith('/schedule-shared')) return json({ ...getEvent('f'), schedule_shared: body.shared });
      return real(method, url, body);
    };
    state.authEnabled = true;
    state.user = /** @type {any} */ ({ id: 'u1', name: 'Ich' });
    state.allEvents = [fest({ schedule_picks: ['a'], schedule_shared: false })];
  });
  afterEach(() => { state.authEnabled = false; state.user = null; });

  it('shows what friends chose, per day and escaped', async () => {
    schedule.openSchedule('f'); await flush();
    const box = $('schedule-friends');
    expect(document.querySelector('#schedule-modal img')).toBe(null);
    expect(box.querySelector('summary').textContent).toContain('nichts zusammen · 1× getrennt');
    expect(box.textContent).toContain('Getrennt 17:30–18:00: du bei Finch');
    expect(box.textContent).toContain('Fehlt in deinem Plan');
    expect(actBtn('b').getAttribute('aria-label')).toContain('auch gewählt von Bo');
    expect(actBtn('a').querySelector('.avatar')).toBe(null);
    box.querySelector('details').open = false;
    actBtn('b').click();
    expect(box.querySelector('summary').textContent).toContain('1 zusammen');
    expect(box.querySelector('details').open).toBe(false);
    document.querySelector(`[data-day="${D2}"]`).click();
    expect(box.textContent).not.toContain('Fehlt');
  });

  it('shares the own picks only after switching it on, and takes a failure back', async () => {
    schedule.openSchedule('f'); await flush();
    const input = $('schedule-share');
    expect([$('schedule-share-row').hidden, input.checked]).toEqual([false, false]);
    expect($('schedule-hint').textContent).toContain('siehst nur du');
    input.click(); await flush();
    expect(puts()).toEqual([['PUT', '/api/events/f/schedule-shared', { shared: true }]]);
    expect($('schedule-hint').textContent).toContain('sehen alle deine Freunde');
    answer = method => (method === 'GET' ? json(state.allEvents) : json({ error: 'Nein' }, 500));
    input.click(); await flush(); await flush();
    expect([input.checked, input.disabled]).toEqual([true, false]);
  });

  it('says when the friends cannot be loaded, and is absent without a login', async () => {
    friends = () => json({ error: 'x' }, 500);
    schedule.openSchedule('f'); await flush();
    expect($('schedule-friends').textContent).toContain('nicht laden');
    schedule.closeSchedule();
    state.authEnabled = false; calls = [];
    schedule.openSchedule('f'); await flush();
    expect([$('schedule-share-row').hidden, calls]).toEqual([true, []]);
  });
});

describe('editor', () => {
  const pick = async acts => {
    readScheduleImage.mockResolvedValue([]); parseSchedule.mockReturnValue(acts);
    const file = new File(['x'], 'plan.png', { type: 'image/png' });
    editor.pickScheduleImage(/** @type {any} */ ({ files: [file], value: '' }));
    await flush();
  };
  const found = (day, band, start, warn = []) => ({ day, stage: 'Neu', band, start, end: '', warn });

  it('works by hand and asks before discarding', async () => {
    state.allEvents = [fest({ schedule: [] })];
    editor.openScheduleEditor('f');
    $('schedule-new').click();
    change(field('stage'), 'Park'); change(field('band'), ' Neu ');
    $('schedule-save').click();
    expect($('alert-dialog-msg').textContent).toContain('„Neu“ fehlt oder stimmt nicht: Beginn');
    change(field('start'), '2000');
    expect(field('start').value).toBe('20:00');
    editor.closeScheduleEditor();
    expect($('confirm-dialog').classList.contains('open')).toBe(true);
    expect($('schedule-editor-modal').classList.contains('open')).toBe(true);
    $('schedule-save').click(); await flush();
    expect(puts()[0][2]).toEqual({ rev: 'r1', schedule: [{ day: D1, stage: 'Park', band: 'Neu', start: '20:00', end: '' }] });
    expect($('schedule-editor-modal').classList.contains('open')).toBe(false);
  });

  it('changes the stage of a whole group and merges equal ones', () => {
    editor.openScheduleEditor('f');
    expect(document.querySelectorAll('.schedule-group')).toHaveLength(3);
    change(field('stage', 1), 'Utopia');
    expect(document.querySelectorAll('.schedule-group')).toHaveLength(2);
    expect(document.querySelector('#schedule-groups img')).toBe(null);
  });

  it('imports with names of the festival and catalogue and marks unsure acts', async () => {
    state.allEvents = [fest({ schedule: [] })];
    editor.openScheduleEditor('f');
    await pick([found(D1, 'Finch', '17:00'), found(D1, 'Fimch', '19:00', ['Dauer'])]);
    expect(parseSchedule.mock.calls.at(-1)[1]).toEqual({ start: D1, end: D2, names: ['Finch', 'Finch'] });
    expect($('schedule-status').textContent).toBe('2 Auftritte erkannt.');
    expect(document.querySelector('.is-warn').textContent).toContain('Bitte prüfen: Dauer');
    expect($('schedule-review').hidden).toBe(false);
    expect($('schedule-first').hidden).toBe(true);
    document.querySelector('[data-do="ok"]').click();
    expect(document.querySelector('.is-warn')).toBe(null);
    expect($('schedule-next').hidden).toBe(true);
    expect(puts()).toEqual([]);
  });

  it('asks before touching an existing day and keeps the ids', async () => {
    editor.openScheduleEditor('f');
    await pick([found(D1, 'FINCH', '17:15'), found(D1, 'Neue', '12:00')]);
    expect($('schedule-choice').hidden).toBe(false);
    document.querySelector('[data-do="replace"]').click();
    $('schedule-save').click(); await flush();
    expect(puts()[0][2].schedule.map(a => [a.id, a.band, a.start])).toEqual([['a', 'FINCH', '17:15'], [undefined, 'Neue', '12:00'], ['c', 'Late', '00:30']]);
  });

  it('shows errors and can be cancelled', async () => {
    editor.openScheduleEditor('f');
    readScheduleImage.mockImplementation((_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('x')))));
    editor.pickScheduleImage(/** @type {any} */ ({ files: [new Blob(['x'])], value: '' }));
    expect($('schedule-cancel').hidden).toBe(false);
    $('schedule-cancel').click(); await flush();
    expect($('schedule-status').textContent).toBe('Abgebrochen.');
    expect($('schedule-pick').disabled).toBe(false);
    readScheduleImage.mockRejectedValue(new Error('Kaputt'));
    editor.pickScheduleImage(/** @type {any} */ ({ files: [new Blob(['x'])], value: '' })); await flush();
    expect($('schedule-status').textContent).toBe('Kaputt');
  });

  it('saves over changes of other fields, but not over another schedule', async () => {
    const newer = extra => { answer = (method, _, body) => (method === 'GET' ? json([fest({ rev: 'r2', ...extra })]) : body.rev === 'r2' ? json(fest({ rev: 'r3', schedule: body.schedule })) : json({ error: 'alt' }, 409)); };
    newer({ name: 'Anders' });
    editor.openScheduleEditor('f');
    change(field('band'), 'X');
    $('schedule-save').click(); await flush(); await flush();
    expect(getEvent('f').rev).toBe('r3');
    state.allEvents = [fest()];
    newer({ schedule: [act('z', D1, '', 'Fremd', '12:00', '')] });
    editor.openScheduleEditor('f');
    change(field('band'), 'X');
    $('schedule-save').click(); await flush(); await flush();
    expect(getEvent('f').schedule[0].band).toBe('Fremd');
    expect($('schedule-editor-modal').classList.contains('open')).toBe(true);
    expect($('alert-dialog-msg').textContent).toContain('noch da');
    expect(field('band').value).toBe('X');
  });
});
