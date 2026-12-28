import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { state } from './state.js';
import { drawRecapImage } from './recap-image.js';
import { closeRecap, openRecap, renderRecapTeaser } from './recap.js';

vi.mock('./recap-image.js', () => ({ drawRecapImage: vi.fn(async () => new Blob(['x'], { type: 'image/png' })) }));

const LAST = new Date().getFullYear() - 1;
const text = el => el?.textContent.replace(/\s+/g, ' ').trim();
const $ = sel => document.querySelector(sel);
const labels = () => [...document.querySelectorAll('.recap-card')].map(c => c.getAttribute('aria-label'));
const tour = (id, artist, concerts) => ({ id, event_type: 'tour', artist: [artist], support: [], concerts: concerts.map(c => ({ id: c.date, city: 'Köln', venue: 'Palladium', tags: ['tickets'], price: 40, ...c })) });
const flush = () => new Promise(resolve => { setTimeout(resolve); });

beforeEach(() => {
  // jsdom kennt weder showModal noch Object-URLs.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  if (!$('#recap-teaser')) document.body.insertAdjacentHTML('beforeend', '<div id="drawer-backdrop"></div><button id="recap-teaser" hidden><span></span></button>');
  drawRecapImage.mockClear();
  state.ratings = {};
  state.allEvents = [tour('t', 'Kopf <b>', [{ date: `${LAST}-03-01` }, { date: `${LAST}-03-02`, city: 'Wien' }]), tour('o', 'Alt', [{ date: `${LAST - 1}-05-05`, city: '', price: null }])];
});
afterEach(() => { closeRecap(); delete navigator.canShare; delete navigator.share; });

describe('Jahresrückblick', () => {
  it('shows one card per topic and escapes names', async () => {
    state.ratings = { t: { 'Kopf <b>': 9 } };
    openRecap();
    await flush();
    expect(labels()).toEqual([`Dein Konzertjahr ${LAST}`, 'Shows', 'Bester Abend', 'Städte', 'Ausgaben', 'Bild zum Teilen']);
    expect(text($('.recap-title'))).toBe('Kopf <b>');
    expect(document.querySelectorAll('.recap-blocks i')).toHaveLength(2);
    expect(text($('.recap-total'))).toBe('80,00 €');
    expect(document.body.style.overflow).toBe('hidden');
    closeRecap();
    expect(document.body.style.overflow).toBe('');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x');
  });

  it('leaves out cards without data and asks for ratings', () => {
    openRecap(LAST - 1);
    expect(labels()).toEqual([`Dein Konzertjahr ${LAST - 1}`, 'Shows', 'Bester Abend', 'Bild zum Teilen']);
    expect($('[data-recap="rate"]')).toBeTruthy();
    $('.recap select').value = String(LAST);
    $('.recap select').dispatchEvent(new Event('change', { bubbles: true }));
    expect(labels()[0]).toBe(`Dein Konzertjahr ${LAST}`);
  });

  it('puts spending on the picture only when switched on', async () => {
    openRecap();
    await flush();
    expect(drawRecapImage.mock.lastCall[1]).toEqual({ spent: false });
    $('[data-recap="spent"]').click();
    await flush();
    expect(drawRecapImage.mock.lastCall[1]).toEqual({ spent: true });
  });

  it('offers sharing only where the browser can share files', async () => {
    openRecap();
    await flush();
    expect(text($('.recap-actions'))).toBe('Bild speichern');
    closeRecap();
    navigator.canShare = () => true;
    navigator.share = vi.fn(async () => {});
    openRecap();
    await flush();
    $('[data-recap="share"]').click();
    expect(navigator.share.mock.calls[0][0].files[0].name).toBe(`konzertjahr-${LAST}.png`);
  });

  it('says so when the picture fails', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    drawRecapImage.mockRejectedValueOnce(new Error('x'));
    openRecap();
    await flush();
    expect(text($('.recap-preview'))).toBe('Das Bild ließ sich nicht erstellen.');
  });

  it('hides the entry and explains itself without any show', () => {
    renderRecapTeaser();
    expect(text($('#recap-teaser'))).toBe(`Dein Konzertjahr ${LAST}`);
    state.allEvents = [];
    renderRecapTeaser();
    expect($('#recap-teaser').hidden).toBe(true);
    openRecap();
    expect($('.recap')?.open).toBeFalsy();
    expect(text($('#alert-dialog-title'))).toBe('Noch kein Konzertjahr');
  });
});
