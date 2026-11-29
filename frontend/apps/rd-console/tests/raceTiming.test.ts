/**
 * A race on more than one timer, as the Run and Marshal pages show it (docs/primitives.md
 * §12.1): the lap an alternate timer stood in for, split times, speeds, and the fastest pass
 * through each trap. And the other half of the promise: a race on one timer shows none of it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type {
  AlternateCrossingView,
  EventMeta,
  EventView,
  LapSplitsView,
  LapView,
  Pilot,
  RaceSeatView,
  RaceTimingView,
  RaceView,
  SeatSignal,
  SpeedUnit
} from '@gridfpv/types';
import { lapRows, traceMarks } from '../src/lib/marshal.js';
import { buildNames } from '../src/lib/names.js';
import {
  allLapRows,
  filterLapRows,
  lapColumns,
  lapInTheAir,
  raceSeatRows,
  seatTiming,
  trapBestRows
} from '../src/lib/run.js';
import MarshalPage from '../src/screens/MarshalPage.svelte';
import MarshalSeat from '../src/screens/MarshalSeat.svelte';
import RunAllLaps from '../src/screens/RunAllLaps.svelte';
import RunPage from '../src/screens/RunPage.svelte';
import RunSeatCard from '../src/screens/RunSeatCard.svelte';
import { eventView, heat, race, raceSeat, timerView } from './competition.js';
import { openLive } from './support.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const S = 1_000_000;
const EVENT: EventMeta = { id: 'evt-77', name: 'Club Night', created_at: 0, persistent: true };
const HEAT = 'quali-x9z1';
const MAIN = 'main-a1b2';
const BACKUP = 'backup-c3d4';
const SPARE = 'spare-e5f6';
const PILOTS: Pilot[] = [
  { id: 'p-1a', callsign: 'Ace', vtx_types: [] },
  { id: 'p-2b', callsign: 'Bee', vtx_types: [] },
  { id: 'p-3c', callsign: 'Cat', vtx_types: [] }
];
const TIMERS = [
  timerView(MAIN, 'Main', 2),
  timerView(BACKUP, 'Backup', 2),
  timerView(SPARE, 'Spare', 2)
];
const PHASES = [heat(HEAT, 'Qualifying Heat 1', ['p-1a', 'p-2b'])];
const names = buildNames(PHASES, PILOTS, TIMERS);

/** Every raw handle in these fixtures. None may be on a page, in words or in a tooltip. */
const RAW = [HEAT, '#1', MAIN, BACKUP, SPARE, 'p-1a', 'p-2b', 'p-3c', EVENT.id];
function expectNoRawIds() {
  const text = document.body.textContent ?? '';
  for (const raw of RAW) expect(text).not.toContain(raw);
  for (const element of document.body.querySelectorAll('[aria-label], [title]')) {
    const words = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`;
    for (const raw of RAW) expect(words).not.toContain(raw);
  }
}

/** An element's words, with every run of white space as one space. */
const words = (element: Element | null | undefined): string =>
  (element?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** Two split gates and three traps. Nobody flies through "Back" in these tests. */
const timing = (unit: SpeedUnit = 'Kmh', over: Partial<RaceTimingView> = {}): RaceTimingView => ({
  primary: MAIN,
  alternates: [BACKUP, SPARE],
  splits: ['Far end', 'Tree'],
  traps: [
    { name: 'Straight', from: 0, to: 1, distance_mm: 25_000 },
    { name: 'Back', from: 1, to: 2, distance_mm: 12_500 },
    { name: 'Home', from: 2, to: 0, distance_mm: 40_000 }
  ],
  speed_unit: unit,
  ...over
});

const flownLap = (crossing: number, from: number, to: number): LapView => ({
  crossing,
  started_at: from * S,
  ended_at: to * S,
  micros: (to - from) * S,
  restart: false,
  timer_restarted: false
});

/** A lap's splits (`[gate, seconds from the lap's start]`) and speeds (`[trap, mm/s]`). */
const lapSplits = (
  crossing: number | undefined,
  startedAt: number,
  splits: [number, number][],
  speeds: [number, number][] = []
): LapSplitsView => ({
  ...(crossing === undefined ? {} : { crossing }),
  started_at: startedAt * S,
  splits: splits.map(([gate, seconds]) => ({
    gate,
    at: (startedAt + seconds) * S,
    micros: seconds * S
  })),
  speeds: speeds.map(([trap, mm_per_s]) => ({ trap, micros: 1, mm_per_s }))
});

const heard = (
  crossing: number,
  at: number,
  used: AlternateCrossingView['used'],
  adapter = BACKUP
): AlternateCrossingView => ({ crossing, at: at * S, adapter, used });

/**
 * Ace, on the main timer's first seat.
 *
 * - The hole shot (crossing 10): only Backup heard it.
 * - Lap 1 (crossing 11, 10 s): both timers heard it. Both split gates, Straight at 20 m/s
 *   (72.0 km/h, 44.7 mph) and Home at 10 m/s (36.0 km/h, 22.4 mph).
 * - Lap 2 (crossing 12, 8 s, the best): only Backup heard it. The Far end gate missed the
 *   pilot, so there is no Far end split and no Straight speed. Home at 15 m/s (54.0 km/h,
 *   33.6 mph).
 * - The lap in the air: Far end at 2.5 s, Straight at 25 m/s (90.0 km/h, 55.9 mph).
 * - Crossing 13 from Spare did not count.
 */
const ace = (over: Partial<RaceSeatView> = {}): RaceSeatView =>
  raceSeat(0, 'p-1a', {
    adapter: MAIN,
    seat: '0',
    finish: 1,
    hole_shot: { crossing: 10, at: 1 * S },
    laps: [flownLap(11, 1, 11), flownLap(12, 11, 19)],
    best_lap_micros: 8 * S,
    total_micros: 18 * S,
    alternates: [
      heard(10, 1, 'Counted'),
      heard(11, 11, 'Seconded'),
      heard(12, 19, 'Counted'),
      heard(13, 19.2, 'Uncounted', SPARE)
    ],
    splits: [
      lapSplits(
        11,
        1,
        [
          [1, 3],
          [2, 7]
        ],
        [
          [0, 20_000],
          [2, 10_000]
        ]
      ),
      lapSplits(12, 11, [[2, 6.5]], [[2, 15_000]]),
      lapSplits(undefined, 19, [[1, 2.5]], [[0, 25_000]])
    ],
    ...over
  });

/** Bee, on the second seat: one lap the primary heard, Straight at 22 m/s (79.2 km/h). */
const bee = (over: Partial<RaceSeatView> = {}): RaceSeatView =>
  raceSeat(1, 'p-2b', {
    adapter: MAIN,
    seat: '1',
    finish: 2,
    hole_shot: { crossing: 20, at: 2 * S },
    laps: [flownLap(21, 2, 11)],
    best_lap_micros: 9 * S,
    alternates: [heard(20, 2, 'Seconded'), heard(21, 11, 'Seconded')],
    splits: [lapSplits(21, 2, [], [[0, 22_000]])],
    ...over
  });

const timedRace = (unit: SpeedUnit = 'Kmh', over: Partial<RaceView> = {}): RaceView =>
  race(HEAT, 1, 'Running', {
    started_at: 0,
    timing: timing(unit),
    seats: [ace(), bee()],
    ...over
  });

/** The same two seats and laps on one timer: nothing an alternate, split gate or trap gave. */
const plainRace = (over: Partial<RaceView> = {}): RaceView =>
  race(HEAT, 1, 'Running', {
    started_at: 0,
    seats: [ace({ alternates: [], splits: [] }), bee({ alternates: [], splits: [] })],
    ...over
  });

// ── The pure helpers ────────────────────────────────────────────────────────

describe('a seat card’s split and speed line', () => {
  it('is not there for a race on one timer', () => {
    const plain = plainRace();
    expect(seatTiming(plain, plain.seats[0], plain.seats[0].laps)).toBeUndefined();
  });

  it('is not there for a race whose only other timers are alternates', () => {
    const backedUp = timedRace('Kmh', { timing: timing('Kmh', { splits: [], traps: [] }) });
    // Even with splits in the view, a race that names no gate and no trap shows none.
    expect(seatTiming(backedUp, backedUp.seats[0], backedUp.seats[0].laps)).toBeUndefined();
  });

  it('is not there until the seat has a split or a speed', () => {
    const on = timedRace();
    const fresh = raceSeat(0, 'p-1a', { adapter: MAIN, seat: '0' });
    expect(seatTiming(on, fresh, [])).toBeUndefined();
    // A lap in the air that no gate has heard yet says nothing either.
    const started = raceSeat(0, 'p-1a', { splits: [lapSplits(undefined, 1, [])] });
    expect(seatTiming(on, started, [])).toBeUndefined();
  });

  it('has the latest split and speed of the lap in the air, and the last lap’s speeds', () => {
    const on = timedRace();
    expect(seatTiming(on, on.seats[0], on.seats[0].laps)).toEqual({
      split: { gate: 1, name: 'Far end', micros: 2.5 * S, sectorMicros: 2.5 * S },
      speed: { trap: 0, name: 'Straight', text: '90.0 km/h', mmPerS: 25_000 },
      last: [{ trap: 2, name: 'Home', text: '54.0 km/h', mmPerS: 15_000 }]
    });
  });

  it('shows the latest gate, not the first, once the pilot is past two', () => {
    const on = timedRace();
    const seat = ace({
      splits: [
        lapSplits(
          undefined,
          19,
          [
            [1, 2.5],
            [2, 5.25]
          ],
          [
            [0, 25_000],
            [1, 30_000]
          ]
        )
      ]
    });
    const line = seatTiming(on, seat, seat.laps);
    expect(line?.split).toMatchObject({ name: 'Tree', micros: 5.25 * S });
    // "Back" ends at the Tree gate, further round than "Straight", so it is the latest.
    expect(line?.speed).toMatchObject({ name: 'Back', text: '108 km/h' });
    // The last finished lap (crossing 12) has no splits in this view, so no speed.
    expect(line?.last).toEqual([]);
  });

  it('has only the last lap’s speeds when no lap is in the air, every trap of that lap', () => {
    const on = timedRace('Mph');
    const seat = ace({ laps: [flownLap(11, 1, 11)], splits: ace().splits.slice(0, 1) });
    expect(seatTiming(on, seat, seat.laps)).toEqual({
      last: [
        { trap: 0, name: 'Straight', text: '44.7 mph', mmPerS: 20_000 },
        { trap: 2, name: 'Home', text: '22.4 mph', mmPerS: 10_000 }
      ]
    });
  });

  it('a lap in the air whose first gate missed the pilot shows the gate that heard them', () => {
    const on = timedRace();
    const seat = ace({ splits: [lapSplits(undefined, 19, [[2, 6]])] });
    const line = seatTiming(on, seat, []);
    expect(line?.split).toMatchObject({ gate: 2, name: 'Tree', micros: 6 * S });
    expect(line?.speed).toBeUndefined();
    expect(line).not.toHaveProperty('speed');
  });
});

describe('the lap in the air', () => {
  const air = ace().splits[2];

  it('is the seat’s unfinished lap while the race is on', () => {
    expect(air.crossing).toBeUndefined();
    expect(lapInTheAir({ state: 'Running' }, ace())).toEqual(air);
    // A caller that does not say how the race stands gets the lap, as before.
    expect(lapInTheAir({}, ace())).toEqual(air);
  });

  it('is nothing once the race is over: stopped, saved or thrown out', () => {
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      expect(lapInTheAir({ state }, ace())).toBeUndefined();
    }
  });

  it('is nothing for a seat with only finished laps', () => {
    expect(lapInTheAir({ state: 'Running' }, bee())).toBeUndefined();
  });

  it('on an open seat a pilot holds, is theirs only when the Director says so', () => {
    const left = ace({ pilot: undefined, holder: 'p-3c' });
    // Left in the air by the pilot before: no pilot on it.
    expect(lapInTheAir({ state: 'Running' }, left, 'p-3c')).toBeUndefined();
    const own = ace({
      pilot: undefined,
      holder: 'p-3c',
      splits: [{ ...air, pilot: 'p-3c' }]
    });
    expect(lapInTheAir({ state: 'Running' }, own, 'p-3c')).toEqual({ ...air, pilot: 'p-3c' });
    // Somebody else's lap is not the holder's.
    expect(lapInTheAir({ state: 'Running' }, own, 'p-2b')).toBeUndefined();
    // And theirs is gone with the race too.
    expect(lapInTheAir({ state: 'Saved' }, own, 'p-3c')).toBeUndefined();
  });
});

describe('a seat card’s split and speed line once the race is over', () => {
  const full = {
    split: { gate: 1, name: 'Far end', micros: 2.5 * S, sectorMicros: 2.5 * S },
    speed: { trap: 0, name: 'Straight', text: '90.0 km/h', mmPerS: 25_000 },
    last: [{ trap: 2, name: 'Home', text: '54.0 km/h', mmPerS: 15_000 }]
  };
  const lastOnly = { last: [{ trap: 2, name: 'Home', text: '54.0 km/h', mmPerS: 15_000 }] };

  it('keeps the lap in the air while the race is running, and drops it once it is not', () => {
    const seat = ace();
    expect(seatTiming(timedRace('Kmh', { state: 'Running' }), seat, seat.laps)).toEqual(full);
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      const line = seatTiming(timedRace('Kmh', { state }), seat, seat.laps);
      expect(line).toEqual(lastOnly);
      expect(line).not.toHaveProperty('split');
      expect(line).not.toHaveProperty('speed');
    }
  });

  it('reads the lap in the air when it is not told how the race stands', () => {
    const seat = ace();
    expect(seatTiming({ timing: timing() }, seat, seat.laps)).toEqual(full);
  });

  it('has no line at all for a seat whose only gate was passed after the race', () => {
    const seat = ace({ laps: [], splits: [lapSplits(undefined, 1, [[1, 2.5]], [[0, 25_000]])] });
    expect(seatTiming(timedRace('Kmh', { state: 'Running' }), seat, [])).toMatchObject({
      split: { name: 'Far end' }
    });
    expect(seatTiming(timedRace('Kmh', { state: 'Saved' }), seat, [])).toBeUndefined();
  });

  it('for the pilot holding an open seat, shows the lap in the air only when it is theirs', () => {
    const on = timedRace();
    const air = ace().splits[2];
    const theirs = ace({ splits: [...ace().splits.slice(0, 2), { ...air, pilot: 'p-3c' }] });
    expect(seatTiming(on, theirs, theirs.laps, 'p-3c')).toEqual(full);
    expect(seatTiming(on, theirs, theirs.laps, 'p-2b')).toEqual(lastOnly);
    // No pilot on the lap: the pilot before them left it in the air.
    expect(seatTiming(on, ace(), ace().laps, 'p-3c')).toEqual(lastOnly);
  });
});

describe('a seat row of the Run page', () => {
  it('adds nothing for a race on one timer', () => {
    for (const row of raceSeatRows(plainRace(), names)) {
      expect(row).not.toHaveProperty('standIns');
      expect(row).not.toHaveProperty('holeShotStandIn');
      expect(row).not.toHaveProperty('timing');
    }
  });

  it('names the alternate that stood in, for the hole shot and for a lap, by the timer’s name', () => {
    const [first, second] = raceSeatRows(timedRace(), names);
    expect(first.holeShotStandIn).toBe('Backup');
    expect([...(first.standIns ?? [])]).toEqual([[12, 'Backup']]);
    expect(first.timing?.split?.name).toBe('Far end');
    // Bee's passes were all heard by the primary: seconded crossings mark nothing.
    expect(second).not.toHaveProperty('standIns');
    expect(second).not.toHaveProperty('holeShotStandIn');
    expect(second.timing).toEqual({
      last: [{ trap: 0, name: 'Straight', text: '79.2 km/h', mmPerS: 22_000 }]
    });
  });

  it('a crossing an alternate gave that did not count marks nothing', () => {
    const seat = ace({ alternates: [heard(12, 19, 'Uncounted'), heard(10, 1, 'Seconded')] });
    const [row] = raceSeatRows(timedRace('Kmh', { seats: [seat] }), names);
    expect(row).not.toHaveProperty('standIns');
    expect(row).not.toHaveProperty('holeShotStandIn');
  });

  it('on an open seat a pilot has taken, marks their laps but not the seat’s hole shot', () => {
    const open = ace({
      pilot: undefined,
      holder: 'p-3c',
      stints: [{ pilot: 'p-3c', open: true, laps: [flownLap(12, 11, 19)], best_lap_micros: 8 * S }]
    });
    const [row] = raceSeatRows(timedRace('Kmh', { seats: [open] }), names);
    expect(row.who).toBe('Cat');
    expect(row).not.toHaveProperty('holeShotStandIn');
    expect([...(row.standIns ?? [])]).toEqual([[12, 'Backup']]);
    // The last lap of the stint is crossing 12: its speed.
    expect(row.timing?.last.map((cell) => cell.text)).toEqual(['54.0 km/h']);
    // The lap in the air names no pilot: the pilot before Cat left it there. Not Cat's.
    expect(row.timing).not.toHaveProperty('split');
    expect(row.timing).not.toHaveProperty('speed');
  });

  it('on an open seat a pilot has taken, shows the lap in the air once it is their own', () => {
    const stints = [
      { pilot: 'p-3c', open: true, laps: [flownLap(12, 11, 19)], best_lap_micros: 8 * S }
    ];
    const air = ace().splits[2];
    const held = (pilot: string | undefined) =>
      raceSeatRows(
        timedRace('Kmh', {
          seats: [
            ace({
              pilot: undefined,
              holder: 'p-3c',
              stints,
              splits: [...ace().splits.slice(0, 2), { ...air, ...(pilot ? { pilot } : {}) }]
            })
          ]
        }),
        names
      )[0];
    expect(held('p-3c').who).toBe('Cat');
    expect(held('p-3c').timing).toEqual({
      split: { gate: 1, name: 'Far end', micros: 2.5 * S, sectorMicros: 2.5 * S },
      speed: { trap: 0, name: 'Straight', text: '90.0 km/h', mmPerS: 25_000 },
      last: [{ trap: 2, name: 'Home', text: '54.0 km/h', mmPerS: 15_000 }]
    });
    // A lap the Director gives to somebody else is not on Cat's card.
    expect(held('p-2b').timing).toEqual({
      last: [{ trap: 2, name: 'Home', text: '54.0 km/h', mmPerS: 15_000 }]
    });
    expect(held(undefined).timing).toEqual(held('p-2b').timing);
  });

  it('on an open seat nobody holds, shows the lap in the air as the seat’s', () => {
    const [row] = raceSeatRows(timedRace('Kmh', { seats: [ace({ pilot: undefined })] }), names);
    expect(row.open).toBe(true);
    expect(row.timing?.split?.name).toBe('Far end');
    expect(row.timing?.speed?.text).toBe('90.0 km/h');
  });

  it('shows no lap in the air on any card once the race is saved', () => {
    const [first, second] = raceSeatRows(timedRace('Kmh', { state: 'Saved' }), names);
    expect(first.timing).toEqual({
      last: [{ trap: 2, name: 'Home', text: '54.0 km/h', mmPerS: 15_000 }]
    });
    expect(second.timing).toEqual({
      last: [{ trap: 0, name: 'Straight', text: '79.2 km/h', mmPerS: 22_000 }]
    });
  });

  it('names a timer that is no longer in the directory as unknown, never by its id', () => {
    const gone = buildNames(PHASES, PILOTS, [timerView(MAIN, 'Main', 2)]);
    const [row] = raceSeatRows(timedRace(), gone);
    expect(row.holeShotStandIn).toBe('Unknown timer');
    expect([...(row.standIns ?? [])]).toEqual([[12, 'Unknown timer']]);
  });
});

describe('the All laps rows and columns', () => {
  it('have no split or speed column for a race on one timer, and rows with none', () => {
    const plain = plainRace();
    expect(lapColumns(plain)).toEqual({ splits: [], traps: [] });
    for (const row of allLapRows(plain, names)) {
      expect(row.splits).toEqual([]);
      expect(row.speeds).toEqual([]);
      expect(row).not.toHaveProperty('standIn');
    }
  });

  it('have a column for each split gate and each trap, flown or not, saying what a trap measures', () => {
    expect(lapColumns(timedRace())).toEqual({
      splits: [
        { gate: 1, name: 'Far end' },
        { gate: 2, name: 'Tree' }
      ],
      traps: [
        { trap: 0, name: 'Straight', stretch: 'Start/finish to Far end, 25 m' },
        { trap: 1, name: 'Back', stretch: 'Far end to Tree, 12.5 m' },
        { trap: 2, name: 'Home', stretch: 'Tree to Start/finish, 40 m' }
      ]
    });
  });

  it('give each lap its own splits, speeds and stand-in', () => {
    const rows = allLapRows(timedRace('Mph'), names);
    expect(rows.map((row) => `${row.who} ${row.number}`)).toEqual(['Ace 1', 'Ace 2', 'Bee 1']);
    expect(rows[0].splits.map((cell) => [cell.name, cell.micros, cell.sectorMicros])).toEqual([
      ['Far end', 3 * S, 3 * S],
      ['Tree', 7 * S, 4 * S]
    ]);
    expect(rows[0].speeds.map((cell) => [cell.name, cell.text])).toEqual([
      ['Straight', '44.7 mph'],
      ['Home', '22.4 mph']
    ]);
    expect(rows[0]).not.toHaveProperty('standIn');
    // The Far end gate missed lap 2: the Tree sector is measured from the lap's start.
    expect(rows[1].splits.map((cell) => [cell.name, cell.micros, cell.sectorMicros])).toEqual([
      ['Tree', 6.5 * S, 6.5 * S]
    ]);
    expect(rows[1].speeds.map((cell) => cell.text)).toEqual(['33.6 mph']);
    expect(rows[1].standIn).toBe('Backup');
    expect(rows[2].splits).toEqual([]);
    expect(rows[2].speeds.map((cell) => cell.text)).toEqual(['49.2 mph']);
    expect(rows[2]).not.toHaveProperty('standIn');
  });

  it('never list the lap in the air, and keep the splits when put fastest first', () => {
    const rows = allLapRows(timedRace(), names);
    expect(rows).toHaveLength(3);
    const fastest = filterLapRows(rows, { order: 'fastest' });
    expect(fastest[0].micros).toBe(8 * S);
    expect(fastest[0].standIn).toBe('Backup');
    expect(fastest[0].splits[0].name).toBe('Tree');
  });

  it('ignore splits in the view when the race names no timing', () => {
    // A view should never be like this; if one is, a one-timer race still shows nothing new.
    const odd = timedRace('Kmh', { timing: undefined });
    expect(allLapRows(odd, names).every((row) => row.splits.length + row.speeds.length === 0)).toBe(
      true
    );
  });
});

describe('the fastest through each trap, in words', () => {
  it('is empty for a race on one timer', () => {
    expect(trapBestRows(plainRace(), names)).toEqual([]);
  });

  it('is empty for a race with traps nobody has flown through yet', () => {
    const fresh = timedRace('Kmh', {
      seats: [ace({ splits: [], laps: [] }), bee({ splits: [], laps: [] })]
    });
    expect(trapBestRows(fresh, names)).toEqual([]);
  });

  it('names the trap, the speed in the race’s unit and the pilot, and leaves out a trap not flown', () => {
    expect(trapBestRows(timedRace(), names)).toEqual([
      {
        trap: 0,
        name: 'Straight',
        stretch: 'Start/finish to Far end, 25 m',
        speed: '90.0 km/h',
        who: 'Ace'
      },
      {
        trap: 2,
        name: 'Home',
        stretch: 'Tree to Start/finish, 40 m',
        speed: '54.0 km/h',
        who: 'Ace'
      }
    ]);
    expect(trapBestRows(timedRace('Mph'), names).map((row) => row.speed)).toEqual([
      '55.9 mph',
      '33.6 mph'
    ]);
  });

  it('gives each trap to whoever was fastest through it', () => {
    const on = timedRace('Kmh', {
      seats: [ace(), bee({ splits: [lapSplits(21, 2, [], [[2, 16_000]])] })]
    });
    expect(trapBestRows(on, names).map((row) => `${row.name} ${row.speed} ${row.who}`)).toEqual([
      'Straight 90.0 km/h Ace',
      'Home 57.6 km/h Bee'
    ]);
  });

  it('on an open seat nobody holds, shows the seat’s name', () => {
    const open = bee({ pilot: undefined, splits: [lapSplits(21, 2, [], [[0, 30_000]])] });
    const rows = trapBestRows(timedRace('Kmh', { seats: [ace(), open] }), names);
    expect(rows[0]).toMatchObject({ name: 'Straight', speed: '108 km/h', who: 'Seat 2' });
  });

  it('gives a trap to a finished lap once the race is over, whatever the lap in the air did', () => {
    const line = (state: RaceView['state']) =>
      trapBestRows(timedRace('Kmh', { state }), names).map(
        (row) => `${row.name} ${row.speed} ${row.who}`
      );
    expect(line('Running')).toEqual(['Straight 90.0 km/h Ace', 'Home 54.0 km/h Ace']);
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      expect(line(state)).toEqual(['Straight 79.2 km/h Bee', 'Home 54.0 km/h Ace']);
    }
  });

  it('on an open seat, gives a lap to the pilot whose stint it was, and the lap in the air to whoever the Director says', () => {
    const stinted = bee({
      pilot: undefined,
      stints: [{ pilot: 'p-3c', open: false, laps: [flownLap(21, 2, 11)], best_lap_micros: 9 * S }],
      splits: [lapSplits(21, 2, [], [[0, 30_000]])]
    });
    expect(trapBestRows(timedRace('Kmh', { seats: [ace(), stinted] }), names)[0].who).toBe('Cat');
    // The lap in the air is the pilot's the Director names on it: the holder, once they
    // have started a lap of their own.
    const air = lapSplits(undefined, 11, [], [[0, 30_000]]);
    const held = bee({
      pilot: undefined,
      holder: 'p-3c',
      splits: [{ ...air, pilot: 'p-3c' }]
    });
    expect(trapBestRows(timedRace('Kmh', { seats: [ace(), held] }), names)[0]).toMatchObject({
      speed: '108 km/h',
      who: 'Cat'
    });
    // With no pilot on it, it was left in the air by the pilot before: it is the seat's,
    // not the holder's.
    const left = bee({ pilot: undefined, holder: 'p-3c', splits: [air] });
    expect(trapBestRows(timedRace('Kmh', { seats: [ace(), left] }), names)[0]).toMatchObject({
      speed: '108 km/h',
      who: 'Seat 2'
    });
    // The pilot on the lap wins over the holder, should the two ever differ.
    const other = bee({ pilot: undefined, holder: 'p-3c', splits: [{ ...air, pilot: 'p-1a' }] });
    expect(trapBestRows(timedRace('Kmh', { seats: [ace(), other] }), names)[0].who).toBe('Ace');
    // A lap on an open seat that is in nobody's stint is the seat's.
    const loose = bee({
      pilot: undefined,
      holder: 'p-3c',
      splits: [lapSplits(21, 2, [], [[0, 30_000]])]
    });
    expect(trapBestRows(timedRace('Kmh', { seats: [ace(), loose] }), names)[0].who).toBe('Seat 2');
  });
});

