/**
 * A race on more than one timer, for the tests of the pages that show its split times and
 * speeds (docs/primitives.md §12.1): two pilots, two split gates, three speed traps.
 *
 * The ids are made to look like the Director's, so a leak of one is easy to spot.
 */
import { expect } from 'vitest';
import type {
  AlternateCrossingView,
  LapSplitsView,
  LapView,
  Pilot,
  RaceSeatView,
  RaceTimingView,
  SpeedUnit,
  TimerView
} from '@gridfpv/types';
import { raceSeat, timerView } from './competition.js';

export const S = 1_000_000;
export const MAIN = 'main-a1b2';
export const BACKUP = 'backup-c3d4';
export const SPARE = 'spare-e5f6';
export const TIMED_PILOTS: Pilot[] = [
  { id: 'p-1a', callsign: 'Ace', vtx_types: [] },
  { id: 'p-2b', callsign: 'Bee', vtx_types: [] },
  { id: 'p-3c', callsign: 'Cat', vtx_types: [] }
];
export const TIMED_TIMERS: TimerView[] = [
  timerView(MAIN, 'Main', 2),
  timerView(BACKUP, 'Backup', 2),
  timerView(SPARE, 'Spare', 2)
];

/** Every timer and pilot handle in these fixtures. A test adds its own heat and race ids. */
export const TIMED_RAW = [MAIN, BACKUP, SPARE, 'p-1a', 'p-2b', 'p-3c'];

/**
 * No raw handle may be on the page: not in its words, and not in a tooltip or a label.
 * `raw` is every handle the test's fixtures hold.
 */
export function expectNoRaw(raw: readonly string[], root: Element = document.body): void {
  const text = root.textContent ?? '';
  for (const handle of raw) expect(text).not.toContain(handle);
  for (const element of root.querySelectorAll('[aria-label], [title]')) {
    const said = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`;
    for (const handle of raw) expect(said).not.toContain(handle);
  }
}

/** An element's words, with every run of white space as one space. */
export const words = (element: Element | null | undefined): string =>
  (element?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** Two split gates and three traps. Nobody flies through "Back" in these fixtures. */
export const timing = (
  unit: SpeedUnit = 'Kmh',
  over: Partial<RaceTimingView> = {}
): RaceTimingView => ({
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

/**
 * The same timing as a visitor is given it: a spectator's or pilot's race view names no
 * alternate timer.
 */
export const visitorTiming = (unit: SpeedUnit = 'Kmh'): RaceTimingView =>
  timing(unit, { alternates: [] });

/** A counted lap from `from` to `to`, in seconds on the Director's clock. */
export const flownLap = (
  crossing: number,
  from: number,
  to: number,
  over: Partial<LapView> = {}
): LapView => ({
  crossing,
  started_at: from * S,
  ended_at: to * S,
  micros: (to - from) * S,
  restart: false,
  timer_restarted: false,
  ...over
});

/** A lap's splits (`[gate, seconds from the lap's start]`) and speeds (`[trap, mm/s]`). */
export const lapSplits = (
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
 * Ace, on the main timer's first seat, finishing first.
 *
 * - The hole shot (crossing 10), 1 s after the start.
 * - Lap 1 (crossing 11, 10 s): Far end at 3 s, Tree at 7 s (a 4 s sector). Straight at
 *   20 m/s (72.0 km/h, 44.7 mph) and Home at 10 m/s (36.0 km/h, 22.4 mph).
 * - Lap 2 (crossing 12, 8 s, the best): the Far end gate missed the pilot, so there is no
 *   Far end split and no Straight speed. Tree at 6.5 s. Home at 15 m/s (54.0 km/h, 33.6 mph).
 * - The lap in the air: Far end at 2.5 s, Straight at 25 m/s (90.0 km/h, 55.9 mph). It is
 *   faster than any finished lap through Straight, and counts only while the race is on:
 *   once the race is stopped or saved, Ace's top speed there is lap 1's 72.0 km/h and the
 *   fastest through Straight is Bee's 79.2 km/h.
 *
 * The alternates stood in for the hole shot and lap 2. No Results page shows that.
 */
export const ace = (over: Partial<RaceSeatView> = {}): RaceSeatView =>
  raceSeat(0, 'p-1a', {
    adapter: MAIN,
    seat: '0',
    finish: 1,
    start_at: 0,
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

/**
 * Bee, on the second seat, finishing second: a 2 s hole shot, then one lap (crossing 21,
 * 9 s) with no split and Straight at 22 m/s (79.2 km/h, 49.2 mph). Bee never flew through
 * Home.
 */
export const bee = (over: Partial<RaceSeatView> = {}): RaceSeatView =>
  raceSeat(1, 'p-2b', {
    adapter: MAIN,
    seat: '1',
    finish: 2,
    start_at: 0,
    hole_shot: { crossing: 20, at: 2 * S },
    laps: [flownLap(21, 2, 11)],
    best_lap_micros: 9 * S,
    total_micros: 9 * S,
    alternates: [heard(20, 2, 'Seconded'), heard(21, 11, 'Seconded')],
    splits: [lapSplits(21, 2, [], [[0, 22_000]])],
    ...over
  });

/** A seat as a visitor is given it: the same laps, splits and speeds, and no alternate. */
export const forVisitor = (seat: RaceSeatView): RaceSeatView => ({ ...seat, alternates: [] });

/** A seat as one timer gives it: nothing an alternate, a split gate or a trap gave. */
export const onOneTimer = (seat: RaceSeatView): RaceSeatView => ({
  ...seat,
  alternates: [],
  splits: []
});
