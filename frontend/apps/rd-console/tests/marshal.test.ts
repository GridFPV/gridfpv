/** The Marshal page's pure helpers: the to-do list, race names, lap rows and times. */
import { describe, expect, it } from 'vitest';
import type { LapView, ProtestView, RaceSeatView, SeatSignal } from '@gridfpv/types';
import {
  canRule,
  countedLaps,
  defaultRace,
  formatOffset,
  hitRateLine,
  countedTimer,
  marshalTimerLabel,
  missedPasses,
  seatAsHeardBy,
  lapRows,
  rowWords,
  movePreview,
  lockedBy,
  marshalCount,
  marshalTimers,
  otherRaces,
  parseOffset,
  protestStateLabel,
  lockBlockers,
  lockRefusal,
  needsLook,
  raceName,
  raceNumber,
  signalForSeat,
  timeBase,
  todoList,
  traceMarks,
  uncountedLabel
} from '../src/lib/marshal.js';
import { buildNames } from '../src/lib/names.js';
import { eventView, group, heat, race, raceSeat } from './competition.js';

const S = 1_000_000;
const PILOTS = [
  { id: 'p-1a', callsign: 'Ace', vtx_types: [] },
  { id: 'p-2b', callsign: 'Bee', vtx_types: [] }
];
const phases = [
  group('quali', 'Qualifying'),
  heat('q-1', 'Qualifying Heat 1', ['p-1a', 'p-2b'], { parent: 'quali' }),
  heat('q-2', 'Qualifying Heat 2', ['p-1a'], { parent: 'quali' })
];
const names = buildNames(phases, PILOTS);

const lap = (crossing: number, from: number, to: number, restart = false): LapView => ({
  crossing,
  started_at: from,
  ended_at: to,
  micros: to - from,
  restart,
  timer_restarted: false,
  gap: false
});
const protest = (id: string, raceId: string, over: Partial<ProtestView> = {}): ProtestView => ({
  protest: id,
  race: raceId,
  ...over
});

describe('a gap in a seat', () => {
  it('is a row of its own, with no lap number, and the laps after it keep counting', () => {
    const seat = raceSeat(0, 'p-1a', {
      hole_shot: { crossing: 1, at: 0 },
      laps: [lap(2, 0, 6 * S), { ...lap(3, 6 * S, 60 * S), gap: true }, lap(4, 60 * S, 65 * S)],
      best_lap_micros: 5 * S
    });
    const rows = lapRows(seat);
    expect(rows.map((row) => [row.kind, row.number])).toEqual([
      ['holeshot', undefined],
      ['lap', 1],
      ['gap', undefined],
      ['lap', 2]
    ]);
    // The 54 second wait is never the best lap, or a lap at all.
    expect(rows.find((row) => row.best)?.crossing).toBe(4);
    expect(rowWords(rows[2])).toBe('the crossing after the gap');
    expect(traceMarks(seat).map((mark) => mark.text)).toEqual(['HS', '1', 'G', '2']);
  });
});

describe('race names', () => {
  const view = eventView({
    phases,
    races: [race('q-1', 1, 'Discarded'), race('q-1', 2, 'Saved'), race('q-2', 1, 'Saved')]
  });

  it('numbers a race by its place in its heat, discarded races included', () => {
    expect(raceNumber(view, view.races[1])).toBe(2);
    expect(raceNumber(view, view.races[2])).toBe(1);
  });

  it('names a race by its heat label and number, never its id', () => {
    expect(raceName(view, names, view.races[1])).toBe('Qualifying Heat 1 · race 2');
  });
});

