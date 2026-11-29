/**
 * Pure helpers for the Run view: what the big clock shows, what one seat row shows, and
 * the words for a race's state. Kept out of the component so they can be tested alone.
 */
import type {
  DiscardReason,
  LapSplitsView,
  LapView,
  PhaseView,
  PilotId,
  RaceSeatView,
  RaceView
} from '@gridfpv/types';
import type { Names } from './names.js';
import { isBench } from './seats.js';
import {
  fastestThroughTraps,
  formatSpeed,
  gateName,
  hasSplitsOrTraps,
  isOver,
  lapTiming,
  latestSpeed,
  latestSplit,
  speedCells,
  speedUnitOf,
  splitsInTheAir,
  splitsOfLap,
  trapStretch,
  type SpeedCell,
  type SplitCell
} from './timing.js';

/** What the big clock shows. Times are in milliseconds, as `RaceClock` takes them. */
export interface ClockReading {
  /** The words above the clock. */
  label: string;
  /** Set for a clock that counts up. */
  elapsedMs?: number;
  /** Set for a clock that counts down. */
  remainingMs?: number;
}

const toMs = (micros: number): number => micros / 1000;

/**
 * Read the clock for a race at `now` (Director clock, microseconds).
 *
 * - Staging: the countdown to the start tone.
 * - Running a timed race: the time left; once that is gone, the grace window left.
 * - Running any other race: the time since the start.
 * - Stopped: the length of the race, standing still.
 */
export function readClock(race: RaceView | undefined, now: number): ClockReading {
  if (!race) return { label: 'Race time', elapsedMs: 0 };
  if (race.state === 'Staging') {
    const left = race.tone_at === undefined ? 0 : race.tone_at - now;
    return { label: 'Starts in', remainingMs: Math.max(0, toMs(left)) };
  }
  const started = race.started_at;
  if (started === undefined) return { label: 'Race time', elapsedMs: 0 };
  if (race.state === 'Running') {
    const end = race.end;
    if (end !== undefined && typeof end === 'object' && 'Timed' in end) {
      const left = started + end.Timed.micros - now;
      if (left >= 0) return { label: 'Time left', remainingMs: toMs(left) };
      // Past the time: pilots finish the lap they are on inside the grace window.
      const grace = left + end.Timed.grace_micros;
      return { label: 'Grace', remainingMs: Math.max(0, toMs(grace)) };
    }
    return { label: 'Race time', elapsedMs: Math.max(0, toMs(now - started)) };
  }
  const stopped = race.stopped_at ?? started;
  return { label: 'Race time', elapsedMs: Math.max(0, toMs(stopped - started)) };
}

/** One seat's row on the Run view. */
export interface SeatRow {
  adapter: RaceSeatView['adapter'];
  seat: RaceSeatView['seat'];
  /** "Seat 1". */
  seatName: string;
  /** True for a bench seat: no timer sends its crossings, so they are logged by hand. */
  bench: boolean;
  /** A callsign, or where the pilot will come from. */
  who: string;
  pilot?: PilotId;
  /**
   * Place in the race, 1 first. While the race is running this is the place on the track
   * when the Director gives one (see {@link livePlace}).
   */
  place?: number;
  /** Counted laps, in order. Marked restarts are left out. */
  laps: LapView[];
  lastLapMicros?: number;
  bestLapMicros?: number;
  /** Whether the seat has crossed the gate to start lap 1. */
  onCourse: boolean;
  falseStart: boolean;
  /** Whether the pilot is marked out of the race (crashed, not going to finish). */
  out: boolean;
  /**
   * Whether this is an open seat: no pilot is named on it, so a pilot can be checked in
   * to it while the race is flown. `pilot` and `who` are then whoever has it now.
   */
  open: boolean;
  /** The seat's split and speeds, in a race with split gates or traps that has some. */
  timing?: SeatTiming;
}

