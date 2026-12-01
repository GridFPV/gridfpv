/**
 * The event's pilot list, through the console UI (docs/primitives.md §4.1, #617).
 *
 * The race-night case it comes from: an event that is only open practice. No class is set
 * up, the heats name nobody, and the pilots still need sign-in codes for their phones.
 *
 * A person adds two pilots, creates an event, and on its Details page ticks the one who is
 * there. That pilot is listed on the page, and has a code on the Pilot codes page. The one
 * who is not there has none. A class and a heat offer only the pilot who is there. Then the
 * first is unticked, and the code is gone.
 *
 * Everything is done through the pages. Nothing is mocked.
 *
 * The worker's Director is shared, so every name here is unique and the spec deletes what it
 * made and puts the active event back.
 */
import type { Page } from '@playwright/test';
import { expect, test } from './observability.js';
import { gotoEvents, gotoPage, openPage } from './nav.js';

const STAMP = Date.now();
const EVENT = `Practice Only ${STAMP}`;
const HERE = `E2E-Here-${STAMP}`;
const AWAY = `E2E-Away-${STAMP}`;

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

test('RD ticks who is at a practice-only event, and they get sign-in codes with no class', async ({
  page
}) => {
  const before = (await (await page.request.get('/active-event')).json()) as {
    event: { id: string } | null;
  };
  let eventId: string | undefined;

  try {
    await gotoPage(page, 'Pilots');
    await addPilot(page, HERE);
    await addPilot(page, AWAY);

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
    const active = (await (await page.request.get('/active-event')).json()) as {
      event: { id: string } | null;
    };
    eventId = active.event?.id;
    expect(eventId).toBeTruthy();

    // ── A new event has nobody, and so no code to show ───────────────────────────────────
    await expect(page.getByTestId('no-event-pilots')).toHaveText('Nobody yet.');
    await openPage(page, 'Pilot codes');
    await page.getByRole('button', { name: 'Show codes' }).click();
    await expect(page.getByTestId('no-pilots')).toContainText('No pilot is in this event yet.');
    // The note says where to go, and the link goes there.
    await page.getByTestId('no-pilots').getByRole('link', { name: 'Details page' }).click();
    await expect(page.getByRole('heading', { name: EVENT, level: 1 })).toBeVisible();

    // ── With nobody here, a class has nobody to pick, and says where to tick them ────────
    await page.getByRole('button', { name: '+ Add class' }).click();
    const addClass = page.getByRole('form', { name: 'Add a class' });
    await expect(addClass.getByTestId('nobody-here')).toContainText('Nobody is at this event yet.');
    await expect(addClass.getByRole('button', { name: AWAY, exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(addClass).toBeHidden();

    // ── Tick the pilot who is here ───────────────────────────────────────────────────────
    await page.getByRole('button', { name: 'Edit pilots' }).click();
    const form = page.getByRole('form', { name: 'Pilots at this event' });
    await expect(form.getByLabel(HERE)).not.toBeChecked();
    await form.getByLabel(HERE).check();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toBeHidden({ timeout: 15_000 });
    const here = page.getByRole('list', { name: 'Pilots at this event' }).getByRole('listitem');
    await expect(here).toHaveCount(1);
    await expect(here.first()).toHaveText(HERE);
    await expect(page.getByLabel('In this event')).toContainText('Pilots 1');
    // It is the Director's: a reload keeps it, and no class was made for it.
    await page.reload();
    await expect(here.first()).toHaveText(HERE, { timeout: 15_000 });
    const state = (await (await page.request.get(`/events/${eventId}/state`)).json()) as {
      pilots?: string[];
      rosters: unknown[];
    };
    expect(state.pilots).toHaveLength(1);
    expect(state.rosters).toEqual([]);

    // ── A class and a heat are filled from who is here, and nobody else ──────────────────
    await page.getByRole('button', { name: '+ Add class' }).click();
    await expect(
      addClass.getByRole('group', { name: 'Pilots to choose from' }).getByRole('button')
    ).toHaveText([HERE]);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(addClass).toBeHidden();
    await openPage(page, 'Phases');
    await page.getByRole('button', { name: 'Add a practice phase' }).click();
    const addHeat = page.getByRole('form', { name: 'Add a heat' });
    await expect(
      addHeat.getByRole('group', { name: 'Pilots to choose from' }).getByRole('button')
    ).toHaveText([HERE]);
    await expect(addHeat.getByRole('button', { name: AWAY, exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(addHeat).toBeHidden();

    // ── They have a code. The pilot who is not here has none. ────────────────────────────
    await openPage(page, 'Pilot codes');
    await page.getByRole('button', { name: 'Show codes' }).click();
    const codes = page.getByRole('table', { name: 'Pilot sign-in codes' });
    const row = codes.locator('tbody tr');
    await expect(row).toHaveCount(1);
    await expect(row.first()).toContainText(HERE);
    const code = ((await row.first().getByTestId('pilot-code').textContent()) ?? '').replace(
      /\s/g,
      ''
    );
    expect(code).toMatch(/^[A-Z2-9]{6}$/);
    await expect(codes).not.toContainText(AWAY);
    // No wire handle is on the page.
    expect(await page.locator('body').innerText()).not.toContain(state.pilots![0]);

    // ── Unticked again: off the list, and the code goes with them ────────────────────────
    await openPage(page, 'Details', EVENT);
    await page.getByRole('button', { name: 'Edit pilots' }).click();
    await expect(form.getByLabel(HERE)).toBeChecked();
    await form.getByLabel(HERE).uncheck();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId('no-event-pilots')).toBeVisible();
    await openPage(page, 'Pilot codes');
    await page.getByRole('button', { name: 'Show codes' }).click();
    await expect(page.getByTestId('no-pilots')).toBeVisible();
  } finally {
    if (eventId) await page.request.delete(`/events/${eventId}`);
    const pilots = (await (await page.request.get('/pilots')).json()) as {
      id: string;
      callsign: string;
    }[];
    for (const pilot of pilots.filter((p) => p.callsign === HERE || p.callsign === AWAY)) {
      await page.request.delete(`/pilots/${pilot.id}`);
    }
    if (before.event) {
      await page.request.put('/active-event', { data: { id: before.event.id } });
    }
  }
});
