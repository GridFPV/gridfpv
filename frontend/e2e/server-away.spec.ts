/**
 * A server that goes away, a Director that is restarted, and a Director that comes back
 * with an older copy of an event, through real browsers (docs/primitives.md §13.4, §13.12).
 *
 * The Director is the real `gridfpv` binary with its real console, started here with a
 * data folder of its own so that it can be stopped and started again. The server is the
 * real `gridfpv-server` binary with its real page. Everything is done the way a director
 * does it, on the pages.
 *
 * Three stories, in order, on one event:
 * 1. The server is away. Grid says so plainly and the director carries on. When the
 *    server is back, what was done meanwhile reaches it with nothing pressed.
 * 2. The Director is closed and opened again. It still knows the club, connects by
 *    itself, and what is done next reaches the server.
 * 3. The laptop is put back to an older copy of its data and the event is taken a
 *    different way. Grid sends nothing over the server's copy until the director says
 *    Replace.
 */
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';

import { type Director, startDirector } from '../test-harness/director.js';
import { startServer, type RemoteServer } from '../test-harness/server.js';
import { linkOnPage } from './link.js';
import { openPage, pagesNav } from './nav.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const dist = resolve(here, '..', 'apps', 'rd-console', 'dist');

const EVENT = 'Away Night';

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const found = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => done(found));
    });
  });
}

let server: RemoteServer;
let director: Director;
let port: number;
let data: string;
let backup: string;

const boot = (): Promise<Director> =>
  startDirector({ token: false, assets: dist, port, env: { GRIDFPV_DATA_DIR: data } });

test.beforeAll(async () => {
  server = await startServer('Recon FPV', dist);
  port = await freePort();
  data = mkdtempSync(join(tmpdir(), 'gridfpv-away-'));
  backup = mkdtempSync(join(tmpdir(), 'gridfpv-away-backup-'));
  director = await boot();
});
test.afterAll(async () => {
  await director?.stop();
  await server?.stop();
  for (const dir of [data, backup]) rmSync(dir, { recursive: true, force: true });
});

/** The director adds a heat to the event's practice phase, by name. */
async function addHeat(page: Page, name: string): Promise<void> {
  await openPage(page, 'Phases');
  const open = page.getByRole('link', { name: 'Open Practice' });
  if ((await open.count()) === 0) {
    await page.getByRole('button', { name: 'Add a practice phase' }).click();
  } else {
    await open.click();
    await page
      .getByRole('button', { name: /Add a heat|Add heat/ })
      .first()
      .click();
  }
  const form = page.getByRole('form', { name: 'Add a heat' });
  await form.getByLabel('Heat name').fill(name);
  await page.getByRole('button', { name: 'Add heat', exact: true }).click();
  await expect(form).toBeHidden({ timeout: 15_000 });
}

/** The heats a visitor is shown as coming up, on the server's own page. */
function upNext(visitor: Page): Locator {
  return visitor.getByRole('region', { name: 'Up next' });
}

async function openOnServer(browser: Browser): Promise<Page> {
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(`${server.baseUrl}/#/`);
  await visitor.getByTestId('server-event-link').filter({ hasText: EVENT }).click();
  await expect(visitor.getByTestId('server-event')).toHaveText(EVENT);
  await visitor.getByRole('tab', { name: /^Up next/ }).click();
  return visitor;
}

const row = (page: Page): Locator => page.getByTestId('link-event').filter({ hasText: EVENT });

