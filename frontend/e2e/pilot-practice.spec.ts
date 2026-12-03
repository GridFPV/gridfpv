/**
 * A pilot checks themselves in to an open practice seat at the race, on their own phone
 * and at the kiosk, through real browsers (docs/primitives.md §11.8, §11.9).
 *
 * Nothing is set up by API. The director adds the pilots, makes the event and the practice
 * heat, starts the race, opens the Public door, makes a kiosk code and shows the pilot
 * codes, all in the console. A phone and a tablet come in by the computer's network
 * address, the way they do at a field.
 *
 * The story: Ace signs in on a phone and takes Seat 1. The laps flown on it from then on
 * are Ace's, and show on the phone as they are flown. Bee signs in at the kiosk, takes
 * Seat 2, then takes Seat 1 over from Ace. Ace's phone shows the seat is gone and keeps
 * the laps. The race is saved with a pilot still on a seat, and nothing is lost.
 */
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { type Director, startDirector } from '../test-harness/director.js';
import { heatOnTimer, openPage, pagesNav, tickEventPilots } from './nav.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const dist = resolve(here, '..', 'apps', 'rd-console', 'dist');

const lan = Object.values(networkInterfaces())
  .flat()
  .find(
    (entry) =>
      entry && entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')
  )?.address;

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '0.0.0.0', () => {
      const address = srv.address();
      const found = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => done(found));
    });
  });
}

const EVENT = 'Thursday Fly Night';
const HEAT = 'Open Fly';

let director: Director;

test.skip(lan === undefined, 'this computer has no network address to come in by');

test.beforeAll(async () => {
  director = await startDirector({ token: false, assets: dist });
});
test.afterAll(async () => {
  await director?.stop();
});

/** What the Director itself holds. Read to check what the pages show, never to set up. */
async function read<T>(path: string): Promise<T> {
  return (await (await fetch(`${director.baseUrl}${path}`)).json()) as T;
}

interface Stint {
  pilot: string;
  open: boolean;
  laps: unknown[];
}
interface State {
  races: { state: string; seats: { holder?: string; stints: Stint[] }[] }[];
}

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

const flyNow = (page: Page): Locator => page.getByRole('region', { name: 'Fly now' });
const myPractice = (page: Page): Locator =>
  page.getByRole('list', { name: 'My practice' }).locator('> li');
const lapsOf = (run: Locator): Locator => run.getByRole('list').getByRole('listitem');