describe('a marshal’s lap rows', () => {
  it('carry no stand-in for a seat no alternate stood in on', () => {
    for (const row of lapRows(plainRace().seats[0])) expect(row).not.toHaveProperty('standIn');
    for (const row of lapRows(bee())) expect(row).not.toHaveProperty('standIn');
  });

  it('name the alternate whose crossing a hole shot or a lap is, and no other', () => {
    expect(lapRows(ace())).toEqual([
      { kind: 'holeshot', crossing: 10, at: 1 * S, best: false, standIn: BACKUP },
      { kind: 'lap', crossing: 11, at: 11 * S, number: 1, micros: 10 * S, best: false },
      {
        kind: 'lap',
        crossing: 12,
        at: 19 * S,
        number: 2,
        micros: 8 * S,
        best: true,
        standIn: BACKUP
      }
    ]);
  });

  it('give a crossing an alternate seconded, or one that did not count, no row of its own', () => {
    const rows = lapRows(ace());
    expect(rows.map((row) => row.crossing)).toEqual([10, 11, 12]);
    expect(rows.some((row) => row.crossing === 13)).toBe(false);
    // The trace has the same marks it always had.
    expect(traceMarks(ace()).map((mark) => mark.text)).toEqual(['HS', '1', '2']);
  });

  it('mark a restart an alternate stood in for too', () => {
    const seat = ace({
      laps: [flownLap(11, 1, 11), { ...flownLap(12, 11, 19), restart: true }]
    });
    expect(lapRows(seat).at(-1)).toEqual({
      kind: 'restart',
      crossing: 12,
      at: 19 * S,
      best: false,
      standIn: BACKUP
    });
  });
});

