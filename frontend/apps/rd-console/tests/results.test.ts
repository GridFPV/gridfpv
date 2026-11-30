/** The Results page's pure helpers (`lib/results.ts`): which phases to offer, and one table. */
import { describe, expect, it } from 'vitest';
import type { Format, LapView, PilotId, PlacedView } from '@gridfpv/types';
import { buildNames } from '../src/lib/names.js';
import {
  bestLapSource,
  bestRunSource,
  defaultResult,
  heatsUnder,
  phaseRaces,
  raceDetail,
  resultChoices,
  resultTable,
  type RaceDetailRow,
  type RaceLap
} from '../src/lib/results.js';
import { FIRST_TO_3, eventView, group, heat, race, raceSeat } from './competition.js';
import { ace, bee, flownLap, lapSplits, timing } from './timingFixtures.js';

const S = 1_000_000;
const PILOTS = [
  { id: 'p-1a', callsign: 'Ace', vtx_types: [] },
  { id: 'p-2b', callsign: 'Bee', vtx_types: [] }
];

const BEST_2: Format = {
  name: 'Best 2 in a row',
  race: { end: 'Open', staging_micros: 0, first_lap: 'HoleShot' },
  completion: 'DirectorDecides',
  ranking: { sort: [{ BestConsecutive: 2 }] }
};
const PRACTICE: Format = {
  name: 'Practice',
  race: { end: 'Open', staging_micros: 0, first_lap: 'HoleShot' },
  completion: 'DirectorDecides'
};
const rankedBy = (...sort: NonNullable<Format['ranking']>['sort']): Format => ({
  ...PRACTICE,
  name: 'Ranked',
  ranking: { sort }
});

const placed = (pilot: PilotId, position: number, over: Partial<PlacedView> = {}): PlacedView => ({
  pilot,
  position,
  disqualified: false,
  position_set: false,
  flew: true,
  wins: 0,
  points: 0,
  laps: 0,
  ...over
});
const RANKING = [placed('p-1a', 1), placed('p-2b', 2)];

/** Laps of the given lengths in seconds, one after the other. */
const laps = (...seconds: number[]): LapView[] => {
  let at = 0;
  return seconds.map((length, index) => {
    const lap: LapView = {
      crossing: index + 1,
      started_at: at,
      ended_at: at + length * S,
      micros: length * S,
      restart: false,
      timer_restarted: false,
      gap: false
    };
    at += length * S;
    return lap;
  });
};

const phases = [
  group('quali', 'Qualifying', undefined, { format: BEST_2, ranking: RANKING }),
  heat('q-1', 'Qualifying Heat 1', ['p-1a', 'p-2b'], {
    parent: 'quali',
    format: BEST_2,
    ranking: RANKING
  }),
  // Not raced yet: it has no ranking.
  heat('q-2', 'Qualifying Heat 2', ['p-1a'], { parent: 'quali', format: BEST_2 }),
  // A holder with nothing of its own to show.
  group('mains', 'Mains'),
  group('mains/a', 'A-Main', 'mains', { format: FIRST_TO_3, ranking: RANKING }),
  heat('mains/a/h1', 'A-Main Race', ['p-1a', 'p-2b'], { parent: 'mains/a', ranking: RANKING }),
  // Practice lists who flew, but it is not ranked.
  heat('practice', 'Practice', ['p-1a'], { format: PRACTICE, ranking: [placed('p-1a', 1)] }),
  // A list of pilots with no format in force is not a result either.
  group('loose', 'Loose', undefined, { ranking: [placed('p-1a', 1)] })
];
const names = buildNames(phases, PILOTS);

