/**
 * Pure helpers for the Marshal page: which races need a look and why, what a race is called,
 * the rows of one seat's lap list, and the times a marshal types or reads. Kept out of the
 * components so they can be tested alone.
 *
 * Nothing here shows an id. A race is named by its heat's label and its number in that heat
 * ("Qualifying Heat 1 · race 2"); pilots, seats and timers go through `lib/names.ts`.
 */
import type {
  AdapterId,
  EventView,
  LogRef,
  PhaseId,
  PhaseView,
  ProtestOutcome,
  ProtestView,
  RaceId,
  RaceSeatView,
  RaceView,
  RemovalReason,
  SeatSignal,
  SourceTime,
  UncountedWhy
} from '@gridfpv/types';
import type { Names } from './names.js';
import { racesOfHeat } from './phases.js';
import { heatsUnder } from './results.js';
import { raceStateLabel } from './run.js';
import { isBench } from './seats.js';
import { isLap } from './laps.js';

/** A race's number in its heat, counted from 1, discarded races included. 0 if not found. */
export function raceNumber(view: EventView, race: RaceView): number {
  return racesOfHeat(view, race.heat).findIndex((other) => other.race === race.race) + 1;
}

/** What a race is called: "‹heat label› · race N". */
export function raceName(view: EventView, names: Names, race: RaceView): string {
  return `${names.phase(race.heat)} · race ${raceNumber(view, race)}`;
}

/** The open protests against a race. */
export function openProtests(view: EventView, race: RaceId): ProtestView[] {
  return view.protests.filter((p) => p.race === race && p.outcome === undefined);
}

/** One race on the to-do list. */
export interface TodoItem {
  race: RaceId;
  heat: PhaseId;
  /** "‹heat label› · race N". */
  name: string;
  /** Why it is listed, each a short sentence. Never empty. */
  reasons: string[];
  /** The note saved with the race, if any. */
  note?: string;
}

/**
 * The races that need someone to look at them, oldest first: a saved race flagged "needs a
 * look", a race with an open protest, and a stopped race that is not saved or discarded yet.
 * A discarded race does not count toward anything, so a flag on it is not listed.
 */
export function todoList(view: EventView, names: Names): TodoItem[] {
  const items: TodoItem[] = [];
  for (const race of view.races) {
    const reasons: string[] = [];
    if (race.state === 'Stopped') reasons.push('Stopped. Not saved or discarded yet.');
    if (race.state === 'Saved' && race.needs_marshal) reasons.push('Needs a look.');
    const open = openProtests(view, race.race).length;
    if (open === 1) reasons.push('1 open protest.');
    else if (open > 1) reasons.push(`${open} open protests.`);
    if (reasons.length === 0) continue;
    items.push({
      race: race.race,
      heat: race.heat,
      name: raceName(view, names, race),
      reasons,
      note: race.note
    });
  }
  return items;
}

/**
 * The number on the event page's Marshal link: the races that need a look or have an open
 * protest. A stopped race is the Run page's business, so it is not counted here.
 */
export function marshalCount(view: EventView): number {
  return view.races.filter(
    (race) =>
      (race.state === 'Saved' && race.needs_marshal) || openProtests(view, race.race).length > 0
  ).length;
}

/** Whether a race is saved and still flagged "needs a look". It counts while it waits. */
export const needsLook = (race: Pick<RaceView, 'state' | 'needs_marshal'>): boolean =>
  race.state === 'Saved' && race.needs_marshal;

/**
 * Why a phase cannot be locked yet, one sentence for each race at or beneath it that holds
 * the lock up: a race not saved or discarded, an open protest, a race that needs a look.
 * Empty when nothing does. The Director refuses the same locks; this says why by name.
 */
export function lockBlockers(view: EventView, names: Names, phase: PhaseId): string[] {
  const heats = new Set(heatsUnder(view, phase).map((heat) => heat.def.id));
  const blockers: string[] = [];
  for (const race of view.races) {
    if (!heats.has(race.heat) || race.state === 'Discarded') continue;
    const name = raceName(view, names, race);
    if (race.state !== 'Saved') blockers.push(`${name} is not saved or discarded yet.`);
    else if (openProtests(view, race.race).length > 0)
      blockers.push(`${name} has an open protest.`);
    else if (race.needs_marshal) blockers.push(`${name} needs a look.`);
  }
  return blockers;
}

