/**
 * Who owns a server, through real browsers (docs/primitives.md §13.2).
 *
 * The server is the real `gridfpv-server` binary with its real page, and people sign in
 * through a stand-in sign-in service. No Director is needed.
 *
 * One story: the first owner invites a pilot. On the Owners page they make the pilot an
 * owner, and the pilot's open page becomes an owner's with no new sign-in. The new owner
 * removes the first one, who loses the admin area at once and keeps their account. An
 * owner cannot remove themselves. The command line does the same when nobody can.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Browser, Page } from '@playwright/test';
import { openServerPage, openServerPart } from './serverPages.js';

import { startProvider, type FakeProvider } from '../test-harness/provider.js';
import { startServer, type RemoteServer } from '../test-harness/server.js';
import { expect, test } from './observability.js';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'rd-console', 'dist');

let provider: FakeProvider;
let server: RemoteServer;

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

async function fresh(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** The names in a list on the Owners page. */
async function names(page: Page, row: 'owner' | 'account'): Promise<string[]> {
  return page.getByTestId(row).locator('.who').allInnerTexts();
}

const admin = (page: Page) =>
  page.getByRole('navigation', { name: 'Area' }).getByRole('link', { name: 'Admin' });

test('owners make and remove owners on the page, and never themselves', async ({ browser }) => {
  test.setTimeout(180_000);

  // ── The first owner signs in and invites Mateo as a pilot. ────────────────
  const ryan = await fresh(browser);
  await ryan.goto(/http:\/\/\S+\/#\/invite\/\S+/.exec(server.run(['owner', 'invite']))![0]);
  provider.person = { sub: 'sub-ryan', name: 'Ryan' };
  await ryan.getByRole('link', { name: 'Continue with Test login' }).click();
  await expect(ryan.getByTestId('server-who')).toHaveText('Ryan');
  await openServerPart(ryan, 'Club');
  await openServerPage(ryan, 'Invites');
  await ryan.getByLabel('Who it is for').fill('Mateo');
  await ryan.getByRole('button', { name: 'Make the invite' }).click();
  const invite = (await ryan.getByTestId('invite-link').innerText()).trim();

  const mateo = await fresh(browser);
  await mateo.goto(invite);
  provider.person = { sub: 'sub-mateo', name: 'Mateo' };
  await mateo.getByRole('link', { name: 'Continue with Test login' }).click();
  await expect(mateo.getByTestId('server-who')).toHaveText('Mateo');
  // A pilot has no admin area, and the Owners page tells them nothing.
  await expect(admin(mateo)).toHaveCount(0);
  await mateo.goto(`${server.baseUrl}/#/admin/server/owners`);
  await expect(mateo.getByText('Only an owner of this server can open this page.')).toBeVisible();
  await expect(mateo.getByTestId('server-owners')).toHaveCount(0);

  // ── The Owners page: Ryan alone, and cannot remove themselves. ────────────
  await openServerPart(ryan, 'Server');
  await openServerPage(ryan, 'Owners');
  await expect(ryan).toHaveURL(/#\/admin\/server\/owners$/);
  await expect(ryan.getByTestId('owner')).toHaveCount(1);
  expect(await names(ryan, 'owner')).toEqual(['Ryan']);
  expect(await names(ryan, 'account')).toEqual(['Mateo']);
  await expect(ryan.getByTestId('account')).toContainText('Recon FPV');
  const own = ryan.getByRole('button', { name: 'Remove Ryan as an owner' });
  await expect(own).toBeDisabled();
  await expect(ryan.getByTestId('owner').locator('[title]')).toHaveAttribute(
    'title',
    'Another owner has to do this.'
  );

  // ── Cancel changes nothing. Then Mateo is made an owner. ──────────────────
  await ryan.getByRole('button', { name: 'Make Mateo an owner' }).click();
  let sure = ryan.getByRole('dialog');
  await expect(sure).toContainText('Make Mateo an owner?');
  await sure.getByRole('button', { name: 'Cancel' }).click();
  await expect(sure).toHaveCount(0);
  expect(await names(ryan, 'owner')).toEqual(['Ryan']);

  await ryan.getByRole('button', { name: 'Make Mateo an owner' }).click();
  sure = ryan.getByRole('dialog');
  await sure.getByRole('button', { name: 'Make owner' }).click();
  await expect(sure).toHaveCount(0);
  await expect(ryan.getByText('Mateo is an owner.')).toBeVisible();
  await expect(ryan.getByTestId('owner')).toHaveCount(2);
  expect(await names(ryan, 'owner')).toEqual(['Mateo', 'Ryan']);
  await expect(ryan.getByTestId('server-accounts')).toHaveCount(0);
  expect(server.run(['account', 'list'])).toMatch(/Mateo\s+owner/);

  // ── Mateo did not sign in again. Their page is an owner's now. ────────────
  await mateo.reload();
  await expect(mateo.getByTestId('server-owners')).toBeVisible();
  expect(await names(mateo, 'owner')).toEqual(['Mateo', 'Ryan']);
  await expect(mateo.getByRole('button', { name: 'Remove Mateo as an owner' })).toBeDisabled();
  // They can do what an owner does: make a club.
  await openServerPage(mateo, 'Clubs');
  await mateo.getByTestId('server-clubs').getByLabel('New club').fill('Second Club');
  await mateo.getByRole('button', { name: 'Make the club' }).click();
  await expect(mateo.getByTestId('owned-club')).toHaveCount(2);

  // ── Mateo removes Ryan. Ryan loses the admin area at once. ────────────────
  await openServerPage(mateo, 'Owners');
  await mateo.getByRole('button', { name: 'Remove Ryan as an owner' }).click();
  sure = mateo.getByRole('dialog');
  await expect(sure).toContainText('Remove Ryan as an owner?');
  await expect(sure).toContainText('Ryan keeps their account and their clubs.');
  await sure.getByRole('button', { name: 'Remove' }).click();
  await expect(sure).toHaveCount(0);
  await expect(mateo.getByText('Ryan is not an owner.')).toBeVisible();
  expect(await names(mateo, 'owner')).toEqual(['Mateo']);
  expect(await names(mateo, 'account')).toEqual(['Ryan']);

  // Ryan's page was open on Owners. What they press now is refused, in plain words.
  // (Ryan was in no club: an owner needs none.)
  await ryan.reload();
  await expect(ryan.getByTestId('server-who')).toHaveText('Ryan');
  await expect(ryan.getByText('Only an owner of this server can open this page.')).toBeVisible();
  await expect(ryan.getByTestId('server-owners')).toHaveCount(0);
  await expect(admin(ryan)).toHaveCount(0);
  const refused = await ryan.request.put(
    `${server.baseUrl}/api/accounts/${encodeURIComponent('anyone')}/owner`,
    { data: { owner: true }, headers: { origin: server.baseUrl } }
  );
  expect(refused.status()).toBe(403);
  expect(server.run(['account', 'list'])).not.toMatch(/Ryan\s+owner/);

  // No page showed an account's id.
  const listing = server.run(['account', 'list']);
  const ids = listing
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((id) => id.length > 6);
  expect(ids.length).toBeGreaterThanOrEqual(2);
  for (const view of [ryan, mateo]) {
    const text = await view.locator('body').innerText();
    for (const id of ids) expect(text).not.toContain(id);
  }

  // ── The command line, for when no owner can do it on the page. ────────────
  const ryanId = listing
    .split('\n')
    .find((line) => /\sRyan\s/.test(` ${line} `))!
    .trim()
    .split(/\s+/)[0];
  expect(server.run(['owner', 'add', ryanId])).toContain('Ryan is an owner of this server.');
  await ryan.reload();
  await expect(ryan.getByTestId('server-owners')).toBeVisible();
  expect(await names(ryan, 'owner')).toEqual(['Mateo', 'Ryan']);
  expect(server.run(['owner', 'remove', ryanId])).toContain(
    'Ryan is not an owner of this server.'
  );
  await mateo.reload();
  expect(await names(mateo, 'owner')).toEqual(['Mateo']);
});
