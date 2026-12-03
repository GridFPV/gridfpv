/**
 * Deleting an event on the Director, and whether it goes from the server too, through real
 * browsers (docs/primitives.md §13.12).
 *
 * The Director is the real `gridfpv` binary with its real console, and the server is the
 * real `gridfpv-server` binary with its real page. Everything is done the way a director
 * does it: events are made on the Events page, sent from the Server page, and deleted in
 * the Delete dialog.
 *
 * The rule: deleting an event on the Director leaves the server's copy alone. The dialog
 * has a switch, off each time, to remove it from the server too. If the server cannot be
 * reached with the switch on, nothing is deleted.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Browser, Locator, Page } from '@playwright/test';

import { startServer, type RemoteServer } from '../test-harness/server.js';
import { addClubOnPage, openEvent, unlink, whereSent } from './link.js';
import { gotoEvents, gotoPage, openPage } from './nav.js';
import { expect, test } from './observability.js';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'rd-console', 'dist');

let server: RemoteServer;

test.beforeAll(async () => {
  server = await startServer('Recon FPV', dist);
});
test.afterAll(async () => {
  await server?.stop();
});
// The Director is shared by every spec in the worker: leave it pushing to nothing, with
// its own event open.
test.afterEach(async ({ director }) => {
  await unlink(director.baseUrl);
  await openEvent(director.baseUrl, director.event);
});

async function fresh(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** The names of the events the server lists, for a visitor. */
async function listed(page: Page): Promise<string[]> {
  await page.goto(`${server.baseUrl}/#/`);
  await page.reload();
  await expect(
    page.getByTestId('server-event-link').or(page.getByText('No events yet')).first()
  ).toBeVisible();
  return (await page.getByTestId('server-event-link').locator('.name').allInnerTexts()).sort();
}

/** The director makes an event on the Events page, and is taken into it. */
async function makeEvent(page: Page, name: string): Promise<void> {
  await gotoEvents(page);
  await page
    .getByRole('button', { name: /New event/ })
    .first()
    .click();
  await page.getByRole('textbox', { name: 'Event name' }).fill(name);
  await page.getByRole('button', { name: /Create & enter/ }).click();
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible({ timeout: 15_000 });
}

/** The director opens the Delete dialog for an event, from the Events page. */
async function openDelete(page: Page, name: string): Promise<Locator> {
  await openPage(page, 'Events');
  await page.getByRole('button', { name: `Delete ${name}` }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: /Delete event permanently/ })).toBeVisible();
  return dialog;
}

/** Type the name and press the red button. */
async function confirm(dialog: Locator, name: string): Promise<void> {
  await dialog.getByRole('textbox', { name: 'Confirm event name' }).fill(name);
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
}

const flip = (dialog: Locator) =>
  dialog.getByRole('switch', { name: 'Also remove from the server' });

/** The ids of the Director's events, by name. Read to check a page never shows one. */
async function idsByName(page: Page): Promise<Map<string, string>> {
  const events = (await (await page.request.get('/events')).json()) as {
    id: string;
    name: string;
  }[];
  return new Map(events.map((e) => [e.name, e.id]));
}

