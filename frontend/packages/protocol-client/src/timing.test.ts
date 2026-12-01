import { describe, expect, it } from 'vitest';
import type {
  EventTiming,
  TimingProfile,
  TimingProfileRequest,
  TimingProfiles,
  TimingView
} from '@gridfpv/types';
import type { FetchLike } from './client.js';

// Timing profiles: which timer does what (docs/primitives.md §12.1). The routes are the
// Director's (`crates/server/src/app.rs`, handlers in `crates/server/src/timing.rs`).

const BASE = 'http://director.local:8080';
/** A handle with characters a path cannot carry raw, so a missing encode shows. */
const ODD_ID = 'club night/field 1';
const ODD_ID_ENCODED = 'club%20night%2Ffield%201';

const REQUEST: TimingProfileRequest = {
  name: 'Field',
  primary: 'gate-1a2b',
  alternates: ['backup-3c4d'],
  splits: [{ name: 'Far end', timers: ['far-5e6f'] }],
  traps: [{ name: 'Straight', from: 0, to: 1, distance_mm: 25_000 }],
  speed_unit: 'Mph'
};
const PROFILE: TimingProfile = { id: 'timing-9z8y', ...REQUEST };
const ALL: TimingProfiles = { active: PROFILE.id, profiles: [PROFILE] };

function recording(
  body: unknown,
  empty = false
): { fetch: FetchLike; seen: { url: string; init?: RequestInit }[] } {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetch: FetchLike = async (input, init) => {
    seen.push({ url: String(input), init });
    return {
      ok: true,
      status: 200,
      json: async (): Promise<unknown> => {
        if (empty) throw new SyntaxError('Unexpected end of JSON input');
        return body;
      }
    } as unknown as Response;
  };
  return { fetch, seen };
}

const headersOf = (init?: RequestInit): Record<string, string> =>
  init?.headers as Record<string, string>;
const sentBody = (init?: RequestInit): unknown => JSON.parse(init?.body as string);

const refusing =
  (status: number, code: string, message: string): FetchLike =>
  async () =>
    ({
      ok: false,
      status,
      json: async (): Promise<unknown> => ({ code, message })
    }) as unknown as Response;

const bare: FetchLike = async () =>
  ({
    ok: false,
    status: 500,
    json: async (): Promise<unknown> => {
      throw new SyntaxError('Unexpected end of JSON input');
    }
  }) as unknown as Response;

async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to reject');
}

