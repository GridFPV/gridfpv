/**
 * A race's laps and result on the server's own page, through real browsers
 * (docs/primitives.md §13.4, §13.9).
 *
 * The Director is the real `gridfpv` binary with its real console, and the server is the
 * real `gridfpv-server` binary with its real page. Nothing is set up by API: the director
 * adds two pilots, makes an event and a heat, sends the event from the Server page, runs
 * the race with the bench buttons and saves it.
 *
 * A visitor with no account watches on the server: the laps count up as they are flown,
 * the result is there once the race is saved, and when a marshal removes a lap afterwards
 * the server's result changes with it, and changes back when the lap is restored.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Locator, Page } from '@playwright/test';

import { startServer, type RemoteServer } from '../test-harness/server.js';
import { linkOnPage, unlink } from './link.js';
import { gotoEvents, gotoPage, heatOnTimer, openPage, pagesNav, tickEventPilots } from './nav.js';
import { expect, test } from './observability.js';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'rd-console', 'dist');

const STAMP = Date.now();
const EVENT = `Results Night ${STAMP}`;
const HEAT = `Results Heat ${STAMP}`;
const ACE = `E2E-Race-${STAMP}`;
const BEE = `E2E-Rbee-${STAMP}`;

let server: RemoteServer;

test.beforeAll(async () => {
  server = await startServer('Recon FPV', dist);
});
test.afterAll(async () => {
  await server?.stop();
});

async function addPilot(page: Page, callsign: string): Promise<void> {
  await page.getByRole('button', { name: '+ Add pilot' }).click();
  await page.getByRole('form', { name: 'Add pilot' }).getByLabel('Callsign').fill(callsign);
  await page.getByRole('button', { name: 'Add pilot', exact: true }).click();
  await expect(
    page.getByRole('list', { name: 'Pilot directory' }).getByRole('listitem').filter({
      hasText: callsign
    })
  ).toBeVisible({ timeout: 15_000 });
}

/** The lap count shown on a seat. */
const lapCount = (seat: Locator): Locator => seat.locator('[data-stat="laps"]');