// ── The seat card ───────────────────────────────────────────────────────────

describe('RunSeatCard in a race on more than one timer', () => {
  const card = (on: RaceView, seat = 0, racing = true) => {
    render(RunSeatCard, {
      row: raceSeatRows(on, names)[seat],
      racing,
      oncrossing: () => {}
    });
    return screen.getByRole('listitem', { name: /^Seat \d, / });
  };
  const line = (item: HTMLElement) => item.querySelector('[data-stat="timing"]');
  const marks = (item: HTMLElement) => [...item.querySelectorAll('[data-standin]')];

  it('a race on one timer has no split line and no mark', () => {
    const item = card(plainRace());
    expect(line(item)).toBeNull();
    expect(marks(item)).toEqual([]);
    const laps = within(item).getByRole('list', { name: 'Laps for Seat 1' });
    expect([...laps.children].map((lap) => (lap as HTMLElement).dataset.lap)).toEqual(['1', '2']);
    expect([...laps.children].map(words)).toEqual(['110.000', '28.000']);
    expect(item).not.toHaveTextContent('km/h');
    expect(item).not.toHaveTextContent('Alt');
    expect(item).not.toHaveTextContent('HS');
  });

  it('shows the lap in the air’s latest split and speed, and the last lap’s speed, on one line', () => {
    const item = card(timedRace());
    expect(words(line(item))).toBe('Far end 2.500 90.0 km/h Last 54.0 km/h');
    const split = line(item)?.querySelector('[data-timing="split"]');
    expect(words(split)).toBe('Far end 2.500');
    expect(split).toHaveAttribute('title', 'Split, from the start of the lap');
    const speed = line(item)?.querySelector('[data-timing="speed"]');
    expect(words(speed)).toBe('90.0 km/h');
    expect(speed).toHaveAttribute('title', 'Straight');
    const last = line(item)?.querySelector('[data-timing="last"]');
    expect(words(last)).toBe('Last 54.0 km/h');
    expect(last?.querySelector('[title]')).toHaveAttribute('title', 'Home');
    // One line: a paragraph, not a table.
    expect(line(item)?.tagName).toBe('P');
    expect(item.querySelector('table')).toBeNull();
  });

  it('shows speeds in miles an hour when the race asks for them', () => {
    const item = card(timedRace('Mph'));
    expect(words(line(item))).toBe('Far end 2.500 55.9 mph Last 33.6 mph');
    expect(item).not.toHaveTextContent('km/h');
  });

  it('with no lap in the air shows only the last lap’s speed', () => {
    const item = card(timedRace(), 1);
    expect(words(line(item))).toBe('Last 79.2 km/h');
    expect(line(item)?.querySelector('[data-timing="split"]')).toBeNull();
    expect(line(item)?.querySelector('[data-timing="speed"]')).toBeNull();
  });

  it('with a lap in the air and no finished lap shows only that lap', () => {
    const seat = ace({ laps: [], splits: [lapSplits(undefined, 1, [[1, 2.5]])] });
    const item = card(timedRace('Kmh', { seats: [seat] }));
    expect(words(line(item))).toBe('Far end 2.500');
    expect(line(item)?.querySelector('[data-timing="last"]')).toBeNull();
  });

  it('a lap whose first gate missed the pilot shows the gate that heard them', () => {
    const seat = ace({ splits: [lapSplits(undefined, 19, [[2, 6.125]])] });
    const item = card(timedRace('Kmh', { seats: [seat] }));
    expect(words(line(item))).toBe('Tree 6.125');
  });

  it('has no line before any gate has heard the seat', () => {
    const seat = ace({ splits: [] });
    const item = card(timedRace('Kmh', { seats: [seat] }));
    expect(line(item)).toBeNull();
  });

  it('marks the hole shot and the lap an alternate stood in for, naming the timer in the tooltip', () => {
    const item = card(timedRace());
    const laps = within(item).getByRole('list', { name: 'Laps for Seat 1' });
    expect([...laps.children].map((lap) => (lap as HTMLElement).dataset.lap)).toEqual([
      'hs',
      '1',
      '2'
    ]);
    expect([...laps.children].map(words)).toEqual(['HSAlt', '110.000', '28.000Alt']);
    expect(marks(item)).toHaveLength(2);
    for (const mark of marks(item)) {
      expect(mark).toHaveTextContent(/^Alt$/);
      expect(mark).toHaveAttribute('title', 'Heard by Backup only');
    }
    // Lap 1 was seconded by Backup: the primary heard it, so it has no mark.
    expect(laps.querySelector('[data-lap="1"] [data-standin]')).toBeNull();
    // The best lap is still marked best.
    expect(laps.querySelector('[data-lap="2"]')).toHaveClass('best');
  });

  it('a seat whose passes the primary all heard has no mark, whatever the alternates seconded', () => {
    const item = card(timedRace(), 1);
    expect(marks(item)).toEqual([]);
    expect(item).not.toHaveTextContent('Alt');
    expect(item).not.toHaveTextContent('HS');
  });

  it('shows a stood-in hole shot before the first lap is done', () => {
    const seat = ace({ laps: [], splits: [], alternates: [heard(10, 1, 'Counted')] });
    const item = card(timedRace('Kmh', { seats: [seat] }));
    const laps = within(item).getByRole('list', { name: 'Laps for Seat 1' });
    expect([...laps.children].map(words)).toEqual(['HSAlt']);
    expect(marks(item)[0]).toHaveAttribute('title', 'Heard by Backup only');
  });

  it('lets the hole shot go with the old laps once the card is full', () => {
    const many = Array.from({ length: 12 }, (_, i) => flownLap(100 + i, 1 + i * 10, 11 + i * 10));
    const seat = ace({ laps: many, splits: [], alternates: [heard(10, 1, 'Counted')] });
    const item = card(timedRace('Kmh', { seats: [seat] }));
    const laps = within(item).getByRole('list', { name: 'Laps for Seat 1' });
    expect(laps.children).toHaveLength(9);
    expect(laps.querySelector('[data-lap="hs"]')).toBeNull();
    expect(marks(item)).toEqual([]);
  });

  it('names the second alternate when that is the one that stood in', () => {
    const seat = ace({ alternates: [heard(12, 19, 'Counted', SPARE)] });
    const item = card(timedRace('Kmh', { seats: [seat] }));
    expect(marks(item)).toHaveLength(1);
    expect(marks(item)[0]).toHaveAttribute('title', 'Heard by Spare only');
  });

  it('never shows a timer’s id', () => {
    card(timedRace());
    expectNoRawIds();
  });
});