/** What to say when a lock is held up: the first reason, and how many more there are. */
export function lockRefusal(view: EventView, names: Names, phase: PhaseId): string | undefined {
  const [first, ...rest] = lockBlockers(view, names, phase);
  if (first === undefined) return undefined;
  return rest.length === 0
    ? `Not locked. ${first}`
    : `Not locked. ${first} And ${rest.length} more.`;
}

/** One heat and its races, for the list every race can be opened from. */
export interface HeatRaces {
  heat: PhaseId;
  label: string;
  races: { race: RaceId; name: string; state: string }[];
}

/** What the list of races is narrowed to. */
export interface RaceFilter {
  /** Only these heats. Left out, every heat. */
  heats?: ReadonlySet<PhaseId>;
  /** List discarded races too. They never count, so they are left out unless asked for. */
  discarded?: boolean;
}

/**
 * Every race that is not on the to-do list, grouped by heat, the newest race of each heat
 * first: the race just flown is the one most often opened. Heats are in the event's own
 * order; a heat with no such race is left out.
 */
export function otherRaces(view: EventView, names: Names, filter: RaceFilter = {}): HeatRaces[] {
  const listed = new Set(todoList(view, names).map((item) => item.race));
  const groups: HeatRaces[] = [];
  const seen = new Set<PhaseId>();
  const heats = [...view.phases.map((phase) => phase.def.id), ...view.races.map((r) => r.heat)];
  for (const heat of heats) {
    if (seen.has(heat)) continue;
    seen.add(heat);
    if (filter.heats && !filter.heats.has(heat)) continue;
    const races = racesOfHeat(view, heat)
      .map((race, index) => ({ race, index }))
      .filter(({ race }) => !listed.has(race.race))
      .filter(({ race }) => filter.discarded || race.state !== 'Discarded')
      .map(({ race, index }) => ({
        race: race.race,
        name: `Race ${index + 1}`,
        state: raceStateLabel(race)
      }))
      .reverse();
    if (races.length > 0) groups.push({ heat, label: names.phase(heat), races });
  }
  return groups;
}

/**
 * The race the Marshal page opens on when none is named: the first on the to-do list, else
 * the newest race that was not discarded. `undefined` before any race is flown.
 */
export function defaultRace(view: EventView, names: Names): RaceId | undefined {
  const first = todoList(view, names)[0];
  if (first) return first.race;
  return view.races.filter((race) => race.state !== 'Discarded').at(-1)?.race;
}

/**
 * The phase whose lock makes a heat locked: the heat itself or the nearest phase above it
 * that carries the lock. `undefined` when nothing above the heat is locked.
 */
export function lockedBy(phases: readonly PhaseView[], heat: PhaseId): PhaseId | undefined {
  const byId = new Map(phases.map((phase) => [phase.def.id, phase]));
  let at: PhaseId | undefined = heat;
  for (let steps = 0; at !== undefined && steps <= phases.length; steps += 1) {
    const phase = byId.get(at);
    if (!phase) return undefined;
    if (phase.locked_here) return phase.def.id;
    at = phase.def.parent;
  }
  return undefined;
}

/** Whether rulings can be made on a race: it has finished flying, counts, and is not locked. */
export function canRule(race: RaceView): boolean {
  return !race.locked && (race.state === 'Stopped' || race.state === 'Saved');
}

/** The removal reasons, in the order the buttons are shown. A label only. */
export const REMOVAL_REASONS: readonly { reason: RemovalReason; label: string }[] = [
  { reason: 'FalseDetection', label: 'False detection' },
  { reason: 'IncorrectLap', label: 'Incorrect lap' },
  { reason: 'Other', label: 'Other' }
];

/** The protest outcomes, in the order the buttons are shown. */
export const PROTEST_OUTCOMES: readonly { outcome: ProtestOutcome; label: string }[] = [
  { outcome: 'Upheld', label: 'Upheld' },
  { outcome: 'Denied', label: 'Denied' },
  { outcome: 'Withdrawn', label: 'Withdrawn' }
];

