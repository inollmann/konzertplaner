import { describe, expect, it } from 'vitest';
import { knownName, parseDay, parseSchedule, parseTimes } from './schedule-parse.js';

const FEST = { start: '2027-06-04', end: '2027-06-06' }; // Freitag bis Sonntag

/** Textzeile um die Mitte `x`, 20 hoch. */
const line = (text, x, y, conf = 0.99, h = 20) => ({ text, conf, x0: x - text.length * 5, x1: x + text.length * 5, y0: y, y1: y + h });
/** Name und darunter die Uhrzeit, wie auf den meisten Plakaten. */
const act = (band, time, x, y) => [line(band, x, y), line(time, x, y + 24)];
const plain = acts => acts.map(a => [a.day, a.stage, a.band, a.start, a.end].join('|'));

describe('parseTimes', () => {
  it.each([
    ['14:05-14:50', '14:05', '14:50'], ['0:05 - 1:00', '00:05', '01:00'], ['1430-1510', '14:30', '15:10'],
    ['00:2001:20', '00:20', '01:20'], ['18.00 – 19.15 Uhr', '18:00', '19:15'], ['2O:l5 bis 21:00', '20:15', '21:00'],
    ['22:00 - Ende', '22:00', ''], ['13:85-14:05', '', '14:05'], ['1385714:05', '', ''],
  ])('liest %s', (text, start, end) => expect(parseTimes(text)).toMatchObject({ start, end, rest: '' }));

  it('trennt den Namen in derselben Zeile ab', () => {
    expect(parseTimes('18:00 - 19:00 | Kapelle Süd')).toEqual({ start: '18:00', end: '19:00', rest: 'Kapelle Süd' });
    expect(parseTimes('19:30 Kapelle Süd')).toMatchObject({ start: '19:30', end: '', rest: 'Kapelle Süd' });
  });

  it.each(['TX2', '12', 'Blink 182', '26 JUNE 2026', '04.06.2027', 'Stage 1'])('hält %s nicht für eine Uhrzeit', text => {
    expect(parseTimes(text)).toBeNull();
  });
});

describe('parseDay', () => {
  it.each([
    ['FRIDAY, JUNE 5, 2026', '2026-06-05'], ['FRIDAY 26 JUNE2026', '2026-06-26'], ['Samstag, 5. Juni', '2027-06-05'],
    ['05.06.', '2027-06-05'], ['SONNTAG', '2027-06-06'], ['Tag 2', '2027-06-05'], ['Montag', ''],
  ])('%s', (text, day) => expect(parseDay(text, FEST.start, FEST.end)).toBe(day));

  it('kennt ohne Datum des Festivals keine Wochentage und verwechselt keine Namen', () => {
    expect(parseDay('Samstag', '', '')).toBe('');
    for (const name of ['MARTERIA 22', 'MAYDAY 5', 'SUNDAY SERVICE']) expect(parseDay(name, FEST.start, FEST.end)).toBeNull();
  });
});

describe('knownName', () => {
  it('nimmt die bekannte Schreibweise, aber nur bei fast gleichem Namen', () => {
    const names = ['Hi! Spencer', 'End It', 'The Menzingers', 'Drain'];
    expect(knownName('HI!SPENCER', names)).toBe('Hi! Spencer');
    expect(knownName('ENDIT', names)).toBe('End It');
    expect(knownName('THEMENZlNGERS', names)).toBe('The Menzingers');
    expect(knownName('DRAKE', names)).toBe('DRAKE');
  });
});

