import { describe, expect, it } from 'vitest';
import type {
  EventTiming,
  LapSplitsView,
  RaceSeatView,
  RaceTimingView,
  TimingProfileRequest,
  TimingProfiles
} from '@gridfpv/types';
import {
  emptyProfile,
  fastestThroughTraps,
  followTrouble,
  formatMetres,
  formatSpeed,
  gateName,
  gateOptions,
  hasSplitsOrTraps,
  isEmpty,
  lapTiming,
  lapTimingWords,
  latestSpeed,
  latestSplit,
  newSplitName,
  oneTimer,
  parseMetres,
  partsOf,
  profileInUse,
  removeSplit,
  clockTrouble,
  clockTroubleIn,
  CLOCK_TROUBLE_MICROS,
  timersIn,
  roleLabel,
  roleOf,
  roleValue,
  sameAsSaved,
  seatBestSpeed,
  setRole,
  shownSplits,
  speedCells,
  speedUnitOf,
  splitCells,
  splitsInTheAir,
  splitsOfLap,
  topSpeeds,
  trapStretch,
  trapTrouble
} from '../src/lib/timing.js';

const FIELD: TimingProfileRequest = {
  name: 'Field',
  primary: 'nh',
  alternates: ['b1'],
  splits: [
    { name: 'Far end', timers: ['b2'] },
    { name: 'Tree', timers: ['b3'] }
  ],
  traps: [
    { name: 'Straight', from: 0, to: 1, distance_mm: 25_000 },
    { name: 'Back', from: 1, to: 2, distance_mm: 12_500 },
    { name: 'Home', from: 2, to: 0, distance_mm: 40_000 }
  ],
  speed_unit: 'Mph'
};

describe('speeds and distances', () => {
  it('shows a speed in the unit asked for', () => {
    // 20 m/s is 72 km/h and 44.7 mph.
    expect(formatSpeed(20_000, 'Kmh')).toBe('72.0 km/h');
    expect(formatSpeed(20_000, 'Mph')).toBe('44.7 mph');
    expect(formatSpeed(0, 'Kmh')).toBe('0.0 km/h');
  });

  it('drops the decimal from 100 up, and never shows "100.0"', () => {
    // 27.77 m/s is 99.97 km/h: it rounds to 100, not "100.0".
    expect(formatSpeed(27_770, 'Kmh')).toBe('100 km/h');
    expect(formatSpeed(27_700, 'Kmh')).toBe('99.7 km/h');
    expect(formatSpeed(50_000, 'Kmh')).toBe('180 km/h');
    expect(formatSpeed(50_000, 'Mph')).toBe('112 mph');
  });

  it('reads a distance typed in metres', () => {
    expect(parseMetres('25')).toBe(25_000);
    expect(parseMetres(' 12.5 ')).toBe(12_500);
    expect(parseMetres('12,5')).toBe(12_500);
    expect(parseMetres('30 m')).toBe(30_000);
    expect(parseMetres('30M')).toBe(30_000);
    expect(parseMetres('0.001')).toBe(1);
  });

  it('refuses what is not a distance', () => {
    for (const bad of ['', ' ', '0', '0.0', '-5', 'abc', '1e3', '12.', '.5', '1.2.3', '5 ft']) {
      expect(parseMetres(bad), bad).toBeUndefined();
    }
  });

  it('shows a distance the way it is typed', () => {
    expect(formatMetres(25_000)).toBe('25');
    expect(formatMetres(12_500)).toBe('12.5');
    expect(parseMetres(formatMetres(7_325))).toBe(7_325);
  });
});

describe('the profile in use', () => {
  const timing: TimingProfiles = {
    active: 'p2',
    profiles: [
      { id: 'p1', ...emptyProfile('Garage') },
      { id: 'p2', ...FIELD }
    ]
  };

  it('is the one named', () => {
    expect(profileInUse(timing)?.name).toBe('Field');
    expect(profileInUse(timing)?.id).toBe('p2');
    expect(profileInUse({ active: 'p1', profiles: timing.profiles })?.name).toBe('Garage');
  });

  it('is nothing when none is chosen, the list is not read yet, or the one named is gone', () => {
    for (const none of [
      undefined,
      { profiles: timing.profiles },
      { active: 'gone', profiles: [] }
    ]) {
      expect(profileInUse(none)).toBeUndefined();
    }
  });
});

