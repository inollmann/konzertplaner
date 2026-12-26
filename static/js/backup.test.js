import { describe, it, expect, vi } from 'vitest';

vi.mock('./api.js', () => ({
  eventPayload: ev => {
    const strip = ({ members, attendees, requests, ...rest }) => rest;
    const out = strip(ev);
    if (Array.isArray(out.concerts)) out.concerts = out.concerts.map(strip);
    return out;
  },
}));

import {
  artistGaps, backupEvent, CatalogueNames, eachLimited, embeddedImage, eventKey, imageIds,
  importSummary, mapRatings, matchEvents, nameKey, readBackup,
} from './backup.js';

const concert = (over = {}) => ({ id: 'c', date: '2025-05-01', end_date: null, city: 'Köln', venue: 'Palladium', ...over });
const tour = (over = {}) => ({ id: 't', event_type: 'tour', artist: ['Testband'], tour_name: 'T', concerts: [concert()], ...over });
const festival = (over = {}) => ({ id: 'f', event_type: 'festival', name: 'Fest', date: '2025-07-01', end_date: '2025-07-03', city: 'Ort', venue: 'Wiese', ...over });

describe('imageIds', () => {
  it('collects every image of events and artists once', () => {
    expect(imageIds(
      [{ poster: 'p1' }, { poster: 'p1', logo: 'l1' }, { poster: null }],
      [{ logo: 'l1', photo: 'ph', logo_mono: 'm' }, { logo: null }],
    )).toEqual(['p1', 'l1', 'ph', 'm']);
  });
});

describe('embeddedImage', () => {
  const images = {
    a: { mime: 'image/png', data: btoa('abc') },
    html: { mime: 'text/html', data: btoa('<b>') },
    broken: { mime: 'image/png', data: '%%%' },
  };
  it('turns an image into an upload with the matching extension', () => {
    const { blob, filename } = embeddedImage(images, 'a');
    expect([blob.type, blob.size, filename]).toEqual(['image/png', 3, 'backup.png']);
  });
  it('ignores missing, foreign and broken entries', () => {
    for (const id of ['x', 'html', 'broken', 'constructor', '__proto__']) expect(embeddedImage(images, id)).toBeNull();
  });
});

describe('readBackup', () => {
  it('old backups import the single note field as personal', () => {
    const old = { id: 'e', comment: 'nur ich', owner: {}, access: 'owner', shares: [], rev: 4 };
    expect(backupEvent(old, 2)).toEqual({ id: 'e', comment: '', note: 'nur ich' });
    expect(backupEvent({ id: 'e', comment: 'alle', note: 'ich', members: [] }, 3)).toEqual({ id: 'e', comment: 'alle', note: 'ich' });
    expect(backupEvent({ id: 'e', comment: 'alle', note: '' }, 3).comment).toBe('alle');
  });
  it.each([1, 2, 3])('accepts version %i without images and keeps the ratings', version => {
    const b = readBackup({ version, events: [tour({ comment: 'x' })], ratings: { t: { Testband: 9 } } });
    expect(b).toMatchObject({ images: {}, artists: [], venues: [], settings: {}, notifications: null });
    expect(b.events[0].note).toBe(version < 3 ? 'x' : undefined);
    expect(mapRatings(b.ratings, new Map([['t', 'neu']]))).toEqual({ neu: { Testband: 9 } });
  });
  it('rejects other files and newer versions', () => {
    for (const bad of [null, [], {}, { version: 3 }, { version: 3, events: {} }]) {
      expect(() => readBackup(bad)).toThrow('Ungültiges Backup-Format');
    }
    expect(() => readBackup({ version: 5, events: [] })).toThrow('neueren Version');
  });
  it('drops entries of the wrong shape', () => {
    const b = readBackup({ version: 4, events: [null, 'x', tour({ concerts: [null, concert()] })], artists: [{}, { name: 'A' }], venues: 'x', images: [], ratings: 3 });
    expect(b.events).toHaveLength(1);
    expect(b.events[0].concerts).toHaveLength(1);
    expect(b).toMatchObject({ artists: [{ name: 'A' }], venues: [], images: {}, ratings: {} });
  });
});

