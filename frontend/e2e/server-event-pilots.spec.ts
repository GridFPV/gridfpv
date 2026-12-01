/**
 * Bringing pilots from a remote server straight onto an event's pilot list, through real
 * browsers (docs/primitives.md §4.1, §13.7).
 *
 * The Director is the real `gridfpv` binary with its real console, and the server is the
 * real `gridfpv-server` binary with its real page.
 *
 * The story: a member joined the club on the server before race day. At the race the
 * director makes the event, sends it to the club, and on the event's Details page presses
 * **From the server**. The member is picked by name. A pilot is made for her in Grid's
 * pilot list, tied to her account, and put on this event's list, in one step. On the
 * server's page she then has a page of her own for the event.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Browser, Page } from '@playwright/test';

import { startProvider, type FakeProvider, type Person } from '../test-harness/provider.js';
import { startServer, type RemoteServer } from '../test-harness/server.js';
import { linkOnPage, unlink } from './link.js';
import { gotoEvents, openPage } from './nav.js';
import { expect, test } from './observability.js';
import { openServerPage, openServerPart } from './serverPages.js';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'rd-console', 'dist');

const STAMP = Date.now();
const EVENT = `Club Night ${STAMP}`;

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

test('the director brings a club member from the server onto the event, and she is in it', async ({
  page,
  browser,
  director
}) => {
  test.setTimeout(150_000);
  const read = async <T>(path: string): Promise<T> =>
    (await (await fetch(`${director.baseUrl}${path}`)).json()) as T;
  const before = (await read<{ id: string }[]>('/pilots')).map((pilot) => pilot.id);

  // ── The server: an owner, and Pia, who joined the club before race day. ───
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

  // ── The director: a new event. With no server, nothing is offered from one. ──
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
  await expect(page.getByRole('button', { name: 'Edit pilots' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'From the server' })).toHaveCount(0);
  await expect(page.getByTestId('no-event-pilots')).toHaveText('Nobody yet.');

  // ── The event is sent to the club. ────────────────────────────────────────
  await openPage(page, 'Server');
  await linkOnPage(page, server.baseUrl, server.token, EVENT);
  await expect(page.getByTestId('link-event').filter({ hasText: EVENT })).toContainText(
    'On the server',
    { timeout: 20_000 }
  );

  // ── On the event's Details page: From the server. Pia is picked by name. ──
  await openPage(page, 'Details', EVENT);
  await page.getByRole('button', { name: 'From the server' }).click();
  const offered = page.getByTestId('pilots-from-server');
  await offered.getByLabel('Pia', { exact: true }).check();
  await page.getByRole('button', { name: 'Add 1 pilot' }).click();
  await expect(offered).toHaveCount(0, { timeout: 15_000 });

  // She is on the event's list, by name, with no class.
  const here = page.getByRole('list', { name: 'Pilots at this event' }).getByRole('listitem');
  await expect(here).toHaveCount(1, { timeout: 15_000 });
  await expect(here.first()).toHaveText('Pia');
  await expect(page.getByLabel('In this event')).toContainText('Pilots 1');

  // She is in Grid's pilot list too, tied to her account. Nobody else was added.
  const pilots =
    await read<{ id: string; callsign: string; server_account?: { name: string } }[]>('/pilots');
  const added = pilots.filter((pilot) => !before.includes(pilot.id));
  made.pilots.push(...added.map((pilot) => pilot.id));
  expect(added.map((pilot) => [pilot.callsign, pilot.server_account?.name])).toEqual([
    ['Pia', 'Pia']
  ]);
  const state = await read<{ pilots?: string[]; rosters: unknown[] }>(`/events/${event}/state`);
  expect(state.pilots).toEqual([added[0].id]);
  expect(state.rosters).toEqual([]);
  expect(await page.locator('body').innerText()).not.toContain(added[0].id);

  // It is the Director's: a reload keeps it.
  await page.reload();
  await expect(here.first()).toHaveText('Pia', { timeout: 15_000 });
  await openPage(page, 'Pilots');
  await expect(
    page.getByRole('list', { name: 'Pilot directory' }).getByRole('listitem').filter({
      hasText: 'Pia'
    })
  ).toBeVisible();

  // ── On the server, the event is hers too: she has a page of her own. ──────
  await expect
    .poll(
      async () =>
        (
          (await (
            await fetch(`${server.baseUrl}/api/clubs/club/events/${event}/public/event/pilots`)
          ).json()) as { id: string }[]
        ).map((pilot) => pilot.id),
      { timeout: 20_000 }
    )
    .toEqual([added[0].id]);
  await pia.goto(`${server.baseUrl}/#/event/club/${event}`);
  await expect(pia.getByTestId('server-event')).toHaveText(EVENT);
  await expect(pia.getByRole('tab', { name: 'Me' })).toBeVisible({ timeout: 20_000 });
});