describe('resultChoices', () => {
  it('offers every ranked phase with a ranking, in tree order, with the phases above it', () => {
    expect(resultChoices(eventView({ phases }))).toEqual([
      { id: 'quali', label: 'Qualifying', heat: false },
      { id: 'q-1', label: 'Qualifying › Qualifying Heat 1', heat: true },
      { id: 'mains/a', label: 'Mains › A-Main', heat: false },
      { id: 'mains/a/h1', label: 'Mains › A-Main › A-Main Race', heat: true }
    ]);
  });

  it('leaves out a phase with no ranking yet, an unranked one, and one with no format', () => {
    const ids = resultChoices(eventView({ phases })).map((choice) => choice.id);
    expect(ids).not.toContain('q-2');
    expect(ids).not.toContain('mains');
    expect(ids).not.toContain('practice');
    expect(ids).not.toContain('loose');
  });

  it('names a phase whose parent is missing by its own label alone', () => {
    const orphan = heat('orphan', 'Orphan', ['p-1a'], { parent: 'gone', ranking: RANKING });
    expect(resultChoices(eventView({ phases: [orphan] }))).toEqual([
      { id: 'orphan', label: 'Orphan', heat: true }
    ]);
  });

  it('is empty before anything is ranked', () => {
    expect(resultChoices(eventView())).toEqual([]);
    expect(resultChoices(eventView({ phases: [group('mains', 'Mains')] }))).toEqual([]);
  });
});

describe('heatsUnder', () => {
  const view = eventView({ phases });
  const ids = (phase: string) => heatsUnder(view, phase).map((found) => found.def.id);

  it('finds the heats directly beneath a phase', () => {
    expect(ids('quali')).toEqual(['q-1', 'q-2']);
  });

  it('finds the heats at every level beneath a phase', () => {
    expect(ids('mains')).toEqual(['mains/a/h1']);
    expect(ids('mains/a')).toEqual(['mains/a/h1']);
  });

  it('is the heat itself for a heat', () => {
    expect(ids('q-1')).toEqual(['q-1']);
  });

  it('is empty for a phase that holds no heat, and for one that is not there', () => {
    expect(ids('loose')).toEqual([]);
    expect(ids('gone')).toEqual([]);
  });
});

describe('defaultResult', () => {
  const choices = resultChoices(eventView({ phases }));
  const opened = (...races: ReturnType<typeof race>[]) =>
    defaultResult(eventView({ phases, races }), choices);

  it('opens on the phase that holds the heat raced last: it is the fuller table', () => {
    expect(opened(race('mains/a/h1', 1, 'Saved'), race('q-1', 1, 'Saved'))).toBe('quali');
    expect(opened(race('q-1', 1, 'Saved'), race('mains/a/h1', 1, 'Saved'))).toBe('mains/a');
  });

  it('counts only saved races as raced', () => {
    expect(
      opened(
        race('q-1', 1, 'Saved'),
        race('mains/a/h1', 1, 'Discarded'),
        race('mains/a/h1', 2, 'Stopped')
      )
    ).toBe('quali');
  });

  it('opens on the heat itself when the phase that holds it has no result', () => {
    const top = heat('final', 'Final', ['p-1a'], { ranking: RANKING });
    const view = eventView({ phases: [...phases, top], races: [race('final', 1, 'Saved')] });
    expect(defaultResult(view, resultChoices(view))).toBe('final');
  });

  it('opens on the first result when the heat raced last has none to show', () => {
    expect(opened(race('q-1', 1, 'Saved'), race('practice', 1, 'Saved'))).toBe('quali');
  });

  it('opens on the first result before any race is saved', () => {
    expect(opened()).toBe('quali');
    expect(opened(race('mains/a/h1', 1, 'Running'))).toBe('quali');
  });

  it('opens on nothing when there is no result at all', () => {
    expect(defaultResult(eventView(), [])).toBeUndefined();
    expect(
      defaultResult(eventView({ phases, races: [race('q-1', 1, 'Saved')] }), [])
    ).toBeUndefined();
  });
});