describe('an event’s own timing', () => {
  const saved: TimingProfiles = {
    active: 'p1',
    profiles: [
      { id: 'p1', ...emptyProfile('Garage') },
      { id: 'p2', ...FIELD }
    ]
  };

  it('a profile’s parts are everything but its name', () => {
    const parts = partsOf(FIELD);
    expect(parts).toEqual({
      primary: 'nh',
      alternates: ['b1'],
      splits: FIELD.splits,
      traps: FIELD.traps,
      speed_unit: 'Mph'
    });
    expect('name' in parts).toBe(false);
  });

  it('a profile’s parts are a copy: changing them leaves the profile alone', () => {
    const before = structuredClone(FIELD);
    const parts = partsOf(FIELD);
    parts.alternates.push('x');
    parts.splits[0].timers.push('x');
    parts.splits[0].name = 'Moved';
    parts.traps[0].distance_mm = 1;
    expect(FIELD).toEqual(before);
  });

  it('a profile with no primary gives parts with no primary key at all', () => {
    const parts = partsOf(emptyProfile('Garage'));
    expect(parts).toEqual({ alternates: [], splits: [], traps: [], speed_unit: 'Kmh' });
    expect('primary' in parts).toBe(false);
  });

  it('one timer is that timer as the primary and nothing else, in km/h', () => {
    expect(oneTimer('nh')).toEqual({
      primary: 'nh',
      alternates: [],
      splits: [],
      traps: [],
      speed_unit: 'Kmh'
    });
    // Each call gives its own lists.
    expect(oneTimer('nh').alternates).not.toBe(oneTimer('nh').alternates);
  });

  it('is empty when it names no primary, or is not there', () => {
    expect(isEmpty(undefined)).toBe(true);
    expect(isEmpty(partsOf(emptyProfile('Garage')))).toBe(true);
    expect(isEmpty(oneTimer('nh'))).toBe(false);
    expect(isEmpty(partsOf(FIELD))).toBe(false);
  });

  it('is the same as the saved profile with the same parts', () => {
    expect(sameAsSaved(partsOf(FIELD), saved)?.id).toBe('p2');
    expect(sameAsSaved(partsOf(FIELD), saved)?.name).toBe('Field');
    // The first one that matches, in the order they were saved.
    const twice: TimingProfiles = {
      profiles: [...saved.profiles, { id: 'p3', ...FIELD, name: 'Field again' }]
    };
    expect(sameAsSaved(partsOf(FIELD), twice)?.id).toBe('p2');
  });

  it('ignores the name, and the seats the Director keeps beside an event’s timing', () => {
    const named = { ...partsOf(FIELD), name: 'Something else' };
    expect(sameAsSaved(named, saved)?.id).toBe('p2');
    const event: EventTiming = { ...partsOf(FIELD), seats: ['a', 'b'] };
    expect(sameAsSaved(event, saved)?.id).toBe('p2');
  });

  it('an empty timing is the same as a saved profile with nothing in it', () => {
    expect(sameAsSaved(partsOf(emptyProfile('x')), saved)?.id).toBe('p1');
  });

  it('is the same as none when any part differs', () => {
    const parts = partsOf(FIELD);
    const changed: (typeof parts)[] = [
      { ...parts, primary: 'b1', alternates: ['nh'] },
      { ...parts, alternates: [] },
      { ...parts, alternates: ['b1', 'x'] },
      { ...parts, splits: [...parts.splits].reverse() },
      { ...parts, splits: [{ name: 'Far side', timers: ['b2'] }, parts.splits[1]] },
      { ...parts, traps: parts.traps.slice(0, 2) },
      { ...parts, traps: [{ ...parts.traps[0], distance_mm: 26_000 }, ...parts.traps.slice(1)] },
      { ...parts, speed_unit: 'Kmh' },
      oneTimer('nh')
    ];
    for (const other of changed)
      expect(sameAsSaved(other, saved), JSON.stringify(other)).toBeUndefined();
  });

  it('is the same as none with nothing to compare', () => {
    expect(sameAsSaved(undefined, saved)).toBeUndefined();
    expect(sameAsSaved(partsOf(FIELD), undefined)).toBeUndefined();
    expect(sameAsSaved(partsOf(FIELD), { profiles: [] })).toBeUndefined();
  });

  it('a timer’s part is read from an event’s timing as from a profile', () => {
    const event: EventTiming = { ...partsOf(FIELD), seats: [] };
    expect(roleOf(event, 'nh')).toEqual({ part: 'primary' });
    expect(roleLabel(event, 'b1')).toBe('Alternate');
    expect(roleLabel(event, 'b3')).toBe('Tree');
    // Setting a part keeps the shape it was given: no name appears.
    const next = setRole(partsOf(FIELD), 'b1', 'primary');
    expect(next.primary).toBe('b1');
    expect(next.alternates).toEqual(['nh']);
    expect('name' in next).toBe(false);
    expect(newSplitName(partsOf(FIELD))).toBe('Split 3');
    expect(removeSplit(partsOf(FIELD), 0).splits.map((gate) => gate.name)).toEqual(['Tree']);
  });
});

describe('a timer’s part', () => {
  it('is read from the profile', () => {
    expect(roleOf(FIELD, 'nh')).toEqual({ part: 'primary' });
    expect(roleOf(FIELD, 'b1')).toEqual({ part: 'alternate', rank: 0 });
    expect(roleOf(FIELD, 'b3')).toEqual({ part: 'split', split: 1 });
    expect(roleOf(FIELD, 'spare')).toEqual({ part: 'none' });
    expect(roleOf(undefined, 'nh')).toEqual({ part: 'none' });
  });

  it('has words and a picker value', () => {
    expect(roleLabel(FIELD, 'nh')).toBe('Primary');
    expect(roleLabel(FIELD, 'b1')).toBe('Alternate');
    expect(roleLabel({ ...FIELD, alternates: ['b1', 'x'] }, 'x')).toBe('Alternate 2');
    expect(roleLabel(FIELD, 'b2')).toBe('Far end');
    expect(roleLabel(FIELD, 'spare')).toBe('');
    expect(roleValue(roleOf(FIELD, 'b3'))).toBe('split:1');
    expect(roleValue(roleOf(FIELD, 'b1'))).toBe('alternate');
    expect(roleValue(roleOf(FIELD, 'spare'))).toBe('none');
  });
});