describe('eventKey', () => {
  it('ignores case, whitespace, ß, order and a legacy single artist', () => {
    expect(nameKey('  STRASSEN  Band ')).toBe(nameKey('Straßen Band'));
    const a = tour({ artist: ['A', 'B'], concerts: [concert(), concert({ date: '2025-05-02' })] });
    const b = tour({ artist: ['b', 'a'], concerts: [concert({ date: '2025-05-02', city: 'KÖLN' }), concert({ venue: 'palladium', end_date: '' })] });
    expect(eventKey(a)).toBe(eventKey(b));
    expect(eventKey(tour({ artist: 'testband' }))).toBe(eventKey(tour()));
  });
  it('treats the city in the venue name like the server', () => {
    for (const venue of ['Palladium Köln', 'Palladium (Köln)', 'Köln - Palladium']) {
      expect(eventKey(tour({ concerts: [concert({ venue })] }))).toBe(eventKey(tour()));
    }
    expect(eventKey(tour({ concerts: [concert({ venue: 'Kölnarena' })] })))
      .not.toBe(eventKey(tour({ concerts: [concert({ venue: 'arena' })] })));
  });
  it('differs in type, dates, places and names', () => {
    const others = [
      tour({ artist: ['X'] }), tour({ concerts: [concert({ date: '2025-05-02' })] }),
      tour({ concerts: [concert({ city: 'Bonn' })] }), tour({ concerts: [concert(), concert()] }),
      festival(), festival({ end_date: null }), festival({ name: 'Anderes' }),
    ];
    expect(new Set([tour(), ...others].map(e => eventKey(e))).size).toBe(others.length + 1);
  });
  it('tells tours without dates apart by their name', () => {
    expect(eventKey(tour({ concerts: [], tour_name: 'A' }))).not.toBe(eventKey(tour({ concerts: [], tour_name: 'B' })));
  });
  it('follows names merged in the catalogue of the server', () => {
    const names = new CatalogueNames();
    names.addArtist('Test Band', { name: 'Testband' });
    names.addVenue({ name: 'E-Werk 2', city: 'Köln' }, { name: 'Palladium', city: 'Köln' });
    expect(eventKey(tour({ artist: ['TEST BAND'], concerts: [concert({ venue: 'e-werk 2' })] }), names)).toBe(eventKey(tour()));
  });
});

describe('matchEvents', () => {
  it('prefers the id, then the content', () => {
    const own = [tour({ id: 'x' }), festival({ id: 'f', name: 'Umbenannt' })];
    expect(matchEvents([tour(), festival(), tour({ artist: ['Neu'] })], own).map(e => e?.id ?? null)).toEqual(['x', 'f', null]);
  });
  it('gives equal events their own counterpart, but creates no third one', () => {
    const twins = [tour({ id: 'a' }), tour({ id: 'b' })];
    expect(matchEvents(twins, [tour({ id: 'b' }), tour({ id: 'x' })]).map(e => e.id)).toEqual(['x', 'b']);
    expect(matchEvents(twins, [tour({ id: 'x' })]).map(e => e.id)).toEqual(['x', 'x']);
    expect(matchEvents(twins, [])).toEqual([null, null]);
  });
});

describe('mapRatings', () => {
  it('moves ratings to the new ids and drops unknown events and deleted values', () => {
    const ratings = { a: { X: 9, Y: null }, b: { X: 3 }, c: { Z: 5 }, weg: { X: 1 }, kaputt: 7, leer: { X: null } };
    const ids = new Map([['a', 'n1'], ['b', 'n2'], ['c', 'n1'], ['kaputt', 'n3'], ['leer', 'n4']]);
    expect(mapRatings(ratings, ids)).toEqual({ n1: { X: 9, Z: 5 }, n2: { X: 3 } });
  });
});

describe('artistGaps', () => {
  const full = { name: 'A', logo: 'l', photo: 'p', logo_mono: 'm', followed: true, eventim_name: 'A', eventim_id: '1' };
  it('fills everything for a new artist', () => {
    expect(artistGaps(full, { name: 'A' })).toEqual({
      images: ['logo', 'photo', 'logo_mono'], fields: { followed: true, eventim_name: 'A', eventim_id: '1' },
    });
  });
  it('never replaces what is there', () => {
    expect(artistGaps(full, { logo: 'x', photo: 'y', logo_mono: 'z', followed: true, eventim_name: 'B' })).toEqual({ images: [], fields: {} });
    expect(artistGaps({ name: 'A', followed: false }, { followed: true })).toEqual({ images: [], fields: {} });
  });
});

describe('eachLimited', () => {
  it('handles all items with limited parallelism', async () => {
    let running = 0, max = 0;
    const seen = [];
    await eachLimited([1, 2, 3, 4, 5, 6], 2, async n => {
      max = Math.max(max, ++running);
      await new Promise(r => setTimeout(r));
      running--; seen.push(n);
    });
    expect(max).toBe(2);
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6]);
    await eachLimited([], 2, async () => { throw new Error('nie'); });
  });
});

describe('importSummary', () => {
  const none = { imported: 0, skipped: 0, rejected: 0, withoutImages: 0, catalogue: 0, ratingsFailed: false };
  it('names only what happened', () => {
    expect(importSummary({ ...none, imported: 1 })).toEqual({ text: 'Backup eingelesen: 1 Event importiert.', ok: true });
    expect(importSummary({ ...none, skipped: 2 }).ok).toBe(true);
    const all = importSummary({ imported: 3, skipped: 2, rejected: 1, withoutImages: 1, catalogue: 0, ratingsFailed: false });
    expect(all.text).toBe('Backup eingelesen: 3 Events importiert, 2 schon vorhanden und übersprungen, 1 Event abgelehnt, 1 Eintrag ohne vollständige Bilder.');
    expect(all.ok).toBe(false);
  });
});
