/** The Run view's pure helpers (`lib/run.ts`) and the start tone cue (`lib/startTone.ts`). */
import { describe, expect, it, vi } from 'vitest';
import { buildNames } from '../src/lib/names.js';
import {
  finishOrder,
  lineupSeatRows,
  raceSeatRows,
  raceStateLabel,
  readClock
} from '../src/lib/run.js';
import {
  HoleShotCue,
  StartCue,
  pipOffsets,
  playHoleShotTone,
  readStartSound,
  saveStartSound,
  scheduleStartTone
} from '../src/lib/startTone.js';
import { heat, race, raceSeat, timerView } from './competition.js';

const S = 1_000_000;
const names = buildNames(
  [heat('q', 'Qualifying', ['p1', 'p2'])],
  [
    { id: 'p1', callsign: 'Ace', vtx_types: [] },
    { id: 'p2', callsign: 'Bee', vtx_types: [] }
  ]
);
const lap = (crossing: number, micros: number, restart = false) => ({
  crossing,
  started_at: 0,
  ended_at: micros,
  micros,
  restart,
  timer_restarted: false,
  gap: false
});

describe('readClock', () => {
  it('shows zero when there is no race', () => {
    expect(readClock(undefined, 5 * S)).toEqual({ label: 'Race time', elapsedMs: 0 });
  });

  it('counts down to the tone while staging, and holds at zero after it', () => {
    const staging = race('q', 1, 'Staging', { tone_at: 10 * S });
    expect(readClock(staging, 7 * S)).toEqual({ label: 'Starts in', remainingMs: 3000 });
    expect(readClock(staging, 11 * S)).toEqual({ label: 'Starts in', remainingMs: 0 });
  });

  it('counts up from the start for a race with no time limit', () => {
    const running = race('q', 1, 'Running', { started_at: 10 * S, end: { FirstToLaps: 3 } });
    expect(readClock(running, 12.5 * S)).toEqual({ label: 'Race time', elapsedMs: 2500 });
  });

  it('shows the time left in a timed race, then the grace window', () => {
    const timed = race('q', 1, 'Running', {
      started_at: 0,
      end: { Timed: { micros: 120 * S, grace_micros: 10 * S } }
    });
    expect(readClock(timed, 100 * S)).toEqual({ label: 'Time left', remainingMs: 20_000 });
    expect(readClock(timed, 124 * S)).toEqual({ label: 'Grace', remainingMs: 6000 });
    expect(readClock(timed, 140 * S)).toEqual({ label: 'Grace', remainingMs: 0 });
  });

  it('stands still at the length of a stopped race', () => {
    const stopped = race('q', 1, 'Stopped', { started_at: 10 * S, stopped_at: 55 * S });
    expect(readClock(stopped, 999 * S)).toEqual({ label: 'Race time', elapsedMs: 45_000 });
  });
});