describe('setRole', () => {
  it('never changes the profile it was given', () => {
    const before = JSON.stringify(FIELD);
    setRole(FIELD, 'b1', 'primary');
    setRole(FIELD, 'nh', 'none');
    setRole(FIELD, 'b2', 'split:new');
    removeSplit(FIELD, 0);
    expect(JSON.stringify(FIELD)).toBe(before);
  });

  it('gives the first timer chosen the primary’s part', () => {
    const one = setRole(emptyProfile('New'), 'nh', 'primary');
    expect(one.primary).toBe('nh');
    expect(one.alternates).toEqual([]);
  });

  it('makes a timer asked to be an alternate the primary when there is none', () => {
    expect(setRole(emptyProfile('New'), 'b1', 'alternate').primary).toBe('b1');
  });

  it('moves the old primary to first alternate when another becomes the primary', () => {
    const next = setRole(FIELD, 'spare', 'primary');
    expect(next.primary).toBe('spare');
    expect(next.alternates).toEqual(['nh', 'b1']);
    // An alternate promoted swaps with the primary.
    const swapped = setRole(FIELD, 'b1', 'primary');
    expect(swapped.primary).toBe('b1');
    expect(swapped.alternates).toEqual(['nh']);
    expect(swapped.splits).toEqual(FIELD.splits);
  });

  it('moves the first alternate up when the primary is taken away', () => {
    const next = setRole(FIELD, 'nh', 'none');
    expect(next.primary).toBe('b1');
    expect(next.alternates).toEqual([]);
    expect(next.splits).toEqual(FIELD.splits);
    expect(next.traps).toEqual(FIELD.traps);
  });

  it('clears what was measured from the start/finish when nothing is left there', () => {
    const alone = { ...FIELD, alternates: [] };
    const next = setRole(alone, 'nh', 'none');
    expect(next.primary).toBeUndefined();
    expect(next.splits).toEqual([]);
    expect(next.traps).toEqual([]);
  });

  it('moves the primary to a split gate and promotes the alternate in its place', () => {
    const next = setRole(FIELD, 'nh', 'split:1');
    expect(next.primary).toBe('b1');
    expect(next.splits[1].timers).toEqual(['b3', 'nh']);
  });

  it('adds a split gate after the others, with a name no gate has', () => {
    const next = setRole(FIELD, 'spare', 'split:new');
    expect(next.splits.map((gate) => gate.name)).toEqual(['Far end', 'Tree', 'Split 3']);
    expect(next.splits[2].timers).toEqual(['spare']);
    const taken = { ...FIELD, splits: [...FIELD.splits, { name: 'split 3', timers: ['x'] }] };
    expect(newSplitName(taken)).toBe('Split 4');
    expect(newSplitName(emptyProfile('New'))).toBe('Split 1');
  });

  it('puts a second timer at a split gate', () => {
    const next = setRole(FIELD, 'spare', 'split:0');
    expect(next.splits[0].timers).toEqual(['b2', 'spare']);
  });

  it('removes a split gate, and its traps, when its only timer leaves', () => {
    const next = setRole(FIELD, 'b2', 'none');
    expect(next.splits.map((gate) => gate.name)).toEqual(['Tree']);
    // "Straight" and "Back" used the gate; "Home" was gate 2 and is now gate 1.
    expect(next.traps).toEqual([{ name: 'Home', from: 1, to: 0, distance_mm: 40_000 }]);
  });

  it('lands on the gate that was meant when moving a timer removes a gate before it', () => {
    // b2 is the only timer at gate 0. Moving it to gate 1 ("Tree") removes gate 0, and
    // "Tree" becomes gate 0: the timer must still land on "Tree".
    const next = setRole(FIELD, 'b2', 'split:1');
    expect(next.splits).toEqual([{ name: 'Tree', timers: ['b3', 'b2'] }]);
  });

  it('keeps a gate that still has a timer when one of its two leaves', () => {
    const two = setRole(FIELD, 'spare', 'split:0');
    const next = setRole(two, 'b2', 'alternate');
    expect(next.splits[0]).toEqual({ name: 'Far end', timers: ['spare'] });
    expect(next.alternates).toEqual(['b1', 'b2']);
    expect(next.traps).toEqual(FIELD.traps);
  });

  it('changes nothing when the timer already has that part', () => {
    expect(setRole(FIELD, 'b3', 'split:1')).toEqual(FIELD);
    expect(setRole(FIELD, 'nh', 'primary')).toEqual(FIELD);
    expect(setRole(FIELD, 'spare', 'none')).toEqual(FIELD);
  });

  it('ignores a split gate that is not there', () => {
    const next = setRole(FIELD, 'spare', 'split:9');
    expect(roleOf(next, 'spare')).toEqual({ part: 'none' });
    expect(next.splits).toEqual(FIELD.splits);
  });
});

describe('removeSplit', () => {
  it('renumbers the traps after the gate and drops the ones that used it', () => {
    const next = removeSplit(FIELD, 1);
    expect(next.splits.map((gate) => gate.name)).toEqual(['Far end']);
    expect(next.traps).toEqual([{ name: 'Straight', from: 0, to: 1, distance_mm: 25_000 }]);
  });

  it('does nothing for a gate that is not there', () => {
    expect(removeSplit(FIELD, 5)).toEqual(FIELD);
    expect(removeSplit(FIELD, -1)).toEqual(FIELD);
  });
});