describe('timing profiles', () => {
  it('getTiming GETs /timing and needs no token', async () => {
    const { fetch, seen } = recording(ALL);
    const { getTiming } = await import('./client.js');
    expect(await getTiming(BASE, { fetch })).toEqual(ALL);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`${BASE}/timing`);
    expect(seen[0].init?.method ?? 'GET').toBe('GET');
    expect(headersOf(seen[0].init)?.Authorization).toBeUndefined();
  });

  it('createTimingProfile POSTs the profile to /timing/profiles with the token', async () => {
    const { fetch, seen } = recording(PROFILE);
    const { createTimingProfile } = await import('./client.js');
    expect(await createTimingProfile(BASE, REQUEST, 'rd-tok', { fetch })).toEqual(PROFILE);
    expect(seen[0].url).toBe(`${BASE}/timing/profiles`);
    expect(seen[0].init?.method).toBe('POST');
    expect(headersOf(seen[0].init).Authorization).toBe('Bearer rd-tok');
    expect(headersOf(seen[0].init)['Content-Type']).toBe('application/json');
    expect(sentBody(seen[0].init)).toEqual(REQUEST);
  });

  it('createTimingProfile omits Authorization when no token is given', async () => {
    const { fetch, seen } = recording(PROFILE);
    const { createTimingProfile } = await import('./client.js');
    await createTimingProfile(BASE, REQUEST, undefined, { fetch });
    expect(headersOf(seen[0].init).Authorization).toBeUndefined();
  });

  it("createTimingProfile rejects with the Director's sentence, status and code", async () => {
    const SAID = 'A timer can have one part only.';
    const { createTimingProfile, isRequestFailure } = await import('./client.js');
    const err = await thrownBy(() =>
      createTimingProfile(BASE, REQUEST, 'rd-tok', { fetch: refusing(400, 'BadRequest', SAID) })
    );
    expect(isRequestFailure(err)).toBe(true);
    if (!isRequestFailure(err)) return;
    expect(err.message).toBe(SAID);
    expect(err.status).toBe(400);
    expect(err.code).toBe('BadRequest');
  });

  it('updateTimingProfile PUTs to /timing/profiles/{id} with the id encoded', async () => {
    const { fetch, seen } = recording({ ...PROFILE, id: ODD_ID });
    const { updateTimingProfile } = await import('./client.js');
    const saved = await updateTimingProfile(BASE, ODD_ID, REQUEST, 'rd-tok', { fetch });
    expect(saved.id).toBe(ODD_ID);
    expect(seen[0].url).toBe(`${BASE}/timing/profiles/${ODD_ID_ENCODED}`);
    expect(seen[0].init?.method).toBe('PUT');
    expect(headersOf(seen[0].init).Authorization).toBe('Bearer rd-tok');
    expect(sentBody(seen[0].init)).toEqual(REQUEST);
  });

  it('deleteTimingProfile DELETEs and is content with an answer that has no body', async () => {
    const { fetch, seen } = recording(undefined, true);
    const { deleteTimingProfile } = await import('./client.js');
    await expect(deleteTimingProfile(BASE, ODD_ID, 'rd-tok', { fetch })).resolves.toBeUndefined();
    expect(seen[0].url).toBe(`${BASE}/timing/profiles/${ODD_ID_ENCODED}`);
    expect(seen[0].init?.method).toBe('DELETE');
    expect(headersOf(seen[0].init).Authorization).toBe('Bearer rd-tok');
    expect(seen[0].init?.body).toBeUndefined();
  });

  it('useTimingProfile PUTs the chosen profile to /timing/active', async () => {
    const { fetch, seen } = recording(ALL);
    const { useTimingProfile } = await import('./client.js');
    expect(await useTimingProfile(BASE, PROFILE.id, 'rd-tok', { fetch })).toEqual(ALL);
    expect(seen[0].url).toBe(`${BASE}/timing/active`);
    expect(seen[0].init?.method).toBe('PUT');
    expect(sentBody(seen[0].init)).toEqual({ profile: PROFILE.id });
  });

  it('useTimingProfile with no profile sends an empty choice, which is "none"', async () => {
    const { fetch, seen } = recording({ profiles: [PROFILE] });
    const { useTimingProfile } = await import('./client.js');
    const now = await useTimingProfile(BASE, undefined, 'rd-tok', { fetch });
    expect(now.active).toBeUndefined();
    expect(sentBody(seen[0].init)).toEqual({});
  });

  it('a failure with no body still says which call failed', async () => {
    const c = await import('./client.js');
    await expect(c.getTiming(BASE, { fetch: bare })).rejects.toThrow(
      'The Director could not read the timing profiles (HTTP 500).'
    );
    await expect(c.createTimingProfile(BASE, REQUEST, 't', { fetch: bare })).rejects.toThrow(
      'The Director could not save the timing profile (HTTP 500).'
    );
    await expect(
      c.updateTimingProfile(BASE, ODD_ID, REQUEST, 't', { fetch: bare })
    ).rejects.toThrow('The Director could not change the timing profile (HTTP 500).');
    await expect(c.deleteTimingProfile(BASE, ODD_ID, 't', { fetch: bare })).rejects.toThrow(
      'The Director could not delete the timing profile (HTTP 500).'
    );
    await expect(c.useTimingProfile(BASE, ODD_ID, 't', { fetch: bare })).rejects.toThrow(
      'The Director could not choose the timing profile (HTTP 500).'
    );
  });
});