describe('resultTable', () => {
  const seats = (ace: number[], bee: number[] = []) => [
    raceSeat(0, 'p-1a', { laps: laps(...ace) }),
    raceSeat(1, 'p-2b', { laps: laps(...bee) })
  ];
  const view = eventView({
    phases,
    races: [
      // Ace: 3+2 or 2+3, so 5 s. Bee has one lap: no run of two.
      race('q-1', 1, 'Saved', { seats: seats([3, 2, 3], [4]) }),
      // Faster, but never saved.
      race('q-1', 2, 'Discarded', { seats: seats([1, 1]) }),
      race('q-2', 1, 'Saved', { seats: seats([2, 2]) }),
      race('q-2', 2, 'Stopped', { seats: seats([1, 1]) }),
      // Faster, but in a heat under another phase.
      race('mains/a/h1', 1, 'Saved', { seats: seats([1, 1, 1], [1, 1, 1]) })
    ]
  });
  const phase = (id: string) => {
    const found = phases.find((candidate) => candidate.def.id === id);
    if (!found) throw new Error(`no phase ${id}`);
    return found;
  };

  it("lists the pilots in the Director's order, by callsign, with the numbers behind each place", () => {
    const table = resultTable(view, phase('quali'), names);
    expect(table.rows.map((row) => [row.position, row.callsign])).toEqual([
      [1, 'Ace'],
      [2, 'Bee']
    ]);
    expect(table.rows[0].placed).toBe(RANKING[0]);
    expect(table.rows[1].placed).toBe(RANKING[1]);
  });

  it("gives each pilot's fastest run of N laps in a row from the saved races under the phase", () => {
    const table = resultTable(view, phase('quali'), names);
    expect(table.runLength).toBe(2);
    expect(table.rows[0].bestRunMicros).toBe(4 * S);
    // One lap is not a run of two.
    expect(table.rows[1].bestRunMicros).toBeUndefined();
  });

  it("keeps a heat's own table to that heat's races", () => {
    const table = resultTable(view, phase('q-1'), names);
    expect(table.runLength).toBe(2);
    expect(table.rows[0].bestRunMicros).toBe(5 * S);
  });

  it('has no run column, and no run times, for a phase not ranked on laps in a row', () => {
    const table = resultTable(view, phase('mains/a'), names);
    expect(table.runLength).toBeUndefined();
    expect(table.rows.map((row) => row.bestRunMicros)).toEqual([undefined, undefined]);
    expect(table.rows.map((row) => row.callsign)).toEqual(['Ace', 'Bee']);
  });

  it('shows wins or points only when the phase is ranked on them', () => {
    const tableFor = (format: Format | undefined) =>
      resultTable(view, { ...phase('mains/a'), format }, names);
    expect(tableFor(rankedBy('Wins', 'LastFinish'))).toMatchObject({
      showWins: true,
      showPoints: false
    });
    expect(tableFor(rankedBy('Points', 'BestFinish'))).toMatchObject({
      showWins: false,
      showPoints: true
    });
    // Whichever place in the rule the measure has.
    expect(tableFor(rankedBy('Laps', 'Points', 'Wins'))).toMatchObject({
      showWins: true,
      showPoints: true
    });
    expect(tableFor(FIRST_TO_3)).toMatchObject({ showWins: false, showPoints: false });
    expect(resultTable(view, phase('quali'), names)).toMatchObject({
      showWins: false,
      showPoints: false
    });
  });

  it('still lists the pilots of a phase with no ranking rule or no format, with no extra columns', () => {
    for (const format of [PRACTICE, undefined]) {
      const table = resultTable(view, { ...phase('quali'), format }, names);
      expect(table).toMatchObject({ runLength: undefined, showWins: false, showPoints: false });
      expect(table.rows.map((row) => row.callsign)).toEqual(['Ace', 'Bee']);
    }
  });

  it('keeps pilots tied on a position in the order the Director gave', () => {
    const tied = [placed('p-2b', 1), placed('p-1a', 1)];
    const table = resultTable(view, { ...phase('mains/a'), ranking: tied }, names);
    expect(table.rows.map((row) => [row.position, row.callsign])).toEqual([
      [1, 'Bee'],
      [1, 'Ace']
    ]);
  });

  it('names a pilot who is no longer in the directory in words, never by id', () => {
    const table = resultTable(view, { ...phase('mains/a'), ranking: [placed('p-9z', 1)] }, names);
    expect(table.rows[0].callsign).toBe('Unknown pilot');
  });

  it('has no rows for a phase nobody is ranked in', () => {
    expect(resultTable(view, phase('q-2'), names).rows).toEqual([]);
  });
});