describe('traps', () => {
  it('offers the start/finish and then each split gate', () => {
    expect(gateOptions(FIELD)).toEqual([
      { gate: 0, label: 'Start/finish' },
      { gate: 1, label: 'Far end' },
      { gate: 2, label: 'Tree' }
    ]);
  });

  it('says why a trap cannot be saved', () => {
    const trouble = (from: number, to: number, distance_mm: number): string | undefined =>
      trapTrouble(FIELD, { from, to, distance_mm });
    expect(trouble(0, 1, 5000)).toBeUndefined();
    expect(trouble(2, 0, 5000)).toBeUndefined();
    expect(trouble(1, 2, 5000)).toBeUndefined();
    expect(trouble(1, 1, 5000)).toBe('Pick two different gates.');
    expect(trouble(0, 0, 5000)).toBe('Pick two different gates.');
    expect(trouble(2, 1, 5000)).toBe('The second gate must come after the first.');
    expect(trouble(0, 3, 5000)).toBe('Pick two gates.');
    expect(trouble(0, 1, 0)).toBe('Give the distance in metres.');
    expect(trouble(0, 1, Number.NaN)).toBe('Give the distance in metres.');
  });
});

const TIMING: RaceTimingView = {
  speed_unit: 'Mph',
  primary: 'nh',
  alternates: ['b1'],
  splits: ['Far end', 'Tree'],
  traps: [
    { name: 'Straight', from: 0, to: 1, distance_mm: 25_000 },
    { name: 'Home', from: 2, to: 0, distance_mm: 40_000 }
  ],
  lap_timer: 'nh'
};

const lap = (
  crossing: number | undefined,
  splits: [number, number][],
  speeds: [number, number][] = []
): LapSplitsView => ({
  ...(crossing === undefined ? {} : { crossing }),
  started_at: 0,
  splits: splits.map(([gate, micros]) => ({ gate, at: micros, micros })),
  speeds: speeds.map(([trap, mm_per_s]) => ({ trap, micros: 1, mm_per_s }))
});

type Seat = Pick<RaceSeatView, 'splits'>;
const seat = (splits: LapSplitsView[]): Seat => ({ splits });

describe('a race’s speed unit', () => {
  it('is the one the race was started with, and km/h for a race with no other timers', () => {
    expect(speedUnitOf({ timing: TIMING })).toBe('Mph');
    expect(speedUnitOf({})).toBe('Kmh');
    expect(speedUnitOf(undefined)).toBe('Kmh');
  });
});

describe('a race’s gates and traps', () => {
  it('are named, with a number for a gate the race does not name', () => {
    expect(gateName(TIMING, 0)).toBe('Start/finish');
    expect(gateName(TIMING, 2)).toBe('Tree');
    expect(gateName(TIMING, 7)).toBe('Split 7');
    expect(gateName(undefined, 1)).toBe('Split 1');
    expect(trapStretch(TIMING, TIMING.traps[0])).toBe('Start/finish to Far end, 25 m');
    expect(trapStretch(TIMING, TIMING.traps[1])).toBe('Tree to Start/finish, 40 m');
  });
});

describe('split cells', () => {
  it('are in course order with sector times', () => {
    // Given out of order on purpose.
    const cells = splitCells(
      TIMING,
      lap(10, [
        [2, 7_000_000],
        [1, 3_000_000]
      ])
    );
    expect(cells).toEqual([
      { gate: 1, name: 'Far end', micros: 3_000_000, sectorMicros: 3_000_000 },
      { gate: 2, name: 'Tree', micros: 7_000_000, sectorMicros: 4_000_000 }
    ]);
  });

  it('measure a sector from the last gate that heard the pilot', () => {
    // Gate 1 missed: gate 2's sector is from the start of the lap.
    expect(splitCells(TIMING, lap(10, [[2, 7_000_000]]))[0].sectorMicros).toBe(7_000_000);
  });

  it('leave the sector time out for a gate heard before the gate before it', () => {
    // Tree heard at 3 s, Far end at 5 s: out of course order, a false pass at Tree.
    const cells = splitCells(
      { ...TIMING, splits: ['Far end', 'Tree', 'Hill'] },
      lap(10, [
        [1, 5_000_000],
        [2, 3_000_000],
        [3, 8_000_000]
      ])
    );
    expect(cells).toEqual([
      { gate: 1, name: 'Far end', micros: 5_000_000, sectorMicros: 5_000_000 },
      { gate: 2, name: 'Tree', micros: 3_000_000 },
      // The next gate is measured from the latest gate before it, not from the stray one.
      { gate: 3, name: 'Hill', micros: 8_000_000, sectorMicros: 3_000_000 }
    ]);
    expect(cells[1]).not.toHaveProperty('sectorMicros');
  });

  it('leave the sector time out when it would be nothing: two gates at the same moment', () => {
    const cells = splitCells(
      TIMING,
      lap(10, [
        [1, 4_000_000],
        [2, 4_000_000]
      ])
    );
    expect(cells[0].sectorMicros).toBe(4_000_000);
    expect(cells[1]).toEqual({ gate: 2, name: 'Tree', micros: 4_000_000 });
  });

  it('are empty for a lap with none', () => {
    expect(splitCells(TIMING, undefined)).toEqual([]);
    expect(splitCells(TIMING, lap(10, []))).toEqual([]);
  });
});

