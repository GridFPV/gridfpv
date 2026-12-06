/**
 * The start tone and the hole shot tone, played in the browser.
 *
 * The Director only says when the tone is due (`tone_at`). The console owns the sound: one
 * longer tone at the start, and before it whatever the director chose ({@link StartSound}).
 * Each sound is scheduled on the Web Audio clock up front, so it lands on time even when
 * the page is busy.
 */

/**
 * What sounds before the start tone (Ryan, 2026-11-19: it changes from night to night).
 * - `pips`: three short pips in the last three seconds.
 * - `seconds`: a pip on every second of the countdown.
 * - `go`: nothing. The start tone alone.
 */
export type StartSound = 'pips' | 'seconds' | 'go';

/** The choices, in the order they are offered, with the word shown for each. */
export const START_SOUNDS: readonly { value: StartSound; label: string }[] = [
  { value: 'pips', label: '3 pips, then go' },
  { value: 'seconds', label: 'Every second, then go' },
  { value: 'go', label: 'Go only' }
];

const START_SOUND_KEY = 'gridfpv.start_sound';

/** The start sound chosen in this browser. Three pips until another is chosen. */
export function readStartSound(storage: Pick<Storage, 'getItem'> | null | undefined): StartSound {
  try {
    const saved = storage?.getItem(START_SOUND_KEY);
    return START_SOUNDS.find((sound) => sound.value === saved)?.value ?? 'pips';
  } catch {
    return 'pips';
  }
}

