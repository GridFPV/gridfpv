/**
 * More than one timer, through the console UI (docs/primitives.md §12.1).
 *
 * A person has three timers. On the Timers page they give each one a part: the primary, an
 * alternate and a split gate. That makes a saved timing profile. They name the split gate,
 * add a speed trap, pick mph, and see it all still there after a reload.
 *
 * A new event starts with a copy of that profile, and owns it. On the event's Details
 * page the copy is changed (the saved profile is not), saved back to Setup as a new
 * profile and over an old one, swapped for one timer alone and for a saved profile again.
 * The Seats page shows which timer is the open event's primary and which follows it.
 * Removing the primary moves the alternate up, in the saved profile and in the event. A
 * second profile is saved, switched to and back, and the first is deleted.
 *
 * Everything is the real path: the Director's real `/timing` and `/events/{id}/timing`
 * routes and the pages' own reads. Nothing is mocked. No timer answers at these
 * addresses, so this goes only as far as is honest: which timer has which part, saved and
 * shown. Passes from several timers, and a heat that follows the event's timing, are
 * tested against fake timers in `crates/app/tests/oft_link.rs` and in the engine.
 *
 * The spec also checks the display rule: no timer's id and no profile's id is on a page.
 *
 * The worker's Director is shared, so every name here is unique, and the spec puts the
 * timing profiles back as it found them.
 */
import { expect, test } from './observability.js';
import { gotoPage, openPage } from './nav.js';

const STAMP = Date.now();
const GATE = `E2E Timing Gate ${STAMP}`;
const BACKUP = `E2E Timing Backup ${STAMP}`;
const FAR = `E2E Timing Far ${STAMP}`;
const COURSE = `E2E Course ${STAMP}`;
const FIELD = `E2E Field ${STAMP}`;
const EVENT = `E2E Timing Day ${STAMP}`;
/** The discard port on this machine: nothing listens there. */
const ADDRESS = '127.0.0.1:9';

interface Profile {
  id: string;
  name: string;
  primary?: string;
  alternates: string[];
  splits: { name: string; timers: string[] }[];
  traps: { name: string; from: number; to: number; distance_mm: number }[];
  speed_unit: 'Kmh' | 'Mph';
}
interface Timing {
  active?: string;
  profiles: Profile[];
}