/** The one line of split and speed on a seat card. */
export interface SeatTiming {
  /** The last split of the lap being flown now. */
  split?: SplitCell;
  /** The last speed of the lap being flown now. */
  speed?: SpeedCell;
  /** The speeds of the seat's last finished lap. */
  last: SpeedCell[];
}

/**
 * A seat's split and speeds for its card: the lap in the air, and the speeds of the last
 * of `laps`. `undefined` in a race with no split gate or trap, and when there is nothing yet.
 */
export function seatTiming(
  race: Pick<RaceView, 'timing'> & Partial<Pick<RaceView, 'state'>>,
  seat: Pick<RaceSeatView, 'splits'>,
  laps: readonly LapView[],
  /** The pilot whose card this is, on an open seat they hold. */
  holder?: PilotId
): SeatTiming | undefined {
  if (!hasSplitsOrTraps(race)) return undefined;
  const unit = speedUnitOf(race);
  const air = lapInTheAir(race, seat, holder);
  const split = latestSplit(race.timing, air);
  const speed = latestSpeed(race.timing, air, unit);
  const done = laps.at(-1);
  const last = done ? speedCells(race.timing, splitsOfLap(seat, done.crossing), unit) : [];
  if (split === undefined && speed === undefined && last.length === 0) return undefined;
  return {
    ...(split === undefined ? {} : { split }),
    ...(speed === undefined ? {} : { speed }),
    last
  };
}

/**
 * The lap being flown now, when it is one to show. A race that is over has no lap in the
 * air: a gate passed after the last lap is not part of anything. On an open seat a pilot
 * holds, the lap is theirs only once they have started one; the lap the pilot before them
 * left in the air is not shown as theirs.
 */
export function lapInTheAir(
  race: Partial<Pick<RaceView, 'state'>>,
  seat: Pick<RaceSeatView, 'splits'>,
  holder?: PilotId
): LapSplitsView | undefined {
  if (isOver(race)) return undefined;
  const air = splitsInTheAir(seat);
  if (air === undefined) return undefined;
  return holder !== undefined && air.pilot !== holder ? undefined : air;
}

/** A seat's split and speeds, as a key to spread into its row only when there are some. */
function timingOfSeat(
  race: RaceView,
  seat: RaceSeatView,
  laps: readonly LapView[],
  holder?: PilotId
): Pick<SeatRow, 'timing'> {
  const timing = seatTiming(race, seat, laps, holder);
  return timing === undefined ? {} : { timing };
}

/**
 * A seat's place to show for a race: the one shared answer, used wherever a race's order is
 * shown. While the race is **running**, the place on the track when the Director gives one
 * (who has passed the most gates), else the place in the race so far. Once the race is
 * stopped or saved, always the scored place: nothing is scored on the track position.
 */
export function livePlace(
  race: Pick<RaceView, 'state'>,
  seat: Pick<RaceSeatView, 'finish' | 'track_position'>
): number | undefined {
  const place = race.state === 'Running' ? (seat.track_position ?? seat.finish) : seat.finish;
  return place ?? undefined;
}

/**
 * What to say when a race's laps are not counted from its primary: "Laps are counted from
 * Backup." With the primary's name in front when Grid switched by itself because the
 * primary dropped out. `undefined` when the laps are the primary's, as they nearly always are.
 */
export function lapTimerNotice(
  race: Pick<RaceView, 'timing'> | undefined,
  names: Pick<Names, 'timer'>
): string | undefined {
  const timing = race?.timing;
  if (!timing || timing.lap_timer === timing.primary) return undefined;
  const counted = `Laps are counted from ${names.timer(timing.lap_timer)}.`;
  return timing.lap_timer_auto ? `${names.timer(timing.primary)} dropped out. ${counted}` : counted;
}