describe('where a best came from, and one race in full', () => {
  const lapOf = (crossing: number, seconds: number, restart = false): LapView => ({
    crossing,
    started_at: 0,
    ended_at: seconds * S,
    micros: restart ? 0 : seconds * S,
    restart,
    timer_restarted: false,
    gap: false
  });
  const phases = [
    group('quali', 'Qualifying'),
    heat('t-1', 'Track 1', ['p-1a'], { parent: 'quali', format: BEST_2 }),
    heat('t-2', 'Track 2', ['p-1a', 'p-2b'], { parent: 'quali', format: BEST_2 })
  ];
  const day = eventView({
    phases,
    races: [
      race('t-1', 1, 'Saved', {
        seats: [raceSeat(0, 'p-1a', { laps: [lapOf(1, 10), lapOf(2, 9), lapOf(3, 12)] })]
      }),
      // Faster, but discarded: it never counts.
      race('t-1', 2, 'Discarded', {
        seats: [raceSeat(0, 'p-1a', { laps: [lapOf(4, 5), lapOf(5, 5)] })]
      }),
      race('t-2', 1, 'Saved', {
        seats: [
          raceSeat(0, 'p-1a', {
            finish: 2,
            start_at: 0,
            hole_shot: { crossing: 6, at: 1.5 * S },
            laps: [lapOf(7, 8), lapOf(8, 0, true), lapOf(9, 9.5), lapOf(10, 8.5)],
            best_lap_micros: 8 * S,
            total_micros: 26 * S
          }),
          raceSeat(1, 'p-2b', {
            finish: 1,
            laps: [lapOf(11, 11)],
            false_start: true,
            out: true
          })
        ]
      })
    ]
  });
  const names = buildNames(phases, PILOTS);

  it('lists every race under a phase, numbered within its own heat', () => {
    expect(phaseRaces(day, 'quali', names).map((entry) => [entry.name, entry.number])).toEqual([
      ['Track 1 race 1', 1],
      ['Track 1 race 2', 2],
      ['Track 2 race 1', 1]
    ]);
    expect(phaseRaces(day, 't-2', names).map((entry) => entry.name)).toEqual(['Track 2 race 1']);
  });

  it('finds the saved race a best run and a best lap were flown in', () => {
    const races = phaseRaces(day, 'quali', names);
    // 9.5 + 8.5 in Track 2 beats 10 + 9 in Track 1. The restart is never run across.
    expect(bestRunSource(races, 'p-1a', 2)).toMatchObject({
      micros: 18 * S,
      from: { name: 'Track 2 race 1', race: 't-2#1' }
    });
    expect(bestLapSource(races, 'p-1a')).toMatchObject({
      micros: 8 * S,
      from: { name: 'Track 2 race 1' }
    });
    // Within one heat, only that heat's races are looked at.
    expect(bestRunSource(phaseRaces(day, 't-1', names), 'p-1a', 2)).toMatchObject({
      micros: 19 * S,
      from: { name: 'Track 1 race 1' }
    });
    expect(bestRunSource(races, 'p-2b', 2)).toBeUndefined();
    expect(bestLapSource(races, 'p-3c')).toBeUndefined();
  });

  it('puts the source on the table, and names the best lap only when a race holds it', () => {
    const ranked = {
      ...phases[0],
      format: BEST_2,
      ranking: [
        placed('p-1a', 1, { best_lap_micros: 8 * S }),
        placed('p-2b', 2, { best_lap_micros: 10 * S })
      ]
    };
    const table = resultTable(day, ranked, names);
    expect(table.rows[0]).toMatchObject({
      bestRunMicros: 18 * S,
      bestRunFrom: { name: 'Track 2 race 1' },
      bestLapFrom: { name: 'Track 2 race 1' }
    });
    // Bee's best lap on the table is 10 s, and no saved race has that lap.
    expect(table.rows[1].bestRunFrom).toBeUndefined();
    expect(table.rows[1].bestLapFrom).toBeUndefined();
  });

  it('gives one race in full: finishing order, the hole shot, every lap, the best run', () => {
    const rows = raceDetail(day.races[2], names, 2);
    expect(rows.map((row) => [row.place, row.name, row.laps])).toEqual([
      [1, 'Bee', 1],
      [2, 'Ace', 3]
    ]);
    expect(rows[0].falseStart).toBe(true);
    // A pilot marked out keeps their laps and their place; the mark rides along.
    expect(rows.map((row) => row.out)).toEqual([true, false]);
    expect(rows[1]).toMatchObject({
      bestLapMicros: 8 * S,
      totalMicros: 26 * S,
      bestRun: { start: 1, length: 2, totalMicros: 18 * S }
    });
    expect(rows[1].lapList).toEqual([
      { label: 'HS', micros: 1.5 * S, inBestRun: false, best: false, splits: [], speeds: [] },
      { label: 'L1', micros: 8 * S, inBestRun: false, best: true, splits: [], speeds: [] },
      { label: 'L2', micros: 9.5 * S, inBestRun: true, best: false, splits: [], speeds: [] },
      { label: 'L3', micros: 8.5 * S, inBestRun: true, best: false, splits: [], speeds: [] }
    ]);
    // A race on one timer has no top speed for anybody.
    expect(rows.map((row) => row.topSpeeds)).toEqual([[], []]);
    // With no run to rank on, no lap is marked as part of one.
    expect(raceDetail(day.races[2], names)[1].lapList.some((lap) => lap.inBestRun)).toBe(false);
  });
});

