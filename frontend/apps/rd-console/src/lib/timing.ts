/**
 * Timing profiles: which timer does what (docs/primitives.md §12.1), and how a race's
 * alternates, split times and speeds are put into words. Pure, so it can be tested alone.
 *
 * A profile names timers and nothing else. Nothing here asks what kind a timer is.
 */
import type {
  AdapterId,
  LapSplitsView,
  LogRef,
  RaceSeatView,
  RaceTimingView,
  RaceView,
  SpeedTrap,
  SpeedUnit,
  TimerStatus,
  TimingProfileRequest,
  TimingProfiles
} from '@gridfpv/types';

/**
 * Which timer does what, without a name: what a saved profile and an event's own timing
 * both hold.
 */
export type TimingParts = Omit<TimingProfileRequest, 'name'>;

/** What the start/finish gate is called wherever a gate is named. */
export const START_FINISH = 'Start/finish';

/** The speed units a profile can show, as a picker offers them. */
export const SPEED_UNITS: readonly { unit: SpeedUnit; label: string }[] = [
  { unit: 'Kmh', label: 'km/h' },
  { unit: 'Mph', label: 'mph' }
];

/** A speed unit's short name: "km/h", "mph". */
export function speedUnitLabel(unit: SpeedUnit): string {
  return unit === 'Mph' ? 'mph' : 'km/h';
}

const MM_PER_KM = 1_000_000;
const MM_PER_MILE = 1_609_344;

/**
 * A speed in words: "72.4 km/h", "45.0 mph". The Director gives millimetres a second; the
 * unit is the one the profile in use asks for. One decimal under 100, none from there up.
 */
export function formatSpeed(mmPerS: number, unit: SpeedUnit): string {
  const perHour = (mmPerS * 3600) / (unit === 'Mph' ? MM_PER_MILE : MM_PER_KM);
  const shown = perHour < 99.95 ? perHour.toFixed(1) : String(Math.round(perHour));
  return `${shown} ${speedUnitLabel(unit)}`;
}

/** A distance in metres as it is typed and shown: "25", "12.5". */
export function formatMetres(mm: number): string {
  return String(Math.round(mm) / 1000);
}

/**
 * The distance a person typed, in millimetres, or `undefined` when it is not a distance.
 * Metres, with a point or a comma: "25", "12.5", "12,5", " 30 m".
 */
