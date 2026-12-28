import { describe, it, expect } from 'vitest';
import { applyImport, byTime, comparePicks, conflicts, currentDay, keepIds, minutes, missing, spans, stageColors, stagesOf, toClock } from './schedule-data.js';

const act = (id, start, end, extra = {}) => ({ id, day: '2026-06-05', stage: 'A', band: id, start, end, ...extra });

describe('times', () => {
  it('counts everything before 08:00 as the night after', () => {
    expect(minutes('08:00')).toBe(480);
    expect(minutes('07:59')).toBe(24 * 60 + 479);
    expect(minutes('0:05')).toBe(1445);
    expect(minutes('')).toBe(null);
  });
  it('handles midnight, a missing end and the next act on the stage', () => {
    const t = spans([act('late', '23:00', '00:30'), act('open', '20:00', ''), act('next', '20:40', '21:00'), act('last', '01:00', ''), act('early', '07:30', '08:30')]);
    expect(t.get('late')).toEqual({ from: 1380, to: 1470, open: false });
    expect(t.get('open')).toEqual({ from: 1200, to: 1240, open: true });
    expect(t.get('last').to).toBe(1560);
    expect(t.get('early')).toMatchObject({ from: 1890, to: 1950 });
  });
  it('sorts by day, time and stage', () => {
    const acts = [act('n', '00:20', '01:00', { stage: 'B' }), act('b', '18:00', '', { stage: 'C' }), act('a', '18:00', ''), act('x', '23:00', '', { day: '2026-06-04' })];
    expect(stagesOf(acts)).toEqual(['B', 'C', 'A']);
    expect(byTime(acts).map(a => a.id)).toEqual(['x', 'b', 'a', 'n']);
  });
  it('opens the running festival day, also after midnight', () => {
    const days = ['2026-06-05', '2026-06-06'];
    expect(currentDay(days, new Date(2026, 5, 7, 1, 30))).toBe('2026-06-06');
    expect(currentDay(days, new Date(2026, 5, 6, 12, 0))).toBe('2026-06-06');
    expect(currentDay(days, new Date(2026, 0, 1))).toBe('2026-06-05');
  });
});

describe('comparePicks', () => {
  const act = (id, start, end) => ({ id, day: '2026-06-05', stage: id, band: id, start, end });
  const acts = [act('a', '17:00', '18:00'), act('b', '17:30', '18:30'), act('c', '17:45', '19:00'), act('d', '20:00', '21:00')];
  const ids = (mine, theirs) => {
    const { together, splits } = comparePicks(acts, mine, theirs);
    return [together.map(a => a.id), splits.map(s => [s.mine.id, s.theirs.id, s.from, s.to])];
  };
  it('finds shared acts and where the ways part', () => {
    expect(ids(['d', 'b'], ['d', 'a'])).toEqual([['d'], [['b', 'a', 1050, 1080]]]);
    expect(ids(['a'], ['d'])).toEqual([[], []]);
  });
  it('is no split if both have the same overlap or only one of them has it', () => {
    expect(ids(['a', 'b'], ['a', 'b'])).toEqual([['a', 'b'], []]);
    expect(ids(['a'], ['a', 'b'])).toEqual([['a'], []]);
    expect(ids([], ['a', 'b'])).toEqual([[], []]);
  });
});

describe('conflicts', () => {
  const acts = [act('a', '23:30', '00:15'), act('b', '00:00', '01:00', { stage: 'B' }), act('c', '01:00', '02:00', { stage: 'C' }), act('d', '23:30', '00:15', { day: '2026-06-06' })];
  it('finds overlaps among the picks, not seamless changes or other days', () => {
    expect(conflicts(acts, ['a', 'b', 'c', 'd']).map(x => [x.a.id, x.b.id, x.from, x.to])).toEqual([['a', 'b', 1440, 1455]]);
    expect(conflicts(acts, ['a', 'c', 'gone'])).toEqual([]);
  });
});

describe('stage colors', () => {
  it('gives a stage the same color on every day', () => {
    const colorOf = stageColors([{ stage: 'Utopia' }, { stage: '' }, { stage: 'Orbit' }, { stage: 'Utopia' }]);
    expect(['Utopia', 'Orbit'].map(colorOf)).toEqual(['stage-1', 'stage-2']);
  });
  it('stays neutral without a stage and when the colors run out', () => {
    const colorOf = stageColors(Array.from({ length: 8 }, (_, i) => ({ stage: `S${i + 1}` })));
    expect(['S7', 'S8', '', 'unknown'].map(colorOf)).toEqual(['stage-7', 'stage-none', 'stage-none', 'stage-none']);
  });
});

describe('import', () => {
  const old = [act('1', '20:00', '21:00', { band: 'Motörhead' }), act('2', '22:00', '23:00', { band: 'Twice' }), act('3', '10:00', '11:00', { band: 'Twice' })];
  const fresh = (band, start, extra = {}) => ({ day: '2026-06-05', stage: 'B', band, start, end: '', ...extra });
  it('keeps ids of the same band on the same day', () => {
    expect(keepIds([fresh('MOTORHEAD', '20:30'), fresh('Twice', '10:00'), fresh('twice', '22:30'), fresh('Twice', '23:00'), fresh('New', '12:00')], old).map(a => a.id))
      .toEqual(['1', '3', '2', undefined, undefined]);
    expect(keepIds([fresh('Motörhead', '20:00', { day: '2026-06-06' })], old)[0].id).toBeUndefined();
    expect(keepIds([{ ...fresh('Other', '9:00'), id: '1' }, fresh('Motörhead', '20:00')], old).map(a => a.id)).toEqual(['1', undefined]);
  });
  it('replaces the days found or only adds what is missing', () => {
    const other = act('4', '20:00', '', { day: '2026-06-06' });
    const found = [fresh('Motorhead', '20:30'), fresh('New', '12:00')];
    expect(applyImport([...old, other], found, 'replace')).toEqual([other, ...found]);
    expect(applyImport([...old, other], found, 'add')).toEqual([...old, other, found[1]]);
  });
  it('names what is missing', () => {
    expect(missing({ band: ' ', day: '', start: '' })).toEqual(['Band', 'Tag', 'Beginn']);
    expect(missing({ ...old[0], start: '25:00', end: 'x' })).toEqual(['Beginn', 'Ende']);
    expect(missing(old[0])).toEqual([]);
  });
  it('understands typed times', () => {
    expect(['1730', '9.05', '17', '0:05', '930', ' 17:30 '].map(toClock)).toEqual(['17:30', '09:05', '17:00', '00:05', '09:30', '17:30']);
    expect(['', '2560', 'abc'].map(toClock)).toEqual(['', '2560', 'abc']);
  });
});