describe('the to-do list', () => {
  const view = eventView({
    phases,
    races: [
      race('q-1', 1, 'Saved', { needs_marshal: true, note: 'stray lap?' }),
      race('q-1', 2, 'Saved'),
      race('q-1', 3, 'Discarded', { needs_marshal: true }),
      race('q-2', 1, 'Saved'),
      race('q-2', 2, 'Stopped')
    ],
    protests: [
      protest('pr-1', 'q-2#1'),
      protest('pr-2', 'q-2#1'),
      protest('pr-3', 'q-1#2', { outcome: 'Denied' })
    ]
  });

  it('lists flagged saved races, races with an open protest, and stopped races, with why', () => {
    expect(todoList(view, names)).toEqual([
      {
        race: 'q-1#1',
        heat: 'q-1',
        name: 'Qualifying Heat 1 · race 1',
        reasons: ['Needs a look.'],
        note: 'stray lap?'
      },
      {
        race: 'q-2#1',
        heat: 'q-2',
        name: 'Qualifying Heat 2 · race 1',
        reasons: ['2 open protests.'],
        note: undefined
      },
      {
        race: 'q-2#2',
        heat: 'q-2',
        name: 'Qualifying Heat 2 · race 2',
        reasons: ['Stopped. Not saved or discarded yet.'],
        note: undefined
      }
    ]);
  });

  it('gives both reasons for a flagged race with one open protest', () => {
    const both = eventView({
      phases,
      races: [race('q-1', 1, 'Saved', { needs_marshal: true })],
      protests: [protest('pr-1', 'q-1#1')]
    });
    expect(todoList(both, names)[0].reasons).toEqual(['Needs a look.', '1 open protest.']);
  });

  it('counts flagged and protested races for the badge, not stopped ones', () => {
    expect(marshalCount(view)).toBe(2);
    expect(marshalCount(eventView())).toBe(0);
  });

  it('lists every other race that counts by heat, leaving discarded races out', () => {
    expect(otherRaces(view, names)).toEqual([
      {
        heat: 'q-1',
        label: 'Qualifying Heat 1',
        races: [{ race: 'q-1#2', name: 'Race 2', state: 'Saved' }]
      }
    ]);
  });

  it('lists discarded races too when asked, the newest race of a heat first', () => {
    expect(otherRaces(view, names, { discarded: true })).toEqual([
      {
        heat: 'q-1',
        label: 'Qualifying Heat 1',
        races: [
          { race: 'q-1#3', name: 'Race 3', state: 'Discarded' },
          { race: 'q-1#2', name: 'Race 2', state: 'Saved' }
        ]
      }
    ]);
  });
});