describe('speed cells', () => {
  it('name the trap and show the speed in the unit', () => {
    const cells = speedCells(
      TIMING,
      lap(
        10,
        [],
        [
          [1, 20_000],
          [0, 10_000]
        ]
      ),
      'Kmh'
    );
    expect(cells.map((cell) => [cell.name, cell.text])).toEqual([
      ['Straight', '36.0 km/h'],
      ['Home', '72.0 km/h']
    ]);
    expect(speedCells(TIMING, lap(10, [], [[0, 10_000]]), 'Mph')[0].text).toBe('22.4 mph');
  });

  it('name a trap the race does not by its number', () => {
    expect(speedCells(undefined, lap(10, [], [[3, 10_000]]), 'Kmh')[0].name).toBe('Speed 4');
  });
});

describe('the latest split and speed of a lap', () => {
  it('is the gate furthest round the course, however the splits are ordered', () => {
    const flown = lap(undefined, [
      [2, 7_000_000],
      [1, 3_000_000]
    ]);
    expect(latestSplit(TIMING, flown)).toEqual({
      gate: 2,
      name: 'Tree',
      micros: 7_000_000,
      sectorMicros: 4_000_000
    });
    expect(latestSplit(TIMING, lap(undefined, [[1, 3_000_000]]))?.name).toBe('Far end');
    expect(latestSplit(TIMING, lap(undefined, []))).toBeUndefined();
    expect(latestSplit(TIMING, undefined)).toBeUndefined();
  });

  it('is the trap that ends furthest round, and a trap ending at the start/finish is last of all', () => {
    // TIMING: trap 0 ends at gate 1, trap 1 ends at the start/finish.
    expect(latestSpeed(TIMING, lap(undefined, [], [[0, 10_000]]), 'Kmh')).toEqual({
      trap: 0,
      name: 'Straight',
      text: '36.0 km/h',
      mmPerS: 10_000
    });
    const both = lap(
      10,
      [],
      [
        [1, 20_000],
        [0, 10_000]
      ]
    );
    expect(latestSpeed(TIMING, both, 'Kmh')?.name).toBe('Home');
    expect(latestSpeed(TIMING, both, 'Mph')?.text).toBe('44.7 mph');
    const three: RaceTimingView = {
      ...TIMING,
      traps: [
        { name: 'A', from: 0, to: 2, distance_mm: 1000 },
        { name: 'B', from: 0, to: 1, distance_mm: 1000 },
        { name: 'C', from: 1, to: 2, distance_mm: 1000 }
      ]
    };
    const flown = lap(
      undefined,
      [],
      [
        [0, 1000],
        [1, 2000]
      ]
    );
    // A ends at gate 2, B at gate 1: A is the later, though it was set up first.
    expect(latestSpeed(three, flown, 'Kmh')?.name).toBe('A');
    // Two traps ending at the same gate: the one set up later.
    const tied = lap(
      undefined,
      [],
      [
        [0, 1000],
        [2, 2000]
      ]
    );
    expect(latestSpeed(three, tied, 'Kmh')?.name).toBe('C');
  });

  it('is nothing for a lap with no speed, and a trap the race does not name comes first', () => {
    expect(latestSpeed(TIMING, lap(undefined, []), 'Kmh')).toBeUndefined();
    expect(latestSpeed(TIMING, undefined, 'Kmh')).toBeUndefined();
    const odd = lap(
      undefined,
      [],
      [
        [9, 5000],
        [0, 10_000]
      ]
    );
    expect(latestSpeed(TIMING, odd, 'Kmh')?.name).toBe('Straight');
    expect(latestSpeed(undefined, lap(undefined, [], [[3, 10_000]]), 'Kmh')?.name).toBe('Speed 4');
  });
});

describe('a lap’s splits and speeds together', () => {
  const flown = seat([
    lap(
      10,
      [
        [2, 7_000_000],
        [1, 3_000_000]
      ],
      [[0, 10_000]]
    ),
    lap(undefined, [[1, 5]])
  ]);

  it('are found by the lap’s crossing, in the race’s unit', () => {
    const timing = lapTiming({ timing: TIMING }, flown, 10);
    expect(timing.splits.map((cell) => [cell.name, cell.micros, cell.sectorMicros])).toEqual([
      ['Far end', 3_000_000, 3_000_000],
      ['Tree', 7_000_000, 4_000_000]
    ]);
    // TIMING asks for miles an hour.
    expect(timing.speeds.map((cell) => [cell.name, cell.text])).toEqual([['Straight', '22.4 mph']]);
  });

  it('are empty for a lap with none, and for a race that names no timing', () => {
    expect(lapTiming({ timing: TIMING }, flown, 99)).toEqual({ splits: [], speeds: [] });
    expect(lapTiming({}, flown, 10)).toEqual({ splits: [], speeds: [] });
  });
});

