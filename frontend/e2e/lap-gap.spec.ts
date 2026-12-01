/**
 * "New lap after a gap", through the console UI (docs/primitives.md §5.1, #620).
 *
 * A person makes a practice format on the Formats page with "New lap after a gap" set to
 * 2 seconds, adds a phase with it and a heat with one pilot, and runs a race: two quick
 * crossings (one lap), a wait longer than the gap, two more (one more lap). The Run page
 * shows two laps, not three, and the Marshal page shows the wait as a "Gap" row.
 *
 * Everything is set up through the pages a person uses. Nothing is mocked. The crossings
 * come from the Run view's bench buttons.
 *
 * The worker's Director is shared, so every name here is unique and the spec deletes what it
 * made and puts the active event back.
 */
import type { Locator } from '@playwright/test';
import { expect, test } from './observability.js';
import { gotoEvents, gotoPage, heatOnTimer, openPage, pagesNav, tickEventPilots } from './nav.js';

const STAMP = Date.now();
const EVENT = `Gap Night ${STAMP}`;
const FORMAT = `Gap practice ${STAMP}`;
const PHASE = `Whoops ${STAMP}`;
const HEAT = `Gap Fly ${STAMP}`;
const ACE = `E2E-Gap-${STAMP}`;
/** The gap set on the format, in seconds, and a wait that is safely longer than it. */
const GAP_SECONDS = 2;
const WAIT_MS = 3000;

const lapCount = (seat: Locator): Locator => seat.locator('[data-stat="laps"]');