describe('the list of every other race', () => {
  // The log holds the heats' races mixed together, and Heat 2 raced first.
  const view = eventView({
    phases,
    races: [
      race('q-2', 1, 'Saved'),
      race('q-1', 1, 'Saved'),
      race('q-1', 2, 'Discarded', { discard_reason: 'FalseStart' }),
      race('q-2', 2, 'Saved'),
      race('q-1', 3, 'Saved'),
      race('q-1', 4, 'Running')
    ]
  });
  const ids = (groups: ReturnType<typeof otherRaces>) =>
    groups.map((entry) => [entry.heat, entry.races.map((r) => r.race)]);

  it("keeps the heats in the event's order, and each heat's races newest first", () => {
    expect(ids(otherRaces(view, names))).toEqual([
      ['q-1', ['q-1#4', 'q-1#3', 'q-1#1']],
      ['q-2', ['q-2#2', 'q-2#1']]
    ]);
  });

  it('numbers a race by its place in its heat, so a hidden discarded race keeps its number', () => {
    const [first] = otherRaces(view, names);
    expect(first.races.map((r) => r.name)).toEqual(['Race 4', 'Race 3', 'Race 1']);
    const [all] = otherRaces(view, names, { discarded: true });
    expect(all.races.map((r) => r.name)).toEqual(['Race 4', 'Race 3', 'Race 2', 'Race 1']);
  });

  it('says what state each race is in, with why it was discarded', () => {
    const [all] = otherRaces(view, names, { discarded: true });
    expect(all.races.map((r) => r.state)).toEqual([
      'Racing',
      'Saved',
      'Discarded: false start',
      'Saved'
    ]);
  });

  it('narrows the list to the heats asked for', () => {
    expect(ids(otherRaces(view, names, { heats: new Set(['q-2']) }))).toEqual([
      ['q-2', ['q-2#2', 'q-2#1']]
    ]);
    expect(ids(otherRaces(view, names, { heats: new Set(['q-1', 'q-2']) }))).toEqual(
      ids(otherRaces(view, names))
    );
    expect(otherRaces(view, names, { heats: new Set() })).toEqual([]);
    expect(otherRaces(view, names, { heats: new Set(['quali']) })).toEqual([]);
  });

  it('applies both parts of the filter together', () => {
    expect(ids(otherRaces(view, names, { heats: new Set(['q-1']), discarded: true }))).toEqual([
      ['q-1', ['q-1#4', 'q-1#3', 'q-1#2', 'q-1#1']]
    ]);
  });

  it('leaves out a heat with no race to list', () => {
    const onlyDiscarded = eventView({
      phases,
      races: [race('q-1', 1, 'Discarded'), race('q-2', 1, 'Saved')]
    });
    expect(ids(otherRaces(onlyDiscarded, names))).toEqual([['q-2', ['q-2#1']]]);
    expect(otherRaces(eventView({ phases }), names)).toEqual([]);
  });

  it('still lists the races of a heat that is no longer among the phases, after the others', () => {
    const orphaned = eventView({
      phases,
      races: [race('gone-9z', 1, 'Saved'), race('q-1', 1, 'Saved')]
    });
    const groups = otherRaces(orphaned, names);
    expect(ids(groups)).toEqual([
      ['q-1', ['q-1#1']],
      ['gone-9z', ['gone-9z#1']]
    ]);
    // Its label is words, never the heat's id.
    expect(groups[1].label).toBe('Unknown phase');
  });
});

describe('the race the Marshal page opens on', () => {
  it('is the first race on the to-do list when there is one', () => {
    const view = eventView({
      phases,
      races: [
        race('q-1', 1, 'Saved'),
        race('q-1', 2, 'Saved', { needs_marshal: true }),
        race('q-2', 1, 'Saved', { needs_marshal: true }),
        race('q-2', 2, 'Saved')
      ]
    });
    expect(defaultRace(view, names)).toBe('q-1#2');
  });

  it('is a race with an open protest before a newer race with nothing against it', () => {
    const view = eventView({
      phases,
      races: [race('q-1', 1, 'Saved'), race('q-1', 2, 'Saved')],
      protests: [protest('pr-1', 'q-1#1')]
    });
    expect(defaultRace(view, names)).toBe('q-1#1');
    const resolved = { ...view, protests: [protest('pr-1', 'q-1#1', { outcome: 'Denied' })] };
    expect(defaultRace(resolved, names)).toBe('q-1#2');
  });

  it('is the newest race that was not discarded when nothing needs a look', () => {
    const view = eventView({
      phases,
      races: [
        race('q-1', 1, 'Saved'),
        race('q-2', 1, 'Saved'),
        race('q-1', 2, 'Discarded', { needs_marshal: true })
      ]
    });
    expect(defaultRace(view, names)).toBe('q-2#1');
  });

  it('is nothing before any race is flown, or when every race was discarded', () => {
    expect(defaultRace(eventView({ phases }), names)).toBeUndefined();
    expect(
      defaultRace(eventView({ phases, races: [race('q-1', 1, 'Discarded')] }), names)
    ).toBeUndefined();
  });
});