test('RD gives three timers their parts, names a split gate, adds a speed trap, and keeps profiles', async ({
  page
}) => {
  const timing = async (): Promise<Timing> =>
    (await (await page.request.get('/timing')).json()) as Timing;
  const inUse = async (): Promise<Profile | undefined> => {
    const now = await timing();
    return now.profiles.find((profile) => profile.id === now.active);
  };
  const before = await timing();
  const openBefore = (await (await page.request.get('/active-event')).json()) as {
    event: { id: string } | null;
  };
  const ids: Record<string, string> = {};
  let eventId: string | undefined;
  /** The event's own timing, as its snapshot gives it. */
  const eventTiming = async (): Promise<Omit<Profile, 'id' | 'name'> | undefined> =>
    (
      (await (await page.request.get(`/events/${eventId}/state`)).json()) as {
        timing?: Omit<Profile, 'id' | 'name'>;
      }
    ).timing;

  try {
    // Start from no profile in use, whatever another spec left.
    await page.request.put('/timing/active', { data: {} });
    for (const name of [GATE, BACKUP, FAR]) {
      const made = await page.request.post('/timers', {
        data: { name, kind: 'Oft', address: ADDRESS }
      });
      expect(made.ok()).toBe(true);
      ids[name] = ((await made.json()) as { id: string }).id;
    }

    await gotoPage(page, 'Timers');
    const list = page.getByRole('list', { name: 'Timers' });
    const row = (name: string) => list.getByRole('listitem', { name });
    const part = (name: string) => row(name).getByLabel(`Part of ${name}`);
    const card = page.getByTestId('timing-card');
    await expect(row(GATE)).toBeVisible();

    // ── With no profile, a timer has no part and only Primary is offered ─────────────────
    await expect(card.getByLabel('Timing profile')).toHaveValue('');
    await expect(part(GATE)).toHaveValue('none');
    await expect(part(GATE).locator('option')).toHaveText(['No part', 'Primary']);
    await expect(card.getByRole('region', { name: 'Split gates' })).toHaveCount(0);

    // ── The first part given makes a profile called Default, in use ──────────────────────
    await part(GATE).selectOption({ label: 'Primary' });
    await expect.poll(async () => (await inUse())?.primary).toBe(ids[GATE]);
    const first = await inUse();
    expect(first?.name).toBe('Default');
    await expect(part(GATE)).toHaveValue('primary');
    await expect(card.getByLabel('Timing profile').locator('option:checked')).toHaveText('Default');

    // ── An alternate, then a split gate ──────────────────────────────────────────────────
    await expect(part(BACKUP).locator('option')).toHaveText([
      'No part',
      'Primary',
      'Alternate',
      'New split gate'
    ]);
    await part(BACKUP).selectOption({ label: 'Alternate' });
    await expect.poll(async () => (await inUse())?.alternates).toEqual([ids[BACKUP]]);
    await expect(part(BACKUP)).toHaveValue('alternate');

    await part(FAR).selectOption({ label: 'New split gate' });
    await expect
      .poll(async () => (await inUse())?.splits)
      .toEqual([{ name: 'Split 1', timers: [ids[FAR]] }]);
    const gates = card.getByRole('region', { name: 'Split gates' });
    await expect(gates.getByRole('listitem')).toHaveCount(1);
    // The gate names the timer at it by the timer's name.
    await expect(gates.getByTestId('split-timers')).toHaveText(FAR);

    // ── Name the gate ────────────────────────────────────────────────────────────────────
    const gateName = gates.getByLabel('Name of split gate 1');
    await gateName.fill('Far end');
    await gateName.press('Tab');
    await expect.poll(async () => (await inUse())?.splits[0]?.name).toBe('Far end');
    // The timer's own picker now offers the gate by that name.
    await expect(part(FAR).locator('option:checked')).toHaveText('Far end');

    // ── A speed trap from the start/finish to the gate, 25 m ─────────────────────────────
    await card.getByRole('button', { name: '+ Speed trap' }).click();
    const draft = card.getByRole('listitem', { name: 'New speed trap' });
    const add = draft.getByRole('button', { name: 'Add' });
    await expect(add).toBeDisabled();
    await expect(draft.getByLabel('From gate').locator('option')).toHaveText([
      'Start/finish',
      'Far end'
    ]);
    await draft.getByLabel('Metres').fill('25');
    await expect(add).toBeEnabled();
    await add.click();
    await expect
      .poll(async () => (await inUse())?.traps)
      .toEqual([{ name: 'Speed 1', from: 0, to: 1, distance_mm: 25_000 }]);
    const traps = card.getByRole('region', { name: 'Speed traps' });
    await expect(traps.getByLabel('Metres of Speed 1')).toHaveValue('25');

    // A distance that is not a distance changes nothing.
    await traps.getByLabel('Metres of Speed 1').fill('far');
    await traps.getByLabel('Metres of Speed 1').press('Tab');
    await traps.getByLabel('Metres of Speed 1').fill('12.5');
    await traps.getByLabel('Metres of Speed 1').press('Tab');
    await expect.poll(async () => (await inUse())?.traps[0]?.distance_mm).toBe(12_500);

    // ── Speeds in mph ────────────────────────────────────────────────────────────────────
    await expect(card.getByLabel('Speed unit')).toHaveValue('Kmh');
    await card.getByLabel('Speed unit').selectOption({ label: 'mph' });
    await expect.poll(async () => (await inUse())?.speed_unit).toBe('Mph');

    // ── A reload shows all of it again ───────────────────────────────────────────────────
    await page.reload();
    await expect(part(GATE)).toHaveValue('primary');
    await expect(part(BACKUP)).toHaveValue('alternate');
    await expect(part(FAR).locator('option:checked')).toHaveText('Far end');
    await expect(card.getByLabel('Speed unit')).toHaveValue('Mph');
    await expect(card.getByLabel('Name of split gate 1')).toHaveValue('Far end');
    await expect(card.getByLabel('Metres of Speed 1')).toHaveValue('12.5');
    const body = async () => page.locator('body').innerText();
    for (const id of [...Object.values(ids), first!.id]) expect(await body()).not.toContain(id);

    // ── A new event starts with a copy of the profile ────────────────────────────────────
    await openPage(page, 'Events');
    await page
      .getByRole('button', { name: /New event/ })
      .first()
      .click();
    await page.getByRole('textbox', { name: 'Event name' }).fill(EVENT);
    await page.getByRole('button', { name: /Create & enter/ }).click();
    await expect(page.getByRole('heading', { name: EVENT, level: 1 })).toBeVisible({
      timeout: 15_000
    });
    eventId = (
      (await (await page.request.get('/active-event')).json()) as { event: { id: string } | null }
    ).event?.id;
    expect(eventId).toBeTruthy();
    const own = page.getByTestId('event-timing');
    const picker = own.getByLabel('Event timing');
    const ownPart = (name: string) => own.getByLabel(`Part of ${name}`);
    const toSetup = own.getByRole('button', { name: 'Save to Setup' });
    await expect(picker.locator('option:checked')).toHaveText('Default');
    expect((await eventTiming())?.primary).toBe(ids[GATE]);
    expect((await eventTiming())?.splits).toEqual([{ name: 'Far end', timers: [ids[FAR]] }]);
    await expect(ownPart(BACKUP)).toHaveValue('alternate');
    await expect(own.getByLabel('Name of split gate 1')).toHaveValue('Far end');
    await expect(own.getByLabel('Speed unit')).toHaveValue('Mph');
    // It is the same as the saved one, so there is nothing to save back.
    await expect(toSetup).toBeDisabled();

    // ── The Seats page follows the open event: its primary, and which timer follows it ───
    await openPage(page, 'Seats');
    await expect(page.getByTestId('timer-part')).toHaveText('Primary');
    const seatsTimer = page.getByLabel('Timer', { exact: true });
    await expect(seatsTimer.locator('option:checked')).toHaveText(`${GATE} (Primary)`);
    await seatsTimer.selectOption({ label: `${BACKUP} (Alternate)` });
    await expect(page.getByTestId('timer-part')).toHaveText('Alternate');
    await expect(page.getByTestId('timer-part')).toHaveAttribute('title', new RegExp(GATE));
    await seatsTimer.selectOption({ label: `${FAR} (Far end)` });
    await expect(page.getByTestId('timer-part')).toHaveText('Far end');
    for (const id of Object.values(ids)) expect(await body()).not.toContain(id);

    // ── The event changes its copy. The saved profile stays as it was ────────────────────
    await openPage(page, 'Details', EVENT);
    await ownPart(BACKUP).selectOption({ label: 'No part' });
    await expect.poll(async () => (await eventTiming())?.alternates).toEqual([]);
    await expect(picker.locator('option:checked')).toHaveText("This event's own");
    expect((await inUse())?.alternates).toEqual([ids[BACKUP]]);

    // ── Save it to Setup as a new profile ────────────────────────────────────────────────
    await expect(toSetup).toBeEnabled();
    await toSetup.click();
    const saveForm = page.getByRole('form', { name: 'Save timing to Setup' });
    const saveAs = await saveForm.getByLabel('Save as').locator('option').allTextContents();
    expect(saveAs[0]).toBe('A new profile');
    expect(saveAs).toContain('Over Default');
    await saveForm.getByLabel('Name', { exact: true }).fill(FIELD);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(saveForm).toBeHidden();
    await expect
      .poll(async () => (await timing()).profiles.find((p) => p.name === FIELD)?.alternates)
      .toEqual([]);
    const field = (await timing()).profiles.find((p) => p.name === FIELD);
    expect(field?.splits).toEqual([{ name: 'Far end', timers: [ids[FAR]] }]);
    // Saving does not change which profile new events start with, or the old profile.
    expect((await inUse())?.name).toBe('Default');
    expect((await inUse())?.alternates).toEqual([ids[BACKUP]]);
    // The event's timing is now the same as the new profile.
    await expect(picker.locator('option:checked')).toHaveText(FIELD);
    await expect(toSetup).toBeDisabled();

    // ── One timer alone, then a saved profile again ──────────────────────────────────────
    await picker.selectOption({ label: BACKUP });
    await expect.poll(async () => (await eventTiming())?.primary).toBe(ids[BACKUP]);
    expect((await eventTiming())?.splits).toEqual([]);
    expect((await eventTiming())?.traps).toEqual([]);
    // The unit is the event's and is kept.
    expect((await eventTiming())?.speed_unit).toBe('Mph');
    await expect(own.getByRole('region', { name: 'Split gates' })).toHaveCount(0);
    await expect(ownPart(GATE)).toHaveValue('none');

    await picker.selectOption({ label: 'Default' });
    await expect.poll(async () => (await eventTiming())?.primary).toBe(ids[GATE]);
    expect((await eventTiming())?.alternates).toEqual([ids[BACKUP]]);
    await expect(own.getByLabel('Name of split gate 1')).toHaveValue('Far end');

    // ── Save over a profile that is there ────────────────────────────────────────────────
    await own.getByLabel('Speed unit').selectOption({ label: 'km/h' });
    await expect.poll(async () => (await eventTiming())?.speed_unit).toBe('Kmh');
    await toSetup.click();
    await saveForm.getByLabel('Save as').selectOption({ label: `Over ${FIELD}` });
    await expect(saveForm.getByLabel('Name', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(saveForm).toBeHidden();
    await expect
      .poll(async () => (await timing()).profiles.find((p) => p.name === FIELD)?.speed_unit)
      .toBe('Kmh');
    expect((await timing()).profiles.find((p) => p.name === FIELD)?.alternates).toEqual([
      ids[BACKUP]
    ]);
    expect((await inUse())?.speed_unit).toBe('Mph');
    for (const id of [...Object.values(ids), first!.id, field!.id, eventId!]) {
      expect(await body()).not.toContain(id);
    }

    // ── Removing the primary moves the alternate up ──────────────────────────────────────
    await openPage(page, 'Timers');
    await row(GATE)
      .getByRole('button', { name: `Remove ${GATE}` })
      .click();
    await row(GATE).getByRole('button', { name: 'Confirm' }).click();
    await expect(row(GATE)).toHaveCount(0);
    delete ids[GATE];
    await expect.poll(async () => (await inUse())?.primary).toBe(ids[BACKUP]);
    expect((await inUse())?.alternates).toEqual([]);
    // The event's own timing loses it the same way.
    expect((await eventTiming())?.primary).toBe(ids[BACKUP]);
    expect((await eventTiming())?.alternates).toEqual([]);
    // The split gate and its trap are still measured from the start/finish.
    expect((await inUse())?.splits).toEqual([{ name: 'Far end', timers: [ids[FAR]] }]);
    expect((await inUse())?.traps).toHaveLength(1);
    await expect(part(BACKUP)).toHaveValue('primary');

    // ── A second profile: saved empty, switched to and back ──────────────────────────────
    await card.getByRole('button', { name: 'New', exact: true }).click();
    const nameForm = page.getByRole('form', { name: 'Timing profile name' });
    await nameForm.getByLabel('Name', { exact: true }).fill(COURSE);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(nameForm).toBeHidden();
    await expect
      .poll(async () => (await timing()).profiles.map((profile) => profile.name))
      .toContain(COURSE);
    // Saving another profile does not change the one in use.
    expect((await inUse())?.name).toBe('Default');

    await card.getByLabel('Timing profile').selectOption({ label: COURSE });
    await expect.poll(async () => (await inUse())?.name).toBe(COURSE);
    await expect(part(BACKUP)).toHaveValue('none');
    await expect(card.getByRole('region', { name: 'Split gates' })).toHaveCount(0);

    await card.getByLabel('Timing profile').selectOption({ label: 'Default' });
    await expect.poll(async () => (await inUse())?.name).toBe('Default');
    await expect(part(BACKUP)).toHaveValue('primary');
    await expect(card.getByLabel('Name of split gate 1')).toHaveValue('Far end');

    // ── A name another profile has is refused in the Director's words ────────────────────
    await card.getByRole('button', { name: 'Rename', exact: true }).click();
    await nameForm.getByLabel('Name', { exact: true }).fill(COURSE);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByTestId('timing-problem')).toContainText('Pick another name.');
    expect((await inUse())?.name).toBe('Default');

    // ── Delete the profile in use: one click arms the button, the second deletes ─────────
    await card.getByRole('button', { name: 'Delete Default' }).click();
    expect((await inUse())?.name).toBe('Default');
    await card.getByRole('button', { name: 'Confirm' }).click();
    await expect
      .poll(async () => (await timing()).profiles.map((profile) => profile.name))
      .not.toContain('Default');
    expect((await timing()).active).toBeUndefined();
    await expect(part(BACKUP)).toHaveValue('none');
    await expect(card.getByLabel('Timing profile')).toHaveValue('');
  } finally {
    // ── Clean up: our event, our timers, our profiles, and what was chosen before ────────
    if (eventId) await page.request.delete(`/events/${encodeURIComponent(eventId)}`);
    if (openBefore.event) {
      await page.request.put('/active-event', { data: { id: openBefore.event.id } });
    }
    const left = (await (await page.request.get('/timers')).json()) as {
      timer: { id: string; name: string };
    }[];
    for (const view of left.filter((v) => [GATE, BACKUP, FAR].includes(v.timer.name))) {
      await page.request.delete(`/timers/${encodeURIComponent(view.timer.id)}`);
    }
    const kept = new Set(before.profiles.map((profile) => profile.id));
    for (const profile of (await timing()).profiles.filter((p) => !kept.has(p.id))) {
      await page.request.delete(`/timing/profiles/${encodeURIComponent(profile.id)}`);
    }
    await page.request.put('/timing/active', {
      data: before.active ? { profile: before.active } : {}
    });
  }
});