// ── The All laps table ──────────────────────────────────────────────────────

describe('RunAllLaps in a race on more than one timer', () => {
  const openTable = async (on: RaceView) => {
    render(RunAllLaps, { race: on, names });
    await fireEvent.click(screen.getByRole('button', { name: /^All laps/ }));
    return screen.getByRole('table', { name: 'All laps' });
  };
  const headers = (table: HTMLElement) =>
    within(table)
      .getAllByRole('columnheader')
      .map((header) => words(header));
  const body = (table: HTMLElement) =>
    within(table)
      .getAllByRole('row')
      .slice(1)
      .map((row) => [...row.querySelectorAll('td')].map(words).join(' | '));

  it('a race on one timer has the four columns it always had, and no mark', async () => {
    const table = await openTable(plainRace());
    expect(headers(table)).toEqual(['Seat', 'Pilot', 'Lap', 'Time']);
    expect(body(table)).toEqual([
      'Seat 1 | Ace | 1 | 10.000',
      'Seat 1 | Ace | 2 | 8.000',
      'Seat 2 | Bee | 1 | 9.000'
    ]);
    expect(table.querySelector('[data-col]')).toBeNull();
    expect(table.querySelector('[data-standin]')).toBeNull();
  });

  it('a race with alternates only has no new column, and still marks the stand-in', async () => {
    const table = await openTable(
      timedRace('Kmh', { timing: timing('Kmh', { splits: [], traps: [] }) })
    );
    expect(headers(table)).toEqual(['Seat', 'Pilot', 'Lap', 'Time']);
    expect(body(table)).toEqual([
      'Seat 1 | Ace | 1 | 10.000',
      'Seat 1 | Ace | 2 | 8.000Alt',
      'Seat 2 | Bee | 1 | 9.000'
    ]);
  });

  it('has a column for each split gate and each trap, by name', async () => {
    const table = await openTable(timedRace());
    expect(headers(table)).toEqual([
      'Seat',
      'Pilot',
      'Lap',
      'Time',
      'Far end',
      'Tree',
      'Straight',
      'Back',
      'Home'
    ]);
    const traps = [...table.querySelectorAll('th[data-col="speed"]')];
    expect(traps.map((header) => header.getAttribute('title'))).toEqual([
      'Start/finish to Far end, 25 m',
      'Far end to Tree, 12.5 m',
      'Tree to Start/finish, 40 m'
    ]);
  });

  it('shows each lap’s splits and speeds, a dash for a gate that missed and a trap not flown', async () => {
    const table = await openTable(timedRace());
    expect(body(table)).toEqual([
      'Seat 1 | Ace | 1 | 10.000 | 3.000 | 7.000 | 72.0 km/h | — | 36.0 km/h',
      'Seat 1 | Ace | 2 | 8.000Alt | — | 6.500 | — | — | 54.0 km/h',
      'Seat 2 | Bee | 1 | 9.000 | — | — | 79.2 km/h | — | —'
    ]);
    // The lap in the air (Far end 2.500, 90.0 km/h) is not a row.
    expect(table).not.toHaveTextContent('2.500');
    expect(table).not.toHaveTextContent('90.0');
  });

  it('says the sector time in a split’s tooltip, and nothing for a gate that missed', async () => {
    const table = await openTable(timedRace());
    const rows = within(table).getAllByRole('row').slice(1);
    const splits = (row: HTMLElement) =>
      [...row.querySelectorAll('td[data-col="split"]')].map((cell) => cell.getAttribute('title'));
    expect(splits(rows[0])).toEqual(['Sector 3.000', 'Sector 4.000']);
    expect(splits(rows[1])).toEqual([null, 'Sector 6.500']);
    expect(splits(rows[2])).toEqual([null, null]);
  });

  it('gives a split heard before the gate before it its time and no sector tooltip', async () => {
    // Lap 1: Tree heard at 2 s, then Far end at 3 s. Out of course order.
    const stray = ace({
      splits: [
        lapSplits(11, 1, [
          [1, 3],
          [2, 2]
        ])
      ]
    });
    const table = await openTable(timedRace('Kmh', { seats: [stray] }));
    const cells = [
      ...within(table).getAllByRole('row')[1].querySelectorAll('td[data-col="split"]')
    ];
    expect(cells.map((cell) => [words(cell), cell.getAttribute('title')])).toEqual([
      ['3.000', 'Sector 3.000'],
      ['2.000', null]
    ]);
    expect(table).not.toHaveTextContent('-1.000');
  });

  it('shows miles an hour when the race asks for them', async () => {
    const table = await openTable(timedRace('Mph'));
    expect(body(table)).toEqual([
      'Seat 1 | Ace | 1 | 10.000 | 3.000 | 7.000 | 44.7 mph | — | 22.4 mph',
      'Seat 1 | Ace | 2 | 8.000Alt | — | 6.500 | — | — | 33.6 mph',
      'Seat 2 | Bee | 1 | 9.000 | — | — | 49.2 mph | — | —'
    ]);
    expect(table).not.toHaveTextContent('km/h');
  });

  it('marks only the lap an alternate stood in for, naming the timer in the tooltip', async () => {
    const table = await openTable(timedRace());
    const marks = [...table.querySelectorAll('[data-standin]')];
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent(/^Alt$/);
    expect(marks[0]).toHaveAttribute('title', 'Heard by Backup only');
    expect(marks[0].closest('tr')).toHaveTextContent('8.000');
  });

  it('keeps the splits and the mark with their lap when put fastest first or narrowed', async () => {
    const table = await openTable(timedRace());
    await fireEvent.change(screen.getByLabelText('Order'), { target: { value: 'fastest' } });
    expect(body(table)[0]).toBe('Seat 1 | Ace | 2 | 8.000Alt | — | 6.500 | — | — | 54.0 km/h');
    await fireEvent.change(screen.getByLabelText('Pilot'), { target: { value: 'p-2b' } });
    expect(body(screen.getByRole('table', { name: 'All laps' }))).toEqual([
      'Seat 2 | Bee | 1 | 9.000 | — | — | 79.2 km/h | — | —'
    ]);
  });

  it('never shows a timer’s id', async () => {
    await openTable(timedRace());
    expectNoRawIds();
  });
});