/** The word for a protest's state. */
export function protestStateLabel(protest: ProtestView): string {
  if (protest.outcome === undefined) return 'Open';
  return PROTEST_OUTCOMES.find((entry) => entry.outcome === protest.outcome)?.label ?? 'Resolved';
}

/** Why a crossing does not count, as a sentence. */
export function uncountedLabel(why: UncountedWhy, reason?: RemovalReason): string {
  switch (why) {
    case 'Removed': {
      const label = REMOVAL_REASONS.find((entry) => entry.reason === reason)?.label;
      return label ? `Removed by a marshal: ${label.toLowerCase()}.` : 'Removed by a marshal.';
    }
    case 'UnderMinLap':
      return 'Too soon after the crossing before it (under the minimum lap time).';
    case 'BeforeStart':
      return 'Before the start.';
  }
}

/**
 * One row of a seat's lap list: the hole shot, a lap, a marked restart, the stretch the
 * timer restarted in (its clock began again, so the time across it is not known), or a
 * gap (the seat was quiet for the format's "new lap after a gap" time, and the crossing
 * that ended the quiet started a lap).
 */
export interface LapRow {
  kind: 'holeshot' | 'lap' | 'restart' | 'timerRestart' | 'gap';
  /** The crossing a ruling about this row names. */
  crossing: LogRef;
  /** When the crossing was made, on the timer's clock. */
  at: SourceTime;
  /** 1 for the first counted lap. Only a lap has one. */
  number?: number;
  /** The lap time. Only a lap has one: a restart has no time. */
  micros?: number;
  /** Whether this is the seat's best lap. */
  best: boolean;
}

/**
 * A seat's rows in the order they were flown. Laps are numbered 1, 2, 3; a marked restart
 * keeps its place in the list but takes no number and has no time.
 */
export function lapRows(seat: RaceSeatView): LapRow[] {
  const rows: LapRow[] = [];
  if (seat.hole_shot) {
    rows.push({
      kind: 'holeshot',
      crossing: seat.hole_shot.crossing,
      at: seat.hole_shot.at,
      best: false
    });
  }
  let number = 0;
  let bestMarked = false;
  for (const lap of seat.laps) {
    if (!isLap(lap)) {
      rows.push({
        kind: lap.restart ? 'restart' : lap.timer_restarted ? 'timerRestart' : 'gap',
        crossing: lap.crossing,
        at: lap.ended_at,
        best: false
      });
      continue;
    }
    number += 1;
    const best = !bestMarked && lap.micros === seat.best_lap_micros;
    if (best) bestMarked = true;
    rows.push({
      kind: 'lap',
      crossing: lap.crossing,
      at: lap.ended_at,
      number,
      micros: lap.micros,
      best
    });
  }
  return rows;
}

/** A row in words, for a sentence: "lap 3", "the hole shot". */
export function rowWords(row: LapRow): string {
  return row.kind === 'holeshot'
    ? 'the hole shot'
    : row.kind === 'restart'
      ? 'the restart'
      : row.kind === 'timerRestart'
        ? 'the crossing after the timer restarted'
        : row.kind === 'gap'
          ? 'the crossing after the gap'
          : `lap ${row.number}`;
}

/** What moving a crossing would do, shown before the marshal confirms it. */
export interface MovePreview {
  /** The row being moved, in words. */
  name: string;
  /** Where the crossing is now, on the timer's clock. */
  from: SourceTime;
  /**
   * The lap times that change: the lap this crossing ends, and the lap after it. Empty when
   * the move carries the crossing past one of its neighbours, because then the order of the
   * laps changes and only the Director can say what they become.
   */
  laps: { name: string; micros: number }[];
}

/**
 * A preview of moving one of a seat's crossings to `at`. This is a guide only: the times
 * shown after the move are the Director's. `undefined` when the crossing is not one of the
 * seat's rows.
 */