export function saveStartSound(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  sound: StartSound
): void {
  try {
    storage?.setItem(START_SOUND_KEY, sound);
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
}

/** How long before the start each pip plays, in seconds, for `pips`. */
const PIP_OFFSETS_S = [3, 2, 1];
/** The most pips `seconds` plays: a very long countdown is not pipped from its first second. */
const MOST_SECOND_PIPS = 60;
const PIP_HZ = 660;
const PIP_LENGTH_S = 0.12;
const TONE_HZ = 990;
const TONE_LENGTH_S = 0.6;
/** The hole shot tone: higher and shorter than anything in the start, so it is not mistaken for it. */
const HOLE_SHOT_HZ = 1320;
const HOLE_SHOT_LENGTH_S = 0.15;
/** Seats that cross together sound one after the other, this far apart, so each is heard. */
const HOLE_SHOT_SPACING_S = 0.2;
const VOLUME = 0.25;

type AudioContextConstructor = new () => AudioContext;

let context: AudioContext | undefined;

/** The shared audio context, or `undefined` where there is no Web Audio (tests, old browsers). */
function audio(): AudioContext | undefined {
  if (context) return context;
  const scope = globalThis as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  const Constructor = scope.AudioContext ?? scope.webkitAudioContext;
  if (!Constructor) return undefined;
  try {
    context = new Constructor();
  } catch {
    return undefined;
  }
  return context;
}

/**
 * Wake the audio. Browsers keep sound off until the person clicks something, so call this
 * from a click (the Start button does). Safe to call any number of times.
 */
export function unlockAudio(): void {
  const ctx = audio();
  if (ctx?.state === 'suspended') void ctx.resume().catch(() => undefined);
}

/** Schedule one beep `inSeconds` from now. Returns the oscillator so it can be stopped. */
function beep(ctx: AudioContext, inSeconds: number, hz: number, length: number): OscillatorNode {
  const at = ctx.currentTime + inSeconds;
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  oscillator.frequency.value = hz;
  // A short fade at each end, so the beep does not click.
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(VOLUME, at + 0.01);
  gain.gain.setValueAtTime(VOLUME, at + length - 0.02);
  gain.gain.linearRampToValueAtTime(0, at + length);
  oscillator.connect(gain).connect(ctx.destination);
  oscillator.start(at);
  oscillator.stop(at + length);
  return oscillator;
}

/** How long before the start each pip of `sound` plays, in seconds, for a countdown this long. */
export function pipOffsets(sound: StartSound, untilToneS: number): number[] {
  if (sound === 'go') return [];
  if (sound === 'pips') return [...PIP_OFFSETS_S];
  const offsets: number[] = [];
  for (let before = Math.min(Math.floor(untilToneS), MOST_SECOND_PIPS); before >= 1; before--) {
    offsets.push(before);
  }
  return offsets;
}

/**
 * Schedule the countdown pips and the start tone for a start `msUntilTone` from now.
 * Anything already in the past is skipped, so a page opened mid-countdown plays what is
 * left. Returns a function that silences whatever has not played yet (the race was called
 * off, or the page moved on).
 */
export function scheduleStartTone(msUntilTone: number, sound: StartSound = 'pips'): () => void {
  const ctx = audio();
  if (!ctx) return () => undefined;
  unlockAudio();
  const untilTone = msUntilTone / 1000;
  const scheduled: OscillatorNode[] = [];
  for (const before of pipOffsets(sound, untilTone)) {
    const inSeconds = untilTone - before;
    if (inSeconds >= 0) scheduled.push(beep(ctx, inSeconds, PIP_HZ, PIP_LENGTH_S));
  }
  // A tone that is already more than a moment late would only confuse, so it is skipped.
  if (untilTone > -0.25) scheduled.push(beep(ctx, Math.max(0, untilTone), TONE_HZ, TONE_LENGTH_S));
  return () => {
    for (const oscillator of scheduled) {
      try {
        oscillator.stop();
        oscillator.disconnect();
      } catch {
        // It already finished.
      }
    }
  };
}

/** Where a race is, as far as the tone cares. */
export type CuePhase = 'counting' | 'started' | 'off';

/**
 * Keeps the start tone in step with one race as the snapshot changes.
 *
 * - `counting`: the countdown is on; the pips and the tone are scheduled once per `tone_at`.
 * - `started`: the race began. Nothing is cancelled, so the tone rings out in full.
 * - `off`: there is no countdown (the race was called off, or there is no race). Anything
 *   still to play is silenced.
 */
export class StartCue {
  #armedFor: number | undefined;
  #cancel: () => void = () => undefined;
  #schedule: (msUntilTone: number) => () => void;

  constructor(schedule: (msUntilTone: number) => () => void = scheduleStartTone) {
    this.#schedule = schedule;
  }

  /**
   * Tell the cue where the race is. `toneAt` and `now` are on the Director's clock, in
   * microseconds; they are only read while counting.
   */
  update(phase: CuePhase, toneAt?: number, now?: number): void {
    if (phase === 'counting' && toneAt !== undefined && now !== undefined) {
      if (this.#armedFor === toneAt) return;
      this.#cancel();
      this.#armedFor = toneAt;
      this.#cancel = this.#schedule((toneAt - now) / 1000);
      return;
    }
    if (phase === 'off') this.#cancel();
    this.#armedFor = undefined;
    this.#cancel = () => undefined;
  }

  /** Silence anything still to play (the page is going away). */
  dispose(): void {
    this.update('off');
  }
}

/** When the last hole shot tone was set to play, on the audio clock. */
let lastHoleShotAt = -Infinity;

/**
 * Play the hole shot tone `count` times: once for each seat that just crossed the gate for
 * the first time. A browser with no sound plays nothing.
 */
export function playHoleShotTone(count = 1): void {
  const ctx = audio();
  if (!ctx) return;
  unlockAudio();
  for (let n = 0; n < count; n++) {
    const at = Math.max(ctx.currentTime, lastHoleShotAt + HOLE_SHOT_SPACING_S);
    lastHoleShotAt = at;
    beep(ctx, at - ctx.currentTime, HOLE_SHOT_HZ, HOLE_SHOT_LENGTH_S);
  }
}

/**
 * Sounds a tone each time a seat crosses the gate for the first time in a race (its hole
 * shot). Give it the race on screen and the seats that have a hole shot each time they
 * change. A hole shot that was already there when it first saw the race makes no sound, so
 * opening the page in the middle of a race is quiet.
 */
export class HoleShotCue {
  #race: string | undefined;
  #crossed = new Set<string>();
  #play: (count: number) => void;

  constructor(play: (count: number) => void = playHoleShotTone) {
    this.#play = play;
  }

  /**
   * `race` is the id of the race being counted down or flown, or `undefined` when none is.
   * `crossed` names each seat that has a hole shot.
   */
  update(race: string | undefined, crossed: readonly string[]): void {
    const fresh = crossed.filter((seat) => !this.#crossed.has(seat)).length;
    const known = race !== undefined && race === this.#race;
    this.#race = race;
    this.#crossed = new Set(crossed);
    if (known && fresh > 0) this.#play(fresh);
  }
}