/** The rows for a race in progress: one per seat of its lineup, with the laps so far. */
export function raceSeatRows(race: RaceView, names: Names): SeatRow[] {
  return race.seats.map((seat, index) => {
    // An open seat a pilot has taken shows that pilot and the laps of their stint. With
    // nobody on it, it shows every lap flown on the seat, as an open seat always has.
    const stint = seat.holder === undefined ? undefined : seat.stints.at(-1);
    const counted = (stint?.laps ?? seat.laps).filter(
      (lap) => !lap.restart && !lap.timer_restarted
    );
    if (seat.pilot === undefined && stint !== undefined) {
      return {
        adapter: seat.adapter,
        seat: seat.seat,
        seatName: names.seat(seat.adapter, seat.seat, index),
        bench: isBench(seat.adapter),
        who: names.pilot(stint.pilot),
        pilot: stint.pilot,
        laps: counted,
        lastLapMicros: counted.at(-1)?.micros,
        bestLapMicros: stint.best_lap_micros,
        onCourse: counted.length > 0,
        falseStart: false,
        out: false,
        open: true,
        ...timingOfSeat(race, seat, counted, stint.pilot)
      };
    }
    const laps = counted;
    return {
      adapter: seat.adapter,
      seat: seat.seat,
      seatName: names.seat(seat.adapter, seat.seat, index),
      bench: isBench(seat.adapter),
      who:
        seat.pilot === undefined
          ? names.seatWho('Open', seat.adapter, seat.seat, index)
          : names.pilot(seat.pilot),
      pilot: seat.pilot,
      place: livePlace(race, seat),
      laps,
      lastLapMicros: laps.at(-1)?.micros,
      bestLapMicros: seat.best_lap_micros,
      onCourse: seat.hole_shot !== undefined || laps.length > 0,
      falseStart: seat.false_start,
      out: seat.out,
      open: seat.pilot === undefined,
      ...timingOfSeat(race, seat, laps)
    };
  });
}

/** The rows for a heat with no race in progress: its lineup, with nothing flown yet. */
export function lineupSeatRows(phase: PhaseView, names: Names): SeatRow[] {
  return phase.lineup.map((seat, index) => ({
    adapter: seat.adapter,
    seat: seat.seat,
    seatName: names.seat(seat.adapter, seat.seat, index),
    bench: isBench(seat.adapter),
    who: names.seatWho(seat.who, seat.adapter, seat.seat, index),
    pilot: typeof seat.who === 'object' && 'Pilot' in seat.who ? seat.who.Pilot : undefined,
    laps: [],
    onCourse: false,
    falseStart: false,
    out: false,
    open: seat.who === 'Open'
  }));
}

/** The discard reasons, in the order the buttons are shown. */
export const DISCARD_REASONS: readonly { reason: DiscardReason; label: string }[] = [
  { reason: 'FalseStart', label: 'False start' },
  { reason: 'CrashOrObstruction', label: 'Crash or obstruction' },
  { reason: 'TimerProblem', label: 'Timer problem' },
  { reason: 'Other', label: 'Other' }
];

/** The words for a discard reason. */
export function discardReasonLabel(reason: DiscardReason): string {
  return DISCARD_REASONS.find((entry) => entry.reason === reason)?.label ?? 'Other';
}

/** The words for a race's state, with the reason when it was discarded for one. */
export function raceStateLabel(race: RaceView): string {
  switch (race.state) {
    case 'Staging':
      return 'Counting down';
    case 'Running':
      return 'Racing';
    case 'Stopped':
      return 'Stopped';
    case 'Saved':
      return 'Saved';
    case 'Discarded':
      return race.discard_reason === undefined
        ? 'Discarded'
        : `Discarded: ${discardReasonLabel(race.discard_reason).toLowerCase()}`;
  }
}

/** A race's seats in finishing order, for the one-line summary of an earlier race. */
export function finishOrder(race: RaceView): RaceSeatView[] {
  return race.seats
    .filter((seat) => seat.finish !== undefined)
    .sort((a, b) => (a.finish ?? 0) - (b.finish ?? 0));
}

// ── A seat card's laps, and every lap of a race ─────────────────────────────

