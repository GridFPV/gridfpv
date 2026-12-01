/**
 * Test support: build a `Session` whose outward seams are mocked, so screens render and call
 * the session without a real server.
 */
import { vi } from 'vitest';
import type { EventMeta, EventView, ObsStatus, VideoSettings, VideoStatus } from '@gridfpv/types';
import { EventLive, type LiveSession } from '../src/lib/eventLive.svelte.js';
import { Session, type SessionApi } from '../src/lib/session.svelte.js';
import { SAVED_FORMATS } from './competition.js';

/** The event the screen tests open by default — an ordinary created event. */
const PRACTICE: EventMeta = {
  id: 'practice-ab12',
  name: 'Practice',
  created_at: 0,
  persistent: true
};

/**
 * The seams a screen test can override — **one key per {@link SessionApi} entry**, suffixed
 * `Impl` (`listPilotsImpl` steers `listPilots`). Derived from the session's own API record rather
 * than restated, so a new endpoint is overridable here the moment it exists and the two lists
 * cannot drift. All optional; anything a test leaves out keeps the default below.
 */
export type SessionSeams = { [K in keyof SessionApi as `${K}Impl`]?: SessionApi[K] };

/**
 * The seams a test actually named, keyed the way {@link Session} wants them.
 *
 * The `Impl` suffix is what marks an option as a **seam** rather than one of the seed values
 * ({@link makeTestSession}'s `event`, `noEnter`), so the whole options object can be handed over
 * and only the seams are read. A key passed as `undefined` is dropped, so a test may forward an
 * optional override straight through without blanking the default below.
 */
function seamOverrides(opts: SessionSeams | undefined): Partial<SessionApi> {
  return Object.fromEntries(
    Object.entries(opts ?? {})
      .filter(([key, impl]) => key.endsWith('Impl') && impl !== undefined)
      .map(([key, impl]) => [key.slice(0, -'Impl'.length), impl])
  ) as Partial<SessionApi>;
}

export interface TestSession {
  session: Session;
}

export function makeTestSession(
  opts?: {
    event?: EventMeta;
    /** Skip opening an event — for the app-level hub/page tests that render with no event. */
    noEnter?: boolean;
  } & SessionSeams
): TestSession {
  const session = new Session({
    baseUrl: 'http://d.local',
    autoRestore: false,
    api: {
      // The pilot read defaults to an INERT SUCCESS (an empty list), not the real fetch-backed
      // one: `fetch` is stubbed to fail below, and a failed directory read renders a visible
      // error state — which would otherwise leak into every test that doesn't name this seam.
      // Every other seam keeps its real implementation, which the stubbed `fetch` makes inert,
      // and a test that needs one to answer names it.
      listPilots: async () => [],
      // The same goes for the timer read, which several screens poll.
      listTimers: async () => [],
      // And for the timers found on the network, which the Timers page reads with the list.
      listDiscoveredTimers: async () => [],
      // And for the timing profiles, which the Timers page and the live store read too.
      getTiming: async () => ({ profiles: [] }),
      ...seamOverrides(opts)
    }
  });
  // Seed a token (so gated writes don't trigger the lazy prompt) and open the event, unless
  // the test wants the app-level (no-event) context.
  session.setToken('tok');
  if (!opts?.noEnter) session.selectEvent(opts?.event ?? PRACTICE);

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false, json: async () => ({}) }) as unknown as Response)
  );

  return { session };
}

/**
 * A stand-in for the part of the session the live event store uses. Every read answers with
 * something inert (the given snapshot, empty directories, the saved formats of
 * `competition.ts`) and every write succeeds, unless `over` says otherwise.
 */
/** The video settings of a Director that records nothing. */
export const VIDEO_OFF: VideoSettings = {
  enabled: false,
  obs_address: '127.0.0.1:4455',
  has_password: false,
  tail_seconds: 3,
  trash_discarded: true,
  record_from: 'Obs',
  clean_scene: '',
  overlay_scene: '',
  render_when: 'Asked',
  browser_path: '',
  ffmpeg_path: '',
  save_in: 'Obs'
};

/** What is known about OBS: not connected, unless `over` says otherwise. */
export function obsStatus(over: Partial<ObsStatus> = {}): ObsStatus {
  return { connected: false, recording: false, scenes: [], source_record: false, ...over };
}

/** A video status: nothing recorded, nothing drawn, both programs found, unless `over` says. */
export function videoStatus(over: Partial<VideoStatus> = {}): VideoStatus {
  return {
    obs: obsStatus(),
    runs: [],
    renders: [],
    tools: {
      browser: '/usr/bin/chromium',
      ffmpeg: '/usr/bin/ffmpeg',
      can_fetch: true,
      fetching: false
    },
    ...over
  };
}

/** The video status of a Director that has done nothing yet. */
export const VIDEO_IDLE: VideoStatus = videoStatus();

export function fakeLiveSession(view: EventView, over: Partial<LiveSession> = {}): LiveSession {
  return {
    getEventState: vi.fn(async () => view),
    subscribeChanges: vi.fn(() => () => {}),
    sendCommand: vi.fn(async () => ({ cursor: view.cursor })),
    createBracket: vi.fn(async () => ({ cursor: view.cursor })),
    createMains: vi.fn(async () => ({ cursor: view.cursor })),
    createRoundRobin: vi.fn(async () => ({ cursor: view.cursor })),
    postPass: vi.fn(async () => ({ cursor: view.cursor })),
    getRaceSignal: vi.fn(async (_id: string, race: string) => ({ race, seats: [] })),
    listPilots: vi.fn(async () => []),
    listTimers: vi.fn(async () => []),
    listClasses: vi.fn(async () => []),
    listFormats: vi.fn(async () => SAVED_FORMATS),
    // Video is off unless a test switches it on.
    getVideoSettings: vi.fn(async () => VIDEO_OFF),
    getVideoStatus: vi.fn(async () => VIDEO_IDLE),
    ...over
  };
}

/**
 * A live event store over {@link fakeLiveSession}, with the snapshot and every directory
 * already read, so a screen renders its settled state on the first paint. The store is not
 * started: nothing polls and nothing listens.
 */
export async function openLive(
  view: EventView,
  over: Partial<LiveSession> = {},
  eventId = 'evt-77'
): Promise<{ session: LiveSession; live: EventLive }> {
  const session = fakeLiveSession(view, over);
  const live = new EventLive(session, eventId);
  await live.reload();
  await live.reloadPilots();
  await live.reloadTimers();
  await live.reloadClasses();
  await live.reloadFormats();
  await live.reloadVideo();
  return { session, live };
}

/** The overlay's look as a fresh Director gives it: top left, full size, no logos. */
export const OVERLAY_LOOK: import('@gridfpv/types').OverlayLook = {
  placement: { corner: 'TopLeft', x: 24, y: 24, scale: 100, opacity: 90 },
  logo_left: false,
  logo_right: false
};