// ── The Marshal seat ────────────────────────────────────────────────────────

describe('MarshalSeat in a race on more than one timer', () => {
  const seatOf = (on: RaceView, index = 0, editable = true) => {
    const act = vi.fn(async () => true);
    render(MarshalSeat, {
      race: on,
      seat: on.seats[index],
      index,
      names,
      signalState: 'ready',
      editable,
      busy: false,
      act
    });
    const item = screen.getByRole('listitem', { name: /^Seat \d, / });
    const table = within(item).getByRole('table', { name: /^Laps for / });
    return { act, item, table, rows: within(table).getAllByRole('row').slice(1) };
  };
  /** A row's first three cells (the lap, its time, when), as words. */
  const cells = (row: HTMLElement) =>
    [...row.querySelectorAll('th, td')].slice(0, 3).map(words).join(' | ');
  const saved = (unit: SpeedUnit = 'Kmh', over: Partial<RaceView> = {}) =>
    timedRace(unit, { state: 'Saved', stopped_at: 30 * S, ...over });

  it('a race on one timer has the rows it always had', () => {
    const { item, rows } = seatOf(plainRace({ state: 'Saved' }));
    expect(rows.map(cells)).toEqual([
      'Hole shot | Starts lap 1 | 0.000 s',
      'Lap 1 | 10.000 | 10.000 s',
      'Lap 2 | 8.000 Best | 18.000 s'
    ]);
    expect(item.querySelector('[data-standin]')).toBeNull();
    expect(item.querySelector('[data-row-timing]')).toBeNull();
    expect(item).not.toHaveTextContent('from ');
    expect(item).not.toHaveTextContent('km/h');
  });

  it('says which timer a stood-in hole shot and lap came from, and nothing for a seconded lap', () => {
    const { rows } = seatOf(saved());
    expect(rows).toHaveLength(3);
    expect(words(rows[0].querySelector('th'))).toBe('Hole shot from Backup');
    expect(words(rows[1].querySelector('th'))).toBe('Lap 1');
    expect(words(rows[2].querySelector('th'))).toBe('Lap 2 from Backup');
    const marks = [...document.body.querySelectorAll('[data-standin]')];
    expect(marks.map((mark) => mark.getAttribute('title'))).toEqual([
      'Heard by Backup only',
      'Heard by Backup only'
    ]);
    expect(rows[1].querySelector('[data-standin]')).toBeNull();
  });

  it('gives an alternate’s seconded or uncounted crossing no row and no place in the list of crossings that do not count', () => {
    const { item, rows } = seatOf(saved());
    // Crossings 11 (seconded) and 13 (uncounted, from Spare) add nothing.
    expect(rows).toHaveLength(3);
    expect(item).not.toHaveTextContent('Spare');
    expect(within(item).queryByRole('list', { name: /do not count/ })).toBeNull();
  });

  /** Nothing of a split or a speed is on the page: not in words, not in a tooltip. */
  const expectNoSplitsOrSpeeds = () => {
    expect(document.body.querySelector('[data-row-timing]')).toBeNull();
    expect(document.body.querySelector('[data-timing]')).toBeNull();
    const text = document.body.textContent ?? '';
    const titles = [...document.body.querySelectorAll('[title]')]
      .map((element) => element.getAttribute('title'))
      .join(' ');
    for (const word of ['Far end', 'Tree', 'Straight', 'Home', 'Sector', 'km/h', 'mph']) {
      expect(text, word).not.toContain(word);
      expect(titles, word).not.toContain(word);
    }
  };

  it('shows no split time and no speed: splits are not marshalled', () => {
    // The race has two split gates and three traps, and Ace's laps have splits and speeds.
    const on = saved();
    expect(on.timing?.splits).toEqual(['Far end', 'Tree']);
    expect(on.seats[0].splits.length).toBeGreaterThan(0);
    const { rows } = seatOf(on);
    expect(rows.map(cells)).toEqual([
      'Hole shot from Backup | Starts lap 1 | 0.000 s',
      'Lap 1 | 10.000 | 10.000 s',
      'Lap 2 from Backup | 8.000 Best | 18.000 s'
    ]);
    expectNoSplitsOrSpeeds();
    // The Time cell holds the lap time, and the Best badge on the best lap, and no more.
    expect(rows[1].querySelector('td')?.children).toHaveLength(1);
    expect(rows[1].querySelector('[data-lap-time]')).toHaveTextContent(/^10\.000$/);
    expect(rows[2].querySelector('td')?.children).toHaveLength(2);
    expect(rows[2].querySelector('td')?.lastElementChild).toHaveTextContent('Best');
  });

  it('shows no split or speed for the other seat either, whose lap has only a speed', () => {
    const { rows } = seatOf(saved(), 1);
    expect(rows.map(cells)).toEqual([
      'Hole shot | Starts lap 1 | 0.000 s',
      'Lap 1 | 9.000 Best | 9.000 s'
    ]);
    expectNoSplitsOrSpeeds();
  });

  it('never shows the lap in the air: a marshal rules on finished laps', () => {
    const { item } = seatOf(saved());
    expect(item).not.toHaveTextContent('2.500');
    expect(item).not.toHaveTextContent('90.0');
  });

  it('shows no speed in a race that asks for miles an hour', () => {
    const { rows } = seatOf(saved('Mph'));
    expect(cells(rows[1])).toBe('Lap 1 | 10.000 | 10.000 s');
    expectNoSplitsOrSpeeds();
  });

  it('a seat no alternate stood in on has no mark', () => {
    const on = saved('Kmh', { seats: [ace(), bee({ splits: [] })] });
    const { rows } = seatOf(on, 1);
    expect(rows.map(cells)).toEqual([
      'Hole shot | Starts lap 1 | 0.000 s',
      'Lap 1 | 9.000 Best | 9.000 s'
    ]);
    expect(document.body.querySelector('[data-row-timing]')).toBeNull();
    expect(document.body.querySelector('[data-standin]')).toBeNull();
  });

  it('removes a stood-in lap with the same ruling as any other lap', async () => {
    const { act, rows } = seatOf(saved());
    await fireEvent.click(within(rows[2]).getByRole('button', { name: 'Remove lap 2 of Ace' }));
    await fireEvent.click(screen.getByRole('button', { name: 'False detection' }));
    expect(act).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledWith({
      Record: {
        LapRemoved: { race: `${HEAT}#1`, crossing: 12, reason: 'FalseDetection' }
      }
    });
  });

  it('removes a stood-in hole shot, and marks a stood-in lap as a restart, by its own crossing', async () => {
    const { act, rows } = seatOf(saved());
    await fireEvent.click(
      within(rows[0]).getByRole('button', { name: 'Remove the hole shot of Ace' })
    );
    await fireEvent.click(screen.getByRole('button', { name: 'No reason' }));
    expect(act).toHaveBeenLastCalledWith({
      Record: { LapRemoved: { race: `${HEAT}#1`, crossing: 10 } }
    });
    await fireEvent.click(
      within(rows[2]).getByRole('button', { name: 'Mark lap 2 of Ace as a restart' })
    );
    expect(act).toHaveBeenLastCalledWith({
      Record: { RestartMarked: { race: `${HEAT}#1`, crossing: 12 } }
    });
  });

  it('shows the marks, and still no splits, read-only on a race that cannot be ruled on', () => {
    const { rows, item } = seatOf(saved(), 0, false);
    expect(words(rows[0].querySelector('th'))).toBe('Hole shot from Backup');
    expect(words(rows[2].querySelector('th'))).toBe('Lap 2 from Backup');
    expect(item.querySelectorAll('[data-standin]')).toHaveLength(2);
    expectNoSplitsOrSpeeds();
    expect(within(item).queryByRole('button', { name: /^Remove/ })).toBeNull();
  });

  it('says nothing of who heard the seat when it is looked at through its own timer', () => {
    seatOf(saved());
    expect(screen.queryByTestId('heard-by')).toBeNull();
  });

  it('looked at through an alternate, says what that timer heard on the seat, by its name', () => {
    const on = saved();
    render(MarshalSeat, {
      race: on,
      seat: on.seats[0],
      index: 0,
      names,
      signalState: 'ready',
      heardBy: BACKUP,
      editable: true,
      busy: false,
      act: vi.fn(async () => true)
    });
    // Backup heard crossings 10, 11 and 12; 10 and 12 counted on their own.
    expect(screen.getByTestId('heard-by')).toHaveTextContent(
      /^Backup: 3 heard, 2 counted on its own$/
    );
    // The laps are the same ones, with the same marks.
    const rows = within(screen.getByRole('table', { name: 'Laps for Ace' }))
      .getAllByRole('row')
      .slice(1);
    expect(rows.map(cells)).toEqual([
      'Hole shot from Backup | Starts lap 1 | 0.000 s',
      'Lap 1 | 10.000 | 10.000 s',
      'Lap 2 from Backup | 8.000 Best | 18.000 s'
    ]);
    expectNoRawIds();
  });

  it('looked at through an alternate, still names the seat’s own timer and keeps its lap times', () => {
    const on = saved();
    const through = (signals: { signal?: SeatSignal; ownSignal?: SeatSignal }) => {
      cleanup();
      render(MarshalSeat, {
        race: on,
        seat: on.seats[0],
        index: 0,
        names,
        signalState: 'ready',
        heardBy: BACKUP,
        editable: true,
        busy: false,
        act: vi.fn(async () => true),
        ...signals
      });
      const item = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
      const rows = within(within(item).getByRole('table', { name: 'Laps for Ace' }))
        .getAllByRole('row')
        .slice(1);
      return { item, rows: rows.map(cells) };
    };
    // The race started at 0.5 s on Main's clock. Backup's signal says 0.75 s.
    const own: SeatSignal = {
      adapter: MAIN,
      seat: '0',
      start_at: 0.5 * S,
      chunks: [],
      thresholds: []
    };
    const alternate: SeatSignal = {
      adapter: BACKUP,
      seat: '0',
      stands_for: '0',
      start_at: 0.75 * S,
      chunks: [],
      thresholds: []
    };
    const fromOwnStart = [
      'Hole shot from Backup | Starts lap 1 | 0.500 s',
      'Lap 1 | 10.000 | 10.500 s',
      'Lap 2 from Backup | 8.000 Best | 18.500 s'
    ];
    const both = through({ signal: alternate, ownSignal: own });
    expect(both.rows).toEqual(fromOwnStart);
    // The header is the seat's own timer; Backup is named only as whose signal is shown.
    expect(both.item).toHaveTextContent('Seat 1 · Main');
    expect(both.item).not.toHaveTextContent('Seat 1 · Backup');
    expect(within(both.item).getByLabelText('Seconds into the race, for Ace')).toBeVisible();

    // The alternate logged no signal for the seat: the times are still from Main's start.
    const none = through({ ownSignal: own });
    expect(none.rows).toEqual(fromOwnStart);
    expect(none.item).toHaveTextContent('Seat 1 · Main');
    expect(within(none.item).getByTestId('no-signal')).toHaveTextContent(
      /^Backup logged no signal for this seat, so there is no trace\.$/
    );
    expect(within(none.item).getByLabelText('Seconds into the race, for Ace')).toBeVisible();
    expectNoRawIds();
  });

  it('looked at through an alternate that counted nothing, says only how many it heard', () => {
    const on = saved();
    render(MarshalSeat, {
      race: on,
      seat: on.seats[0],
      index: 0,
      names,
      signalState: 'ready',
      heardBy: SPARE,
      editable: true,
      busy: false,
      act: vi.fn(async () => true)
    });
    expect(screen.getByTestId('heard-by')).toHaveTextContent(/^Spare: 1 heard$/);
  });

  it('never shows a timer’s id', () => {
    seatOf(saved());
    expectNoRawIds();
  });
});