describe('locks and rulings', () => {
  it('finds the phase that carries the lock, at the heat or above it', () => {
    const locked = [
      group('quali', 'Qualifying', undefined, { locked: true, locked_here: true }),
      heat('q-1', 'Qualifying Heat 1', [], { parent: 'quali', locked: true })
    ];
    expect(lockedBy(locked, 'q-1')).toBe('quali');
    expect(lockedBy(phases, 'q-1')).toBeUndefined();
    expect(lockedBy(phases, 'gone')).toBeUndefined();
  });

  it('allows rulings on a stopped or saved race that is not locked', () => {
    expect(canRule(race('q-1', 1, 'Saved'))).toBe(true);
    expect(canRule(race('q-1', 1, 'Stopped'))).toBe(true);
    expect(canRule(race('q-1', 1, 'Saved', { locked: true }))).toBe(false);
    expect(canRule(race('q-1', 1, 'Running'))).toBe(false);
    expect(canRule(race('q-1', 1, 'Discarded'))).toBe(false);
  });
});

describe('words', () => {
  it('says why a crossing does not count', () => {
    expect(uncountedLabel('Removed')).toBe('Removed by a marshal.');
    expect(uncountedLabel('Removed', 'FalseDetection')).toBe(
      'Removed by a marshal: false detection.'
    );
    expect(uncountedLabel('UnderMinLap')).toContain('minimum lap time');
    expect(uncountedLabel('BeforeStart')).toBe('Before the start.');
  });

  it('names a protest by its state', () => {
    expect(protestStateLabel(protest('a', 'r'))).toBe('Open');
    expect(protestStateLabel(protest('a', 'r', { outcome: 'Upheld' }))).toBe('Upheld');
  });
});

describe('lap rows', () => {
  const seat: RaceSeatView = raceSeat(0, 'p-1a', {
    hole_shot: { crossing: 10, at: 1 * S },
    laps: [lap(11, 1 * S, 4 * S), lap(12, 4 * S, 6 * S, true), lap(13, 6 * S, 8 * S)],
    best_lap_micros: 2 * S,
    uncounted: [{ crossing: 14, at: 8.2 * S, why: 'UnderMinLap' }]
  });

  it('lists the hole shot, numbers the laps, and gives a restart no number and no time', () => {
    expect(lapRows(seat)).toEqual([
      { kind: 'holeshot', crossing: 10, at: 1 * S, best: false },
      { kind: 'lap', crossing: 11, at: 4 * S, number: 1, micros: 3 * S, best: false },
      { kind: 'restart', crossing: 12, at: 6 * S, best: false },
      { kind: 'lap', crossing: 13, at: 8 * S, number: 2, micros: 2 * S, best: true }
    ]);
    expect(countedLaps(seat)).toBe(2);
  });

  it('marks only one lap as best when two tie', () => {
    const tied = raceSeat(0, 'p-1a', {
      laps: [lap(1, 0, S), lap(2, S, 2 * S)],
      best_lap_micros: S
    });
    expect(lapRows(tied).map((row) => row.best)).toEqual([true, false]);
  });

  it('marks the start and every crossing for the trace, in time order', () => {
    expect(traceMarks(seat, 0).map((mark) => [mark.kind, mark.text, mark.crossing])).toEqual([
      ['start', 'Start', undefined],
      ['holeshot', 'HS', 10],
      ['lap', '1', 11],
      ['restart', 'R', 12],
      ['lap', '2', 13],
      ['uncounted', '×', 14]
    ]);
    expect(traceMarks(seat)[0].kind).toBe('holeshot');
  });
});

describe('moving a crossing', () => {
  const seat: RaceSeatView = raceSeat(0, 'p-1a', {
    hole_shot: { crossing: 10, at: 1 * S },
    laps: [lap(11, 1 * S, 4 * S), lap(12, 4 * S, 6 * S, true), lap(13, 6 * S, 8 * S)]
  });

  it('shows the lap the crossing ends and the lap after it', () => {
    expect(movePreview(seat, 11, 3.5 * S)).toEqual({
      name: 'lap 1',
      from: 4 * S,
      // The row after lap 1 is a restart, which has no time to show.
      laps: [{ name: 'lap 1', micros: 2.5 * S }]
    });
    // The hole shot ends no lap, so only the first lap changes.
    expect(movePreview(seat, 10, 1.5 * S)).toEqual({
      name: 'the hole shot',
      from: 1 * S,
      laps: [{ name: 'lap 1', micros: 2.5 * S }]
    });
    // The last lap has no lap after it.
    expect(movePreview(seat, 13, 9 * S)?.laps).toEqual([{ name: 'lap 2', micros: 3 * S }]);
  });

  it('gives no times when the move passes another crossing, and nothing for a stranger', () => {
    expect(movePreview(seat, 11, 7 * S)).toEqual({ name: 'lap 1', from: 4 * S, laps: [] });
    expect(movePreview(seat, 99, 2 * S)).toBeUndefined();
  });
});