describe('whether a race has split times or speeds to show', () => {
  it('needs a split gate or a trap: alternates alone are not enough', () => {
    expect(hasSplitsOrTraps(undefined)).toBe(false);
    expect(hasSplitsOrTraps({})).toBe(false);
    expect(hasSplitsOrTraps({ timing: TIMING })).toBe(true);
    expect(hasSplitsOrTraps({ timing: { ...TIMING, splits: [], traps: [] } })).toBe(false);
    expect(hasSplitsOrTraps({ timing: { ...TIMING, traps: [] } })).toBe(true);
    expect(hasSplitsOrTraps({ timing: { ...TIMING, splits: [] } })).toBe(true);
  });
});

describe('finding a lap’s splits', () => {
  const flown = seat([lap(10, [[1, 3]]), lap(20, [[1, 4]]), lap(undefined, [[1, 5]])]);

  it('by the crossing that ended the lap', () => {
    expect(splitsOfLap(flown, 20)?.splits[0].micros).toBe(4);
    expect(splitsOfLap(flown, 99)).toBeUndefined();
  });

  it('and for the lap in the air', () => {
    expect(splitsInTheAir(flown)?.splits[0].micros).toBe(5);
    expect(splitsInTheAir(seat([lap(10, [[1, 3]])]))).toBeUndefined();
  });
});

describe('a timer’s clock warning', () => {
  const on = (clock_error_micros?: number) => ({ connected: true, clock_error_micros });
  const TWO = { ...FIELD, alternates: ['b1'], splits: [] };

  it('warns at more than 5 ms, as a named threshold', () => {
    expect(CLOCK_TROUBLE_MICROS).toBe(5_000);
  });

  it('says a connected timer’s clock is not measured yet', () => {
    expect(clockTrouble(on())).toBe('Clock not measured yet.');
    expect(clockTrouble({ connected: true })).toBe('Clock not measured yet.');
  });

  it('says nothing at or under the threshold', () => {
    expect(clockTrouble(on(0))).toBeUndefined();
    expect(clockTrouble(on(800))).toBeUndefined();
    expect(clockTrouble(on(CLOCK_TROUBLE_MICROS))).toBeUndefined();
  });

  it('says how well the clock is known when that is worse than the threshold', () => {
    expect(clockTrouble(on(CLOCK_TROUBLE_MICROS + 1))).toBe(
      'Clock only known to within 6 ms. Split times and speeds may be off.'
    );
    expect(clockTrouble(on(12_000))).toBe(
      'Clock only known to within 12 ms. Split times and speeds may be off.'
    );
    expect(clockTrouble(on(12_400))).toBe(
      'Clock only known to within 13 ms. Split times and speeds may be off.'
    );
  });

  it('says nothing for a timer that is not connected, or not known', () => {
    expect(clockTrouble({ connected: false })).toBeUndefined();
    expect(clockTrouble({ connected: false, clock_error_micros: 50_000 })).toBeUndefined();
    expect(clockTrouble(undefined)).toBeUndefined();
  });

  it('lists every timer of a timing once: primary, alternates, split gates', () => {
    expect(timersIn(undefined)).toEqual([]);
    expect(timersIn(emptyProfile('x'))).toEqual([]);
    expect(timersIn(oneTimer('nh'))).toEqual(['nh']);
    expect(
      timersIn({
        ...TWO,
        splits: [
          { name: 'Far', timers: ['s1', 's2'] },
          { name: 'Tree', timers: ['s1'] }
        ]
      })
    ).toEqual(['nh', 'b1', 's1', 's2']);
  });

  it('warns about a timer that has a part in a timing with another timer', () => {
    expect(clockTroubleIn(TWO, 'nh', on())).toBe('Clock not measured yet.');
    expect(clockTroubleIn(TWO, 'b1', on(9_000))).toMatch(/^Clock only known to within 9 ms\./);
    const split = { ...oneTimer('nh'), splits: [{ name: 'Far', timers: ['s1'] }] };
    expect(clockTroubleIn(split, 's1', on())).toBe('Clock not measured yet.');
    expect(clockTroubleIn(split, 'nh', on())).toBe('Clock not measured yet.');
  });

  it('does not warn about a timer alone: its lap times are on its own clock', () => {
    expect(clockTroubleIn(oneTimer('nh'), 'nh', on())).toBeUndefined();
    expect(clockTroubleIn(oneTimer('nh'), 'nh', on(90_000))).toBeUndefined();
  });

  it('does not warn about a timer with no part, a good clock, no timing, or no connection', () => {
    expect(clockTroubleIn(TWO, 'other', on())).toBeUndefined();
    expect(clockTroubleIn(TWO, 'b1', on(1_000))).toBeUndefined();
    expect(clockTroubleIn(undefined, 'nh', on())).toBeUndefined();
    expect(clockTroubleIn(TWO, 'b1', { connected: false })).toBeUndefined();
  });
});