describe('seat rows', () => {
  it("leaves a gap out of a seat's laps, on a named seat and in a checked-in pilot's stint", () => {
    const quiet = { ...lap(3, 50 * S), gap: true };
    const running = race('q', 1, 'Running', {
      seats: [
        raceSeat(0, 'p1', {
          hole_shot: { crossing: 1, at: 0 },
          laps: [lap(2, 9 * S), quiet, lap(4, 8 * S)]
        })
      ]
    });
    const [row] = raceSeatRows(running, names);
    expect(row.laps.map((each) => each.micros)).toEqual([9 * S, 8 * S]);
    expect(row.lastLapMicros).toBe(8 * S);
  });

  it('a race row carries callsign, place, counted laps, last and best', () => {
    const running = race('q', 1, 'Running', {
      seats: [
        raceSeat(0, 'p1', {
          finish: 1,
          hole_shot: { crossing: 1, at: 0 },
          laps: [lap(2, 9 * S), lap(3, 0, true), lap(4, 8 * S)],
          best_lap_micros: 8 * S
        }),
        raceSeat(1)
      ]
    });
    const [first, open] = raceSeatRows(running, names);
    expect(first).toMatchObject({
      seatName: 'Seat 1',
      who: 'Ace',
      place: 1,
      lastLapMicros: 8 * S,
      bestLapMicros: 8 * S,
      onCourse: true
    });
    // The marked restart is not a lap.
    expect(first.laps.map((l) => l.micros)).toEqual([9 * S, 8 * S]);
    expect(open).toMatchObject({ seatName: 'Seat 2', who: 'Seat 2', onCourse: false });
    expect(open.place).toBeUndefined();
  });

  it('a lineup row names who is on the seat and has nothing flown', () => {
    const phase = heat('f', 'Final', ['p2', { Waiting: { phase: 'q', position: 1 } }]);
    expect(lineupSeatRows(phase, names)).toMatchObject([
      { seatName: 'Seat 1', who: 'Bee', pilot: 'p2', laps: [] },
      { seatName: 'Seat 2', who: 'Winner of Qualifying', laps: [] }
    ]);
  });

  it('a seat this console does not know is named by its place in the lineup', () => {
    const odd = race('q', 1, 'Running', {
      seats: [{ ...raceSeat(0, 'p1'), adapter: 'oft', seat: 'gate-b' }]
    });
    expect(raceSeatRows(odd, names)[0].seatName).toBe('Seat 1');
  });

  it("a row on a timer is named from the timer's seats and is not a bench seat", () => {
    const timed = buildNames([], [], [timerView('gate-x1y2', 'Gate', 4)]);
    const onGate = race('q', 1, 'Running', {
      seats: [{ ...raceSeat(0, 'p1'), adapter: 'gate-x1y2', seat: '2' }, raceSeat(1, 'p2')]
    });
    const [gate, bench] = raceSeatRows(onGate, timed);
    // Named by the timer's own seat order, not by the place in this lineup.
    expect(gate).toMatchObject({ seatName: 'Seat 3', bench: false });
    expect(bench).toMatchObject({ seatName: 'Seat 2', bench: true });
    const phase = heat('f', 'Final', ['p1']);
    phase.lineup[0] = { ...phase.lineup[0], adapter: 'gate-x1y2', seat: '1' };
    expect(lineupSeatRows(phase, timed)[0]).toMatchObject({ seatName: 'Seat 2', bench: false });
  });
});

describe('race words', () => {
  it('names each state, and says why a race was discarded', () => {
    expect(raceStateLabel(race('q', 1, 'Staging'))).toBe('Counting down');
    expect(raceStateLabel(race('q', 1, 'Running'))).toBe('Racing');
    expect(raceStateLabel(race('q', 1, 'Stopped'))).toBe('Stopped');
    expect(raceStateLabel(race('q', 1, 'Saved'))).toBe('Saved');
    expect(raceStateLabel(race('q', 1, 'Discarded'))).toBe('Discarded');
    expect(raceStateLabel(race('q', 1, 'Discarded', { discard_reason: 'FalseStart' }))).toBe(
      'Discarded: false start'
    );
    expect(
      raceStateLabel(race('q', 1, 'Discarded', { discard_reason: 'CrashOrObstruction' }))
    ).toBe('Discarded: crash or obstruction');
  });

  it('finishOrder lists placed seats, first place first', () => {
    const saved = race('q', 1, 'Saved', {
      seats: [raceSeat(0, 'p1', { finish: 2 }), raceSeat(1, 'p2', { finish: 1 }), raceSeat(2)]
    });
    expect(finishOrder(saved).map((seat) => seat.pilot)).toEqual(['p2', 'p1']);
  });
});

