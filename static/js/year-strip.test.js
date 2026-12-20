import { describe, it, expect } from 'vitest';
import { yearStripEntries, assignLanes } from './year-strip.js';

const fest = (date, extra = {}) => ({ id: date, event_type: 'festival', name: 'F', date, ...extra });

describe('yearStripEntries', () => {
  it('nimmt nur Termine des Jahres, je Konzert einen', () => {
    const tour = {
      id: 't', event_type: 'tour', artist: ['A', 'B'], tour_name: 'T',
      concerts: [{ date: '2027-03-02', tags: ['watchlist'] }, { date: '2027-03-01', tags: ['watchlist', 'tickets'] }, { date: '2028-01-01' }, { date: '' }],
    };
    const entries = yearStripEntries([tour, fest('2026-12-31'), fest('2027-06-01')], 2027);
    expect(entries.map(e => [e.info.date, e.type, e.tag])).toEqual([
      ['2027-03-01', 'tour', 'tickets'], ['2027-03-02', 'tour', 'watchlist'], ['2027-06-01', 'festival', 'none'],
    ]);
    expect(entries[0].info.artist).toBe('A + B');
  });
  it('zeigt über Silvester laufende Events in beiden Jahren', () => {
    const ev = fest('2026-12-30', { end_date: '2027-01-02' });
    expect(yearStripEntries([ev], 2026)[0].pos).toBeCloseTo(363.5 / 365);
    expect(yearStripEntries([ev], 2027)[0].pos).toBeCloseTo(0.5 / 365);
  });
  it('rechnet Schaltjahre richtig', () => {
    expect(yearStripEntries([fest('2028-12-31')], 2028)[0].pos).toBeCloseTo(365.5 / 366);
  });
});

describe('assignLanes', () => {
  it('weicht nur aus, wenn es eng wird', () => {
    expect(assignLanes([0, 20, 40], 14)).toEqual([0, 0, 0]);
    expect(assignLanes([0, 5, 10, 14, 15], 14)).toEqual([0, -1, 1, 0, -2]);
  });
  it('nimmt bei vollen Spuren die mit dem meisten Platz', () => {
    expect(assignLanes([0, 1, 2, 3, 4, 5], 14)).toEqual([0, -1, 1, -2, 2, 0]);
  });
});