describe('the fastest through each trap', () => {
  it('is found across seats and laps, the lap in the air included', () => {
    const race = {
      timing: TIMING,
      seats: [
        seat([
          lap(10, [], [[0, 15_000]]),
          lap(
            20,
            [],
            [
              [0, 18_000],
              [1, 9_000]
            ]
          )
        ]),
        seat([lap(11, [], [[0, 17_000]]), lap(undefined, [], [[0, 21_000]])])
      ] as RaceSeatView[]
    };
    expect(fastestThroughTraps(race)).toEqual([
      { trap: 0, name: 'Straight', mmPerS: 21_000, seat: 1 },
      { trap: 1, name: 'Home', mmPerS: 9_000, seat: 0, crossing: 20 }
    ]);
    expect(seatBestSpeed(race.seats[0], 0)).toBe(18_000);
    expect(seatBestSpeed(race.seats[1], 1)).toBeUndefined();
  });

  it('ignores the lap in the air once the race is over, and counts it until then', () => {
    const seats = [
      seat([lap(10, [], [[0, 15_000]])]),
      // The lap in the air is the fastest through Straight, and the only pass through Home.
      seat([
        lap(11, [], [[0, 17_000]]),
        lap(
          undefined,
          [],
          [
            [0, 21_000],
            [1, 9_000]
          ]
        )
      ])
    ] as RaceSeatView[];
    const withAir = [
      { trap: 0, name: 'Straight', mmPerS: 21_000, seat: 1 },
      { trap: 1, name: 'Home', mmPerS: 9_000, seat: 1 }
    ];
    expect(fastestThroughTraps({ timing: TIMING, seats })).toEqual(withAir);
    expect(fastestThroughTraps({ timing: TIMING, seats, state: 'Running' })).toEqual(withAir);
    expect(fastestThroughTraps({ timing: TIMING, seats, state: 'Staging' })).toEqual(withAir);
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      // Home was only flown after the last lap: it has no line at all.
      expect(fastestThroughTraps({ timing: TIMING, seats, state })).toEqual([
        { trap: 0, name: 'Straight', mmPerS: 17_000, seat: 1, crossing: 11 }
      ]);
    }
  });

  it('keeps the first of two equal speeds, and is empty when nobody has been through', () => {
    const tie = {
      timing: TIMING,
      seats: [
        seat([lap(10, [], [[0, 15_000]])]),
        seat([lap(11, [], [[0, 15_000]])])
      ] as RaceSeatView[]
    };
    expect(fastestThroughTraps(tie)[0].seat).toBe(0);
    expect(fastestThroughTraps({ timing: TIMING, seats: [] })).toEqual([]);
    expect(fastestThroughTraps({ seats: [seat([]) as RaceSeatView] })).toEqual([]);
    // A race that names no trap has no fastest, whatever speeds its seats carry: a
    // speed with no trap behind it has no name and no stretch to show.
    const carried = [seat([lap(10, [], [[0, 15_000]])]) as RaceSeatView];
    expect(fastestThroughTraps({ seats: carried })).toEqual([]);
    expect(fastestThroughTraps({ timing: { ...TIMING, traps: [] }, seats: carried })).toEqual([]);
    // A speed that names a trap the race does not have is left out; the others stay.
    const stray = [
      seat([
        lap(
          10,
          [],
          [
            [0, 15_000],
            [9, 99_000]
          ]
        )
      ]) as RaceSeatView
    ];
    expect(fastestThroughTraps({ timing: TIMING, seats: stray }).map((best) => best.trap)).toEqual([
      0
    ]);
  });
});

describe('the laps of a seat that have something to show', () => {
  const done = lap(10, [[1, 3_000_000]], [[0, 15_000]]);
  const air = lap(undefined, [[1, 2_000_000]], [[0, 21_000]]);
  const flown = seat([done, air]);

  it('are every lap while the race is on, or when it is not said how the race stands', () => {
    expect(shownSplits({}, flown)).toEqual([done, air]);
    expect(shownSplits({ state: 'Staging' }, flown)).toEqual([done, air]);
    expect(shownSplits({ state: 'Running' }, flown)).toEqual([done, air]);
  });

  it('are only the finished laps once the race is stopped, saved or thrown out', () => {
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      expect(shownSplits({ state }, flown)).toEqual([done]);
    }
    expect(shownSplits({ state: 'Saved' }, seat([air]))).toEqual([]);
  });

  it('never change the seat they were given', () => {
    shownSplits({ state: 'Saved' }, flown);
    expect(flown.splits).toEqual([done, air]);
  });
});

describe('a seat’s best speed through one trap', () => {
  const flown = seat([
    lap(10, [], [[0, 15_000]]),
    lap(
      undefined,
      [],
      [
        [0, 21_000],
        [1, 9_000]
      ]
    )
  ]);

  it('reads every lap when it is not told of the race, and while the race is on', () => {
    expect(seatBestSpeed(flown, 0)).toBe(21_000);
    expect(seatBestSpeed(flown, 0, {})).toBe(21_000);
    expect(seatBestSpeed(flown, 0, { state: 'Running' })).toBe(21_000);
    expect(seatBestSpeed(flown, 1, { state: 'Running' })).toBe(9_000);
  });

  it('leaves the lap in the air out of a race that is over', () => {
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      expect(seatBestSpeed(flown, 0, { state })).toBe(15_000);
      expect(seatBestSpeed(flown, 1, { state })).toBeUndefined();
    }
  });
});

