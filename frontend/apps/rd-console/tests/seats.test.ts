/**
 * The seat sources (`lib/seats.ts`): what a heat can be timed by, which one a new heat starts
 * on, and the seats each one hands out.
 */
import { describe, expect, it } from 'vitest';
import {
  BENCH_ADAPTER,
  BENCH_SEAT_COUNT,
  canChoose,
  chosenSource,
  defaultSource,
  EVENT_TIMING_ADAPTER,
  EVENT_TIMING_NAME,
  isBench,
  presetSeats,
  seatLabel,
  seatSources,
  sourceOptionLabel,
  timerName
} from '../src/lib/seats.js';
import { timerView } from './competition.js';

const GATE = timerView('gate-x1y2', 'Gate', 4);
const OFF = timerView('far-gate-9zz0', 'Far Gate', 0, { connected: false, problem: 'No answer.' });
const WAKING = timerView('new-gate-1abc', 'New Gate', 0);
const DROPPED = timerView('loop-77aa', 'Loop', 2, { connected: false });

describe('seatSources', () => {
  it('is only the bench when there is no timer', () => {
    const sources = seatSources([]);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ id: BENCH_ADAPTER, name: 'Bench', bench: true });
    expect(sources[0].seats).toHaveLength(BENCH_SEAT_COUNT);
    expect(sources[0].seats[0]).toEqual({ adapter: 'bench', seat: 'seat-1', label: 'Seat 1' });
    expect(sources[0].seats[7]).toEqual({ adapter: 'bench', seat: 'seat-8', label: 'Seat 8' });
  });

  it('lists every timer, connected or not, then the bench', () => {
    const sources = seatSources([GATE, OFF, DROPPED]);
    expect(sources.map((source) => source.name)).toEqual(['Gate', 'Far Gate', 'Loop', 'Bench']);
    expect(sources.map((source) => source.bench)).toEqual([false, false, false, true]);
    expect(sources.map((source) => source.connected)).toEqual([true, false, false, true]);
  });

  it("labels a timer's seats Seat 1, Seat 2, … in the timer's order and keeps its handles", () => {
    const [gate] = seatSources([GATE]);
    expect(gate.seats).toEqual([
      { adapter: 'gate-x1y2', seat: '0', label: 'Seat 1' },
      { adapter: 'gate-x1y2', seat: '1', label: 'Seat 2' },
      { adapter: 'gate-x1y2', seat: '2', label: 'Seat 3' },
      { adapter: 'gate-x1y2', seat: '3', label: 'Seat 4' }
    ]);
  });

  it('lists a timer with no seats but says why it cannot be chosen', () => {
    const [off, waking] = seatSources([OFF, WAKING]);
    expect(canChoose(off)).toBe(false);
    expect(off.unavailable).toBe('not connected');
    expect(canChoose(waking)).toBe(false);
    expect(waking.unavailable).toBe('no seats reported yet');
  });

  it('lets a timer that dropped but has reported seats still be chosen', () => {
    const [dropped] = seatSources([DROPPED]);
    expect(canChoose(dropped)).toBe(true);
    expect(dropped.seats).toHaveLength(2);
  });
});

describe('defaultSource and chosenSource', () => {
  it('starts on the first connected timer with seats', () => {
    expect(defaultSource(seatSources([OFF, DROPPED, GATE])).name).toBe('Gate');
  });

  it('starts on the bench when no timer is connected with seats', () => {
    expect(defaultSource(seatSources([])).bench).toBe(true);
    expect(defaultSource(seatSources([OFF, WAKING, DROPPED])).bench).toBe(true);
  });

  it("uses the director's pick while it can be chosen", () => {
    const sources = seatSources([GATE, DROPPED]);
    expect(chosenSource(sources, BENCH_ADAPTER).bench).toBe(true);
    expect(chosenSource(sources, 'loop-77aa').name).toBe('Loop');
    expect(chosenSource(sources, undefined).name).toBe('Gate');
  });

  it('falls back to the default when the pick is gone or has no seats', () => {
    expect(chosenSource(seatSources([GATE]), 'removed-0000').name).toBe('Gate');
    expect(chosenSource(seatSources([OFF]), 'far-gate-9zz0').bench).toBe(true);
  });
});

