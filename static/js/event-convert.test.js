import { describe, it, expect } from 'vitest';
import { cleanFestivalName, festivalFromEventim, tourFromEventim, eventimId, tourToFestival, festivalToTour } from './event-convert.js';

describe('cleanFestivalName', () => {
  it('strips ticket suffix and title-cases uppercase', () => {
    expect(cleanFestivalName('VAINSTREAM 2027 - Weekendticket')).toBe('Vainstream 2027');
  });
  it('keeps mixed case', () => {
    expect(cleanFestivalName('Rock am Ring - Tagesticket Freitag')).toBe('Rock am Ring');
  });
  it('keeps non-ticket dashes', () => {
    expect(cleanFestivalName('Summer - Breeze')).toBe('Summer - Breeze');
  });
  it('handles VIP', () => {
    expect(cleanFestivalName('Wacken Open Air - VIP')).toBe('Wacken Open Air');
  });
});

describe('festivalFromEventim', () => {
  const c1 = { name: 'VAINSTREAM 2027 - Tagesticket Fr', date: '2027-06-25', end_date: '', time: '12:00', city: 'Münster', venue: 'Hawerkamp', link: '/a', attractions: ['Vainstream', 'Lorna Shore'] };
  const c2 = { name: 'VAINSTREAM 2027 - Tagesticket Sa', date: '2027-06-26', end_date: '2027-06-27', time: '12:00', city: 'Münster', venue: 'Hawerkamp', link: '/b', attractions: ['Vainstream', 'lorna shore', 'Architects'] };
  it('merges into one festival', () => {
    const f = festivalFromEventim([c2, c1]);
    expect(f.event_type).toBe('festival');
    expect(f.name).toBe('Vainstream 2027');
    expect(f.date).toBe('2027-06-25');
    expect(f.end_date).toBe('2027-06-27');
    expect(f.ticket_link).toBe('/a');
    expect(f.bands_to_watch).toEqual(['Lorna Shore', 'Architects']);
  });
  it('single day has no end_date', () => {
    expect(festivalFromEventim([c1]).end_date).toBeNull();
  });
});

describe('tourToFestival', () => {
  it('maps fields', () => {
    const f = tourToFestival({
      artist: ['A', 'B'], tour_name: '', support: ['S'], poster: 'p', comment: 'c', note: 'n', tags: ['x'],
      concerts: [
        { date: '2026-08-02', city: 'K', venue: 'V2', tags: ['tickets'], support_present: ['S'] },
        { date: '2026-08-01', end_date: '2026-08-01', time: '20:00', city: 'B', venue: 'V', price: 30, ticket_link: 'l', tags: ['x'], support_present: ['T'] },
      ],
    });
    expect(f).toMatchObject({ event_type: 'festival', name: 'A, B', date: '2026-08-01', end_date: '2026-08-02', city: 'B', venue: 'V', time: '20:00', price: 30, ticket_link: 'l', poster: 'p', comment: 'c', note: 'n' });
    expect(f.bands_to_watch).toEqual(['A', 'B', 'S', 'T']);
    expect(f.tags).toEqual(['x', 'tickets']);
  });
});

describe('festivalToTour', () => {
  it('maps fields', () => {
    const t = festivalToTour({ name: 'F', date: '2026-07-01', end_date: '2026-07-03', time: '10:00', city: 'C', venue: 'V', price: 5, ticket_link: 'l', tags: ['t'], poster: 'p', comment: 'c', note: 'n' });
    expect(t).toMatchObject({ event_type: 'tour', artist: ['F'], tour_name: 'F', support: [], poster: 'p', comment: 'c', note: 'n' });
    expect(t.concerts).toEqual([{ date: '2026-07-01', end_date: '2026-07-03', time: '10:00', city: 'C', venue: 'V', price: 5, ticket_link: 'l', eventim_id: null, tags: ['t'], support_present: [] }]);
  });
});

describe('Eventim-IDs', () => {
  it('accepts only digits', () => {
    expect(eventimId('20145678')).toBe('20145678');
    expect(eventimId(20145678)).toBe('20145678');
    expect(eventimId('p1')).toBeNull();
    expect(eventimId('')).toBeNull();
    expect(eventimId(undefined)).toBeNull();
    expect(eventimId('1'.repeat(21))).toBeNull();
  });
  it('festival import sends all product ids', () => {
    const c = { name: 'VAINSTREAM', date: '2027-06-26', city: 'Münster', venue: 'Hawerkamp', link: '/b', attractions: [] };
    const f = festivalFromEventim([{ ...c, productId: '222' }, { ...c, date: '2027-06-25', productId: '111' }, { ...c, productId: 'x' }, { ...c, productId: '111' }]);
    expect(f.eventim_ids).toEqual(['111', '222']);
  });
  it('tour import sends one id per concert', () => {
    const t = tourFromEventim({ artist: 'Band', tour_name: '' }, [
      { productId: '123456', date: '2026-09-01', time: '20:00', city: 'Köln', venue: 'Palladium', link: 'https://www.eventim.de/event/x-123456/' },
      { productId: null, date: '2026-09-02', city: 'Berlin', venue: 'Arena' },
    ]);
    expect(t).toMatchObject({ event_type: 'tour', artist: 'Band', tour_name: 'Band' });
    expect(t.concerts.map(c => c.eventim_id)).toEqual(['123456', null]);
    expect(t.concerts[0]).toMatchObject({ date: '2026-09-01', time: '20:00', ticket_link: 'https://www.eventim.de/event/x-123456/', tags: [] });
  });
  it('survive conversion', () => {
    const f = tourToFestival({ artist: ['A'], concerts: [{ date: '2026-08-01', eventim_id: '1' }, { date: '2026-08-02', eventim_id: '2' }, { date: '2026-08-03' }] });
    expect(f.eventim_ids).toEqual(['1', '2']);
    expect(festivalToTour({ name: 'F', eventim_ids: ['1', '2'] }).concerts[0].eventim_id).toBe('1');
  });
});