describe('times', () => {
  const seat = raceSeat(0, 'p-1a', {
    hole_shot: { crossing: 10, at: 105 * S },
    laps: [lap(11, 105 * S, 108 * S)]
  });
  const signal = { adapter: 'gate-x1', seat: '0', start_at: 100 * S, chunks: [], thresholds: [] };

  it("counts from the race's start on the timer when the Director measured it", () => {
    const onGate = { ...seat, adapter: 'gate-x1', seat: '0' };
    expect(timeBase(race('q-1', 1, 'Saved'), onGate, signal)).toEqual({
      at: 100 * S,
      words: 'into the race'
    });
    expect(signalForSeat([signal], onGate)).toBe(signal);
    expect(signalForSeat([signal], seat)).toBeUndefined();
  });

  it("counts a bench seat from the race's own start time", () => {
    expect(timeBase(race('q-1', 1, 'Saved', { started_at: 90 * S }), seat)).toEqual({
      at: 90 * S,
      words: 'into the race'
    });
  });

  it('falls back to the first crossing, and to nothing when the seat has none', () => {
    const onGate = { ...seat, adapter: 'gate-x1' };
    expect(timeBase(race('q-1', 1, 'Saved', { started_at: 90 * S }), onGate)).toEqual({
      at: 105 * S,
      words: 'after the first crossing'
    });
    expect(
      timeBase(race('q-1', 1, 'Saved'), raceSeat(0, 'p-1a', { adapter: 'gate-x1' }))
    ).toBeUndefined();
  });

  it('writes a time as seconds from the base and reads it back exactly', () => {
    expect(formatOffset(112_345_678, 100 * S)).toBe('12.346');
    expect(formatOffset(99.5 * S, 100 * S)).toBe('-0.500');
    expect(parseOffset('12.345678', 100 * S)).toBe(112_345_678);
    expect(parseOffset(' 3,5 ', 0)).toBe(3_500_000);
    expect(parseOffset('7', 10)).toBe(7_000_010);
    expect(parseOffset('', 0)).toBeUndefined();
    expect(parseOffset('-1', 0)).toBeUndefined();
    expect(parseOffset('abc', 0)).toBeUndefined();
  });
});