describe('what a source hands out', () => {
  it('presetSeats gives the first seats of the chosen source', () => {
    const [gate, bench] = seatSources([GATE]);
    expect(presetSeats(gate, 2)).toEqual([
      { adapter: 'gate-x1y2', seat: '0' },
      { adapter: 'gate-x1y2', seat: '1' }
    ]);
    expect(presetSeats(bench, 1)).toEqual([{ adapter: 'bench', seat: 'seat-1' }]);
    // Never more than the source has.
    expect(presetSeats(gate, 9)).toHaveLength(4);
  });

  it('only the bench is a bench', () => {
    expect(isBench(BENCH_ADAPTER)).toBe(true);
    expect(isBench('gate-x1y2')).toBe(false);
  });

  it('names each source in the list by name, with its seats or why it is not on offer', () => {
    const labels = seatSources([GATE, OFF, WAKING, DROPPED]).map(sourceOptionLabel);
    expect(labels).toEqual([
      'Gate (4 seats)',
      'Far Gate (not connected)',
      'New Gate (no seats reported yet)',
      'Loop (2 seats, not connected)',
      'Bench (no timer: crossings are logged by hand)'
    ]);
    // By name only: no timer id in what a person reads.
    for (const id of ['gate-x1y2', 'far-gate-9zz0', 'new-gate-1abc', 'loop-77aa']) {
      expect(labels.join(' ')).not.toContain(id);
    }
  });
});

