import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { state } from './state.js';
import { setRating } from './ratings.js';
import { captionHtml, cardPose, openTicketStack, stackItems, stackTeaserHtml } from './ticket-stack.js';
import { cropTicket } from './ticket-crop.js';

const photo = id => ({ id, kind: 'photo', mime: 'image/webp', name: `${id}.webp`, size: 3 });
const concert = (id, date, files) => ({ id, date, city: 'Köln', venue: 'Halle', tags: ['tickets'], ticket: { status: 'here', place: '', files } });
const tour = { id: 'e', event_type: 'tour', artist: ['<A>'], support: [], concerts: [
  concert('alt', '2020-01-01', [photo('p1'), { ...photo('qr'), kind: 'entry' }]),
  concert('neu', '2021-01-01', [photo('p2'), photo('p3')]),
] };

beforeEach(() => { state.allEvents = [tour]; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('ticket stack', () => {
  it('holds only photos, newest concert first', () => {
    expect(stackItems([tour]).map(i => i.file.id)).toEqual(['p2', 'p3', 'p1']);
    expect(stackTeaserHtml([])).toBe('');
    expect(stackTeaserHtml(stackItems([tour]))).toContain('3 Tickets');
  });

  it('shows date, place and the rating of exactly this concert', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    setRating('e', '<A>', 8);
    const [neu, , alt] = stackItems([tour]);
    const rated = [neu, alt].map((item, i) => captionHtml(item, i, 3));
    expect(rated.join('')).not.toContain('<A>');
    expect(rated[0]).toContain('1. Januar 2021');
    expect(rated[0]).toContain('1 von 3');
    // Die Bewertung gilt für einen Termin, nicht für beide.
    expect(rated.filter(html => html.includes('8 von 10'))).toHaveLength(1);
  });

  it('lays the top ticket flat and hides what is far away', () => {
    expect(cardPose(0, 5)).toEqual({ y: 0, shift: 0, scale: 1, rotate: 0, opacity: 1 });
    expect(cardPose(2, 5).shift).toBeGreaterThan(0);
    expect(cardPose(-0.5, 5).y).toBeLessThan(0);
    expect(cardPose(-2, 5)).toBeNull();
    expect(cardPose(9, 5)).toBeNull();
  });

  it('loads only the photos near the top', () => {
    HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
    state.allEvents = [{ ...tour, concerts: Array.from({ length: 20 }, (_, i) => concert(`c${i}`, `20${10 + i}-01-01`, [photo(`f${i}`)])) }];
    openTicketStack();
    const images = [...document.querySelectorAll('.ts-card img')];
    expect(images).toHaveLength(20);
    expect(images.filter(img => img.getAttribute('src'))).toHaveLength(6);
  });
});

describe('cropTicket', () => {
  it('leaves files that are no picture to the server', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('kein Bild'); }));
    vi.stubGlobal('Image', class { decode() { return Promise.reject(new Error('kein Bild')); } });
    URL.createObjectURL ??= () => 'blob:x';
    URL.revokeObjectURL ??= () => {};
    expect(await cropTicket(new Blob(['x']))).toBe('whole');
  });
});