export function parseMetres(text: string): number | undefined {
  const cleaned = text.trim().replace(/\s*m$/i, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return undefined;
  const mm = Math.round(Number(cleaned) * 1000);
  return mm > 0 ? mm : undefined;
}

/** The profile new events start with, or `undefined` when none is. */
export function profileInUse(
  timing: TimingProfiles | undefined
): (TimingProfileRequest & { id: string }) | undefined {
  if (!timing?.active) return undefined;
  return timing.profiles.find((profile) => profile.id === timing.active);
}

/** A saved profile's parts as an event's own timing: a copy, without the name. */
export function partsOf(profile: TimingProfileRequest): TimingParts {
  const { name: _name, ...parts } = copy(profile);
  return parts;
}

/** An event's timing with one timer as its primary and nothing else. */
export function oneTimer(timer: AdapterId): TimingParts {
  return { primary: timer, alternates: [], splits: [], traps: [], speed_unit: 'Kmh' };
}

/** Whether a timing names no timer at all. */
export function isEmpty(parts: TimingParts | undefined): boolean {
  return parts?.primary === undefined;
}

/**
 * The saved profile an event's timing is the same as, if any: how the event's card says
 * where its timing came from, and whether there is anything to save back.
 */
export function sameAsSaved(
  parts: TimingParts | undefined,
  saved: TimingProfiles | undefined
): (TimingProfileRequest & { id: string }) | undefined {
  if (!parts) return undefined;
  const key = (of: TimingParts): string =>
    JSON.stringify([of.primary ?? null, of.alternates, of.splits, of.traps, of.speed_unit]);
  return saved?.profiles.find((profile) => key(profile) === key(parts));
}

/**
 * The unit a race's speeds are shown in. The race says: it was told when it started, so
 * every page shows the same unit, a visitor's included.
 */
export function speedUnitOf(race: Pick<RaceView, 'timing'> | undefined): SpeedUnit {
  return race?.timing?.speed_unit ?? 'Kmh';
}

/** A timer's part in a profile. `split` is the split gate's place, counted from 0. */
export type TimerRole =
  | { part: 'none' }
  | { part: 'primary' }
  | { part: 'alternate'; rank: number }
  | { part: 'split'; split: number };

/** What part a timer has in a profile. */
export function roleOf(profile: TimingParts | undefined, timer: AdapterId): TimerRole {
  if (!profile) return { part: 'none' };
  if (profile.primary === timer) return { part: 'primary' };
  const rank = profile.alternates.indexOf(timer);
  if (rank >= 0) return { part: 'alternate', rank };
  const split = profile.splits.findIndex((gate) => gate.timers.includes(timer));
  if (split >= 0) return { part: 'split', split };
  return { part: 'none' };
}

/**
 * A timer's part in words, for a tag beside its name: "Primary", "Alternate", "Alternate 2",
 * or the split gate's name. Empty for a timer with no part.
 */
export function roleLabel(profile: TimingParts | undefined, timer: AdapterId): string {
  const role = roleOf(profile, timer);
  switch (role.part) {
    case 'primary':
      return 'Primary';
    case 'alternate':
      return role.rank === 0 ? 'Alternate' : `Alternate ${role.rank + 1}`;
    case 'split':
      return profile?.splits[role.split]?.name ?? 'Split';
    default:
      return '';
  }
}

/** A part as a picker's option value: "none", "primary", "alternate", "split:0", "split:new". */
export function roleValue(role: TimerRole): string {
  return role.part === 'split' ? `split:${role.split}` : role.part;
}

/** A profile with nothing in it but its name. */
export function emptyProfile(name: string): TimingProfileRequest {
  return { name, alternates: [], splits: [], traps: [], speed_unit: 'Kmh' };
}

function copy<T extends TimingParts>(profile: T): T {
  return {
    ...profile,
    alternates: [...profile.alternates],
    splits: profile.splits.map((gate) => ({ ...gate, timers: [...gate.timers] })),
    traps: profile.traps.map((trap) => ({ ...trap }))
  };
}

/**
 * Take a split gate out, by its place counted from 0. Any trap that used it goes too, and
 * the traps after it are renumbered: a trap names a gate by its number, and those move up.
 */
export function removeSplit<T extends TimingParts>(profile: T, split: number): T {
  const next = copy(profile);
  if (split < 0 || split >= next.splits.length) return next;
  next.splits.splice(split, 1);
  const number = split + 1;
  next.traps = next.traps
    .filter((trap) => trap.from !== number && trap.to !== number)
    .map((trap) => ({
      ...trap,
      from: trap.from > number ? trap.from - 1 : trap.from,
      to: trap.to > number ? trap.to - 1 : trap.to
    }));
  return next;
}

/** Take a timer out of every part. A split gate left with no timer goes with it. */
function withoutTimer<T extends TimingParts>(profile: T, timer: AdapterId): T {
  let next = copy(profile);
  if (next.primary === timer) delete next.primary;
  next.alternates = next.alternates.filter((id) => id !== timer);
  for (const gate of next.splits) gate.timers = gate.timers.filter((id) => id !== timer);
  for (let split = next.splits.length - 1; split >= 0; split -= 1) {
    if (next.splits[split].timers.length === 0) next = removeSplit(next, split);
  }
  return next;
}

/**
 * Give a timer a part, as the picker's value names it (see {@link roleValue}). The timer
 * leaves whatever part it had.
 *
 * - Making a timer the primary moves the old primary to first alternate: it is still at
 *   the start/finish, and is now the backup.
 * - Taking the primary away moves the first alternate up. With no alternate, nothing is at
 *   the start/finish, so the split gates and traps measured from it go too.
 * - `split:new` adds a split gate after the others, named by its number.
 */
export function setRole<T extends TimingParts>(profile: T, timer: AdapterId, value: string): T {
  const was = roleOf(profile, timer);
  if (roleValue(was) === value) return copy(profile);
  // The gate the timer is going to, by name: taking the timer out can remove a gate
  // before it and shift the numbers.
  const target = value.startsWith('split:') && value !== 'split:new' ? Number(value.slice(6)) : -1;
  const targetName = profile.splits[target]?.name;
  let next = withoutTimer(profile, timer);
  if (value === 'primary') {
    if (next.primary !== undefined) next.alternates.unshift(next.primary);
    next.primary = timer;
    return next;
  }
  if (was.part === 'primary' && next.alternates.length > 0) {
    next.primary = next.alternates.shift();
  }
  if (value === 'alternate') {
    if (next.primary === undefined) next.primary = timer;
    else next.alternates.push(timer);
  } else if (value === 'split:new') {
    next.splits.push({ name: newSplitName(next), timers: [timer] });
  } else if (targetName !== undefined) {
    const gate = next.splits.find((candidate) => candidate.name === targetName);
    if (gate) gate.timers.push(timer);
    else next.splits.push({ name: targetName, timers: [timer] });
  }
  if (next.primary === undefined) {
    next = { ...next, alternates: [], splits: [], traps: [] };
  }
  return next;
}

/** A name for a new split gate that no gate has yet: "Split 1", "Split 2", … */
export function newSplitName(profile: TimingParts): string {
  const taken = new Set(profile.splits.map((gate) => gate.name.trim().toLowerCase()));
  for (let number = profile.splits.length + 1; ; number += 1) {
    const name = `Split ${number}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/** Every gate of a profile as a trap's pickers offer them: the start/finish, then the splits. */
export function gateOptions(
  profile: Pick<TimingProfileRequest, 'splits'>
): { gate: number; label: string }[] {
  return [
    { gate: 0, label: START_FINISH },
    ...profile.splits.map((gate, index) => ({ gate: index + 1, label: gate.name }))
  ];
}

/**
 * Why a trap cannot be saved as it stands, or `undefined` when it can. The Director checks
 * the same things; saying it here puts the words beside the field.
 */
export function trapTrouble(
  profile: Pick<TimingProfileRequest, 'splits'>,
  trap: Pick<SpeedTrap, 'from' | 'to' | 'distance_mm'>
): string | undefined {
  const gates = profile.splits.length;
  if (trap.from > gates || trap.to > gates) return 'Pick two gates.';
  if (trap.from === trap.to) return 'Pick two different gates.';
  if (trap.to !== 0 && trap.from > trap.to) return 'The second gate must come after the first.';
  if (!(trap.distance_mm > 0)) return 'Give the distance in metres.';
  return undefined;
}

/** A gate's name in a race: the start/finish, or the split gate with that number. */
export function gateName(timing: Pick<RaceTimingView, 'splits'> | undefined, gate: number): string {
  if (gate === 0) return START_FINISH;
  return timing?.splits[gate - 1] ?? `Split ${gate}`;
}

/** What a trap measures: "Start/finish to Far end, 25 m". */
export function trapStretch(
  timing: Pick<RaceTimingView, 'splits'> | undefined,
  trap: Pick<SpeedTrap, 'from' | 'to' | 'distance_mm'>
): string {
  return `${gateName(timing, trap.from)} to ${gateName(timing, trap.to)}, ${formatMetres(trap.distance_mm)} m`;
}

/** The split times and speeds of the lap that `crossing` ended. */
export function splitsOfLap(
  seat: Pick<RaceSeatView, 'splits'>,
  crossing: LogRef
): LapSplitsView | undefined {
  return seat.splits.find((lap) => lap.crossing === crossing);
}

/** The split times and speeds of the lap being flown now, when it has any yet. */
export function splitsInTheAir(seat: Pick<RaceSeatView, 'splits'>): LapSplitsView | undefined {
  return seat.splits.find((lap) => lap.crossing === undefined);
}

/** One split of a lap, ready to show. */
export interface SplitCell {
  /** The gate's number, from 1. */
  gate: number;
  /** The gate's name. */
  name: string;
  /** From the start of the lap to this gate, in microseconds. */
  micros: number;
  /**
   * From the gate before this one that heard the pilot (or the start of the lap) to this
   * one, in microseconds: the sector time. Left out when this gate was heard before that
   * one, which is out of course order: there is no sector to speak of.
   */
  sectorMicros?: number;
}

/** A lap's splits in course order, each with its sector time. */
export function splitCells(
  timing: Pick<RaceTimingView, 'splits'> | undefined,
  lap: Pick<LapSplitsView, 'splits'> | undefined
): SplitCell[] {
  let before = 0;
  return [...(lap?.splits ?? [])]
    .sort((a, b) => a.gate - b.gate)
    .map((split) => {
      // A gate heard out of course order (a false pass at a later gate) has no sector
      // time that means anything.
      const sector = split.micros - before;
      const cell: SplitCell = {
        gate: split.gate,
        name: gateName(timing, split.gate),
        micros: split.micros,
        ...(sector > 0 ? { sectorMicros: sector } : {})
      };
      before = Math.max(before, split.micros);
      return cell;
    });
}

/** One speed of a lap, ready to show. */
export interface SpeedCell {
  trap: number;
  /** The trap's name. */
  name: string;
  /** "72.4 km/h". */
  text: string;
  mmPerS: number;
}

/** A lap's speeds, in the order the traps were set up. */
export function speedCells(
  timing: Pick<RaceTimingView, 'traps'> | undefined,
  lap: Pick<LapSplitsView, 'speeds'> | undefined,
  unit: SpeedUnit
): SpeedCell[] {
  return [...(lap?.speeds ?? [])]
    .sort((a, b) => a.trap - b.trap)
    .map((speed) => ({
      trap: speed.trap,
      name: timing?.traps[speed.trap]?.name ?? `Speed ${speed.trap + 1}`,
      text: formatSpeed(speed.mm_per_s, unit),
      mmPerS: speed.mm_per_s
    }));
}

/** The last split gate a lap has been heard at: the furthest round the course. */
export function latestSplit(
  timing: Pick<RaceTimingView, 'splits'> | undefined,
  lap: Pick<LapSplitsView, 'splits'> | undefined
): SplitCell | undefined {
  return splitCells(timing, lap).at(-1);
}

/**
 * The last speed a lap has: the trap that ends furthest round the course. A trap that ends
 * at the start/finish ends with the lap, so it is the last of all. Two traps that end at
 * the same gate: the one set up later.
 */
export function latestSpeed(
  timing: Pick<RaceTimingView, 'traps'> | undefined,
  lap: Pick<LapSplitsView, 'speeds'> | undefined,
  unit: SpeedUnit
): SpeedCell | undefined {
  const ends = (cell: SpeedCell): number => {
    const to = timing?.traps[cell.trap]?.to;
    return to === undefined ? -1 : to === 0 ? Number.POSITIVE_INFINITY : to;
  };
  let latest: SpeedCell | undefined;
  for (const cell of speedCells(timing, lap, unit)) {
    if (latest === undefined || ends(cell) >= ends(latest)) latest = cell;
  }
  return latest;
}

/** The splits and speeds of one lap, ready to show. Both empty for a lap with none. */
export interface LapTiming {
  splits: SplitCell[];
  speeds: SpeedCell[];
}

/** The splits and speeds of the lap that `crossing` ended, in the race's own unit. */
export function lapTiming(
  race: Pick<RaceView, 'timing'>,
  seat: Pick<RaceSeatView, 'splits'>,
  crossing: LogRef
): LapTiming {
  const lap = race.timing ? splitsOfLap(seat, crossing) : undefined;
  return {
    splits: splitCells(race.timing, lap),
    speeds: speedCells(race.timing, lap, speedUnitOf(race))
  };
}

/** Whether a race has a split gate or a speed trap, so there are split times or speeds to show. */
export function hasSplitsOrTraps(race: Pick<RaceView, 'timing'> | undefined): boolean {
  return (race?.timing?.splits.length ?? 0) > 0 || (race?.timing?.traps.length ?? 0) > 0;
}

/** The fastest pass through one trap in a race. */
export interface TrapBest {
  trap: number;
  name: string;
  mmPerS: number;
  /** The seat that flew it, by its place in the race's seats. */
  seat: number;
  /** The lap it was on: the crossing that ended it. Absent for the lap in the air. */
  crossing?: LogRef;
}

/**
 * The fastest pass through each trap of a race, in the order the traps were set up. A trap
 * nobody has been through yet is left out. Laps of an open seat count: a speed is a speed.
 */
export function fastestThroughTraps(
  race: Pick<RaceView, 'timing' | 'seats'> & Partial<Pick<RaceView, 'state'>>
): TrapBest[] {
  const traps = race.timing?.traps ?? [];
  // A race that names no trap has no speed to show, whatever its seats carry.
  if (traps.length === 0) return [];
  const best = new Map<number, TrapBest>();
  race.seats.forEach((seat, index) => {
    for (const lap of shownSplits(race, seat)) {
      for (const speed of lap.speeds) {
        if (traps[speed.trap] === undefined) continue;
        const held = best.get(speed.trap);
        if (held && held.mmPerS >= speed.mm_per_s) continue;
        best.set(speed.trap, {
          trap: speed.trap,
          name: traps[speed.trap]?.name ?? `Speed ${speed.trap + 1}`,
          mmPerS: speed.mm_per_s,
          seat: index,
          ...(lap.crossing === undefined ? {} : { crossing: lap.crossing })
        });
      }
    }
  });
  return [...best.values()].sort((a, b) => a.trap - b.trap);
}

/**
 * Whether a race is over: stopped, saved or thrown out. A race that is over has no lap in
 * the air, so a gate passed after the last lap (a cool-down pass, a landing) is no
 * split and no speed of anything.
 */
export function isOver(race: Partial<Pick<RaceView, 'state'>>): boolean {
  return race.state === 'Stopped' || race.state === 'Saved' || race.state === 'Discarded';
}

/**
 * A seat's laps that have splits or speeds to show: every finished lap, and the lap in
 * the air while the race is still on.
 */
export function shownSplits(
  race: Partial<Pick<RaceView, 'state'>>,
  seat: Pick<RaceSeatView, 'splits'>
): LapSplitsView[] {
  return isOver(race) ? seat.splits.filter((lap) => lap.crossing !== undefined) : seat.splits;
}

/**
 * A seat's fastest pass through one trap in a race, in millimetres a second. `race` says
 * whether the race is over (see {@link shownSplits}); left out, every lap is read.
 */
export function seatBestSpeed(
  seat: Pick<RaceSeatView, 'splits'>,
  trap: number,
  race: Partial<Pick<RaceView, 'state'>> = {}
): number | undefined {
  let best: number | undefined;
  for (const lap of shownSplits(race, seat)) {
    for (const speed of lap.speeds) {
      if (speed.trap === trap && (best === undefined || speed.mm_per_s > best)) {
        best = speed.mm_per_s;
      }
    }
  }
  return best;
}

/**
 * What to say when a timer's channels could not be made the same as the primary's, or
 * `undefined` when there is nothing to say. A timer that is not connected is said to be not
 * connected, which is the bigger problem.
 */
export function followTrouble(
  name: string,
  status: Pick<TimerStatus, 'connected' | 'follow_problem'>
): { trouble: string; detail: string } | undefined {
  if (!status.connected || status.follow_problem === undefined) return undefined;
  return {
    trouble: `${name} is not on the primary's channels.`,
    detail: status.follow_problem
  };
}

/**
 * How far off a timer's clock may be before a console warns: 5 ms, in microseconds. Past
 * this, a time measured between two timers (a split, a speed) is not to be trusted.
 */
export const CLOCK_TROUBLE_MICROS = 5_000;

/**
 * A short warning about a connected timer's clock, or `undefined` when there is nothing to
 * say: it is not measured yet, or it is known only to worse than
 * {@link CLOCK_TROUBLE_MICROS}. A timer that is not connected has the bigger problem, and
 * says that instead.
 */
export function clockTrouble(
  status: Pick<TimerStatus, 'connected' | 'clock_error_micros'> | undefined
): string | undefined {
  if (!status?.connected) return undefined;
  const error = status.clock_error_micros;
  if (error === undefined) return 'Clock not measured yet.';
  if (error <= CLOCK_TROUBLE_MICROS) return undefined;
  return `Clock only known to within ${Math.ceil(error / 1000)} ms. Split times and speeds may be off.`;
}

/** Every timer with a part in a timing: the primary, the alternates, then the split gates'. */
export function timersIn(parts: TimingParts | undefined): AdapterId[] {
  if (!parts) return [];
  const all = [
    ...(parts.primary === undefined ? [] : [parts.primary]),
    ...parts.alternates,
    ...parts.splits.flatMap((gate) => gate.timers)
  ];
  return [...new Set(all)];
}

/**
 * The clock warning for one timer of a timing (see {@link clockTrouble}). Only for a timer
 * that has a part in a timing with another timer in it: a timer alone times its laps on
 * its own clock, so how far that clock is from the Director's does not matter.
 */
export function clockTroubleIn(
  parts: TimingParts | undefined,
  timer: AdapterId,
  status: Pick<TimerStatus, 'connected' | 'clock_error_micros'> | undefined
): string | undefined {
  const timers = timersIn(parts);
  if (timers.length < 2 || !timers.includes(timer)) return undefined;
  return clockTrouble(status);
}

/**
 * A seat's fastest pass through each trap of a race, in the order the traps were set up,
 * in the race's own unit. A trap the seat never flew through is left out. Empty for a race
 * with no traps.
 */
export function topSpeeds(
  race: Pick<RaceView, 'timing'> & Partial<Pick<RaceView, 'state'>>,
  seat: Pick<RaceSeatView, 'splits'>
): SpeedCell[] {
  const unit = speedUnitOf(race);
  return (race.timing?.traps ?? []).flatMap((trap, index) => {
    const best = seatBestSpeed(seat, index, race);
    return best === undefined
      ? []
      : [{ trap: index, name: trap.name, text: formatSpeed(best, unit), mmPerS: best }];
  });
}

/**
 * A lap's splits and speeds in one line of words, for a tooltip: "Far end 5.817 · Back
 * straight 62.1 mph". Empty for a lap with none. `time` formats a lap time.
 */
export function lapTimingWords(timing: LapTiming, time: (micros: number) => string): string {
  return [
    ...timing.splits.map((cell) => `${cell.name} ${time(cell.micros)}`),
    ...timing.speeds.map((cell) => `${cell.name} ${cell.text}`)
  ].join(' · ');
}