// ── The whole pages ─────────────────────────────────────────────────────────

describe('the Run page with a race on more than one timer', () => {
  async function open(view: EventView) {
    const { session, live } = await openLive(
      view,
      { listPilots: vi.fn(async () => PILOTS), listTimers: vi.fn(async () => TIMERS) },
      EVENT.id
    );
    render(RunPage, { live, heat: HEAT, onrun: vi.fn() });
    return { session, live };
  }
  const viewOf = (on: RaceView, current = true) =>
    eventView({
      phases: PHASES,
      races: [on],
      ...(current ? { current_race: on.race } : {})
    });
  const traps = () => screen.queryByRole('list', { name: 'Fastest through each trap' });

  it('a race on one timer shows no trap line, no split line, no mark and no new column', async () => {
    await open(viewOf(plainRace()));
    expect(screen.getByRole('listitem', { name: 'Seat 1, Ace' })).toBeVisible();
    expect(traps()).toBeNull();
    expect(document.body.querySelector('[data-stat="timing"]')).toBeNull();
    expect(document.body.querySelector('[data-standin]')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /^All laps/ }));
    const table = screen.getByRole('table', { name: 'All laps' });
    expect(within(table).getAllByRole('columnheader')).toHaveLength(4);
    expect(document.body).not.toHaveTextContent('km/h');
    expect(document.body).not.toHaveTextContent('mph');
    expectNoRawIds();
  });

  it('a heat with no race yet shows nothing of it either', async () => {
    await open(eventView({ phases: PHASES }));
    expect(screen.getByRole('listitem', { name: 'Seat 1, Ace' })).toBeVisible();
    expect(traps()).toBeNull();
    expect(document.body.querySelector('[data-stat="timing"]')).toBeNull();
    expect(document.body.querySelector('[data-standin]')).toBeNull();
  });

  it('shows the fastest through each trap: the trap, the speed, the callsign', async () => {
    await open(viewOf(timedRace()));
    const lines = within(traps()!).getAllByRole('listitem');
    expect(lines.map(words)).toEqual(['Straight 90.0 km/h Ace', 'Home 54.0 km/h Ace']);
    expect(lines.map((line) => line.getAttribute('title'))).toEqual([
      'Start/finish to Far end, 25 m',
      'Tree to Start/finish, 40 m'
    ]);
    // "Back" has not been flown through: it has no line.
    expect(traps()).not.toHaveTextContent('Back');
    expectNoRawIds();
  });

  it('shows the trap line in miles an hour when the race asks for them', async () => {
    await open(viewOf(timedRace('Mph')));
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 55.9 mph Ace',
      'Home 33.6 mph Ace'
    ]);
  });

  it('names an open seat by its seat on the trap line', async () => {
    const open2 = bee({ pilot: undefined, splits: [lapSplits(21, 2, [], [[0, 30_000]])] });
    await open(viewOf(timedRace('Kmh', { seats: [ace(), open2] })));
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 108 km/h Seat 2',
      'Home 54.0 km/h Ace'
    ]);
    expectNoRawIds();
  });

  it('has no trap line while nobody has been through a trap', async () => {
    await open(
      viewOf(timedRace('Kmh', { seats: [ace({ laps: [], splits: [] }), bee({ splits: [] })] }))
    );
    expect(screen.getByRole('listitem', { name: 'Seat 1, Ace' })).toBeVisible();
    expect(traps()).toBeNull();
  });

  it('shows each seat card’s line and marks, and the splits in All laps, with no id anywhere', async () => {
    await open(viewOf(timedRace()));
    const aceCard = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    expect(words(aceCard.querySelector('[data-stat="timing"]'))).toBe(
      'Far end 2.500 90.0 km/h Last 54.0 km/h'
    );
    expect(aceCard.querySelectorAll('[data-standin]')).toHaveLength(2);
    const beeCard = screen.getByRole('listitem', { name: 'Seat 2, Bee' });
    expect(words(beeCard.querySelector('[data-stat="timing"]'))).toBe('Last 79.2 km/h');
    expect(beeCard.querySelector('[data-standin]')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /^All laps/ }));
    const table = screen.getByRole('table', { name: 'All laps' });
    expect(within(table).getAllByRole('columnheader')).toHaveLength(9);
    expect(table.querySelectorAll('[data-standin]')).toHaveLength(1);
    expectNoRawIds();
  });

  it('still shows the trap line for the last saved race of a finished heat', async () => {
    const done = timedRace('Kmh', { state: 'Saved', stopped_at: 30 * S });
    const phases = [heat(HEAT, 'Qualifying Heat 1', ['p-1a', 'p-2b'], { complete: true })];
    await open(eventView({ phases, races: [done] }));
    await waitFor(() => expect(traps()).not.toBeNull());
    // Ace's 90.0 km/h was on the lap in the air when the race stopped: Bee has Straight.
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 79.2 km/h Bee',
      'Home 54.0 km/h Ace'
    ]);
    expect(document.body).not.toHaveTextContent('90.0 km/h');
    // The seat cards show the last lap only: no split or speed from after the race.
    const aceCard = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    expect(words(aceCard.querySelector('[data-stat="timing"]'))).toBe('Last 54.0 km/h');
  });

  it('drops the lap in the air from the cards and the trap line when the race stops', async () => {
    const stopped = timedRace('Kmh', { state: 'Stopped', stopped_at: 30 * S });
    await open(viewOf(stopped));
    await waitFor(() => expect(traps()).not.toBeNull());
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 79.2 km/h Bee',
      'Home 54.0 km/h Ace'
    ]);
    const aceCard = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    expect(words(aceCard.querySelector('[data-stat="timing"]'))).toBe('Last 54.0 km/h');
    expect(document.body).not.toHaveTextContent('Far end 2.500');
  });
});