export function movePreview(
  seat: RaceSeatView,
  crossing: LogRef,
  at: SourceTime
): MovePreview | undefined {
  const rows = lapRows(seat);
  const index = rows.findIndex((row) => row.crossing === crossing);
  if (index < 0) return undefined;
  const row = rows[index];
  const before = rows[index - 1];
  const after = rows[index + 1];
  const laps: MovePreview['laps'] = [];
  const inOrder =
    (before === undefined || at > before.at) && (after === undefined || at < after.at);
  if (inOrder) {
    if (row.kind === 'lap' && before) laps.push({ name: rowWords(row), micros: at - before.at });
    if (after?.kind === 'lap') laps.push({ name: rowWords(after), micros: after.at - at });
  }
  return { name: rowWords(row), from: row.at, laps };
}

/** How many laps of a seat count. */
export function countedLaps(seat: RaceSeatView): number {
  return seat.laps.filter((lap) => isLap(lap)).length;
}

/** The moment a seat's times are read from, and what to call it. */
export interface TimeBase {
  /** On the timer's clock, in microseconds. */
  at: SourceTime;
  /** "into the race" when it is the start, "after the first crossing" when it is not known. */
  words: 'into the race' | 'after the first crossing';
}

/**
 * Where a seat's times are counted from. The race's start on the seat's timer, when the
 * Director measured that timer's clock. A bench seat is stamped with the Director's own
 * clock, so the race's start time is used as it is. Failing both, the seat's first crossing.
 * `undefined` when the seat has no crossing at all and no known start.
 */
export function timeBase(
  race: RaceView,
  seat: RaceSeatView,
  signal?: SeatSignal
): TimeBase | undefined {
  if (signal?.start_at !== undefined) return { at: signal.start_at, words: 'into the race' };
  if (isBench(seat.adapter) && race.started_at !== undefined) {
    return { at: race.started_at, words: 'into the race' };
  }
  const times = [
    ...(seat.hole_shot ? [seat.hole_shot.at] : []),
    ...seat.laps.map((lap) => lap.started_at),
    ...seat.uncounted.map((crossing) => crossing.at)
  ];
  if (times.length === 0) return undefined;
  return { at: Math.min(...times), words: 'after the first crossing' };
}

/** A time on the timer's clock as seconds from the base, to the millisecond: "12.345". */
export function formatOffset(at: SourceTime, base: SourceTime): string {
  const micros = at - base;
  const sign = micros < 0 ? '-' : '';
  const totalMs = Math.round(Math.abs(micros) / 1000);
  return `${sign}${Math.floor(totalMs / 1000)}.${String(totalMs % 1000).padStart(3, '0')}`;
}

/**
 * Read what a marshal typed as seconds from the base and give the time on the timer's clock,
 * in whole microseconds. `undefined` for anything that is not a number of seconds at or
 * after zero.
 */
export function parseOffset(text: string, base: SourceTime): SourceTime | undefined {
  const trimmed = text.trim();
  if (!/^\d+([.,]\d+)?$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed.replace(',', '.'));
  if (!Number.isFinite(seconds)) return undefined;
  return base + Math.round(seconds * 1_000_000);
}

/**
 * The signal for one seat of a race. Its own timer's, matched by timer and seat; or, with
 * `heardBy`, what that other start/finish timer heard on the same seat. The Director gives
 * an alternate's signal on the primary's clock, so the seat's crossings line up on it.
 */
export function signalForSeat(
  signals: readonly SeatSignal[] | undefined,
  seat: RaceSeatView,
  heardBy?: AdapterId
): SeatSignal | undefined {
  if (heardBy !== undefined && heardBy !== seat.adapter) {
    return signals?.find((s) => s.adapter === heardBy && s.stands_for === seat.seat);
  }
  return signals?.find(
    (s) => s.adapter === seat.adapter && s.seat === seat.seat && s.stands_for === undefined
  );
}

/**
 * The timers a marshal can look at a race through: the primary, then its alternates.
 * Empty for a race timed by one timer, where there is nothing to pick. Split gates are
 * not offered: a pass at one is never a lap, so there is nothing to marshal there.
 */
export function marshalTimers(race: Pick<RaceView, 'timing'> | undefined): AdapterId[] {
  const timing = race?.timing;
  if (!timing || timing.alternates.length === 0) return [];
  return [timing.primary, ...timing.alternates];
}