test('a deleted event stays on the server unless the director says to remove it there too', async ({
  page,
  browser
}) => {
  test.setTimeout(240_000);
  const stamp = Date.now();
  const kept = `Kept On Server ${stamp}`;
  const gone = `Gone Everywhere ${stamp}`;
  const stuck = `Server Was Away ${stamp}`;
  const local = `Never Sent ${stamp}`;

  for (const name of [local, kept, gone, stuck]) await makeEvent(page, name);
  const ids = await idsByName(page);

  // ── With no server at all, the dialog has no switch. ──────────────────────
  let dialog = await openDelete(page, local);
  await expect(dialog.getByLabel('Event name to copy')).toHaveText(local);
  await expect(flip(dialog)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  // ── Three of the four are sent to the club. ───────────────────────────────
  await gotoPage(page, 'Server');
  await addClubOnPage(page, server.baseUrl, server.token);
  for (const name of [kept, gone, stuck]) {
    const box = whereSent(page, name);
    await box.selectOption({ index: (await box.locator('option').count()) - 1 });
  }
  await expect(page.getByTestId('link-state')).toHaveText('Connected to Recon FPV', {
    timeout: 20_000
  });
  for (const name of [kept, gone, stuck]) {
    await expect(page.getByTestId('link-event').filter({ hasText: name })).toContainText(
      'On the server',
      { timeout: 30_000 }
    );
  }
  const visitor = await fresh(browser);
  expect(await listed(visitor)).toEqual([gone, kept, stuck].sort());

  // ── An event that goes to no club still has no switch, with a club saved. ─
  dialog = await openDelete(page, local);
  await expect(dialog.getByLabel('Event name to copy')).toHaveText(local);
  // The other events' dialogs do get one, so wait on something that settles first.
  await page.waitForTimeout(1_000);
  await expect(flip(dialog)).toHaveCount(0);
  await confirm(dialog, local);
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: `Delete ${local}` })).toHaveCount(0);

  // ── Switch left off: gone here, still on the server. ──────────────────────
  dialog = await openDelete(page, kept);
  await expect(flip(dialog)).toBeVisible();
  await expect(flip(dialog)).not.toBeChecked();
  // What off means is a tooltip, and it names the club, never an id.
  const tip = await dialog.getByTestId('delete-from-server').getAttribute('title');
  expect(tip).toContain('Recon FPV');
  await confirm(dialog, kept);
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(`Deleted “${kept}” and all of its data.`)).toBeVisible();
  await expect(page.getByRole('button', { name: `Delete ${kept}` })).toHaveCount(0);
  expect(await listed(visitor)).toEqual([gone, kept, stuck].sort());
  await visitor.goto(`${server.baseUrl}/#/event/club/${ids.get(kept)}`);
  await expect(visitor.getByTestId('server-event')).toHaveText(kept);

  // ── Switch on: gone here and from the server. ─────────────────────────────
  dialog = await openDelete(page, gone);
  // Off again, though it was a different event's dialog last time.
  await expect(flip(dialog)).not.toBeChecked();
  await flip(dialog).click({ force: true });
  await expect(flip(dialog)).toBeChecked();
  // Cancelled and opened again, it is off again.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  dialog = await openDelete(page, gone);
  await expect(flip(dialog)).not.toBeChecked();
  await flip(dialog).click({ force: true });
  await expect(flip(dialog)).toBeChecked();
  // The red button still waits for the name.
  await expect(dialog.getByRole('button', { name: 'Delete permanently' })).toBeDisabled();
  await confirm(dialog, gone);
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(`Deleted “${gone}” here and from Recon FPV.`)).toBeVisible();
  await expect(page.getByRole('button', { name: `Delete ${gone}` })).toHaveCount(0);
  expect(await listed(visitor)).toEqual([kept, stuck].sort());
  await visitor.goto(`${server.baseUrl}/#/event/club/${ids.get(gone)}`);
  await expect(visitor.getByTestId('server-event')).toHaveCount(0);
  // The server says it was removed, as when it is removed on the server's own page.
  const held = await fetch(`${server.baseUrl}/push/events/${ids.get(gone)}`, {
    headers: { authorization: `Bearer ${server.token}` }
  });
  expect(held.status).toBe(409);
  expect(((await held.json()) as { reason: string }).reason).toBe('Removed');

  // The Director's Server page lists only what is left, and the link is still up.
  await gotoPage(page, 'Server');
  await expect(page.getByTestId('link-event').filter({ hasText: stuck })).toContainText(
    'On the server',
    { timeout: 30_000 }
  );
  await expect(page.getByTestId('link-event').filter({ hasText: gone })).toHaveCount(0);
  await expect(page.getByTestId('link-event').filter({ hasText: kept })).toHaveCount(0);
  // Nothing puts the removed event back.
  await page.waitForTimeout(3_000);
  expect(await listed(visitor)).toEqual([kept, stuck].sort());
  // No page showed an event's id.
  for (const id of ids.values()) {
    expect(await page.locator('body').innerText()).not.toContain(id);
  }

  // ── The server is away: with the switch on, nothing is deleted. ───────────
  await server.stop();
  dialog = await openDelete(page, stuck);
  await flip(dialog).click({ force: true });
  await expect(flip(dialog)).toBeChecked();
  await confirm(dialog, stuck);
  await expect(dialog).toContainText(
    'The event could not be removed from the server, so nothing was deleted.',
    { timeout: 30_000 }
  );
  await expect(dialog).toBeVisible();
  expect([...(await idsByName(page)).keys()]).toContain(stuck);

  // The director turns the switch off, and it is deleted here alone.
  await flip(dialog).click({ force: true });
  await expect(flip(dialog)).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: `Delete ${stuck}` })).toHaveCount(0);
  expect([...(await idsByName(page)).keys()]).not.toContain(stuck);
});