/** How many of a seat's latest laps its card lists. The rest are in the All laps table. */
export const CARD_LAPS = 9;

/** One lap as a seat card lists it. */
export interface CardLap {
  lap: LapView;
  /** The lap's number among the seat's counted laps, 1 first. */
  number: number;
  best: boolean;
  /** Whether it is one of the best run of N laps in a row. */
  inRun: boolean;
}

/**
 * The laps a seat card lists: the latest {@link CARD_LAPS} and no others, newest last, so
 * the card stays one size however long the race runs. `hidden` is how many laps are not on
 * the card. `bestNumber` is the number of the best lap, for the card to say beside the
 * best time, because the lap itself may be off the card.
 */
export function cardLaps(
  laps: readonly LapView[],
  bestLapMicros: number | undefined,
  run?: { start: number; length: number },
  window: number = CARD_LAPS
): { laps: CardLap[]; hidden: number; bestNumber?: number } {
  const from = Math.max(0, laps.length - window);
  // Only the first lap that ties for best is the best: one lap is marked, not several.
  const bestAt =
    bestLapMicros === undefined ? -1 : laps.findIndex((lap) => lap.micros === bestLapMicros);
  const listed: CardLap[] = laps.slice(from).map((lap, offset) => {
    const index = from + offset;
    return {
      lap,
      number: index + 1,
      best: index === bestAt,
      inRun: run !== undefined && index >= run.start && index < run.start + run.length
    };
  });
  return {
    laps: listed,
    hidden: from,
    ...(bestAt < 0 ? {} : { bestNumber: bestAt + 1 })
  };
}

/** Which laps a run of N in a row is, in words: "laps 5 to 7". */
export function runLapsLabel(run: { start: number; length: number }): string {
  return run.length === 1
    ? `lap ${run.start + 1}`
    : `laps ${run.start + 1} to ${run.start + run.length}`;
}

/** One row of the All laps table. */
export interface LapRow {
  /** Unique in the table: the seat and the crossing that ended the lap. */
  key: string;
  seatKey: string;
  seatName: string;
  /** The pilot whose lap it is. Left out for a lap on an open seat nobody held. */
  pilot?: PilotId;
  /** A callsign, or "Nobody" for a lap on an open seat nobody held. */
  who: string;
  /** The lap's number for that pilot on that seat, 1 first. */
  number: number;
  micros: number;
  /** Whether it is the fastest lap of its pilot on its seat. */
  best: boolean;
  /** The lap's split times, in course order. Empty for a lap with none. */
  splits: SplitCell[];
  /** The lap's speeds, in the order the traps were set up. Empty for a lap with none. */
  speeds: SpeedCell[];
}

/** The split and speed columns of the All laps table. Both empty for a race on one timer. */
export interface LapColumns {
  /** One per split gate, in course order. */
  splits: { gate: number; name: string }[];
  /** One per speed trap. `stretch` says what it measures. */
  traps: { trap: number; name: string; stretch: string }[];
}

/** The split and speed columns a race's All laps table has. */
export function lapColumns(race: Pick<RaceView, 'timing'>): LapColumns {
  const timing = race.timing;
  return {
    splits: (timing?.splits ?? []).map((_, index) => ({
      gate: index + 1,
      name: gateName(timing, index + 1)
    })),
    traps: (timing?.traps ?? []).map((trap, index) => ({
      trap: index,
      name: trap.name,
      stretch: trapStretch(timing, trap)
    }))
  };
}

/** The fastest pass through one trap, ready to show. */
export interface TrapBestRow {
  trap: number;
  /** The trap's name. */
  name: string;
  /** What the trap measures: "Start/finish to Far end, 25 m". */
  stretch: string;
  /** "72.4 km/h". */
  speed: string;
  /** Who flew it: a callsign, or the seat's name for an open seat nobody held. */
  who: string;
}