test('pilots take, hand over and drop open practice seats on a phone and at the kiosk', async ({
  page,
  browser
}) => {
  test.setTimeout(240_000);
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tablet = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  const stranger = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    // ── The director: two pilots, an event with both in it. ─────────────────────────────
    await page.goto(director.baseUrl);
    await expect(pagesNav(page)).toBeVisible({ timeout: 15_000 });
    await openPage(page, 'Pilots');
    await addPilot(page, 'Ace');
    await addPilot(page, 'Bee');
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
    await tickEventPilots(page, ['Ace', 'Bee']);
    const event = (await read<{ event: { id: string } }>('/active-event')).event.id;
    const pilots = await read<{ id: string; callsign: string }[]>('/pilots');
    const ace = pilots.find((p) => p.callsign === 'Ace')!.id;
    const bee = pilots.find((p) => p.callsign === 'Bee')!.id;
    const state = () => read<State>(`/events/${event}/state`);
    const holders = async () => (await state()).races[0].seats.map((s) => s.holder ?? null);

    // ── The Public door, a kiosk code and the pilots' codes. ────────────────────────────
    await openPage(page, 'Network');
    const port = await freePort();
    const door = page.getByTestId('door-public');
    await door.getByLabel('Port', { exact: true }).fill(String(port));
    await door.getByRole('button', { name: 'Change port' }).click();
    await page.getByRole('switch', { name: 'Enable Public' }).click();
    await expect(page.getByRole('switch', { name: 'Enable Public' })).toBeChecked();
    await expect(
      page.getByRole('list', { name: 'Public addresses' }).getByRole('link', {
        name: `${lan}:${port}`
      })
    ).toBeVisible({ timeout: 15_000 });
    const address = `http://${lan}:${port}/`;
    await page.getByRole('button', { name: 'New kiosk code' }).click();
    const kioskCode = (await page.getByTestId('kiosk-code').textContent())!.trim();

    await openPage(page, 'Pilot codes');
    await page.getByRole('button', { name: 'Show codes' }).click();
    const codes = page.getByRole('table', { name: 'Pilot sign-in codes' });
    const codeOf = async (name: string) =>
      (
        (await codes
          .locator('tbody tr')
          .filter({ hasText: name })
          .getByTestId('pilot-code')
          .textContent()) ?? ''
      ).replace(/\s/g, '');
    const aceCode = await codeOf('Ace');
    const beeCode = await codeOf('Bee');
    expect(aceCode).toMatch(/^[A-Z2-9]{6}$/);

    // ── Ace signs in on a phone before any practice is on: nothing to take yet. ─────────
    const onPhone = await phone.newPage();
    await onPhone.goto(address);
    await expect(onPhone.getByTestId('visitor-event')).toHaveText(EVENT, { timeout: 15_000 });
    await onPhone.getByRole('button', { name: 'Pilot', exact: true }).click();
    await onPhone.getByLabel('Your code').fill(aceCode);
    await onPhone.getByRole('button', { name: 'Sign in' }).click();
    await expect(onPhone.getByTestId('pilot-signed-in')).toHaveText(/Signed in as\s*Ace/);
    await onPhone.getByRole('tab', { name: 'Me' }).click();
    await expect(flyNow(onPhone)).toHaveCount(0);
    await expect(onPhone.getByRole('button', { name: /^Take Seat/ })).toHaveCount(0);

    // ── The director makes a practice heat of open seats and starts it. ─────────────────
    await openPage(page, 'Phases');
    await page.getByRole('button', { name: 'Add a practice phase' }).click();
    const form = page.getByRole('form', { name: 'Add a heat' });
    await form.getByLabel('Heat name').fill(HEAT);
    await expect(form.getByLabel('Open seats')).toBeChecked();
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
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    await expect(stop).toBeVisible({ timeout: 20_000 });

    // ── The seats show on the phone by themselves, and Ace takes Seat 1. ────────────────
    const fly = flyNow(onPhone);
    await expect(fly).toBeVisible({ timeout: 20_000 });
    await expect(fly).toContainText('Take a seat to fly now');
    await fly.getByRole('button', { name: 'Take Seat 1', exact: true }).click();
    await expect(fly).toContainText('You have Seat 1', { timeout: 15_000 });
    await expect(fly.getByRole('button', { name: 'Drop Seat 1' })).toBeVisible();
    expect((await holders())[0]).toBe(ace);

    // Someone who is not signed in sees the race, and can take nothing.
    const watching = await stranger.newPage();
    await watching.goto(address);
    await expect(watching.getByTestId('visitor-event')).toHaveText(EVENT, { timeout: 15_000 });
    await expect(watching.getByRole('tab', { name: 'Me' })).toHaveCount(0);
    await expect(watching.getByRole('button', { name: /^Take Seat/ })).toHaveCount(0);
    await expect(watching.getByRole('button', { name: /^Drop Seat/ })).toHaveCount(0);

    // ── The director sees Ace on the seat. Its laps are Ace's and show on the phone. ────
    const seat1 = page.getByRole('listitem', { name: 'Seat 1, Ace' });
    await expect(seat1).toBeVisible({ timeout: 15_000 });
    const crossing1 = page.getByRole('button', { name: 'Crossing for Seat 1' });
    for (let pass = 0; pass < 3; pass += 1) await crossing1.click();
    const lapsNow = async (seat: number) => (await state()).races[0].seats[seat].stints.at(-1)!;
    await expect
      .poll(async () => (await lapsNow(0)).laps.length, { timeout: 15_000 })
      .toBeGreaterThanOrEqual(2);
    const flown = (await lapsNow(0)).laps.length;
    const runs = myPractice(onPhone);
    await expect(runs).toHaveCount(1, { timeout: 20_000 });
    await expect(runs.first()).toContainText(HEAT);
    await expect(runs.first()).toContainText('Seat 1');
    await expect(runs.first()).toContainText('Flying now');
    await expect(lapsOf(runs.first())).toHaveCount(flown, { timeout: 20_000 });
    // One more lap arrives without Ace touching the phone.
    await crossing1.click();
    await expect(lapsOf(runs.first())).toHaveCount(flown + 1, { timeout: 20_000 });

    // ── Bee at the kiosk: set up by the director, then Bee's own code. ──────────────────
    const kiosk = await tablet.newPage();
    await kiosk.goto(`${address}#/kiosk`);
    await kiosk.getByLabel('Kiosk code', { exact: true }).fill(kioskCode);
    await kiosk.getByRole('button', { name: 'Set up', exact: true }).click();
    const codeBox = kiosk.getByLabel('Type your code', { exact: true });
    await expect(codeBox).toBeVisible({ timeout: 15_000 });
    // With nobody at it, the kiosk offers no seat.
    await expect(kiosk.getByRole('button', { name: /^Take Seat/ })).toHaveCount(0);
    await codeBox.fill(beeCode);
    await kiosk.getByRole('button', { name: 'Go', exact: true }).click();
    await expect(kiosk.getByTestId('kiosk-pilot')).toContainText('Hi Bee');
    await expect(kiosk.getByRole('heading', { name: /^Fly now:/ })).toBeVisible();
    const atKiosk = flyNow(kiosk);
    // Ace's seat is shown as Ace's, by name.
    await expect(atKiosk.getByRole('list', { name: 'Open seats' })).toContainText('Ace');
    await atKiosk.getByRole('button', { name: 'Take Seat 2', exact: true }).click();
    await expect(atKiosk).toContainText('You have Seat 2', { timeout: 15_000 });
    expect(await holders()).toEqual(expect.arrayContaining([ace, bee]));
    expect((await holders())[1]).toBe(bee);
    await expect(page.getByRole('listitem', { name: 'Seat 2, Bee' })).toBeVisible({
      timeout: 15_000
    });
    // The phone shows Bee on Seat 2 without a reload.
    await expect(fly.getByRole('list', { name: 'Open seats' })).toContainText('Bee', {
      timeout: 15_000
    });

    // ── Bee takes Seat 1 over from Ace. One pilot holds one seat. ───────────────────────
    await atKiosk.getByRole('button', { name: 'Take Seat 1 over from Ace' }).click();
    await expect(atKiosk).toContainText('You have Seat 1', { timeout: 15_000 });
    await expect.poll(holders, { timeout: 15_000 }).toEqual(expect.arrayContaining([bee]));
    const after = await holders();
    expect(after[0]).toBe(bee);
    expect(after[1]).toBeNull();
    expect(after).not.toContain(ace);
    // Ace's phone says so by itself, and Ace keeps the laps already flown.
    await expect(fly).toContainText('Take a seat to fly now', { timeout: 15_000 });
    await expect(fly.getByRole('button', { name: 'Drop Seat 1' })).toHaveCount(0);
    await expect(runs.first()).not.toContainText('Flying now', { timeout: 20_000 });
    await expect(lapsOf(runs.first())).toHaveCount(flown + 1);
    // Laps flown on Seat 1 now are Bee's, not Ace's.
    for (let pass = 0; pass < 3; pass += 1) await crossing1.click();
    await expect
      .poll(async () => {
        const stint = await lapsNow(0);
        return stint.pilot === bee ? stint.laps.length : -1;
      })
      .toBeGreaterThanOrEqual(2);
    await expect(lapsOf(runs.first())).toHaveCount(flown + 1);
    await expect(runs).toHaveCount(1);

    // ── Bee presses Done at the kiosk. The seat stays Bee's: Bee is flying. ─────────────
    await kiosk.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(codeBox).toBeVisible({ timeout: 15_000 });
    await expect(kiosk.getByRole('button', { name: /Seat/ })).toHaveCount(0);
    expect((await holders())[0]).toBe(bee);

    // ── Ace takes Seat 2: a second spell, listed first. ─────────────────────────────────
    await fly.getByRole('button', { name: 'Take Seat 2', exact: true }).click();
    await expect(fly).toContainText('You have Seat 2', { timeout: 15_000 });
    await expect(runs).toHaveCount(2, { timeout: 20_000 });
    await expect(runs.nth(0)).toContainText('Seat 2');
    await expect(runs.nth(0)).toContainText('Flying now');
    await expect(runs.nth(1)).toContainText('Seat 1');
    const crossing2 = page.getByRole('button', { name: 'Crossing for Seat 2' });
    for (let pass = 0; pass < 3; pass += 1) await crossing2.click();
    await expect
      .poll(async () => (await lapsNow(1)).laps.length, { timeout: 15_000 })
      .toBeGreaterThanOrEqual(2);
    const second = (await lapsNow(1)).laps.length;
    await expect(lapsOf(runs.nth(0))).toHaveCount(second, { timeout: 20_000 });

    // ── Ace drops the seat on the phone. ────────────────────────────────────────────────
    await fly.getByRole('button', { name: 'Drop Seat 2' }).click();
    await expect.poll(async () => (await holders())[1], { timeout: 15_000 }).toBeNull();
    await expect(fly).toContainText('Take a seat to fly now', { timeout: 15_000 });
    await expect(runs.nth(0)).not.toContainText('Flying now', { timeout: 20_000 });
    await expect(lapsOf(runs.nth(0))).toHaveCount(second);

    // ── The race is stopped and saved with Bee still on Seat 1. Nothing is lost. ────────
    await stop.click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect
      .poll(async () => (await state()).races[0].state, { timeout: 15_000 })
      .toBe('Saved');
    await expect(fly).toHaveCount(0, { timeout: 20_000 });
    await onPhone.reload();
    await expect(onPhone.getByTestId('pilot-signed-in')).toHaveText(/Signed in as\s*Ace/, {
      timeout: 15_000
    });
    await onPhone.getByRole('tab', { name: 'Me' }).click();
    await expect(runs).toHaveCount(2, { timeout: 20_000 });
    await expect(lapsOf(runs.nth(0))).toHaveCount(second);
    await expect(lapsOf(runs.nth(1))).toHaveCount(flown + 1);
    await expect(onPhone.getByText('Flying now')).toHaveCount(0);

    // No page showed a pilot's id, an event's id or a seat's handle.
    for (const view of [onPhone, kiosk, watching]) {
      const text = await view.locator('body').innerText();
      for (const handle of [ace, bee, event, 'bench', 'seat-1']) {
        expect(text).not.toContain(handle);
      }
    }
  } finally {
    await phone.close();
    await tablet.close();
    await stranger.close();
  }
});