describe('StartCue', () => {
  function cue() {
    const cancel = vi.fn();
    const schedule = vi.fn((_ms: number) => cancel);
    return { cue: new StartCue(schedule), schedule, cancel };
  }

  it('schedules the tone once per countdown, however often the snapshot changes', () => {
    const { cue: c, schedule } = cue();
    c.update('counting', 10 * S, 7 * S);
    c.update('counting', 10 * S, 8 * S);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(3000);
  });

  it('lets the tone ring out when the race starts', () => {
    const { cue: c, cancel } = cue();
    c.update('counting', 10 * S, 7 * S);
    c.update('started');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('silences the countdown when the race is called off', () => {
    const { cue: c, cancel } = cue();
    c.update('counting', 10 * S, 7 * S);
    c.update('off');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('schedules again for the next race', () => {
    const { cue: c, schedule } = cue();
    c.update('counting', 10 * S, 7 * S);
    c.update('off');
    c.update('counting', 30 * S, 25 * S);
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenLastCalledWith(5000);
  });
});

describe('the start sound', () => {
  it('pips three times, on every second, or not at all', () => {
    expect(pipOffsets('pips', 5)).toEqual([3, 2, 1]);
    expect(pipOffsets('seconds', 5)).toEqual([5, 4, 3, 2, 1]);
    expect(pipOffsets('seconds', 2.4)).toEqual([2, 1]);
    expect(pipOffsets('seconds', 0.5)).toEqual([]);
    expect(pipOffsets('go', 5)).toEqual([]);
  });

  it('does not pip a very long countdown from its first second', () => {
    expect(pipOffsets('seconds', 600)).toHaveLength(60);
    expect(pipOffsets('seconds', 600)[0]).toBe(60);
  });

  it('is three pips until another is chosen, and remembers the choice', () => {
    const kept = new Map<string, string>();
    const storage = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value)
    };
    expect(readStartSound(storage)).toBe('pips');
    saveStartSound(storage, 'go');
    expect(readStartSound(storage)).toBe('go');
    kept.set([...kept.keys()][0], 'nonsense');
    expect(readStartSound(storage)).toBe('pips');
    expect(readStartSound(undefined)).toBe('pips');
  });
});

describe('HoleShotCue', () => {
  it('sounds once for each seat that crosses for the first time', () => {
    const play = vi.fn();
    const cue = new HoleShotCue(play);
    cue.update('q#1', []);
    cue.update('q#1', ['a']);
    expect(play).toHaveBeenLastCalledWith(1);
    cue.update('q#1', ['a']);
    cue.update('q#1', ['a', 'b', 'c']);
    expect(play).toHaveBeenLastCalledWith(2);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it('is quiet about hole shots a race already had when it first sees it', () => {
    const play = vi.fn();
    const cue = new HoleShotCue(play);
    cue.update('q#1', ['a', 'b']);
    expect(play).not.toHaveBeenCalled();
    cue.update('q#1', ['a', 'b', 'c']);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('starts over with each race, and when there is none', () => {
    const play = vi.fn();
    const cue = new HoleShotCue(play);
    cue.update('q#1', []);
    cue.update('q#2', ['a']);
    expect(play).not.toHaveBeenCalled();
    cue.update(undefined, []);
    cue.update('q#2', ['a', 'b']);
    expect(play).not.toHaveBeenCalled();
  });

  it('sounds again when a ruling took a hole shot away and the seat crosses again', () => {
    const play = vi.fn();
    const cue = new HoleShotCue(play);
    cue.update('q#1', []);
    cue.update('q#1', ['a']);
    cue.update('q#1', []);
    cue.update('q#1', ['a']);
    expect(play).toHaveBeenCalledTimes(2);
  });
});

/** A stand-in for Web Audio that keeps the pitch of every beep it was asked to play. */
function stubAudio() {
  const pitches: number[] = [];
  const param = () => ({
    value: 0,
    setValueAtTime: () => undefined,
    linearRampToValueAtTime: () => undefined
  });
  vi.stubGlobal(
    'AudioContext',
    class {
      currentTime = 0;
      state = 'running';
      destination = {};
      createOscillator() {
        const frequency = {
          set value(hz: number) {
            pitches.push(hz);
          }
        };
        const node = {
          frequency,
          connect: () => node,
          start: () => undefined,
          stop: () => undefined,
          disconnect: () => undefined
        };
        return node;
      }
      createGain() {
        const node = { gain: param(), connect: () => node };
        return node;
      }
    }
  );
  return pitches;
}

describe('the sounds themselves', () => {
  // The audio context is made once and kept, so one stand-in serves every test here.
  const pitches = stubAudio();
  const played = (play: () => void) => {
    pitches.length = 0;
    play();
    return [...pitches];
  };

  it('plays the pips of the chosen start sound, then the start tone', () => {
    expect(played(() => scheduleStartTone(5000))).toEqual([660, 660, 660, 990]);
    expect(played(() => scheduleStartTone(5000, 'pips'))).toEqual([660, 660, 660, 990]);
    expect(played(() => scheduleStartTone(5000, 'seconds'))).toEqual([
      660, 660, 660, 660, 660, 990
    ]);
    expect(played(() => scheduleStartTone(5000, 'go'))).toEqual([990]);
  });

  it('plays only what is left of a countdown it joins late', () => {
    expect(played(() => scheduleStartTone(1500, 'pips'))).toEqual([660, 990]);
    expect(played(() => scheduleStartTone(1500, 'seconds'))).toEqual([660, 990]);
    expect(played(() => scheduleStartTone(-2000, 'seconds'))).toEqual([]);
  });

  it('plays the hole shot tone once for each seat, at a pitch of its own', () => {
    expect(played(() => playHoleShotTone())).toEqual([1320]);
    expect(played(() => playHoleShotTone(3))).toEqual([1320, 1320, 1320]);
  });
});