/**
 * The timer a race's laps are counted from: the primary, unless the race was switched to
 * an alternate. `undefined` for a race timed by one timer, which says nothing about it.
 */
export function countedTimer(race: Pick<RaceView, 'timing'> | undefined): AdapterId | undefined {
  return race?.timing?.lap_timer;
}

/**
 * A timer's line in the Marshal page's picker: its name, its part, and a mark on the one
 * the laps are counted from. "Gate (Primary) · counted", "Backup (Alternate)".
 */
export function marshalTimerLabel(
  race: Pick<RaceView, 'timing'>,
  names: Pick<Names, 'timer'>,
  timer: AdapterId
): string {
  const rank = race.timing?.alternates.indexOf(timer) ?? -1;
  const part =
    timer === race.timing?.primary ? 'Primary' : rank <= 0 ? 'Alternate' : `Alternate ${rank + 1}`;
  const counted = timer === countedTimer(race) ? ' · counted' : '';
  return `${names.timer(timer)} (${part})${counted}`;
}

/**
 * How many of the race's passes each start/finish timer heard, in one line, the primary
 * first: "Gate 58/60 · Backup 60/60". Empty when the Director gives none.
 */
export function hitRateLine(race: Pick<RaceView, 'timing'>, names: Pick<Names, 'timer'>): string {
  return (race.timing?.heard ?? [])
    .map((hits) => `${names.timer(hits.timer)} ${hits.heard}/${hits.passes}`)
    .join(' · ');
}

/**
 * A seat as another start/finish timer heard it, for the marshal to look at: that timer's
 * hole shot, laps and crossings that do not count, in place of the counted timer's. None
 * of it counts, so it carries no place, no total and no missed pass. A timer that heard
 * nothing on the seat gives a seat with no laps.
 */
export function seatAsHeardBy(seat: RaceSeatView, timer: AdapterId): RaceSeatView {
  const { finish: _finish, total_micros: _total, hole_shot: _shot, ...rest } = seat;
  const heard = seat.other_timers.find((other) => other.timer === timer);
  const times = (heard?.laps ?? []).filter((lap) => isLap(lap)).map((lap) => lap.micros);
  return {
    ...rest,
    ...(heard?.hole_shot === undefined ? {} : { hole_shot: heard.hole_shot }),
    laps: heard?.laps ?? [],
    uncounted: heard?.uncounted ?? [],
    missed: [],
    best_lap_micros: times.length > 0 ? Math.min(...times) : undefined
  };
}

/** A seat's missed passes, earliest first. */
export function missedPasses(seat: Pick<RaceSeatView, 'missed'>): RaceSeatView['missed'] {
  return [...seat.missed].sort((a, b) => a.at - b.at);
}

/** A mark on a seat's trace: the start, or one crossing. */
export interface TraceMark {
  kind: 'start' | 'holeshot' | 'lap' | 'restart' | 'timerRestart' | 'gap' | 'uncounted';
  /** On the timer's clock. */
  at: SourceTime;
  /** The crossing behind it. The start has none. */
  crossing?: LogRef;
  /** What is written at the mark: "Start", "HS", a lap number, "R", "×". */
  text: string;
}

/** Everything to mark on a seat's trace, in time order. */
export function traceMarks(seat: RaceSeatView, startAt?: SourceTime): TraceMark[] {
  const marks: TraceMark[] = [];
  if (startAt !== undefined) marks.push({ kind: 'start', at: startAt, text: 'Start' });
  for (const row of lapRows(seat)) {
    marks.push({
      kind: row.kind,
      at: row.at,
      crossing: row.crossing,
      text:
        row.kind === 'holeshot'
          ? 'HS'
          : row.kind === 'restart'
            ? 'R'
            : row.kind === 'timerRestart'
              ? 'T'
              : row.kind === 'gap'
                ? 'G'
                : String(row.number)
    });
  }
  for (const crossing of seat.uncounted) {
    marks.push({ kind: 'uncounted', at: crossing.at, crossing: crossing.crossing, text: '×' });
  }
  return marks.sort((a, b) => a.at - b.at);
}
