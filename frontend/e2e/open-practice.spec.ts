/**
 * Open practice through the console UI: one heat of open seats that a pilot is checked in to
 * while the race runs (docs/primitives.md §5.4, §11.9).
 *
 * A person adds a pilot, creates an event, presses "Add a practice phase" and adds the heat
 * with no pilot chosen: the format ranks nobody, so "Open seats" is already on. They start
 * the race, check the pilot in to Seat 1 on the Run page, log crossings, and drop them.
 * Then, with the race saved, they edit the heat and name the pilot on Seat 1.
 *
 * Nothing is mocked: real commands to a real Director. The crossings come from the bench
 * buttons, as in `run-heat.spec.ts`.
 *
 * The worker's Director is shared, so every name here is unique and the spec deletes what it
 * made and puts the active event back.
 */
import { expect, test } from './observability.js';
import { gotoEvents, gotoPage, heatOnTimer, openPage, tickEventPilots } from './nav.js';

const STAMP = Date.now();
const EVENT = `Fly Night ${STAMP}`;
const HEAT = `Open Fly ${STAMP}`;
const ACE = `E2E-Open-${STAMP}`;

test('RD makes a practice heat of open seats and checks a pilot in while it runs', async ({
  page
}) => {
  const before = (await (await page.request.get('/active-event')).json()) as {
    event: { id: string } | null;
  };
  let eventId: string | undefined;

  try {
    // ── One pilot, and a new event ───────────────────────────────────────────────────────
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

    // ── A practice phase, and a heat in it with nobody chosen ────────────────────────────
    await openPage(page, 'Phases');
    await page.getByRole('button', { name: 'Add a practice phase' }).click();
    const form = page.getByRole('form', { name: 'Add a heat' });
    await form.getByLabel('Heat name').fill(HEAT);
    // Practice ranks nobody, so the switch is on without being touched.
    await expect(form.getByLabel('Open seats')).toBeChecked();
    await page.getByRole('button', { name: 'Add heat', exact: true }).click();
    await expect(form).toBeHidden({ timeout: 15_000 });

    // The heat is ready to race though it names no pilot, and every seat is open.
    await page.getByRole('link', { name: 'Open Practice', exact: true }).click();
    const phase = page
      .getByRole('list', { name: 'Heats of Practice' })
      .locator('li.phase')
      .filter({ hasText: HEAT });
    await expect(phase).toContainText('Ready', { timeout: 15_000 });
    await expect(
      phase.getByRole('list', { name: `Lineup of ${HEAT}` }).getByRole('listitem')
    ).toHaveCount(8);
    const made = (await (await page.request.get(`/events/${eventId}/state`)).json()) as {
      phases: { def: { label: string; kind: { Heat?: { lineup: { source: unknown }[] } } } }[];
    };
    const lineup = made.phases.find((entry) => entry.def.label === HEAT)!.def.kind.Heat!.lineup;
    expect(lineup.map((seat) => seat.source)).toEqual(Array(8).fill('Open'));

    // ── Run it. Before the race starts, nobody can be checked in. ────────────────────────
    await phase.getByRole('button', { name: `Run ${HEAT}` }).click();
    await expect(heatOnTimer(page)).toHaveText(HEAT);
    const checkIn = page.getByLabel('Check a pilot in to Seat 1');
    await expect(checkIn).toHaveCount(0);
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    await expect(stop).toBeVisible({ timeout: 20_000 });

    // ── Check the pilot in to Seat 1: the seat is theirs, and so are its laps ────────────
    await checkIn.selectOption({ label: ACE });
    const seat = page.getByRole('listitem', { name: `Seat 1, ${ACE}` });
    await expect(seat).toBeVisible({ timeout: 15_000 });
    const crossing = seat.getByRole('button', { name: 'Crossing for Seat 1' });
    const laps = seat.getByRole('list', { name: 'Laps for Seat 1' }).getByRole('listitem');
    for (let pass = 0; pass < 3; pass += 1) await crossing.click();
    // Three passes: the first starts their first lap, so at least two laps are theirs.
    await expect.poll(async () => laps.count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    await expect
      .poll(async () => {
        const state = (await (await page.request.get(`/events/${eventId}/state`)).json()) as {
          races: { seats: { holder?: string }[] }[];
        };
        return state.races[0]?.seats.filter((taken) => taken.holder !== undefined).length;
      })
      .toBe(1);

    // ── Drop them: the seat is open again, and the race is still going ───────────────────
    await page.getByRole('button', { name: `Drop ${ACE} from Seat 1` }).click();
    await expect(seat).toHaveCount(0, { timeout: 15_000 });
    await expect(checkIn).toBeVisible();
    await expect(stop).toBeVisible();

    // No wire handle is on the page.
    const text = await page.locator('body').innerText();
    for (const handle of ['bench', 'seat-1', '#1']) expect(text).not.toContain(handle);

    await stop.click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    // ── The heat was flown and saved, and can still be changed: practice ranks nobody ────
    await openPage(page, 'Phases');
    await page.getByRole('link', { name: 'Open Practice', exact: true }).click();
    await phase.getByRole('button', { name: `Edit ${HEAT}` }).click();
    const edit = page.getByRole('form', { name: `Edit ${HEAT}` });
    await expect(edit.getByLabel('Open seats')).toBeChecked();
    await edit.getByRole('button', { name: ACE, exact: true }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(edit).toBeHidden({ timeout: 15_000 });
    // The pilot is named on Seat 1 now, and the other seven seats are still open.
    const edited = phase.getByRole('list', { name: `Lineup of ${HEAT}` }).getByRole('listitem');
    await expect(edited.nth(0)).toHaveText(`Seat 1 ${ACE}`);
    await expect(edited).toHaveCount(8);
    const after = (await (await page.request.get(`/events/${eventId}/state`)).json()) as {
      phases: { def: { label: string; kind: { Heat?: { lineup: { source: unknown }[] } } } }[];
    };
    const now = after.phases.find((entry) => entry.def.label === HEAT)!.def.kind.Heat!.lineup;
    expect(now.filter((seat) => seat.source === 'Open')).toHaveLength(7);
  } finally {
    if (eventId) await page.request.delete(`/events/${eventId}`);
    const pilots = (await (await page.request.get('/pilots')).json()) as {
      id: string;
      callsign: string;
    }[];
    for (const pilot of pilots.filter((p) => p.callsign === ACE)) {
      await page.request.delete(`/pilots/${pilot.id}`);
    }
    if (before.event) {
      await page.request.put('/active-event', { data: { id: before.event.id } });
    }
  }
});