test('a visitor on the server sees the laps as they are flown, the result, and a marshal’s fix', async ({
  page,
  browser,
  director
}) => {
  test.setTimeout(240_000);
  const before = (await (await page.request.get('/active-event')).json()) as {
    event: { id: string } | null;
  };
  let eventId: string | undefined;
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });

  try {
    // ── Two pilots, an event, one heat of three laps. ───────────────────────────────────
    await gotoPage(page, 'Pilots');
    await addPilot(page, ACE);
    await addPilot(page, BEE);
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
    await tickEventPilots(page, [ACE, BEE]);
    eventId = (
      (await (await page.request.get('/active-event')).json()) as { event: { id: string } }
    ).event.id;

    await openPage(page, 'Phases');
    await page.getByRole('button', { name: 'Add a practice phase' }).click();
    const form = page.getByRole('form', { name: 'Add a heat' });
    await form.getByLabel('Heat name').fill(HEAT);
    await form.getByRole('button', { name: ACE, exact: true }).click();
    await form.getByRole('button', { name: BEE, exact: true }).click();
    await form.getByLabel('Format').selectOption({ label: 'First to 3 laps' });
    await page.getByRole('button', { name: 'Add heat', exact: true }).click();
    await expect(form).toBeHidden({ timeout: 15_000 });

    // ── The event is sent to the club, from the Server page. ────────────────────────────
    await openPage(page, 'Server');
    await linkOnPage(page, server.baseUrl, server.token, EVENT);
    await expect(page.getByTestId('link-state')).toHaveText('Connected to Recon FPV', {
      timeout: 20_000
    });
    await expect(page.getByTestId('link-event').filter({ hasText: EVENT })).toContainText(
      'On the server',
      { timeout: 30_000 }
    );

    // ── A visitor finds the event on the server's front page and opens it. ──────────────
    const visitor = await phone.newPage();
    await visitor.goto(`${server.baseUrl}/#/`);
    await visitor.getByTestId('server-event-link').filter({ hasText: EVENT }).click();
    await expect(visitor.getByTestId('server-event')).toHaveText(EVENT);

    // ── The director runs the heat. The visitor sees it come up and the laps count. ─────
    await openPage(page, 'Phases');
    await page.getByRole('link', { name: 'Open Practice' }).click();
    await page.getByRole('button', { name: `Run ${HEAT}`, exact: true }).click();
    await expect(heatOnTimer(page)).toHaveText(HEAT);
    await visitor.getByRole('tab', { name: 'Current race' }).click();
    await expect(visitor.getByTestId('race-heat')).toHaveText(HEAT, { timeout: 20_000 });
    const table = visitor.getByRole('table', { name: 'Pilots in this race' });
    const row = (name: string) => table.locator('tbody tr').filter({ hasText: name });
    const laps = (name: string) => row(name).getByRole('cell').nth(1);
    await expect(row(ACE)).toBeVisible();
    await expect(row(BEE)).toBeVisible();

    const runAce = page.getByRole('listitem', { name: `Seat 1, ${ACE}` });
    const runBee = page.getByRole('listitem', { name: `Seat 2, ${BEE}` });
    const aceCrossing = runAce.getByRole('button', { name: 'Crossing for Seat 1' });
    const beeCrossing = runBee.getByRole('button', { name: 'Crossing for Seat 2' });
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    await expect(stop).toBeVisible({ timeout: 20_000 });
    await expect(visitor.getByTestId('race-word')).toHaveText('Racing', { timeout: 20_000 });

    await aceCrossing.click();
    await beeCrossing.click();
    // Ace flies three laps, and each shows on the server without a reload.
    for (const count of [1, 2, 3]) {
      await page.waitForTimeout(400);
      await aceCrossing.click();
      await expect(lapCount(runAce)).toHaveText(String(count));
      await expect(laps(ACE)).toHaveText(String(count), { timeout: 15_000 });
    }
    await expect(laps(BEE)).toHaveText('0');
    await expect(row(ACE).getByRole('cell').first()).toHaveText('1st');
    for (const count of [1, 2, 3]) {
      await page.waitForTimeout(400);
      await beeCrossing.click();
      await expect(lapCount(runBee)).toHaveText(String(count));
    }
    await expect(laps(BEE)).toHaveText('3', { timeout: 15_000 });
    await stop.click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByTestId('run-status')).toHaveText('This heat is complete.', {
      timeout: 15_000
    });

    // ── The result, on the server. Ace was first to three laps. ─────────────────────────
    await visitor.getByRole('tab', { name: 'Results' }).click();
    await visitor.getByLabel('Show', { exact: true }).selectOption({ label: HEAT });
    const open = visitor.getByRole('button', { name: new RegExp(`^Lap times of ${HEAT}`) });
    await open.click({ timeout: 20_000 });
    const lapTimes = visitor.getByRole('dialog');
    const lapsOf = (name: string) => lapTimes.getByRole('region', { name: `Laps of ${name}` });
    await expect(lapsOf(ACE)).toContainText('1st', { timeout: 20_000 });
    await expect(lapsOf(BEE)).toContainText('2nd');
    const aceText = await lapsOf(ACE).innerText();
    await lapTimes.getByRole('button', { name: 'Close' }).click();

    // ── A marshal removes Ace's second lap. The server's result follows. ────────────────
    await pagesNav(page)
      .getByRole('link', { name: /^Marshal/ })
      .click();
    await expect(page.getByRole('heading', { name: 'Marshal', level: 1 })).toBeVisible();
    const races = page.getByRole('list', { name: /races/i }).getByRole('listitem');
    const pickRace = races.filter({ hasText: HEAT }).getByRole('button').first();
    if ((await page.getByTestId('review-title').count()) === 0) await pickRace.click();
    await expect(page.getByTestId('review-title')).toContainText(HEAT, { timeout: 15_000 });
    const ace = page.getByRole('listitem', { name: `Seat 1, ${ACE}` });
    await ace.getByRole('button', { name: `Remove lap 2 of ${ACE}` }).click();
    await page
      .getByRole('group', { name: 'Why remove lap 2?' })
      .getByRole('button', { name: 'False detection' })
      .click();
    await expect(lapCount(ace)).toHaveText(/2\s+laps/, { timeout: 15_000 });
    await expect(ace.locator('[data-stat="place"]')).toHaveText('2nd');

    // The visitor did not touch the page. Bee is first now, and Ace's laps changed.
    await open.click({ timeout: 20_000 });
    await expect(lapsOf(BEE)).toContainText('1st', { timeout: 30_000 });
    await expect(lapsOf(ACE)).toContainText('2nd');
    expect(await lapsOf(ACE).innerText()).not.toBe(aceText);
    await lapTimes.getByRole('button', { name: 'Close' }).click();

    // ── The lap is restored. The server's result is as it first was. ────────────────────
    const uncounted = ace.getByRole('list', { name: `Crossings of ${ACE} that do not count` });
    await uncounted.getByRole('button', { name: /Restore/ }).click();
    await expect(lapCount(ace)).toHaveText(/3\s+laps/, { timeout: 15_000 });
    await open.click({ timeout: 20_000 });
    await expect(lapsOf(ACE)).toContainText('1st', { timeout: 30_000 });
    await expect(lapsOf(BEE)).toContainText('2nd');
    await expect.poll(() => lapsOf(ACE).innerText(), { timeout: 15_000 }).toBe(aceText);
    await lapTimes.getByRole('button', { name: 'Close' }).click();

    // A visitor who arrives now, on a fresh page, reads the same result.
    const late = await phone.newPage();
    await late.goto(`${server.baseUrl}/#/event/club/${eventId}`);
    await expect(late.getByTestId('server-event')).toHaveText(EVENT);
    await late.getByRole('tab', { name: 'Results' }).click();
    await late.getByLabel('Show', { exact: true }).selectOption({ label: HEAT });
    await late.getByRole('button', { name: new RegExp(`^Lap times of ${HEAT}`) }).click();
    await expect(
      late.getByRole('dialog').getByRole('region', { name: `Laps of ${ACE}` })
    ).toContainText('1st');

    // No page on the server showed an id or a seat's handle.
    for (const view of [visitor, late]) {
      const text = await view.locator('body').innerText();
      for (const handle of [eventId, 'bench', 'seat-1']) expect(text).not.toContain(handle);
    }
  } finally {
    await phone.close();
    await unlink(director.baseUrl);
    if (eventId) await page.request.delete(`/events/${eventId}`);
    const pilots = (await (await page.request.get('/pilots')).json()) as {
      id: string;
      callsign: string;
    }[];
    for (const pilot of pilots.filter((p) => p.callsign === ACE || p.callsign === BEE)) {
      await page.request.delete(`/pilots/${pilot.id}`);
    }
    if (before.event) {
      await page.request.put('/active-event', { data: { id: before.event.id } });
    }
  }
});