describe('a seat’s top speed through each trap', () => {
  /** Three traps, so one can sit unflown between two that are flown. */
  const THREE: RaceTimingView = {
    ...TIMING,
    speed_unit: 'Kmh',
    traps: [
      { name: 'Straight', from: 0, to: 1, distance_mm: 25_000 },
      { name: 'Back', from: 1, to: 2, distance_mm: 12_500 },
      { name: 'Home', from: 2, to: 0, distance_mm: 40_000 }
    ]
  };

  it('is the best pass over every lap, the lap in the air included', () => {
    const flown = seat([
      lap(
        10,
        [],
        [
          [0, 15_000],
          [2, 12_000]
        ]
      ),
      lap(
        20,
        [],
        [
          [0, 18_000],
          [2, 9_000]
        ]
      ),
      lap(undefined, [], [[0, 20_000]])
    ]);
    expect(topSpeeds({ timing: THREE }, flown)).toEqual([
      { trap: 0, name: 'Straight', text: '72.0 km/h', mmPerS: 20_000 },
      { trap: 2, name: 'Home', text: '43.2 km/h', mmPerS: 12_000 }
    ]);
    expect(topSpeeds({ timing: THREE, state: 'Running' }, flown)[0].mmPerS).toBe(20_000);
    // Without the lap in the air, the best finished lap stands.
    expect(topSpeeds({ timing: THREE }, seat(flown.splits.slice(0, 2)))[0].mmPerS).toBe(18_000);
  });

  it('leaves the lap in the air out once the race is over', () => {
    const flown = seat([
      lap(10, [], [[0, 18_000]]),
      lap(
        undefined,
        [],
        [
          [0, 20_000],
          [2, 12_000]
        ]
      )
    ]);
    expect(topSpeeds({ timing: THREE, state: 'Running' }, flown)).toEqual([
      { trap: 0, name: 'Straight', text: '72.0 km/h', mmPerS: 20_000 },
      { trap: 2, name: 'Home', text: '43.2 km/h', mmPerS: 12_000 }
    ]);
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      expect(topSpeeds({ timing: THREE, state }, flown)).toEqual([
        { trap: 0, name: 'Straight', text: '64.8 km/h', mmPerS: 18_000 }
      ]);
    }
  });

  it('is in the order the traps were set up, whatever order the speeds came in', () => {
    const flown = seat([
      lap(
        10,
        [],
        [
          [2, 9_000],
          [1, 5_000]
        ]
      ),
      lap(20, [], [[0, 18_000]])
    ]);
    expect(topSpeeds({ timing: THREE }, flown).map((cell) => [cell.trap, cell.name])).toEqual([
      [0, 'Straight'],
      [1, 'Back'],
      [2, 'Home']
    ]);
  });

  it('leaves out a trap the seat never flew through, and keeps the others’ numbers', () => {
    const flown = seat([lap(10, [], [[2, 9_000]])]);
    expect(topSpeeds({ timing: THREE }, flown)).toEqual([
      { trap: 2, name: 'Home', text: '32.4 km/h', mmPerS: 9_000 }
    ]);
    expect(topSpeeds({ timing: THREE }, seat([]))).toEqual([]);
    expect(topSpeeds({ timing: THREE }, seat([lap(10, [[1, 3_000_000]])]))).toEqual([]);
  });

  it('is empty for a race that names no timing or no trap, whatever the seat carries', () => {
    const flown = seat([lap(10, [], [[0, 15_000]])]);
    expect(topSpeeds({}, flown)).toEqual([]);
    expect(topSpeeds({ timing: { ...THREE, traps: [] } }, flown)).toEqual([]);
  });

  it('is in the race’s own unit', () => {
    const flown = seat([lap(10, [], [[0, 10_000]])]);
    expect(topSpeeds({ timing: THREE }, flown)[0].text).toBe('36.0 km/h');
    expect(topSpeeds({ timing: { ...THREE, speed_unit: 'Mph' } }, flown)[0].text).toBe('22.4 mph');
  });
});

describe('a lap’s splits and speeds in words', () => {
  const time = (micros: number): string => `${micros / 1_000_000}s`;
  const flown = seat([
    lap(
      10,
      [
        [2, 7_000_000],
        [1, 3_000_000]
      ],
      [
        [1, 20_000],
        [0, 10_000]
      ]
    ),
    lap(20, [[1, 4_000_000]]),
    lap(30, [], [[0, 10_000]])
  ]);

  it('are the splits in course order, then the speeds, each by name', () => {
    // The time is from the start of the lap, not the sector. TIMING asks for miles an hour.
    expect(lapTimingWords(lapTiming({ timing: TIMING }, flown, 10), time)).toBe(
      'Far end 3s · Tree 7s · Straight 22.4 mph · Home 44.7 mph'
    );
  });

  it('are only the splits, or only the speeds, when that is all the lap has', () => {
    expect(lapTimingWords(lapTiming({ timing: TIMING }, flown, 20), time)).toBe('Far end 4s');
    expect(lapTimingWords(lapTiming({ timing: TIMING }, flown, 30), time)).toBe(
      'Straight 22.4 mph'
    );
  });

  it('are empty for a lap with neither', () => {
    expect(lapTimingWords({ splits: [], speeds: [] }, time)).toBe('');
    expect(lapTimingWords(lapTiming({ timing: TIMING }, flown, 99), time)).toBe('');
    expect(lapTimingWords(lapTiming({}, flown, 10), time)).toBe('');
  });
});

describe('followTrouble', () => {
  it('speaks only for a connected timer with a problem', () => {
    expect(followTrouble('Backup', { connected: true })).toBeUndefined();
    expect(followTrouble('Backup', { connected: false, follow_problem: 'x' })).toBeUndefined();
    expect(followTrouble('Backup', { connected: true, follow_problem: 'It refused.' })).toEqual({
      trouble: "Backup is not on the primary's channels.",
      detail: 'It refused.'
    });
  });
});