describe('the Marshal page with a race on more than one timer', () => {
  async function open(view: EventView, raceId: string) {
    const { session, live } = await openLive(
      view,
      { listPilots: vi.fn(async () => PILOTS), listTimers: vi.fn(async () => TIMERS) },
      EVENT.id
    );
    render(MarshalPage, { live, race: raceId, onopen: vi.fn(), onrun: vi.fn() });
    return { session, live };
  }
  const saved = (on: RaceView) => ({ ...on, state: 'Saved' as const, stopped_at: 30 * S });

  it('marks the stood-in rows and shows no split or speed, by name only', async () => {
    const on = saved(timedRace());
    await open(eventView({ phases: PHASES, races: [on] }), on.race);
    const item = await screen.findByRole('listitem', { name: 'Seat 1, Ace' });
    const rows = within(within(item).getByRole('table', { name: 'Laps for Ace' }))
      .getAllByRole('row')
      .slice(1);
    expect(rows.map((row) => words(row.querySelector('th')))).toEqual([
      'Hole shot from Backup',
      'Lap 1',
      'Lap 2 from Backup'
    ]);
    expect(item.querySelectorAll('[data-standin]')).toHaveLength(2);
    // Split times and speeds are the Run page's; none is marshalled.
    const review = item.closest('main') ?? document.body;
    expect(review.querySelector('[data-row-timing]')).toBeNull();
    expect(review.querySelector('[data-timing]')).toBeNull();
    for (const word of ['Far end', 'Tree', 'km/h', 'mph']) {
      expect(document.body.textContent, word).not.toContain(word);
    }
    expectNoRawIds();
  });

  it('sends a ruling on a stood-in lap as it sends any other', async () => {
    const on = saved(timedRace());
    const { session } = await open(eventView({ phases: PHASES, races: [on] }), on.race);
    const item = await screen.findByRole('listitem', { name: 'Seat 1, Ace' });
    await fireEvent.click(within(item).getByRole('button', { name: 'Remove lap 2 of Ace' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Incorrect lap' }));
    await waitFor(() =>
      expect(session.sendCommand).toHaveBeenCalledWith(EVENT.id, {
        Record: { LapRemoved: { race: on.race, crossing: 12, reason: 'IncorrectLap' } }
      })
    );
  });

  it('a race on one timer shows no mark and no split', async () => {
    const on = saved(plainRace());
    await open(eventView({ phases: PHASES, races: [on] }), on.race);
    await screen.findByRole('listitem', { name: 'Seat 1, Ace' });
    expect(document.body.querySelector('[data-standin]')).toBeNull();
    expect(document.body.querySelector('[data-row-timing]')).toBeNull();
    expect(document.body).not.toHaveTextContent('km/h');
    expectNoRawIds();
  });
});