/**
 * The fastest pass through each trap of a race, in the order the traps were set up. A trap
 * nobody has been through is left out. On an open seat the pass is the pilot's whose stint
 * the lap is in (or who holds the seat, for the lap in the air); failing that, the seat's.
 */
export function trapBestRows(race: RaceView, names: Names): TrapBestRow[] {
  const unit = speedUnitOf(race);
  return fastestThroughTraps(race).map((best) => {
    const seat = race.seats[best.seat];
    // On an open seat, the lap in the air is whoever the Director says it is: the holder,
    // once they have started a lap of their own.
    const pilot =
      seat.pilot ??
      (best.crossing === undefined
        ? seat.splits.find((lap) => lap.crossing === undefined)?.pilot
        : seat.stints.find((stint) => stint.laps.some((lap) => lap.crossing === best.crossing))
            ?.pilot);
    const trap = race.timing?.traps[best.trap];
    return {
      trap: best.trap,
      name: best.name,
      stretch: trap ? trapStretch(race.timing, trap) : best.name,
      speed: formatSpeed(best.mmPerS, unit),
      who:
        pilot === undefined
          ? names.seatWho('Open', seat.adapter, seat.seat, best.seat)
          : names.pilot(pilot)
    };
  });
}

/**
 * Every counted lap of a race, seat by seat in flying order. On a named pilot's seat the
 * laps are theirs. On an open seat each lap belongs to whoever held the seat when it was
 * flown (their stint, docs/primitives.md §11.9); a lap flown with nobody on the seat is
 * listed as nobody's, since it counts for nobody.
 */
export function allLapRows(race: RaceView, names: Names): LapRow[] {
  const counts = (lap: LapView) => !lap.restart && !lap.timer_restarted;
  const rows: LapRow[] = [];
  race.seats.forEach((seat, index) => {
    const seatKey = `${seat.adapter}/${seat.seat}`;
    const seatName = names.seat(seat.adapter, seat.seat, index);
    const push = (laps: LapView[], pilot: PilotId | undefined) => {
      const flown = laps.filter(counts);
      const fastest = Math.min(...flown.map((lap) => lap.micros));
      flown.forEach((lap, at) => {
        rows.push({
          key: `${seatKey}/${lap.crossing}`,
          seatKey,
          seatName,
          pilot,
          who: pilot === undefined ? 'Nobody' : names.pilot(pilot),
          number: at + 1,
          micros: lap.micros,
          best:
            pilot !== undefined &&
            lap.micros === fastest &&
            at === flown.findIndex((l) => l.micros === fastest),
          ...lapTiming(race, seat, lap.crossing)
        });
      });
    };
    if (seat.pilot !== undefined) {
      push(seat.laps, seat.pilot);
      return;
    }
    // An open seat: each stint's laps are its pilot's, and what is left is nobody's.
    const held = new Set(seat.stints.flatMap((stint) => stint.laps.map((lap) => lap.crossing)));
    const byPilot = new Map<PilotId, LapView[]>();
    for (const stint of seat.stints) {
      byPilot.set(stint.pilot, [...(byPilot.get(stint.pilot) ?? []), ...stint.laps]);
    }
    for (const [pilot, laps] of byPilot) push(laps, pilot);
    push(
      seat.laps.filter((lap) => !held.has(lap.crossing)),
      undefined
    );
  });
  return rows;
}

/** How the All laps table is ordered. */
export type LapOrder = 'flown' | 'fastest';

/** Narrow the All laps rows to one seat and one pilot (either may be left out), and order them. */
export function filterLapRows(
  rows: readonly LapRow[],
  filter: { seat?: string; pilot?: PilotId; order?: LapOrder }
): LapRow[] {
  const kept = rows.filter(
    (row) =>
      (filter.seat === undefined || row.seatKey === filter.seat) &&
      (filter.pilot === undefined || row.pilot === filter.pilot)
  );
  // A stable sort: laps of the same time stay in flying order.
  return filter.order === 'fastest' ? [...kept].sort((a, b) => a.micros - b.micros) : kept;
}
