/**
 * A practice night with no class, flown through a remote server, through real browsers
 * (docs/primitives.md §4.1, §11.9, §13.13).
 *
 * This is the race night that went wrong, with the server added: the event is only open
 * practice, no class is set up, the heat names nobody, and pilots use their own phone data
 * on the server's page instead of a network the director runs.
 *
 * The Director is the real `gridfpv` binary with its real console, and the server is the
 * real `gridfpv-server` binary with its real page. The director does everything on the
 * console's pages: adds the pilot, makes the event, links the server, ties the pilot to
 * her account, makes the heat of open seats and starts it. The pilot signs in to the
 * server through a stand-in sign-in service, on a browser of her own.
 *
 * The story: until the director ticks her on the event's Details page she is not in the
 * event, and the server offers her no seat. Once ticked, with no class and no heat naming
 * her, she takes an open seat from the server's page with the race code, and its laps are
 * hers.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Browser, Page } from '@playwright/test';

import { startProvider, type FakeProvider, type Person } from '../test-harness/provider.js';
import { startServer, type RemoteServer } from '../test-harness/server.js';
import { linkOnPage, unlink } from './link.js';
import { gotoEvents, gotoPage, heatOnTimer, openPage, tickEventPilots } from './nav.js';
import { expect, test } from './observability.js';
import { openServerPage, openServerPart } from './serverPages.js';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'rd-console', 'dist');

const STAMP = Date.now();
const EVENT = `Whoop Night ${STAMP}`;
const HEAT = `Open Fly ${STAMP}`;
const DASH = `E2E-Dash-${STAMP}`;

let provider: FakeProvider;
let server: RemoteServer;
const made = { pilots: [] as string[], events: [] as string[] };

test.beforeAll(async () => {
  provider = await startProvider();
  server = await startServer('Recon FPV', dist, (baseUrl) => ({
    GRIDFPV_SERVER_PUBLIC_URL: baseUrl,
    ...provider.settings()
  }));
});
test.afterAll(async () => {
  await server?.stop();
  await provider?.stop();
});
// The Director is shared by every spec in the worker: leave it as it was found.
test.afterEach(async ({ director }) => {
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${director.baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  await unlink(director.baseUrl);
  await send('PUT', '/active-event', { id: director.event });
  for (const id of made.events.splice(0)) await send('DELETE', `/events/${id}`);
  for (const id of made.pilots.splice(0)) await send('DELETE', `/pilots/${id}`);
});

async function fresh(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

async function continueAs(page: Page, who: Person): Promise<void> {
  provider.person = who;
  await page.getByRole('link', { name: 'Continue with Test login' }).click();
}

test('with no class, a pilot ticked at the event takes an open seat from the server', async ({
  page,
  browser,
  director
}) => {
  test.setTimeout(180_000);
  const read = async <T>(path: string): Promise<T> =>
    (await (await fetch(`${director.baseUrl}${path}`)).json()) as T;

  // ── The director: one pilot, and a new event with nothing in it. ──────────
  await gotoPage(page, 'Pilots');
  await page.getByRole('button', { name: '+ Add pilot' }).click();
  await page.getByRole('form', { name: 'Add pilot' }).getByLabel('Callsign').fill(DASH);
  await page.getByRole('button', { name: 'Add pilot', exact: true }).click();
  await expect(
    page.getByRole('list', { name: 'Pilot directory' }).getByRole('listitem').filter({
      hasText: DASH
    })
  ).toBeVisible({ timeout: 15_000 });
  const dash = (await read<{ id: string; callsign: string }[]>('/pilots')).find(
    (pilot) => pilot.callsign === DASH
  )!.id;
  made.pilots.push(dash);

  await gotoEvents(page);
  await page
    .getByRole('button', { name: /New event/ })
    .first()
    .click();
  await page.getByRole('textbox', { name: 'Event name' }).fill(EVENT);
  await page.getByRole('button', { name: /Create & enter/ }).click();
  await expect(page.getByRole('heading', { name: EVENT, level: 1 })).toBeVisible({
    timeout: 15_000
  });
  const event = (await read<{ event: { id: string } }>('/active-event')).event.id;
  made.events.push(event);

  // ── The server: an owner, and Pia, a member. ──────────────────────────────
  const setup = /http:\/\/\S+\/#\/invite\/\S+/.exec(server.run(['owner', 'invite']))![0];
  const ryan = await fresh(browser);
  await ryan.goto(setup);
  await continueAs(ryan, { sub: 'sub-ryan', name: 'Ryan' });
  await ryan.getByTestId('server-who').click();
  await openServerPart(ryan, 'Club');
  await openServerPage(ryan, 'Invites');
  await ryan.getByLabel('Who it is for').fill('Pia');
  await ryan.getByRole('button', { name: 'Make the invite' }).click();
  const invite = (await ryan.getByTestId('invite-link').innerText()).trim();
  const pia = await fresh(browser);
  await pia.goto(invite);
  await continueAs(pia, { sub: 'sub-pia', name: 'Pia' });
  await expect(pia.getByTestId('server-who')).toHaveText('Pia');

  // ── The director links the server, and ties the pilot to Pia's account. ───
  await openPage(page, 'Server');
  await linkOnPage(page, server.baseUrl, server.token, EVENT);
  await expect(page.getByTestId('link-event').filter({ hasText: EVENT })).toContainText(
    'On the server',
    { timeout: 20_000 }
  );
  await openPage(page, 'Pilots');
  await page.getByRole('button', { name: `Account of ${DASH} on the server` }).click();
  const picker = page.getByRole('dialog');
  await picker.getByLabel('Account').selectOption({ label: 'Pia' });
  await picker.getByRole('button', { name: 'Save' }).click();
  await expect(picker).toHaveCount(0);

  // ── A practice heat of open seats, started. It names nobody. ──────────────
  await openPage(page, 'Phases');
  await page.getByRole('button', { name: 'Add a practice phase' }).click();
  const form = page.getByRole('form', { name: 'Add a heat' });
  await form.getByLabel('Heat name').fill(HEAT);
  await expect(form.getByLabel('Open seats')).toBeChecked();
  // Nobody is at the event yet, so there is nobody to pick.
  await expect(form.getByTestId('nobody-here')).toBeVisible();
  await page.getByRole('button', { name: 'Add heat', exact: true }).click();
  await expect(form).toBeHidden({ timeout: 15_000 });
  await page.getByRole('link', { name: 'Open Practice', exact: true }).click();
  await page
    .getByRole('list', { name: 'Heats of Practice' })
    .locator('li.phase')
    .filter({ hasText: HEAT })
    .getByRole('button', { name: `Run ${HEAT}` })
    .click();
  await expect(heatOnTimer(page)).toHaveText(HEAT);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible({
    timeout: 20_000
  });
  /** Who has each seat, as the Director has it: a pilot's id, or null. */
  const holders = async () =>
    (
      await read<{ races: { seats: { holder?: string }[] }[] }>(`/events/${event}/state`)
    ).races[0].seats.map((seat) => seat.holder ?? null);
  expect((await holders()).every((holder) => holder === null)).toBe(true);

  // ── Not ticked at the event: the server has no seat for Pia. ──────────────
  const pilotsOnServer = async () =>
    (
      (await (
        await fetch(`${server.baseUrl}/api/clubs/club/events/${event}/public/event/pilots`)
      ).json()) as { id: string }[]
    ).map((pilot) => pilot.id);
  await expect
    .poll(
      async () => {
        const list = (await (await fetch(`${server.baseUrl}/api/clubs/club/events`)).json()) as {
          name: string;
        }[];
        return list.map((entry) => entry.name);
      },
      { timeout: 20_000 }
    )
    .toContain(EVENT);
  expect(await pilotsOnServer()).toEqual([]);
  await pia.goto(`${server.baseUrl}/#/event/club/${event}`);
  await expect(pia.getByTestId('server-event')).toHaveText(EVENT);
  // She is signed in, but holds no pilot in this event: there is no page of her own.
  await expect(pia.getByRole('tab').first()).toBeVisible();
  await expect(pia.getByRole('tab', { name: 'Me' })).toHaveCount(0);
  await expect(pia.getByRole('button', { name: 'Take Seat 1' })).toHaveCount(0);

  // ── The director ticks her on the Details page. No class, no heat names her. ──
  await openPage(page, 'Details', EVENT);
  await tickEventPilots(page, [DASH]);
  const state = await read<{ pilots?: string[]; rosters: unknown[] }>(`/events/${event}/state`);
  expect(state.pilots).toEqual([dash]);
  expect(state.rosters).toEqual([]);
  await expect.poll(pilotsOnServer, { timeout: 20_000 }).toEqual([dash]);

  // ── The race code, on the Pilot codes page. ───────────────────────────────
  await openPage(page, 'Pilot codes');
  const card = page.getByTestId('race-code');
  await card.getByRole('button', { name: 'Show' }).click();
  const code = (await card.getByTestId('race-code-text').innerText()).replace(/\s/g, '');
  expect(code).toMatch(/^[A-Z2-9]{6}$/);

  // ── Now the server offers her a seat. She takes it with the code. ─────────
  await pia.reload();
  await pia.getByRole('tab', { name: 'Me' }).click();
  const fly = pia.getByRole('region', { name: 'Fly now' });
  await fly.getByRole('button', { name: 'Take Seat 1' }).click({ timeout: 20_000 });
  const ask = pia.getByRole('dialog');
  await ask.getByLabel('Race code').fill(code);
  await ask.getByRole('button', { name: 'Take the seat' }).click();
  await expect(ask).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(async () => (await holders())[0], { timeout: 15_000 }).toBe(dash);
  await expect(fly).toContainText('You have Seat 1', { timeout: 15_000 });

  // ── The director sees her on the seat, and its laps are hers. ─────────────
  await openPage(page, 'Run');
  const seat = page.getByRole('listitem', { name: /^Seat 1, / });
  await expect(seat).toBeVisible({ timeout: 15_000 });
  const crossing = seat.getByRole('button', { name: 'Crossing for Seat 1' });
  for (let pass = 0; pass < 3; pass += 1) await crossing.click();
  await expect
    .poll(
      async () => {
        const now = await read<{
          races: { seats: { stints: { pilot: string; laps: unknown[] }[] }[] }[];
        }>(`/events/${event}/state`);
        const stint = now.races[0].seats[0].stints.at(-1);
        return stint?.pilot === dash ? stint.laps.length : -1;
      },
      { timeout: 15_000 }
    )
    .toBeGreaterThanOrEqual(2);
  // No wire handle is on either page.
  expect(await page.locator('body').innerText()).not.toContain(dash);
  expect(await pia.locator('body').innerText()).not.toContain(dash);

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
});