describe('a race on more than one start/finish timer', () => {
  const MAIN = 'main-a1b2';
  const BACKUP = 'backup-c3d4';
  const SPARE = 'spare-e5f6';
  const timing = (alternates: string[], splits: string[] = []) => ({
    primary: MAIN,
    alternates,
    splits,
    traps: [],
    speed_unit: 'Kmh' as const,
    lap_timer: MAIN
  });
  const onTimers = (alternates: string[], splits: string[] = []) =>
    race('q-1', 1, 'Saved', { timing: timing(alternates, splits) });

  it('offers the primary, then its alternates in their order', () => {
    expect(marshalTimers(onTimers([BACKUP]))).toEqual([MAIN, BACKUP]);
    expect(marshalTimers(onTimers([SPARE, BACKUP]))).toEqual([MAIN, SPARE, BACKUP]);
  });

  it('offers nothing to pick for a race on one timer, or none, or no race', () => {
    expect(marshalTimers(undefined)).toEqual([]);
    expect(marshalTimers(race('q-1', 1, 'Saved'))).toEqual([]);
    expect(marshalTimers(onTimers([]))).toEqual([]);
  });

  it('offers nothing for split gates alone: a pass at one is never a lap', () => {
    expect(marshalTimers(onTimers([], ['Far end', 'Tree']))).toEqual([]);
    // With an alternate, the split gates still add nothing.
    expect(marshalTimers(onTimers([BACKUP], ['Far end']))).toEqual([MAIN, BACKUP]);
  });

  const timerNames = {
    timer: (id: string) =>
      ({ [MAIN]: 'Gate', [BACKUP]: 'Gate backup', [SPARE]: 'Spare' })[id] ?? '?'
  };
  const switched = (to: string, over: object = {}) =>
    race('q-1', 1, 'Saved', {
      timing: { ...timing([BACKUP, SPARE]), lap_timer: to, ...over }
    });

  it('says which timer the laps are counted from, and nothing for a race on one timer', () => {
    expect(countedTimer(onTimers([BACKUP]))).toBe(MAIN);
    expect(countedTimer(switched(BACKUP))).toBe(BACKUP);
    expect(countedTimer(race('q-1', 1, 'Saved'))).toBeUndefined();
    expect(countedTimer(undefined)).toBeUndefined();
  });

  it('labels each timer in the picker by name and part, and marks the counted one', () => {
    const on = onTimers([BACKUP, SPARE]);
    expect([MAIN, BACKUP, SPARE].map((id) => marshalTimerLabel(on, timerNames, id))).toEqual([
      'Gate (Primary) · counted',
      'Gate backup (Alternate)',
      'Spare (Alternate 2)'
    ]);
    const moved = switched(SPARE);
    expect([MAIN, BACKUP, SPARE].map((id) => marshalTimerLabel(moved, timerNames, id))).toEqual([
      'Gate (Primary)',
      'Gate backup (Alternate)',
      'Spare (Alternate 2) · counted'
    ]);
  });

  it('puts the hit rate of each timer in one line, in the order given, by name', () => {
    const on = switched(MAIN, {
      heard: [
        { timer: MAIN, heard: 58, passes: 60 },
        { timer: BACKUP, heard: 60, passes: 60 }
      ]
    });
    expect(hitRateLine(on, timerNames)).toBe('Gate 58/60 · Gate backup 60/60');
  });

  it('has no hit rate line when the Director gives none', () => {
    expect(hitRateLine(onTimers([BACKUP]), timerNames)).toBe('');
    expect(hitRateLine(switched(MAIN, { heard: [] }), timerNames)).toBe('');
    expect(hitRateLine(race('q-1', 1, 'Saved'), timerNames)).toBe('');
  });

  it('lists a seat’s missed passes earliest first, without changing the seat', () => {
    const missed = [
      { crossing: 31, at: 27 * S, timer: SPARE },
      { crossing: 30, at: 25 * S, timer: BACKUP }
    ];
    const seat = raceSeat(0, 'p-1a', { missed });
    expect(missedPasses(seat).map((pass) => pass.crossing)).toEqual([30, 31]);
    expect(seat.missed.map((pass) => pass.crossing)).toEqual([31, 30]);
    expect(missedPasses(raceSeat(0, 'p-1a'))).toEqual([]);
  });

  describe('a seat as another timer heard it', () => {
    const counted = raceSeat(0, 'p-1a', {
      adapter: MAIN,
      seat: '0',
      finish: 1,
      hole_shot: { crossing: 10, at: 1 * S },
      laps: [lap(11, 1 * S, 11 * S), lap(12, 11 * S, 19 * S)],
      uncounted: [{ crossing: 14, at: 30 * S, why: 'Removed' }],
      best_lap_micros: 8 * S,
      total_micros: 18 * S,
      missed: [{ crossing: 43, at: 25 * S, timer: BACKUP }],
      other_timers: [
        {
          timer: BACKUP,
          hole_shot: { crossing: 40, at: 1 * S },
          laps: [
            lap(41, 1 * S, 11 * S),
            lap(42, 11 * S, 18 * S),
            lap(43, 18 * S, 19 * S, true),
            lap(44, 19 * S, 31 * S)
          ],
          uncounted: [{ crossing: 45, at: 31 * S, why: 'UnderMinLap' }]
        },
        { timer: SPARE, laps: [], uncounted: [] }
      ]
    });

    it('carries that timer’s hole shot, laps and uncounted crossings in place of the seat’s', () => {
      const seen = seatAsHeardBy(counted, BACKUP);
      expect(seen.hole_shot).toEqual({ crossing: 40, at: 1 * S });
      expect(seen.laps.map((l) => l.crossing)).toEqual([41, 42, 43, 44]);
      expect(seen.uncounted.map((c) => c.crossing)).toEqual([45]);
      // Still the same seat and pilot.
      expect(seen).toMatchObject({ adapter: MAIN, seat: '0', pilot: 'p-1a' });
    });

    it('has its own best lap, a restart left out, and no place, total or missed pass', () => {
      const seen = seatAsHeardBy(counted, BACKUP);
      expect(seen.best_lap_micros).toBe(7 * S);
      expect(seen).not.toHaveProperty('finish');
      expect(seen).not.toHaveProperty('total_micros');
      expect(seen.missed).toEqual([]);
      expect(countedLaps(seen)).toBe(3);
    });

    it('is a seat with no laps for a timer that heard nothing, or is not one of the race’s', () => {
      for (const timer of [SPARE, 'gone-0000']) {
        const seen = seatAsHeardBy(counted, timer);
        expect(seen).not.toHaveProperty('hole_shot');
        expect(seen.laps).toEqual([]);
        expect(seen.uncounted).toEqual([]);
        expect(seen.best_lap_micros).toBeUndefined();
        expect(lapRows(seen)).toEqual([]);
      }
    });

    it('leaves the counted seat as it was', () => {
      const before = JSON.stringify(counted);
      seatAsHeardBy(counted, BACKUP);
      expect(JSON.stringify(counted)).toBe(before);
    });
  });

  describe('the signal for a seat', () => {
    const trace = (over: Partial<SeatSignal>): SeatSignal => ({
      adapter: MAIN,
      seat: '0',
      chunks: [],
      thresholds: [],
      ...over
    });
    // Two seats on the primary, and what each alternate heard on the same two seats. The
    // alternates' own handles differ from the primary's, to show which one is matched on.
    const own0 = trace({ adapter: MAIN, seat: '0', start_at: 100 * S });
    const own1 = trace({ adapter: MAIN, seat: '1', start_at: 100 * S });
    const backup0 = trace({ adapter: BACKUP, seat: 'a', stands_for: '0', start_at: 100 * S });
    const backup1 = trace({ adapter: BACKUP, seat: 'b', stands_for: '1', start_at: 100 * S });
    const spare1 = trace({ adapter: SPARE, seat: '0', stands_for: '1' });
    // Alternates first, so a match by place in the list cannot pass.
    const signals = [spare1, backup1, backup0, own1, own0];
    const seat0: RaceSeatView = raceSeat(0, 'p-1a', { adapter: MAIN, seat: '0' });
    const seat1: RaceSeatView = raceSeat(1, 'p-2b', { adapter: MAIN, seat: '1' });

    it('is its own timer’s when no other timer is asked for', () => {
      expect(signalForSeat(signals, seat0)).toBe(own0);
      expect(signalForSeat(signals, seat1)).toBe(own1);
      expect(signalForSeat(signals, seat0, undefined)).toBe(own0);
    });

    it('is still its own when the timer asked for is the seat’s own, the primary', () => {
      expect(signalForSeat(signals, seat0, MAIN)).toBe(own0);
      expect(signalForSeat(signals, seat1, MAIN)).toBe(own1);
    });

    it('is the alternate’s for the seat it stands for, found by the primary’s seat', () => {
      expect(signalForSeat(signals, seat0, BACKUP)).toBe(backup0);
      expect(signalForSeat(signals, seat1, BACKUP)).toBe(backup1);
      expect(signalForSeat(signals, seat1, SPARE)).toBe(spare1);
    });

    it('is nothing when the alternate logged no signal for that seat: never another timer’s', () => {
      // Spare has a seat with the handle "0", but it stands for seat "1".
      expect(signalForSeat(signals, seat0, SPARE)).toBeUndefined();
      expect(signalForSeat(signals, seat0, 'gone-0000')).toBeUndefined();
      expect(signalForSeat([own0, own1], seat0, BACKUP)).toBeUndefined();
    });

    it('never takes a stand-in signal for the seat’s own', () => {
      // A second start/finish timer of the same kind can carry the same seat handles. Only
      // the signal that stands for nothing is the seat's own.
      const sameHandles = trace({ adapter: MAIN, seat: '0', stands_for: '0' });
      expect(signalForSeat([sameHandles, own0], seat0)).toBe(own0);
      expect(signalForSeat([sameHandles], seat0)).toBeUndefined();
      expect(signalForSeat([backup0, backup1], seat0)).toBeUndefined();
    });

    it('is nothing before the signal is read', () => {
      expect(signalForSeat(undefined, seat0)).toBeUndefined();
      expect(signalForSeat(undefined, seat0, BACKUP)).toBeUndefined();
      expect(signalForSeat([], seat0, BACKUP)).toBeUndefined();
    });
  });
});

