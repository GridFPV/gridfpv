/**
 * Lap callouts on the Run page: each new lap is spoken, so a pilot flying alone hears their
 * time without looking at the screen.
 *
 * The words are worked out here, purely, from the seat rows before and after a change.
 * {@link Caller} is the thin part that remembers what was already said and talks to the
 * browser's speech engine. A browser with no speech engine says nothing.
 */
import type { SeatRow } from './run.js';

/** A lap time as it is spoken: seconds to two places, "6.77". Over a minute: "1 minute 4.20". */
export function spokenLap(micros: number): string {
  // Rounded to hundredths first, so 59.996 is "1 minute 0.00" and never "60.00".
  const hundredths = Math.round(micros / 10_000);
  const minutes = Math.floor(hundredths / 6000);
  const rest = ((hundredths - minutes * 6000) / 100).toFixed(2);
  if (minutes === 0) return rest;
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ${rest}`;
}

/** The key a seat is remembered by between snapshots. A wire handle: never spoken. */
const seatKey = (row: SeatRow): string => `${row.adapter}\u0000${row.seat}`;

/** How many laps each seat had, by {@link seatKey}. */
export type LapCounts = ReadonlyMap<string, number>;

export function lapCounts(rows: readonly SeatRow[]): Map<string, number> {
  return new Map(rows.map((row) => [seatKey(row), row.laps.length]));
}

/** Who each seat's laps belonged to, by {@link seatKey}: a pilot, or nobody on an open seat. */
export type SeatHolders = ReadonlyMap<string, string | undefined>;

export function seatHolders(rows: readonly SeatRow[]): Map<string, string | undefined> {
  return new Map(rows.map((row) => [seatKey(row), row.pilot]));
}

/**
 * What to say for the laps that are new since `before`. One line per seat that gained a
 * lap, for its latest lap only: a seat that gained two at once (a reconnect) is not read
 * out twice. With one seat in the heat the line is just the time. With more it names the
 * pilot and the lap: "Ana, lap 3, 31.20".
 *
 * A seat that lost laps (a ruling removed one) says nothing. Nor does an open seat that
 * changed hands since `holders` (a pilot checked in to it, or was dropped): its card went
 * from one set of laps to another, and none of them is a lap just flown.
 *
 * `spoken` gives how a row's pilot is said out loud (a pilot's phonetic spelling). Left
 * out, or with nothing to say for a row, the name on screen is used.
 */
export function newLapLines(
  before: LapCounts,
  rows: readonly SeatRow[],
  spoken?: (row: SeatRow) => string | undefined,
  holders?: SeatHolders
): string[] {
  return newLapCalls(before, rows, spoken, holders).map((call) => call.line);
}

/** One lap to call out. */
export interface LapCall {
  /** The seat it was flown on, by {@link seatKey}. A wire handle: never spoken. */
  seat: string;
  /** The line in full: "Ana, lap 3, 31.20", or just the time for a seat alone in the heat. */
  line: string;
  /** The line when the caller is behind: "Ana, 31.20". */
  short: string;
}

/** {@link newLapLines}, with the seat of each line and its short form. */
export function newLapCalls(
  before: LapCounts,
  rows: readonly SeatRow[],
  spoken?: (row: SeatRow) => string | undefined,
  holders?: SeatHolders
): LapCall[] {
  const alone = rows.length === 1;
  const calls: LapCall[] = [];
  for (const row of rows) {
    const had = before.get(seatKey(row)) ?? 0;
    const lap = row.laps.at(-1);
    if (row.laps.length <= had || !lap) continue;
    if (holders?.has(seatKey(row)) && holders.get(seatKey(row)) !== row.pilot) continue;
    const time = spokenLap(lap.micros);
    const who = spoken?.(row)?.trim() || row.who;
    calls.push({
      seat: seatKey(row),
      line: alone ? time : `${who}, lap ${row.laps.length}, ${time}`,
      short: alone ? time : `${who}, ${time}`
    });
  }
  return calls;
}

/**
 * How long a lap may wait to be called. On a short track with several pilots the laps come
 * faster than they can be said; a time called long after the lap is noise (Ryan,
 * 2026-11-30, #614).
 */
export const CALL_WITHIN_MS = 15_000;

/**
 * How long one line may take to say. A browser can lose the "finished" signal of a line
 * (a tab that went to the background); after this the caller moves on by itself.
 */
export const LINE_STUCK_MS = 10_000;

const STORAGE_KEY = 'gridfpv.lap_callouts';

/** Whether callouts are on in this browser. On until switched off. */
export function readCalloutsOn(storage: Pick<Storage, 'getItem'> | null | undefined): boolean {
  try {
    return storage?.getItem(STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function saveCalloutsOn(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  on: boolean
): void {
  try {
    storage?.setItem(STORAGE_KEY, String(on));
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
}

/** The part of the browser's speech engine a {@link Caller} needs. */
export interface Speaker {
  /** Say one line. `done` is called once it has been said, or could not be. */
  speak(line: string, done: () => void): void;
  cancel(): void;
}

/** The browser's speech engine, or `undefined` where there is none. */
export function browserSpeaker(): Speaker | undefined {
  const scope = globalThis as {
    speechSynthesis?: SpeechSynthesis;
    SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
  };
  const engine = scope.speechSynthesis;
  const Utterance = scope.SpeechSynthesisUtterance;
  if (!engine || !Utterance) return undefined;
  return {
    speak(line, done) {
      const utterance = new Utterance(line);
      // A little quicker than the default: a lap time is short and the next lap is coming.
      utterance.rate = 1.15;
      utterance.onend = done;
      utterance.onerror = done;
      engine.speak(utterance);
    },
    cancel: () => engine.cancel()
  };
}

/**
 * Speaks new laps of one race. Give it the race on screen and its rows each time they
 * change. It never reads out laps that were already there when it first saw a race, so
 * opening the page in the middle of a race does not recite the whole race.
 *
 * It says one line at a time and keeps the rest waiting itself, so it can never fall
 * further and further behind:
 * - a seat has at most one lap waiting: a newer lap of the seat takes its place in line;
 * - a lap that has waited longer than {@link CALL_WITHIN_MS} is not called at all;
 * - while laps are waiting, lines are said in their short form, with no lap number.
 */
export class Caller {
  #speaker: Speaker | undefined;
  #race: string | undefined;
  #counts: LapCounts = new Map();
  #holders: SeatHolders = new Map();
  /** The laps waiting to be called, oldest first, with when each was seen. */
  #waiting: (LapCall & { at: number })[] = [];
  /** When the line being said was started. `undefined` while nothing is being said. */
  #saying: number | undefined;
  #now: () => number;

  constructor(
    speaker: Speaker | undefined = browserSpeaker(),
    now: () => number = () => Date.now()
  ) {
    this.#speaker = speaker;
    this.#now = now;
  }

  /**
   * `race` is the id of the race that is running, or `undefined` when none is. `on` is the
   * director's switch. Laps are tracked either way, so switching callouts on mid-race
   * starts with the next lap.
   */
  update(
    race: string | undefined,
    rows: readonly SeatRow[],
    on: boolean,
    spoken?: (row: SeatRow) => string | undefined
  ): void {
    if (race === undefined) {
      this.#race = undefined;
      this.#counts = new Map();
      this.#holders = new Map();
      return;
    }
    if (race !== this.#race) {
      // A race this caller has not seen: what it already has is not news.
      this.#race = race;
      this.#counts = lapCounts(rows);
      this.#holders = seatHolders(rows);
      // Laps of the race before that were still waiting are no longer news.
      this.#waiting = [];
      return;
    }
    const calls = newLapCalls(this.#counts, rows, spoken, this.#holders);
    this.#counts = lapCounts(rows);
    this.#holders = seatHolders(rows);
    if (!on) {
      this.#waiting = [];
      return;
    }
    const at = this.#now();
    for (const call of calls) {
      const held = this.#waiting.findIndex((waiting) => waiting.seat === call.seat);
      // The seat keeps its place in line; the lap called is its newest.
      if (held >= 0) this.#waiting[held] = { ...call, at };
      else this.#waiting.push({ ...call, at });
    }
    this.#next();
  }

  /** Say the next waiting lap, when nothing is being said. */
  #next(): void {
    if (!this.#speaker) {
      this.#waiting = [];
      return;
    }
    const now = this.#now();
    if (this.#saying !== undefined) {
      if (now - this.#saying < LINE_STUCK_MS) return;
      // The line never reported back. Drop it and carry on.
      this.#speaker.cancel();
      this.#saying = undefined;
    }
    this.#waiting = this.#waiting.filter((call) => now - call.at <= CALL_WITHIN_MS);
    const call = this.#waiting.shift();
    if (!call) return;
    const started = now;
    this.#saying = started;
    let reported = false;
    // More laps behind this one: say it the short way.
    this.#speaker.speak(this.#waiting.length > 0 ? call.short : call.line, () => {
      if (reported || this.#saying !== started) return;
      reported = true;
      this.#saying = undefined;
      this.#next();
    });
  }

  /** Stop talking, for a page that is going away. */
  dispose(): void {
    this.#waiting = [];
    this.#saying = undefined;
    this.#speaker?.cancel();
  }
}
