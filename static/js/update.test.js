import { beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const code = readFileSync('static/js/update.js', 'utf8');
let sw, reload, hidden, doc;

/** Skript mit eigenen Ereigniszielen ausführen, damit Tests sich nicht stören. */
function run({ controller = {} } = {}) {
  sw = Object.assign(new EventTarget(), { controller, register: vi.fn(async () => ({ update: vi.fn() })) });
  reload = vi.fn();
  hidden = false;
  const win = new EventTarget();
  doc = new EventTarget();
  Object.defineProperties(doc, {
    hidden: { get: () => hidden },
    activeElement: { get: () => document.activeElement },
  });
  doc.querySelector = s => document.querySelector(s);
  new Function('navigator', 'window', 'document', 'location', 'setInterval', code)(
    { serviceWorker: sw }, win, doc, { reload }, () => {});
  return win;
}
const takeOver = () => sw.dispatchEvent(new Event('controllerchange'));
const setHidden = v => { hidden = v; doc.dispatchEvent(new Event('visibilitychange')); };

beforeEach(() => { document.body.innerHTML = ''; });

it('reloads an untouched page once', () => {
  run(); takeOver(); setHidden(true);
  expect(reload).toHaveBeenCalledTimes(1);
});

it('does not reload on the very first installation', () => {
  run({ controller: null }); takeOver();
  expect(reload).not.toHaveBeenCalled();
});

it('waits until the app is in the background once it was touched', () => {
  const win = run();
  win.dispatchEvent(new Event('pointerdown')); takeOver();
  expect(reload).not.toHaveBeenCalled();
  setHidden(true);
  expect(reload).toHaveBeenCalledTimes(1);
});

it.each([
  ['an open dialog', () => { document.body.innerHTML = '<div class="modal-backdrop open"></div>'; }],
  ['a focused field', () => { document.body.innerHTML = '<input>'; document.querySelector('input').focus(); }],
])('never reloads with %s, not even in the background', (_, arrange) => {
  run(); arrange(); takeOver(); setHidden(true);
  expect(reload).not.toHaveBeenCalled();
  document.body.innerHTML = ''; setHidden(false);
  expect(reload).toHaveBeenCalledTimes(1);
});

it('waits for running saves', () => {
  const win = run(); win.savesRunning = () => true; takeOver();
  expect(reload).not.toHaveBeenCalled();
  win.savesRunning = () => false; setHidden(true);
  expect(reload).toHaveBeenCalledTimes(1);
});