describe('what holds a lock up', () => {
  const day = (races: Parameters<typeof eventView>[0]['races'], protests: ProtestView[] = []) =>
    eventView({ phases, races, protests });

  it('is nothing when every race is saved, looked at and free of protests', () => {
    const view = day([race('q-1', 1, 'Saved'), race('q-2', 1, 'Saved')]);
    expect(lockBlockers(view, names, 'quali')).toEqual([]);
    expect(lockRefusal(view, names, 'quali')).toBeUndefined();
  });

  it('names each race that needs a look, has an open protest, or is not decided', () => {
    const view = day(
      [
        race('q-1', 1, 'Saved', { needs_marshal: true }),
        race('q-1', 2, 'Stopped'),
        race('q-2', 1, 'Saved'),
        race('q-2', 2, 'Running')
      ],
      [protest('pr-1', 'q-2#1')]
    );
    expect(lockBlockers(view, names, 'quali')).toEqual([
      'Qualifying Heat 1 · race 1 needs a look.',
      'Qualifying Heat 1 · race 2 is not saved or discarded yet.',
      'Qualifying Heat 2 · race 1 has an open protest.',
      'Qualifying Heat 2 · race 2 is not saved or discarded yet.'
    ]);
    expect(lockRefusal(view, names, 'quali')).toBe(
      'Not locked. Qualifying Heat 1 · race 1 needs a look. And 3 more.'
    );
  });

  it('looks only at the races at or beneath the phase', () => {
    const view = day([race('q-1', 1, 'Saved', { needs_marshal: true }), race('q-2', 1, 'Saved')]);
    expect(lockBlockers(view, names, 'q-2')).toEqual([]);
    expect(lockRefusal(view, names, 'q-1')).toBe(
      'Not locked. Qualifying Heat 1 · race 1 needs a look.'
    );
  });

  it('is not held up by a discarded race, whatever was on it', () => {
    const view = day(
      [race('q-1', 1, 'Discarded', { needs_marshal: true })],
      [protest('pr-1', 'q-1#1')]
    );
    expect(lockBlockers(view, names, 'quali')).toEqual([]);
  });

  it('a race needs a look only while it is saved and flagged', () => {
    expect(needsLook({ state: 'Saved', needs_marshal: true })).toBe(true);
    expect(needsLook({ state: 'Saved', needs_marshal: false })).toBe(false);
    expect(needsLook({ state: 'Discarded', needs_marshal: true })).toBe(false);
  });
});