test('RD sets "New lap after a gap" on a format, and a long wait is not a lap', async ({
  page
}) => {
  const before = (await (await page.request.get('/active-event')).json()) as {
    event: { id: string } | null;
  };
  let eventId: string | undefined;

  try {
    // ── A pilot and an event ─────────────────────────────────────────────────────────────
    await gotoPage(page, 'Pilots');
    await page.getByRole('button', { name: '+ Add pilot' }).click();
    await page.getByRole('form', { name: 'Add pilot' }).getByLabel('Callsign').fill(ACE);
    await page.getByRole('button', { name: 'Add pilot', exact: true }).click();
    await expect(
      page.getByRole('list', { name: 'Pilot directory' }).getByRole('listitem').filter({
        hasText: ACE
      })
    ).toBeVisible({ timeout: 15_000 });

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
    await tickEventPilots(page, [ACE]);
    const active = (await (await page.request.get('/active-event')).json()) as {
      event: { id: string } | null;
    };
    eventId = active.event?.id;
    expect(eventId).toBeTruthy();

    // ── The format: open practice, no countdown, a new lap after 2 seconds of quiet ──────
    await openPage(page, 'Formats');
    await page.getByRole('button', { name: '+ New format' }).click();
    const editor = page.getByRole('form', { name: 'New format' });
    await editor.getByLabel('Format name').fill(FORMAT);
    await editor.getByLabel('Countdown, in seconds').fill('0');
    const gap = editor.getByLabel('New lap after a gap, in seconds');
    // Zero is not a setting, and the dialog says so.
    await gap.fill('0');
    await page.getByRole('button', { name: 'Save format' }).click();
    await expect(editor.getByRole('alert')).toContainText(
      'The gap that starts a new lap must be more than 0 seconds.'
    );
    await gap.fill(String(GAP_SECONDS));
    await page.getByRole('button', { name: 'Save format' }).click();
    await expect(editor).toBeHidden({ timeout: 15_000 });
    // It was saved, and opening it again shows the same number.
    const saved = (await (await page.request.get('/formats')).json()) as {
      format: { name: string; race: { lap_reset_micros?: number } };
    }[];
    expect(saved.find((each) => each.format.name === FORMAT)?.format.race.lap_reset_micros).toBe(
      GAP_SECONDS * 1_000_000
    );

    // ── A phase with the format, and a heat in it with the pilot on Seat 1 ───────────────
    await openPage(page, 'Phases');
    await page.getByRole('button', { name: '+ Add phase' }).click();
    const phaseForm = page.getByRole('form', { name: 'Add a phase' });
    await phaseForm.getByLabel('Phase name').fill(PHASE);
    await phaseForm.getByLabel('Format').selectOption({ label: FORMAT });
    await page.getByRole('button', { name: 'Add phase', exact: true }).click();
    await expect(phaseForm).toBeHidden({ timeout: 15_000 });
    await page.getByRole('button', { name: `Add a heat under ${PHASE}` }).click();
    const heatForm = page.getByRole('form', { name: 'Add a heat' });
    await heatForm.getByLabel('Heat name').fill(HEAT);
    await heatForm.getByRole('button', { name: ACE, exact: true }).click();
    await page.getByRole('button', { name: 'Add heat', exact: true }).click();
    await expect(heatForm).toBeHidden({ timeout: 15_000 });
    await page.getByRole('link', { name: `Open ${PHASE}` }).click();
    await page
      .getByRole('list', { name: `Heats of ${PHASE}` })
      .getByRole('button', { name: `Run ${HEAT}` })
      .click();
    await expect(heatOnTimer(page)).toHaveText(HEAT);

    // ── Fly: a lap, a wait longer than the gap, another lap ──────────────────────────────
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    await expect(stop).toBeVisible({ timeout: 20_000 });
    const seat = page.getByRole('listitem', { name: `Seat 1, ${ACE}` });
    const crossing = seat.getByRole('button', { name: 'Crossing for Seat 1' });
    await crossing.click();
    await expect(seat.getByText('On course')).toBeVisible();
    await crossing.click();
    await expect(lapCount(seat)).toHaveText('1');
    await page.waitForTimeout(WAIT_MS);
    // This crossing ends the wait. It starts a lap and does not end one.
    await crossing.click();
    await page.waitForTimeout(300);
    await expect(lapCount(seat)).toHaveText('1');
    await crossing.click();
    await expect(lapCount(seat)).toHaveText('2');
    await expect(
      seat.getByRole('list', { name: 'Laps for Seat 1' }).getByRole('listitem')
    ).toHaveCount(2);

    // The Director agrees: three intervals, and the middle one is the gap.
    const state = (await (await page.request.get(`/events/${eventId}/state`)).json()) as {
      races: { seats: { laps: { gap: boolean; micros: number }[] }[] }[];
    };
    const laps = state.races[0].seats[0].laps;
    expect(laps.map((lap) => lap.gap)).toEqual([false, true, false]);
    expect(laps[1].micros).toBeGreaterThanOrEqual(GAP_SECONDS * 1_000_000);

    // ── Stop, save for a look, and read it on the Marshal page ───────────────────────────
    await stop.click();
    await page.getByText('Save options').click();
    await page.getByRole('checkbox', { name: 'Needs a look' }).check();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByTestId('marshal-count')).toHaveText('1', { timeout: 15_000 });
    await pagesNav(page)
      .getByRole('link', { name: /^Marshal/ })
      .click();
    await expect(page.getByRole('heading', { name: 'Marshal', level: 1 })).toBeVisible();
    const rows = page
      .getByRole('listitem', { name: `Seat 1, ${ACE}` })
      .getByRole('table')
      .locator('tbody tr');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(0)).toContainText('Hole shot');
    await expect(rows.nth(1)).toContainText('Lap 1');
    await expect(rows.nth(2)).toContainText('Gap');
    await expect(rows.nth(2)).toContainText('No lap time: starts a new lap after a gap');
    await expect(rows.nth(3)).toContainText('Lap 2');
  } finally {
    if (eventId) await page.request.delete(`/events/${eventId}`);
    const pilots = (await (await page.request.get('/pilots')).json()) as {
      id: string;
      callsign: string;
    }[];
    for (const pilot of pilots.filter((p) => p.callsign === ACE)) {
      await page.request.delete(`/pilots/${pilot.id}`);
    }
    const formats = (await (await page.request.get('/formats')).json()) as {
      id: string;
      format: { name: string };
    }[];
    for (const saved of formats.filter((f) => f.format.name === FORMAT)) {
      await page.request.delete(`/formats/${encodeURIComponent(saved.id)}`);
    }
    if (before.event) {
      await page.request.put('/active-event', { data: { id: before.event.id } });
    }
  }
});