// An event's own timing (`PUT /events/{id}/timing`, handler in `crates/server/src/timing.rs`).
describe("an event's own timing", () => {
  const TIMING: EventTiming = {
    primary: 'gate-1a2b',
    alternates: ['backup-3c4d'],
    splits: [{ name: 'Far end', timers: ['far-5e6f'] }],
    traps: [{ name: 'Straight', from: 0, to: 1, distance_mm: 25_000 }],
    speed_unit: 'Mph'
  };

  it('getTiming gives the open event’s timing beside the saved profiles', async () => {
    const view: TimingView = { ...ALL, event: TIMING };
    const { fetch } = recording(view);
    const { getTiming } = await import('./client.js');
    const read = await getTiming(BASE, { fetch });
    expect(read.event).toEqual(TIMING);
    expect(read.profiles).toEqual([PROFILE]);
    expect(read.active).toBe(PROFILE.id);
  });

  it('setEventTiming PUTs the timing to /events/{id}/timing with the token', async () => {
    const { fetch, seen } = recording({ cursor: 42 });
    const { setEventTiming } = await import('./client.js');
    expect(await setEventTiming(BASE, 'club-night-7q1x', TIMING, 'rd-tok', { fetch })).toEqual({
      cursor: 42
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`${BASE}/events/club-night-7q1x/timing`);
    expect(seen[0].init?.method).toBe('PUT');
    expect(headersOf(seen[0].init).Authorization).toBe('Bearer rd-tok');
    expect(headersOf(seen[0].init)['Content-Type']).toBe('application/json');
    // The timing itself is the body: not wrapped, nothing added, nothing left out.
    expect(sentBody(seen[0].init)).toStrictEqual(TIMING);
  });

  it('setEventTiming encodes the event id in the path', async () => {
    const { fetch, seen } = recording({ cursor: 1 });
    const { setEventTiming } = await import('./client.js');
    await setEventTiming(BASE, ODD_ID, TIMING, 'rd-tok', { fetch });
    expect(seen[0].url).toBe(`${BASE}/events/${ODD_ID_ENCODED}/timing`);
  });

  it('setEventTiming does not double the slash of a base URL that ends in one', async () => {
    const { fetch, seen } = recording({ cursor: 1 });
    const { setEventTiming } = await import('./client.js');
    await setEventTiming(`${BASE}/`, 'evt', TIMING, 'rd-tok', { fetch });
    expect(seen[0].url).toBe(`${BASE}/events/evt/timing`);
  });

  it('setEventTiming omits Authorization when no token is given', async () => {
    const { fetch, seen } = recording({ cursor: 1 });
    const { setEventTiming } = await import('./client.js');
    await setEventTiming(BASE, 'evt', TIMING, undefined, { fetch });
    expect(headersOf(seen[0].init).Authorization).toBeUndefined();
    expect(sentBody(seen[0].init)).toStrictEqual(TIMING);
  });

  it('setEventTiming sends a timing with no primary as it is: that is "no timer"', async () => {
    const none: EventTiming = { alternates: [], splits: [], traps: [], speed_unit: 'Kmh' };
    const { fetch, seen } = recording({ cursor: 1 });
    const { setEventTiming } = await import('./client.js');
    await setEventTiming(BASE, 'evt', none, 'rd-tok', { fetch });
    expect(sentBody(seen[0].init)).toStrictEqual(none);
  });

  it("setEventTiming rejects with the Director's sentence, status and code", async () => {
    const SAID = 'Gate is in a race. Stop it first.';
    const { setEventTiming, isRequestFailure } = await import('./client.js');
    const err = await thrownBy(() =>
      setEventTiming(BASE, 'evt', TIMING, 'rd-tok', { fetch: refusing(409, 'Refused', SAID) })
    );
    expect(isRequestFailure(err)).toBe(true);
    if (!isRequestFailure(err)) return;
    expect(err.message).toBe(SAID);
    expect(err.status).toBe(409);
    expect(err.code).toBe('Refused');
  });

  it('setEventTiming says which call failed when the failure has no body', async () => {
    const { setEventTiming } = await import('./client.js');
    await expect(setEventTiming(BASE, 'evt', TIMING, 't', { fetch: bare })).rejects.toThrow(
      "The Director could not set the event's timing (HTTP 500)."
    );
  });

  it('setEventTiming is exported from the package', async () => {
    const index = await import('./index.js');
    const client = await import('./client.js');
    expect(index.setEventTiming).toBe(client.setEventTiming);
  });
});