describe('the event’s timing as a seat source', () => {
  /** A timer whose seat handles are its own words, not numbers (an adapter that names seats). */
  const NAMED = timerView('club-pi-4c1d', 'Club Pi', 0, { seats: ['red', 'blue', 'green'] });
  /** Seat 2 of four is switched off, so the timer reports three. */
  const GAPPED = timerView('gap-gate-5d5d', 'Gap Gate', 0, { seats: ['0', '2', '3'] });

  it('is not offered when the event has no primary', () => {
    expect(seatSources([GATE]).map((source) => source.id)).toEqual(['gate-x1y2', 'bench']);
    expect(seatSources([GATE], undefined).map((source) => source.id)).toEqual([
      'gate-x1y2',
      'bench'
    ]);
  });

  it('is not offered when the primary is not a timer in the list any more', () => {
    expect(seatSources([GATE], 'removed-0000').map((source) => source.name)).toEqual([
      'Gate',
      'Bench'
    ]);
    expect(seatSources([], 'gate-x1y2').map((source) => source.name)).toEqual(['Bench']);
  });

  it('is offered first, before every timer and the bench, when the primary is a known timer', () => {
    const sources = seatSources([DROPPED, GATE], 'gate-x1y2');
    expect(sources.map((source) => source.name)).toEqual(['Event timing', 'Loop', 'Gate', 'Bench']);
    expect(sources[0]).toMatchObject({
      id: EVENT_TIMING_ADAPTER,
      name: EVENT_TIMING_NAME,
      bench: false,
      connected: true,
      primary: 'Gate'
    });
    expect(sources[0].id).toBe('event-timing');
    expect(sources[0].unavailable).toBeUndefined();
    expect(canChoose(sources[0])).toBe(true);
    // The primary is still offered as itself, with its own handles.
    expect(sources[2].seats[0]).toEqual({ adapter: 'gate-x1y2', seat: '0', label: 'Seat 1' });
    // Only the event's timing says whose seats it has.
    expect(sources.slice(1).every((source) => source.primary === undefined)).toBe(true);
  });

  it('has the primary’s seats by number, with the event-timing handle and never the timer’s', () => {
    const [event] = seatSources([GATE], 'gate-x1y2');
    expect(event.seats).toEqual([
      { adapter: 'event-timing', seat: '0', label: 'Seat 1' },
      { adapter: 'event-timing', seat: '1', label: 'Seat 2' },
      { adapter: 'event-timing', seat: '2', label: 'Seat 3' },
      { adapter: 'event-timing', seat: '3', label: 'Seat 4' }
    ]);
    expect(presetSeats(event, 2)).toEqual([
      { adapter: 'event-timing', seat: '0' },
      { adapter: 'event-timing', seat: '1' }
    ]);
  });

  it('numbers a seat the primary names in words by its place, counted from 0', () => {
    const [event, pi] = seatSources([NAMED], 'club-pi-4c1d');
    expect(event.seats).toEqual([
      { adapter: 'event-timing', seat: '0', label: 'Seat 1' },
      { adapter: 'event-timing', seat: '1', label: 'Seat 2' },
      { adapter: 'event-timing', seat: '2', label: 'Seat 3' }
    ]);
    // The timer itself keeps its own handles.
    expect(pi.seats.map((seat) => seat.seat)).toEqual(['red', 'blue', 'green']);
  });

  it('keeps a seat’s own number when a seat before it is switched off', () => {
    const [event] = seatSources([GAPPED], 'gap-gate-5d5d');
    expect(event.seats).toEqual([
      { adapter: 'event-timing', seat: '0', label: 'Seat 1' },
      { adapter: 'event-timing', seat: '2', label: 'Seat 3' },
      { adapter: 'event-timing', seat: '3', label: 'Seat 4' }
    ]);
  });

  it('cannot be chosen, and says why, when the primary is not connected or has no seats yet', () => {
    const [off] = seatSources([OFF, GATE], 'far-gate-9zz0');
    expect(off.id).toBe('event-timing');
    expect(off.connected).toBe(false);
    expect(off.unavailable).toBe('not connected');
    expect(canChoose(off)).toBe(false);
    const [waking] = seatSources([WAKING], 'new-gate-1abc');
    expect(waking.connected).toBe(true);
    expect(waking.unavailable).toBe('no seats reported yet');
    expect(canChoose(waking)).toBe(false);
  });

  it('can still be chosen when the primary dropped but has reported its seats', () => {
    const [dropped] = seatSources([DROPPED], 'loop-77aa');
    expect(dropped.connected).toBe(false);
    expect(canChoose(dropped)).toBe(true);
    expect(dropped.seats).toHaveLength(2);
  });

  it('is named in the list with the primary’s name and its seats, or why it is not on offer', () => {
    const label = (timers: Parameters<typeof seatSources>[0], primary: string) =>
      sourceOptionLabel(seatSources(timers, primary)[0]);
    expect(label([GATE], 'gate-x1y2')).toBe('Event timing (Gate, 4 seats)');
    expect(label([timerView('solo-1a1a', 'Solo', 1)], 'solo-1a1a')).toBe(
      'Event timing (Solo, 1 seat)'
    );
    expect(label([DROPPED], 'loop-77aa')).toBe('Event timing (Loop, 2 seats, not connected)');
    expect(label([OFF], 'far-gate-9zz0')).toBe('Event timing (not connected)');
    expect(label([WAKING], 'new-gate-1abc')).toBe('Event timing (no seats reported yet)');
    // By name only.
    const all = seatSources([GATE, OFF, WAKING, DROPPED], 'gate-x1y2').map(sourceOptionLabel);
    for (const raw of [
      'gate-x1y2',
      'far-gate-9zz0',
      'new-gate-1abc',
      'loop-77aa',
      'event-timing'
    ]) {
      expect(all.join(' ')).not.toContain(raw);
    }
  });

  it('is called "Event timing" wherever a timer is named, with or without timers', () => {
    expect(timerName([], 'event-timing')).toBe('Event timing');
    expect(timerName([GATE], EVENT_TIMING_ADAPTER)).toBe('Event timing');
    // Other names are untouched.
    expect(timerName([GATE], 'gate-x1y2')).toBe('Gate');
    expect(timerName([GATE], 'bench')).toBe('Bench');
    expect(timerName([GATE], 'removed-0000')).toBe('Unknown timer');
  });

  it('names an event-timing seat from its handle, a seat number counted from 0', () => {
    expect(seatLabel([], 'event-timing', '0')).toBe('Seat 1');
    expect(seatLabel([GATE], 'event-timing', '3')).toBe('Seat 4');
    // More seats than the primary has now: the number is still the handle's.
    expect(seatLabel([GATE], 'event-timing', '7')).toBe('Seat 8');
    // The lineup position does not win over the handle.
    expect(seatLabel([], 'event-timing', '2', 0)).toBe('Seat 3');
    // A handle that is not a number falls back to the place in the lineup, never the handle.
    expect(seatLabel([], 'event-timing', 'red', 1)).toBe('Seat 2');
    expect(seatLabel([], 'event-timing', 'red')).toBe('Seat');
  });

  it('is where a new heat starts when it is preferred and can be chosen', () => {
    const sources = seatSources([DROPPED, GATE], 'loop-77aa');
    // Preferred: chosen though its primary is not connected and Gate is.
    expect(defaultSource(sources, EVENT_TIMING_ADAPTER).id).toBe('event-timing');
    expect(chosenSource(sources, undefined, EVENT_TIMING_ADAPTER).id).toBe('event-timing');
    // A pick still wins over it.
    expect(chosenSource(sources, 'gate-x1y2', EVENT_TIMING_ADAPTER).name).toBe('Gate');
    expect(chosenSource(sources, 'bench', EVENT_TIMING_ADAPTER).bench).toBe(true);
    // A pick that is gone falls back to it.
    expect(chosenSource(sources, 'removed-0000', EVENT_TIMING_ADAPTER).id).toBe('event-timing');
  });

  it('is passed over as the default when it cannot be chosen', () => {
    const sources = seatSources([OFF, GATE], 'far-gate-9zz0');
    expect(defaultSource(sources, EVENT_TIMING_ADAPTER).name).toBe('Gate');
    expect(defaultSource(seatSources([OFF], 'far-gate-9zz0'), EVENT_TIMING_ADAPTER).bench).toBe(
      true
    );
  });

  it('a preferred timer wins over an earlier connected one, and the bench is never preferred', () => {
    const sources = seatSources([GATE, DROPPED]);
    expect(defaultSource(sources, 'loop-77aa').name).toBe('Loop');
    expect(defaultSource(sources, 'bench').name).toBe('Gate');
    expect(defaultSource(sources, 'removed-0000').name).toBe('Gate');
  });

  it('is not a bench: its crossings come from a timer', () => {
    expect(isBench(EVENT_TIMING_ADAPTER)).toBe(false);
  });
});