describe('one race in full, with split gates and speed traps', () => {
  const phases = [heat('t-9', 'Track 9', ['p-1a', 'p-2b'], { format: BEST_2 })];
  const names = buildNames(phases, PILOTS);
  const timed = (over: Parameters<typeof race>[3] = {}) =>
    race('t-9', 1, 'Saved', { timing: timing(), seats: [ace(), bee()], ...over });
  /** A lap's splits and speeds as short words: what the pages print. */
  const said = (lap: RaceLap) =>
    [
      ...lap.splits.map((cell) => `${cell.name} ${cell.micros / S}`),
      ...lap.speeds.map((cell) => cell.text)
    ].join(', ');
  const lapsOf = (row: RaceDetailRow) => row.lapList.map((lap) => [lap.label, said(lap)]);

  it('gives each counted lap its own splits and speeds, found by the lap’s crossing', () => {
    const [aceRow, beeRow] = raceDetail(timed(), names);
    expect(aceRow.lapList.map((lap) => lap.label)).toEqual(['HS', 'L1', 'L2']);
    expect(aceRow.lapList[1].splits).toEqual([
      { gate: 1, name: 'Far end', micros: 3 * S, sectorMicros: 3 * S },
      { gate: 2, name: 'Tree', micros: 7 * S, sectorMicros: 4 * S }
    ]);
    expect(aceRow.lapList[1].speeds).toEqual([
      { trap: 0, name: 'Straight', text: '72.0 km/h', mmPerS: 20_000 },
      { trap: 2, name: 'Home', text: '36.0 km/h', mmPerS: 10_000 }
    ]);
    // Lap 2: the Far end gate missed the pilot, so Tree's sector is from the lap's start.
    expect(aceRow.lapList[2].splits).toEqual([
      { gate: 2, name: 'Tree', micros: 6.5 * S, sectorMicros: 6.5 * S }
    ]);
    expect(aceRow.lapList[2].speeds.map((cell) => [cell.name, cell.text])).toEqual([
      ['Home', '54.0 km/h']
    ]);
    // Bee's lap has a speed and no split.
    expect(lapsOf(beeRow)).toEqual([
      ['HS', ''],
      ['L1', '79.2 km/h']
    ]);
  });

  it('finds a lap’s splits by its crossing, not by its place in the list', () => {
    // The splits arrive newest first, with the lap in the air in the middle.
    const seat = ace();
    const shuffled = ace({ splits: [seat.splits[1], seat.splits[2], seat.splits[0]] });
    expect(lapsOf(raceDetail(timed({ seats: [shuffled] }), names)[0])).toEqual([
      ['HS', ''],
      ['L1', 'Far end 3, Tree 7, 72.0 km/h, 36.0 km/h'],
      ['L2', 'Tree 6.5, 54.0 km/h']
    ]);
  });

  it('gives the hole shot none, and never lists the lap in the air', () => {
    // Splits recorded against the hole shot's own crossing would still not be shown.
    const seat = ace();
    const odd = ace({ splits: [lapSplits(10, 0, [[1, 0.5]], [[0, 5_000]]), ...seat.splits] });
    const [row] = raceDetail(timed({ seats: [odd] }), names);
    expect(row.lapList[0]).toMatchObject({ label: 'HS', splits: [], speeds: [] });
    // The lap in the air's 2.5 s split is on no lap of the list.
    expect(row.lapList.flatMap((lap) => lap.splits.map((cell) => cell.micros))).not.toContain(
      2.5 * S
    );
    expect(row.lapList).toHaveLength(3);
  });

  it('leaves a restart and a timer restart out, each lap after them keeping its own splits', () => {
    const seat = ace({
      laps: [
        flownLap(11, 1, 11),
        flownLap(14, 11, 11, { restart: true }),
        flownLap(15, 11, 11, { timer_restarted: true }),
        flownLap(12, 11, 19)
      ],
      splits: [
        ...ace().splits,
        lapSplits(14, 11, [[1, 1.25]], [[0, 40_000]]),
        lapSplits(15, 11, [[1, 1.75]], [[1, 41_000]])
      ]
    });
    const [row] = raceDetail(timed({ seats: [seat] }), names);
    expect(row.laps).toBe(2);
    expect(lapsOf(row)).toEqual([
      ['HS', ''],
      ['L1', 'Far end 3, Tree 7, 72.0 km/h, 36.0 km/h'],
      ['L2', 'Tree 6.5, 54.0 km/h']
    ]);
  });

  it('gives a lap with no split data empty lists, between laps that have some', () => {
    const seat = ace({
      laps: [flownLap(11, 1, 11), flownLap(16, 11, 15), flownLap(12, 15, 23)]
    });
    const [row] = raceDetail(timed({ seats: [seat] }), names);
    expect(lapsOf(row)).toEqual([
      ['HS', ''],
      ['L1', 'Far end 3, Tree 7, 72.0 km/h, 36.0 km/h'],
      ['L2', ''],
      ['L3', 'Tree 6.5, 54.0 km/h']
    ]);
    expect(row.lapList[2]).toMatchObject({ splits: [], speeds: [] });
  });

  it('gives each pilot their top speed through each trap, on a finished lap', () => {
    const [aceRow, beeRow] = raceDetail(timed(), names);
    // Ace's 90.0 km/h is on the lap left in the air when the race stopped: it does not count.
    expect(aceRow.topSpeeds).toEqual([
      { trap: 0, name: 'Straight', text: '72.0 km/h', mmPerS: 20_000 },
      { trap: 2, name: 'Home', text: '54.0 km/h', mmPerS: 15_000 }
    ]);
    // Bee never flew through Home. Nobody flew through Back.
    expect(beeRow.topSpeeds).toEqual([
      { trap: 0, name: 'Straight', text: '79.2 km/h', mmPerS: 22_000 }
    ]);
  });

  it('counts the lap in the air only while the race is on', () => {
    const straight = (state: 'Staging' | 'Running' | 'Stopped' | 'Saved' | 'Discarded') =>
      raceDetail(timed({ state }), names)[0].topSpeeds[0];
    expect(straight('Running')).toEqual({
      trap: 0,
      name: 'Straight',
      text: '90.0 km/h',
      mmPerS: 25_000
    });
    expect(straight('Staging').text).toBe('90.0 km/h');
    for (const over of ['Stopped', 'Saved', 'Discarded'] as const) {
      expect(straight(over)).toEqual({
        trap: 0,
        name: 'Straight',
        text: '72.0 km/h',
        mmPerS: 20_000
      });
    }
  });

  it('gives a pilot no top speed through a trap flown only after the last lap of a race that is over', () => {
    // Bee's only pass through Home is on the way back to land.
    const landing = bee({
      splits: [...bee().splits, lapSplits(undefined, 11, [[2, 4]], [[2, 9_000]])]
    });
    const texts = (state: 'Running' | 'Saved') =>
      raceDetail(timed({ state, seats: [ace(), landing] }), names)[1].topSpeeds.map(
        (cell) => cell.text
      );
    expect(texts('Running')).toEqual(['79.2 km/h', '32.4 km/h']);
    expect(texts('Saved')).toEqual(['79.2 km/h']);
  });

  it('keeps the finishing order, each pilot’s splits and speeds going with them', () => {
    const rows = raceDetail(timed({ seats: [ace({ finish: 2 }), bee({ finish: 1 })] }), names);
    expect(rows.map((row) => [row.place, row.name])).toEqual([
      [1, 'Bee'],
      [2, 'Ace']
    ]);
    expect(rows.map((row) => row.topSpeeds.map((cell) => cell.text))).toEqual([
      ['79.2 km/h'],
      ['72.0 km/h', '54.0 km/h']
    ]);
    expect(lapsOf(rows[0])).toEqual([
      ['HS', ''],
      ['L1', '79.2 km/h']
    ]);
    expect(rows[1].lapList[1].splits.map((cell) => cell.name)).toEqual(['Far end', 'Tree']);
  });

  it('shows speeds in the race’s own unit, and marks the best lap and run as before', () => {
    const [row] = raceDetail(timed({ timing: timing('Mph') }), names, 2);
    expect(row.topSpeeds.map((cell) => cell.text)).toEqual(['44.7 mph', '33.6 mph']);
    expect(row.lapList[1].speeds.map((cell) => cell.text)).toEqual(['44.7 mph', '22.4 mph']);
    expect(row.lapList.map((lap) => [lap.label, lap.micros, lap.inBestRun, lap.best])).toEqual([
      ['HS', 1 * S, false, false],
      ['L1', 10 * S, true, false],
      ['L2', 8 * S, true, true]
    ]);
    expect(row).toMatchObject({ laps: 2, bestLapMicros: 8 * S, totalMicros: 18 * S });
  });

  it('does not need the alternates: a visitor’s race, which names none, reads the same', () => {
    const visitors = timed({
      timing: timing('Kmh', { alternates: [] }),
      seats: [ace({ missed: [], other_timers: [] }), bee({ other_timers: [] })]
    });
    const strip = (rows: ReturnType<typeof raceDetail>) =>
      rows.map((row) => ({ name: row.name, topSpeeds: row.topSpeeds, lapList: row.lapList }));
    expect(strip(raceDetail(visitors, names))).toEqual(strip(raceDetail(timed(), names)));
  });

  it('a race that names no timing has none anywhere, even if its seats carry splits', () => {
    const rows = raceDetail(timed({ timing: undefined }), names);
    expect(rows.map((row) => row.topSpeeds)).toEqual([[], []]);
    for (const row of rows) {
      expect(row.lapList.length).toBeGreaterThan(0);
      for (const lap of row.lapList) expect(lap).toMatchObject({ splits: [], speeds: [] });
    }
  });

  it('a race with split gates and no trap has splits, and no speed or top speed', () => {
    const [row] = raceDetail(timed({ timing: timing('Kmh', { traps: [] }) }), names);
    expect(row.topSpeeds).toEqual([]);
    expect(row.lapList[1].splits.map((cell) => cell.name)).toEqual(['Far end', 'Tree']);
  });
});