test('a server that is away, a Director restarted, and an older copy that is not sent over a newer one', async ({
  page,
  browser
}) => {
  test.setTimeout(300_000);

  // ── The director makes an event with one heat and sends it to the club. ───
  await page.goto(director.baseUrl);
  await expect(pagesNav(page)).toBeVisible({ timeout: 15_000 });
  await openPage(page, 'Events');
  await page
    .getByRole('button', { name: /New event|Create your first event/ })
    .first()
    .click();
  await page.getByRole('textbox', { name: 'Event name' }).fill(EVENT);
  await page.getByRole('button', { name: /Create & enter/ }).click();
  await expect(page.getByRole('heading', { name: EVENT, level: 1 })).toBeVisible({
    timeout: 15_000
  });
  await addHeat(page, 'First Heat');
  await openPage(page, 'Server');
  await linkOnPage(page, server.baseUrl, server.token, EVENT);
  await expect(page.getByTestId('link-state')).toHaveText('Connected to Recon FPV', {
    timeout: 20_000
  });
  await expect(row(page)).toContainText('On the server', { timeout: 30_000 });
  const visitor = await openOnServer(browser);
  await expect(upNext(visitor)).toContainText('First Heat', { timeout: 20_000 });

  // ══ 1. The server is away. ════════════════════════════════════════════════
  await server.halt();
  await expect(page.getByTestId('link-state')).toHaveText('Not connected', { timeout: 60_000 });
  // A reason in plain words, and nothing that looks like a program's error.
  const problem = (await page.getByTestId('link-problem').innerText()).trim();
  expect(problem.length).toBeGreaterThan(10);
  expect(problem).not.toMatch(/error sending request|reqwest|hyper|os error|127\.0\.0\.1/i);
  // The director carries on: the page works, and a heat is added.
  await addHeat(page, 'While Away');
  await openPage(page, 'Server');
  await expect(page.getByTestId('link-state')).toHaveText('Not connected');
  await expect(row(page)).not.toContainText('On the server');

  // The server comes back. Nothing is pressed.
  await server.resume();
  await expect(page.getByTestId('link-state')).toHaveText('Connected to Recon FPV', {
    timeout: 90_000
  });
  await expect(row(page)).toContainText('On the server', { timeout: 60_000 });
  await expect(page.getByTestId('link-problem')).toHaveCount(0);
  // The visitor's page was open all along. It picks up again by itself.
  await expect(upNext(visitor)).toContainText('While Away', { timeout: 60_000 });
  await expect(upNext(visitor)).toContainText('First Heat');

  // ══ 2. The Director is closed and opened again. ═══════════════════════════
  await director.stop();
  // This is the copy the laptop is put back to in the third story.
  cpSync(data, backup, { recursive: true });
  director = await boot();
  await page.goto(director.baseUrl);
  await expect(pagesNav(page)).toBeVisible({ timeout: 30_000 });
  // The same event is open, and it knows its club with nothing typed again.
  await openPage(page, 'Server');
  await expect(page.getByTestId('link-club')).toHaveCount(1);
  await expect(page.getByTestId('link-state')).toHaveText('Connected to Recon FPV', {
    timeout: 60_000
  });
  await expect(row(page)).toContainText('On the server', { timeout: 60_000 });
  // The link token is not shown again.
  expect(await page.locator('body').innerText()).not.toContain(server.token);
  // What is done now reaches the server.
  await addHeat(page, 'After Restart');
  await expect(upNext(visitor)).toContainText('After Restart', { timeout: 60_000 });
  await openPage(page, 'Server');
  await expect(row(page)).toContainText('On the server', { timeout: 30_000 });

  // ══ 3. The laptop is put back to the older copy, and goes another way. ════
  await director.stop();
  rmSync(data, { recursive: true, force: true });
  cpSync(backup, data, { recursive: true });
  director = await boot();
  await page.goto(director.baseUrl);
  await expect(pagesNav(page)).toBeVisible({ timeout: 30_000 });
  await addHeat(page, 'Other Way');
  await openPage(page, 'Server');
  await expect(row(page)).toContainText('A different event is on the server', {
    timeout: 60_000
  });
  const replace = row(page).getByRole('button', { name: /Replace the server's copy/ });
  await expect(replace).toBeVisible();
  // The link itself is fine: it is this one event that is not sent.
  await expect(page.getByTestId('link-state')).toHaveText('Connected to Recon FPV');
  // Nothing was sent over the server's copy.
  await page.waitForTimeout(3_000);
  await expect(upNext(visitor)).toContainText('After Restart');
  await expect(upNext(visitor)).not.toContainText('Other Way');

  // Cancel changes nothing.
  await replace.click();
  let sure = page.getByRole('dialog');
  await expect(sure).toContainText(`Replace the server's copy of ${EVENT}?`);
  await expect(sure).toContainText(
    "Replacing removes what the server holds and sends this computer's copy."
  );
  await sure.getByRole('button', { name: 'Cancel' }).click();
  await expect(sure).toHaveCount(0);
  await expect(row(page)).toContainText('A different event is on the server');
  await expect(upNext(visitor)).not.toContainText('Other Way');

  // Replace: the server holds this computer's copy, all of it and nothing else.
  await replace.click();
  sure = page.getByRole('dialog');
  await sure.getByRole('button', { name: 'Replace', exact: true }).click();
  await expect(sure).toHaveCount(0);
  await expect(row(page)).toContainText('On the server', { timeout: 60_000 });
  await expect(replace).toHaveCount(0);
  const late = await openOnServer(browser);
  await expect(upNext(late)).toContainText('Other Way', { timeout: 30_000 });
  await expect(upNext(late)).toContainText('While Away');
  await expect(upNext(late)).not.toContainText('After Restart');
  // And it stays so.
  await addHeat(page, 'Carried On');
  await expect(upNext(late)).toContainText('Carried On', { timeout: 60_000 });
  await openPage(page, 'Server');
  await expect(row(page)).toContainText('On the server', { timeout: 30_000 });
});