describe('parseSchedule', () => {
  it('ordnet Tage nebeneinander, Bühnen und Auftritte nach Mitternacht zu', () => {
    const lines = [
      line('Festivalname', 500, 0, 0.99, 60),
      line('FREITAG', 200, 100), line('SAMSTAG', 800, 100),
      line('NORTH STAGE', 100, 140), line('SOUTHSTAGE', 300, 140), line('NORTH STAGE', 700, 140), line('SOUTH STAGE', 900, 140),
      ...act('Alpha', '18:00 - 19:00', 100, 200), ...act('Beta', '23:30 - 00:45', 100, 400),
      ...act('Gamma', '00:45 - 02:00', 300, 500),
      ...act('Delta', '17:00 - 18:00', 700, 200), ...act('Epsilon', '18:00 - 19:00', 900, 260), ...act('Zeta', '20:00 - 21:00', 900, 400),
    ];
    const acts = parseSchedule(lines, FEST);
    expect(plain(acts)).toEqual([
      '2027-06-04|NORTH STAGE|Alpha|18:00|19:00', '2027-06-04|NORTH STAGE|Beta|23:30|00:45',
      '2027-06-04|SOUTH STAGE|Gamma|00:45|02:00',
      '2027-06-05|NORTH STAGE|Delta|17:00|18:00',
      '2027-06-05|SOUTH STAGE|Epsilon|18:00|19:00', '2027-06-05|SOUTH STAGE|Zeta|20:00|21:00',
    ]);
    expect(acts.every(a => !a.warn.length)).toBe(true);
  });

  it('kommt mit zweizeiligen Namen und Bühnen und einem Datum am unteren Rand zurecht', () => {
    const acts = parseSchedule([
      line('GREEN', 100, 40), line('CLUB STAGE', 100, 64), line('RED', 300, 40), line('STAGE', 300, 64),
      line('SEHR LANGER', 100, 120), line('BANDNAME', 100, 142), line('15:00 - 15:30', 100, 166),
      ...act('KURZ', '14:00 - 14:30', 300, 96),
      line('4. Juni 2027', 200, 400),
    ], FEST);
    expect(plain(acts)).toEqual(['2027-06-04|GREEN CLUB STAGE|SEHR LANGER BANDNAME|15:00|15:30', '2027-06-04|RED STAGE|KURZ|14:00|14:30']);
  });

  it('liest Listen mit der Uhrzeit vor dem Namen, Tage untereinander', () => {
    const row = (time, band, y) => [{ ...line(time, 60, y) }, { text: band, conf: 0.99, x0: 150, x1: 150 + band.length * 10, y0: y, y1: y + 20 }];
    const acts = parseSchedule([
      line('Freitag', 60, 0), ...row('18:00 - 19:00', 'Alpha', 40), ...row('19:30 - 20:30', 'Ein längerer Name', 70),
      line('Samstag', 60, 140), ...row('17:00 - 18:00', 'Gamma', 180),
    ], FEST);
    expect(acts.map(a => [a.day, a.band, a.start])).toEqual([
      ['2027-06-04', 'Alpha', '18:00'], ['2027-06-04', 'Ein längerer Name', '19:30'], ['2027-06-05', 'Gamma', '17:00'],
    ]);
  });

  it('verschweigt keinen Namen ohne lesbare Uhrzeit und behält die Bühne', () => {
    const acts = parseSchedule([
      line('FREITAG', 200, 0), line('NORTH STAGE', 100, 50), line('SOUTH STAGE', 300, 50),
      ...act('Alpha', '18:00 - 19:00', 100, 100), ...act('Beta', '20:00 - 21:00', 100, 200),
      line('Ohne Zeit', 300, 100), ...act('Unlesbar', '1385714:05', 300, 200), ...act('Delta', '20:00 - 21:00', 300, 300),
    ], FEST);
    expect(acts.map(a => [a.stage, a.band, a.start, a.warn])).toEqual([
      ['NORTH STAGE', 'Alpha', '18:00', []], ['NORTH STAGE', 'Beta', '20:00', []],
      ['SOUTH STAGE', 'Ohne Zeit', '', ['Beginn fehlt']], ['SOUTH STAGE', 'Unlesbar', '', ['Beginn fehlt']],
      ['SOUTH STAGE', 'Delta', '20:00', []],
    ]);
  });

  it('warnt bei unplausiblen Zeiten', () => {
    const acts = parseSchedule([
      line('FREITAG', 100, 0), line('STAGE', 100, 50),
      ...act('Alpha', '18:00 - 19:00', 100, 100), ...act('Beta', '18:30 - 19:30', 100, 200),
      ...act('Gamma', '21:00 - 20:00', 100, 300), ...act('Delta', '22:03 - 23:00', 100, 400),
      line('Undeutlich', 100, 500), line('23:30 - 00:30', 100, 524, 0.5),
    ], FEST);
    expect(acts.map(a => a.warn)).toEqual([
      ['Überschneidet sich mit Beta'], ['Überschneidet sich mit Alpha'], ['Ungewöhnliche Dauer'], ['Ungewöhnliche Uhrzeit'], ['Schlecht lesbar'],
    ]);
  });

  it('erkennt auf maßstäblichen Plänen eine einzelne falsche Zeit', () => {
    const time = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const lines = [line('FREITAG', 100, 0), line('STAGE', 100, 50)];
    for (let i = 0; i < 9; i++) {
      const start = 14 * 60 + i * 60;
      lines.push(...act(`Band ${'ABCDEFGHI'[i]}`, `${time(start + (i === 4 ? 20 : 0))} - ${time(start + 40)}`, 100, 100 + i * 90));
    }
    const warned = parseSchedule(lines, FEST).filter(a => a.warn.length);
    expect(warned.map(a => [a.band, a.warn])).toEqual([['Band E', ['Zeit passt nicht zur Stelle im Bild']]]);
  });

  it('übersteht ein schiefes Foto und Muster im Hintergrund', () => {
    const lines = [
      line('FREITAG', 200, 140), line('SAMSTAG', 1200, 100),
      line('NORTH STAGE', 100, 200), line('SOUTH STAGE', 300, 192), line('NORTH STAGE', 1100, 160), line('SOUTH STAGE', 1300, 152),
      ...act('Alpha', '18:00 - 19:00', 100, 300), ...act('Beta', '20:00 - 21:00', 300, 400),
      line('SO', 700, 280, 0.25),
      ...act('Gamma', '18:00 - 19:00', 1100, 260), ...act('Delta', '20:00 - 21:00', 1300, 352),
    ];
    expect(parseSchedule(lines, FEST).map(a => [a.day, a.stage, a.band])).toEqual([
      ['2027-06-04', 'NORTH STAGE', 'Alpha'], ['2027-06-04', 'SOUTH STAGE', 'Beta'],
      ['2027-06-05', 'NORTH STAGE', 'Gamma'], ['2027-06-05', 'SOUTH STAGE', 'Delta'],
    ]);
  });

  it('gibt Tag und Namen offen zu, wenn sie fehlen', () => {
    expect(parseSchedule([line('18:00 - 19:00', 100, 100)], FEST)).toEqual([
      { day: '', stage: '', band: '', start: '18:00', end: '19:00', warn: ['Tag fehlt', 'Name fehlt'] },
    ]);
    expect(parseSchedule([line('18:00 - 19:00', 100, 100)], { start: '2027-06-04' })[0].day).toBe('2027-06-04');
    expect(parseSchedule([line('Nur Text', 100, 100)], FEST)).toEqual([]);
  });
});
