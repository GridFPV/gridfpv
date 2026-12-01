/**
 * The live event store (`lib/eventLive.svelte.ts`): it reads the snapshot, reads it again on
 * each new cursor without ever running two reads at once, keeps the Director's clock, and
 * sends writes through the session.
 */
import { describe, expect, it, vi } from 'vitest';
import type {
  EventTiming,
  EventView,
  Pilot,
  SavedFormat,
  TimerView,
  TimingView
} from '@gridfpv/types';
import { EventLive, toProtocolError, type LiveSession } from '../src/lib/eventLive.svelte.js';
import { eventView, heat, SAVED_FORMATS, timerView } from './competition.js';
import { VIDEO_IDLE, VIDEO_OFF } from './support.js';

/** A promise the test settles by hand. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function fakeSession(over: Partial<LiveSession> = {}): {
  session: LiveSession;
  cursor: (n: number) => void;
  stopped: () => boolean;
} {
  let onCursor: (n: number) => void = () => {};
  let stopped = false;
  const session: LiveSession = {
    getEventState: vi.fn(async () => eventView()),
    subscribeChanges: vi.fn((_id, heard) => {
      onCursor = heard;
      return () => (stopped = true);
    }),
    sendCommand: vi.fn(async () => ({ cursor: 2 })),
    createBracket: vi.fn(async () => ({ cursor: 2 })),
    createMains: vi.fn(async () => ({ cursor: 2 })),
    createRoundRobin: vi.fn(async () => ({ cursor: 2 })),
    postPass: vi.fn(async () => ({ cursor: 2 })),
    getRaceSignal: vi.fn(async (_id, race) => ({ race, seats: [] })),
    listPilots: vi.fn(async (): Promise<Pilot[]> => []),
    listTimers: vi.fn(async (): Promise<TimerView[]> => []),
    listClasses: vi.fn(async () => []),
    listFormats: vi.fn(async (): Promise<SavedFormat[]> => []),
    getVideoSettings: vi.fn(async () => VIDEO_OFF),
    getVideoStatus: vi.fn(async () => VIDEO_IDLE),
    ...over
  };
  return { session, cursor: (n) => onCursor(n), stopped: () => stopped };
}

describe('EventLive', () => {
  it('reads the snapshot and the pilots on start, and names things from both', async () => {
    const view = eventView({ phases: [heat('q-1', 'Qualifying', ['p1'])] });
    const { session } = fakeSession({
      getEventState: vi.fn(async () => view),
      listPilots: vi.fn(async () => [{ id: 'p1', callsign: 'Ace', vtx_types: [] }])
    });
    const live = new EventLive(session, 'evt');
    live.start();
    await settle();
    expect(session.getEventState).toHaveBeenCalledWith('evt');
    expect(live.view).toBe(view);
    expect(live.names.phase('q-1')).toBe('Qualifying');
    expect(live.names.pilot('p1')).toBe('Ace');
  });

  it('reads again on a new cursor, and not on the cursor it already shows', async () => {
    let cursor = 1;
    const getEventState = vi.fn(async () => eventView({ cursor }));
    const feed = fakeSession({ getEventState });
    const live = new EventLive(feed.session, 'evt');
    live.start();
    await settle();
    expect(getEventState).toHaveBeenCalledTimes(1);

    feed.cursor(1);
    await settle();
    expect(getEventState).toHaveBeenCalledTimes(1);

    cursor = 2;
    feed.cursor(2);
    await settle();
    expect(getEventState).toHaveBeenCalledTimes(2);
    expect(live.view?.cursor).toBe(2);
  });

  it('never runs two reads at once: cursors that arrive mid-read cost one more read', async () => {
    const first = deferred<EventView>();
    const getEventState = vi
      .fn<LiveSession['getEventState']>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(eventView({ cursor: 9 }));
    const feed = fakeSession({ getEventState });
    const live = new EventLive(feed.session, 'evt');
    live.start();
    // Three cursors land while the first read is still out.
    feed.cursor(5);
    feed.cursor(6);
    feed.cursor(7);
    await settle();
    expect(getEventState).toHaveBeenCalledTimes(1);

    first.resolve(eventView({ cursor: 4 }));
    await settle();
    expect(getEventState).toHaveBeenCalledTimes(2);
    expect(live.view?.cursor).toBe(9);
  });

  it('never steps back to an older snapshot', async () => {
    const getEventState = vi
      .fn<LiveSession['getEventState']>()
      .mockResolvedValueOnce(eventView({ cursor: 8 }))
      .mockResolvedValueOnce(eventView({ cursor: 3 }));
    const live = new EventLive(fakeSession({ getEventState }).session, 'evt');
    await live.reload();
    await live.reload();
    expect(live.view?.cursor).toBe(8);
  });

  it("keeps the Director's clock: the offset comes from the middle of the quickest read", async () => {
    // Browser clock in ms; the Director is 10 s ahead.
    let browser = 1_000;
    const getEventState = vi.fn(async () => {
      browser += 20; // a 20 ms round trip
      return eventView({ now: (browser - 10 + 10_000) * 1000 });
    });
    const live = new EventLive(fakeSession({ getEventState }).session, 'evt', {
      now: () => browser
    });
    await live.reload();
    expect(live.clockOffsetMicros).toBe(10_000_000);
    expect(live.nowMicros()).toBe((browser + 10_000) * 1000);

    // A slow read is a worse measurement and does not move the offset.
    getEventState.mockImplementationOnce(async () => {
      browser += 900;
      return eventView({ cursor: 2, now: (browser + 10_000) * 1000 });
    });
    await live.reload();
    expect(live.clockOffsetMicros).toBe(10_000_000);
  });

  it('keeps the failure sentence when a read fails, and clears it on the next good one', async () => {
    const getEventState = vi
      .fn<LiveSession['getEventState']>()
      .mockRejectedValueOnce(new Error('The Director could not read the event (HTTP 500).'))
      .mockResolvedValue(eventView());
    const live = new EventLive(fakeSession({ getEventState }).session, 'evt');
    await live.reload();
    expect(live.loadError).toBe('The Director could not read the event (HTTP 500).');
    await live.reload();
    expect(live.loadError).toBeUndefined();
  });

  it('send goes through the session and then reads the snapshot', async () => {
    const feed = fakeSession({ getEventState: vi.fn(async () => eventView({ cursor: 2 })) });
    const live = new EventLive(feed.session, 'evt');
    expect(await live.send({ StartRace: { heat: 'q-1' } })).toBe(true);
    expect(feed.session.sendCommand).toHaveBeenCalledWith('evt', { StartRace: { heat: 'q-1' } });
    expect(live.view?.cursor).toBe(2);
  });

  it('send answers false when the token prompt was cancelled, and reads nothing', async () => {
    const feed = fakeSession({ sendCommand: vi.fn(async () => undefined) });
    const live = new EventLive(feed.session, 'evt');
    expect(await live.send({ StartRace: { heat: 'q-1' } })).toBe(false);
    expect(feed.session.getEventState).not.toHaveBeenCalled();
  });

  it('a refused command throws the sentence for the screen to show', async () => {
    const refusal = Object.assign(new Error('"q-1" is already complete'), {
      status: 409,
      code: 'Refused'
    });
    const feed = fakeSession({ sendCommand: vi.fn(async () => Promise.reject(refusal)) });
    const live = new EventLive(feed.session, 'evt');
    const thrown = await live.send({ StartRace: { heat: 'q-1' } }).catch((e: unknown) => e);
    expect(toProtocolError(thrown)).toEqual({
      code: 'Refused',
      message: '"q-1" is already complete'
    });
  });

  it('reads the class directory on start and names classes from it', async () => {
    const { session } = fakeSession({
      listClasses: vi.fn(async () => [{ id: 'cls-9k', name: 'Open' }])
    });
    const live = new EventLive(session, 'evt');
    live.start();
    await settle();
    live.stop();
    expect(live.classes.map((c) => c.name)).toEqual(['Open']);
    expect(live.names.klass('cls-9k')).toBe('Open');
    expect(live.names.klass('gone')).toBe('Unknown class');
  });

  it('reads the saved formats on start, for the format pickers', async () => {
    const { session } = fakeSession({ listFormats: vi.fn(async () => SAVED_FORMATS) });
    const live = new EventLive(session, 'evt');
    expect(live.formats).toEqual([]);
    live.start();
    await settle();
    expect(session.listFormats).toHaveBeenCalledTimes(1);
    expect(live.formats).toEqual(SAVED_FORMATS);
  });

  it('reloadFormats reads them again, and keeps the last list when a read fails', async () => {
    let answer: () => Promise<SavedFormat[]> = async () => SAVED_FORMATS.slice(0, 1);
    const { session } = fakeSession({ listFormats: vi.fn(() => answer()) });
    const live = new EventLive(session, 'evt');
    await live.reloadFormats();
    expect(live.formats).toEqual(SAVED_FORMATS.slice(0, 1));

    answer = async () => SAVED_FORMATS;
    await live.reloadFormats();
    expect(live.formats).toEqual(SAVED_FORMATS);

    answer = async () => Promise.reject(new Error('The Director is not answering.'));
    await expect(live.reloadFormats()).resolves.toBeUndefined();
    expect(live.formats).toEqual(SAVED_FORMATS);
    // A failed directory read is not the event failing to load.
    expect(live.loadError).toBeUndefined();
  });

  it('a formats read that lands after stop is dropped', async () => {
    const formats = deferred<SavedFormat[]>();
    const { session } = fakeSession({ listFormats: vi.fn(() => formats.promise) });
    const live = new EventLive(session, 'evt');
    live.start();
    live.stop();
    formats.resolve(SAVED_FORMATS);
    await settle();
    expect(live.formats).toEqual([]);
  });

  it("raceSignal reads the race's signal for this event", async () => {
    const feed = fakeSession();
    const live = new EventLive(feed.session, 'evt');
    expect(await live.raceSignal('q-1#1')).toEqual({ race: 'q-1#1', seats: [] });
    expect(feed.session.getRaceSignal).toHaveBeenCalledWith('evt', 'q-1#1');
  });

  it('stop closes the feed and drops a read that lands afterwards', async () => {
    const pending = deferred<EventView>();
    const feed = fakeSession({ getEventState: vi.fn(() => pending.promise) });
    const live = new EventLive(feed.session, 'evt');
    live.start();
    live.stop();
    expect(feed.stopped()).toBe(true);
    pending.resolve(eventView({ cursor: 5 }));
    await settle();
    expect(live.view).toBeUndefined();
  });
});

describe('toProtocolError', () => {
  it('keeps the words and falls back to Internal when there is no code', () => {
    expect(toProtocolError(new Error('network down'))).toEqual({
      code: 'Internal',
      message: 'network down'
    });
    expect(toProtocolError('odd')).toEqual({ code: 'Internal', message: 'odd' });
  });

  it('reads the timers on start and names seats and timers from them', async () => {
    const { session } = fakeSession({
      listTimers: vi.fn(async () => [timerView('gate-x1y2', 'Gate', 2)])
    });
    const live = new EventLive(session, 'evt');
    expect(live.timersLoaded).toBe(false);
    live.start();
    await settle();
    live.stop();
    expect(live.timersLoaded).toBe(true);
    expect(live.names.timer('gate-x1y2')).toBe('Gate');
    expect(live.names.seat('gate-x1y2', '1')).toBe('Seat 2');
    expect(live.seatSources.map((source) => source.name)).toEqual(['Gate', 'Bench']);
  });

  it('asks for the timers again every 2 seconds while running, and stops when stopped', async () => {
    vi.useFakeTimers();
    try {
      const listTimers = vi.fn(async (): Promise<TimerView[]> => []);
      const live = new EventLive(fakeSession({ listTimers }).session, 'evt');
      live.start();
      expect(listTimers).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(listTimers).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(4000);
      expect(listTimers).toHaveBeenCalledTimes(4);

      live.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listTimers).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('picks up a pilot changed on the Setup side while the event stays open', async () => {
    vi.useFakeTimers();
    try {
      const ace = { id: 'p1', callsign: 'Ace', vtx_types: [] };
      let directory: Pilot[] = [ace];
      const listPilots = vi.fn(async (): Promise<Pilot[]> => directory);
      const live = new EventLive(fakeSession({ listPilots }).session, 'evt');
      live.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(live.names.pilot('p1')).toBe('Ace');
      const first = live.pilots;

      // Nothing changed: the same list is kept, so no page draws again.
      await vi.advanceTimersByTimeAsync(5000);
      expect(listPilots).toHaveBeenCalledTimes(2);
      expect(live.pilots).toBe(first);

      // The callsign and the phonetic name are changed on the Pilots page.
      directory = [{ ...ace, callsign: 'Ace2', phonetic: 'ace two' }];
      await vi.advanceTimersByTimeAsync(5000);
      expect(live.names.pilot('p1')).toBe('Ace2');
      expect(live.pilots[0].phonetic).toBe('ace two');

      live.stop();
      const asked = listPilots.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(listPilots).toHaveBeenCalledTimes(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it('with pollTimers off it reads the timers once, for seat names, and never again', async () => {
    vi.useFakeTimers();
    try {
      const listTimers = vi.fn(async () => [timerView('gate-x1y2', 'Gate', 2)]);
      const live = new EventLive(fakeSession({ listTimers }).session, 'evt', {
        pollTimers: false
      });
      live.start();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listTimers).toHaveBeenCalledTimes(1);
      expect(live.names.seat('gate-x1y2', '1')).toBe('Seat 2');
      live.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the last timer list when a read fails, and the same list when nothing changed', async () => {
    const listTimers = vi
      .fn<LiveSession['listTimers']>()
      .mockResolvedValueOnce([timerView('gate-x1y2', 'Gate', 2)])
      .mockResolvedValueOnce([timerView('gate-x1y2', 'Gate', 2)])
      .mockRejectedValueOnce(new Error('unreachable'));
    const live = new EventLive(fakeSession({ listTimers }).session, 'evt');
    await live.reloadTimers();
    const first = live.timers;
    await live.reloadTimers();
    // An equal list is not passed on, so nothing that reads it runs again.
    expect(live.timers).toBe(first);
    await live.reloadTimers();
    expect(live.names.timer('gate-x1y2')).toBe('Gate');
  });

  describe('seat channels', () => {
    const GATE = timerView('gate', 'Gate', 2);
    const R1 = [{ adapter: 'gate', seat: '0', freq_mhz: 5658 }];

    it('are read on start and put into every seat name', async () => {
      const { session } = fakeSession({
        listTimers: vi.fn(async () => [GATE]),
        listChannels: vi.fn(async () => R1)
      });
      const live = new EventLive(session, 'evt-1');
      live.start();
      await settle();
      expect(live.channels).toEqual(R1);
      expect(live.names.seat('gate', '0')).toBe('Seat 1 · R1');
      expect(live.names.seat('gate', '1')).toBe('Seat 2');
      expect(live.names.channel('gate', '0')).toBe('R1 · 5658 MHz');
      live.stop();
    });

    it('are asked for again now and then, and a change shows in the names', async () => {
      vi.useFakeTimers();
      try {
        const listChannels = vi.fn(async () => R1);
        const { session } = fakeSession({ listTimers: vi.fn(async () => [GATE]), listChannels });
        const live = new EventLive(session, 'evt-1', { pollTimers: false });
        live.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(listChannels).toHaveBeenCalledTimes(1);
        listChannels.mockResolvedValue([{ adapter: 'gate', seat: '0', freq_mhz: 5695 }]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(listChannels).toHaveBeenCalledTimes(2);
        expect(live.names.seat('gate', '0')).toBe('Seat 1 · R2');
        // Stopped, it asks no more.
        live.stop();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(listChannels).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keep the last answer when a read fails', async () => {
      const listChannels = vi.fn(async () => R1);
      const { session } = fakeSession({ listTimers: vi.fn(async () => [GATE]), listChannels });
      const live = new EventLive(session, 'evt-1');
      await live.reloadTimers();
      await live.reloadChannels();
      listChannels.mockRejectedValueOnce(new Error('Failed to fetch'));
      await live.reloadChannels();
      expect(live.names.seat('gate', '0')).toBe('Seat 1 · R1');
    });

    it('keeps the same list when nothing changed, so screens are not redrawn for nothing', async () => {
      const { session } = fakeSession({ listChannels: vi.fn(async () => [...R1]) });
      const live = new EventLive(session, 'evt-1');
      await live.reloadChannels();
      const first = live.channels;
      await live.reloadChannels();
      expect(live.channels).toBe(first);
    });

    it('a session that cannot say names seats without a channel, and nothing is asked', async () => {
      const { session } = fakeSession({ listTimers: vi.fn(async () => [GATE]) });
      const live = new EventLive(session, 'evt-1');
      live.start();
      await settle();
      await live.reloadChannels();
      expect(live.channels).toEqual([]);
      expect(live.names.seat('gate', '0')).toBe('Seat 1');
      live.stop();
    });

    it('a read that lands after the store is stopped is dropped', async () => {
      const gate = deferred<typeof R1>();
      const { session } = fakeSession({ listChannels: vi.fn(() => gate.promise) });
      const live = new EventLive(session, 'evt-1');
      const reading = live.reloadChannels();
      live.stop();
      gate.resolve(R1);
      await reading;
      expect(live.channels).toEqual([]);
    });
  });
  describe('the event’s own timing', () => {
    const GATE = timerView('gate-x1y2', 'Gate', 2);
    const SPARE = timerView('spare-e5f6', 'Spare', 4);
    const timedOn = (primary?: string): EventTiming => ({
      ...(primary === undefined ? {} : { primary }),
      alternates: [],
      splits: [],
      traps: [],
      speed_unit: 'Kmh'
    });
    const open = async (view: EventView, over: Partial<LiveSession> = {}) => {
      const feed = fakeSession({
        getEventState: vi.fn(async () => view),
        listTimers: vi.fn(async () => [SPARE, GATE]),
        ...over
      });
      const live = new EventLive(feed.session, 'evt-1');
      await live.reload();
      await live.reloadTimers();
      return { ...feed, live };
    };

    it('is the snapshot’s, and "Event timing" is where a new heat starts and is offered first', async () => {
      const { live } = await open(eventView({ timing: timedOn('gate-x1y2') }));
      expect(live.eventTiming).toEqual(timedOn('gate-x1y2'));
      expect(live.defaultTimer).toBe('event-timing');
      expect(live.seatSources.map((source) => source.name)).toEqual([
        'Event timing',
        'Spare',
        'Gate',
        'Bench'
      ]);
      expect(live.seatSources[0].primary).toBe('Gate');
      expect(live.seatSources[0].seats.map((seat) => seat.adapter)).toEqual([
        'event-timing',
        'event-timing'
      ]);
    });

    it('with no timing, or one with no primary, there is no default and no such source', async () => {
      for (const view of [eventView(), eventView({ timing: timedOn() })]) {
        const { live } = await open(view);
        expect(live.defaultTimer).toBeUndefined();
        expect(live.seatSources.map((source) => source.name)).toEqual(['Spare', 'Gate', 'Bench']);
      }
      const { live } = await open(eventView());
      expect(live.eventTiming).toBeUndefined();
    });

    it('does not come from the saved profiles: the one marked for new events is not the event’s', async () => {
      const saved: TimingView = {
        active: 'timing-field-9z8y',
        event: timedOn('spare-e5f6'),
        profiles: [{ id: 'timing-field-9z8y', name: 'Field', ...timedOn('gate-x1y2') }]
      };
      // The snapshot says the event has no timing. What `GET /timing` says is kept as the
      // saved profiles, and gives the event nothing.
      const { live } = await open(eventView(), { getTiming: vi.fn(async () => saved) });
      expect(live.timing).toEqual(saved);
      expect(live.eventTiming).toBeUndefined();
      expect(live.defaultTimer).toBeUndefined();
      expect(live.seatSources.map((source) => source.name)).toEqual(['Spare', 'Gate', 'Bench']);
    });

    it('names a seat timed by the event’s timing with the channel it has on the primary', async () => {
      const { live } = await open(eventView({ timing: timedOn('gate-x1y2') }), {
        listChannels: vi.fn(async () => [
          { adapter: 'gate-x1y2', seat: '1', freq_mhz: 5695 },
          { adapter: 'spare-e5f6', seat: '1', freq_mhz: 5769 }
        ])
      });
      await live.reloadChannels();
      expect(live.names.seat('event-timing', '1')).toBe('Seat 2 · R2');
      expect(live.names.timer('event-timing')).toBe('Event timing');
    });

    it('setTiming goes through the session for this event, then reads the snapshot and the profiles', async () => {
      let timing: EventTiming | undefined;
      const getTiming = vi.fn(async (): Promise<TimingView> => ({ profiles: [] }));
      const setEventTiming = vi.fn(async (_event: string, next: EventTiming) => {
        timing = next;
        return { cursor: 2 };
      });
      const { live, session } = await open(eventView(), {
        getEventState: vi.fn(async () =>
          eventView({ cursor: timing ? 2 : 1, ...(timing ? { timing } : {}) })
        ),
        getTiming,
        setEventTiming
      });
      expect(live.defaultTimer).toBeUndefined();
      const reads = getTiming.mock.calls.length;

      expect(await live.setTiming(timedOn('gate-x1y2'))).toBe(true);
      expect(setEventTiming).toHaveBeenCalledTimes(1);
      expect(setEventTiming).toHaveBeenCalledWith('evt-1', timedOn('gate-x1y2'));
      expect(session.sendCommand).not.toHaveBeenCalled();
      // Read back before it resolves: the screen answers the click at once.
      expect(live.view?.cursor).toBe(2);
      expect(live.eventTiming).toEqual(timedOn('gate-x1y2'));
      expect(live.defaultTimer).toBe('event-timing');
      expect(live.seatSources[0].name).toBe('Event timing');
      await settle();
      expect(getTiming.mock.calls.length).toBe(reads + 1);
    });

    it('setTiming answers false when the token prompt was cancelled, and reads no snapshot', async () => {
      const { live, session } = await open(eventView(), {
        setEventTiming: vi.fn(async () => undefined)
      });
      vi.mocked(session.getEventState).mockClear();
      expect(await live.setTiming(timedOn('gate-x1y2'))).toBe(false);
      expect(session.getEventState).not.toHaveBeenCalled();
      expect(live.eventTiming).toBeUndefined();
    });

    it('a refused timing throws the Director’s sentence for the screen to show', async () => {
      const refusal = Object.assign(new Error('"gate-x1y2" is not a timer'), {
        status: 409,
        code: 'Refused'
      });
      const { live } = await open(eventView(), {
        setEventTiming: vi.fn(async () => Promise.reject(refusal))
      });
      const thrown = await live.setTiming(timedOn('gate-x1y2')).catch((e: unknown) => e);
      expect(toProtocolError(thrown)).toEqual({
        code: 'Refused',
        message: '"gate-x1y2" is not a timer'
      });
      expect(live.eventTiming).toBeUndefined();
    });

    it('a session that cannot set the timing answers false, and nothing is sent', async () => {
      const { live, session } = await open(eventView());
      expect(await live.setTiming(timedOn('gate-x1y2'))).toBe(false);
      expect(session.sendCommand).not.toHaveBeenCalled();
    });
  });
});
