/**
 * The Timing card on the Event page (docs/primitives.md §12.1): the event's own timing.
 * What the picker shows for each kind of timing, what picking a timer, a saved profile or a
 * part sends, and Save to Setup, which keeps the event's timing as a saved profile and
 * never changes the event.
 *
 * Against a stand-in Director that keeps the event's timing and the saved profiles as the
 * real one does: a write is read back through the snapshot and through `GET /timing`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/svelte';
import { fireEvent, waitFor } from '@testing-library/dom';
import type {
  EventMeta,
  EventTiming,
  TimerView,
  TimingProfile,
  TimingProfileRequest,
  TimingView
} from '@gridfpv/types';
import EventPage from '../src/screens/EventPage.svelte';
import EventTimingCard from '../src/screens/EventTimingCard.svelte';
import { eventView, timerView } from './competition.js';
import { makeTestSession, openLive } from './support.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const EVENT: EventMeta = { id: 'evt-77', name: 'Club Night', created_at: 0, persistent: true };
const GATE = timerView('gate-x1y2', 'Gate', 4);
const BACKUP = timerView('backup-c3d4', 'Backup', 4);
const FAR = timerView('far-e5f6', 'Far Gate', 1);
const ALL = [GATE, BACKUP, FAR];

/** A saved profile: Gate with Backup behind it, one split gate, one trap, in mph. */
const FIELD: TimingProfile = {
  id: 'timing-field-9z8y',
  name: 'Field',
  primary: GATE.timer.id,
  alternates: [BACKUP.timer.id],
  splits: [{ name: 'Far end', timers: [FAR.timer.id] }],
  traps: [{ name: 'Straight', from: 0, to: 1, distance_mm: 25_000 }],
  speed_unit: 'Mph'
};
/** A saved profile that is one timer and nothing else. */
const GARAGE: TimingProfile = {
  id: 'timing-garage-7w6v',
  name: 'Garage',
  primary: BACKUP.timer.id,
  alternates: [],
  splits: [],
  traps: [],
  speed_unit: 'Kmh'
};
/** `FIELD` as an event holds it: the parts, with no name and no id. */
const FIELD_PARTS: EventTiming = {
  primary: GATE.timer.id,
  alternates: [BACKUP.timer.id],
  splits: [{ name: 'Far end', timers: [FAR.timer.id] }],
  traps: [{ name: 'Straight', from: 0, to: 1, distance_mm: 25_000 }],
  speed_unit: 'Mph'
};
const NOTHING: EventTiming = { alternates: [], splits: [], traps: [], speed_unit: 'Kmh' };
const only = (timer: TimerView, unit: EventTiming['speed_unit'] = 'Kmh'): EventTiming => ({
  primary: timer.timer.id,
  alternates: [],
  splits: [],
  traps: [],
  speed_unit: unit
});

/** Every raw handle in these fixtures. None may be read by a person. */
const RAW = [
  EVENT.id,
  GATE.timer.id,
  BACKUP.timer.id,
  FAR.timer.id,
  FIELD.id,
  GARAGE.id,
  'timing-made',
  'timer:',
  'profile:'
];
function expectNoRawIds() {
  const text = document.body.textContent ?? '';
  for (const raw of RAW) expect(text, raw).not.toContain(raw);
  for (const element of document.body.querySelectorAll('[aria-label], [title], [placeholder]')) {
    const words = ['aria-label', 'title', 'placeholder']
      .map((name) => element.getAttribute(name) ?? '')
      .join(' ');
    for (const raw of RAW) expect(words, raw).not.toContain(raw);
  }
}

interface Start {
  /** The event's own timing. Left out: the event has set none. */
  timing?: EventTiming;
  saved?: TimingProfile[];
  timers?: TimerView[];
}

/** Render the card (or the whole Event page) on a stand-in Director. */
async function open(start: Start = {}, page = false) {
  const state: {
    timing: EventTiming | undefined;
    saved: TimingProfile[];
    cursor: number;
    /** The Director's sentence for the next write, which it then refuses. */
    refuse?: string;
    /** The next event write is cancelled at the token prompt. */
    cancel?: boolean;
  } = {
    timing: structuredClone(start.timing),
    saved: structuredClone(start.saved ?? []),
    cursor: 1
  };
  let made = 0;
  const check = () => {
    if (state.refuse) {
      const said = state.refuse;
      state.refuse = undefined;
      throw new Error(said);
    }
  };
  const snapshot = () =>
    eventView({
      cursor: state.cursor,
      ...(state.timing ? { timing: structuredClone(state.timing) } : {})
    });
  const setEventTiming = vi.fn(async (_event: string, timing: EventTiming) => {
    check();
    if (state.cancel) {
      state.cancel = false;
      return undefined;
    }
    state.timing = structuredClone(timing);
    state.cursor += 1;
    return { cursor: state.cursor };
  });
  const getTiming = vi.fn(
    async (): Promise<TimingView> => ({
      ...(state.timing ? { event: structuredClone(state.timing) } : {}),
      profiles: structuredClone(state.saved)
    })
  );
  const { live } = await openLive(
    snapshot(),
    {
      getEventState: vi.fn(async () => snapshot()),
      listTimers: vi.fn(async () => start.timers ?? ALL),
      getTiming,
      setEventTiming
    },
    EVENT.id
  );
  const createTimingProfileImpl = vi.fn(async (_base: string, request: TimingProfileRequest) => {
    check();
    made += 1;
    const saved: TimingProfile = { id: `timing-made-${made}`, ...structuredClone(request) };
    state.saved.push(saved);
    return saved;
  });
  const updateTimingProfileImpl = vi.fn(
    async (_base: string, id: string, request: TimingProfileRequest) => {
      check();
      const saved: TimingProfile = { id, ...structuredClone(request) };
      state.saved = state.saved.map((profile) => (profile.id === id ? saved : profile));
      return saved;
    }
  );
  const { session } = makeTestSession({
    event: EVENT,
    createTimingProfileImpl,
    updateTimingProfileImpl
  });
  if (page) render(EventPage, { session, event: EVENT, live });
  else render(EventTimingCard, { session, live });
  return {
    state,
    live,
    setEventTiming,
    getTiming,
    createTimingProfileImpl,
    updateTimingProfileImpl
  };
}

const card = () => within(screen.getByTestId('event-timing'));
const picker = () => card().getByLabelText('Event timing') as HTMLSelectElement;
const saveButton = () => card().getByRole('button', { name: 'Save to Setup' });
const optionTexts = (select: HTMLSelectElement) =>
  [...select.options].map((option) => option.textContent?.trim());
/** The picker's options under their group headings, as a person reads the list. */
const grouped = (select: HTMLSelectElement) =>
  [...select.children].map((child) =>
    child instanceof HTMLOptGroupElement
      ? { [child.label]: [...child.children].map((option) => option.textContent?.trim()) }
      : child.textContent?.trim()
  );
const choose = (select: HTMLElement, value: string) =>
  fireEvent.change(select, { target: { value } });
/** What the n-th write of the event's timing sent, with the event it was sent for. */
const sentTiming = (setEventTiming: ReturnType<typeof vi.fn>, call = 0): EventTiming => {
  expect(setEventTiming.mock.calls[call][0]).toBe(EVENT.id);
  return setEventTiming.mock.calls[call][1] as EventTiming;
};

describe('what the event’s Timing card shows', () => {
  it('is on the Event page', async () => {
    await open({ timing: only(GATE) }, true);
    expect(picker()).toHaveValue(`timer:${GATE.timer.id}`);
    expectNoRawIds();
  });

  it('for an event with no timing: "No timer", every timer and every saved profile to pick from', async () => {
    await open({ saved: [FIELD, GARAGE] });
    expect(picker()).toHaveValue('');
    expect(picker().selectedOptions[0]).toHaveTextContent('No timer');
    expect(grouped(picker())).toEqual([
      'No timer',
      { 'One timer': ['Gate', 'Backup', 'Far Gate'] },
      { 'Saved profiles': ['Field', 'Garage'] }
    ]);
    // Nothing to save, no unit to pick, no parts and no gates.
    expect(saveButton()).toBeDisabled();
    expect(card().queryByLabelText('Speed unit')).toBeNull();
    expect(card().queryByRole('list', { name: 'Timer parts' })).toBeNull();
    expect(card().queryByRole('region', { name: 'Split gates' })).toBeNull();
    expect(screen.queryByTestId('event-timing-problem')).toBeNull();
    expectNoRawIds();
  });

  it('a timing with no primary is empty too, whatever the snapshot says beside it', async () => {
    await open({ timing: { ...NOTHING, speed_unit: 'Mph', seats: [] } });
    expect(picker()).toHaveValue('');
    expect(saveButton()).toBeDisabled();
    expect(card().queryByLabelText('Speed unit')).toBeNull();
  });

  it('leaves out a heading with nothing under it', async () => {
    await open({ timers: [] });
    expect(grouped(picker())).toEqual(['No timer']);
    cleanup();
    await open({ timers: [GATE] });
    expect(grouped(picker())).toEqual(['No timer', { 'One timer': ['Gate'] }]);
  });

  it('for an event on one timer: that timer, by name, and its timing can be saved', async () => {
    await open({ timing: only(GATE), saved: [FIELD, GARAGE] });
    expect(picker()).toHaveValue(`timer:${GATE.timer.id}`);
    expect(picker().selectedOptions[0]).toHaveTextContent(/^Gate$/);
    expect(optionTexts(picker())).not.toContain("This event's own");
    expect(saveButton()).toBeEnabled();
    expect(card().getByLabelText('Speed unit')).toHaveValue('Kmh');
    expectNoRawIds();
  });

  it('with only one timer added there is no list of parts to pick', async () => {
    await open({ timing: only(GATE), timers: [GATE] });
    expect(picker()).toHaveValue(`timer:${GATE.timer.id}`);
    expect(card().queryByRole('list', { name: 'Timer parts' })).toBeNull();
  });

  it('with more than one timer, lists each by name with its part', async () => {
    await open({ timing: FIELD_PARTS });
    const parts = within(card().getByRole('list', { name: 'Timer parts' }));
    expect(parts.getAllByRole('listitem').map((item) => item.getAttribute('aria-label'))).toEqual([
      'Gate',
      'Backup',
      'Far Gate'
    ]);
    expect(parts.getByLabelText('Part of Gate')).toHaveValue('primary');
    expect(parts.getByLabelText('Part of Backup')).toHaveValue('alternate');
    expect(parts.getByLabelText('Part of Far Gate')).toHaveValue('split:0');
    expect(optionTexts(parts.getByLabelText('Part of Backup') as HTMLSelectElement)).toEqual([
      'No part',
      'Primary',
      'Alternate',
      'Far end',
      'New split gate'
    ]);
    // The primary can only be left or kept: another part needs another primary first.
    expect(optionTexts(parts.getByLabelText('Part of Gate') as HTMLSelectElement)).toEqual([
      'No part',
      'Primary'
    ]);
    expectNoRawIds();
  });

  it('for a timing that is the same as a saved profile: that profile, and nothing to save', async () => {
    await open({ timing: FIELD_PARTS, saved: [GARAGE, FIELD] });
    expect(picker()).toHaveValue(`profile:${FIELD.id}`);
    expect(picker().selectedOptions[0]).toHaveTextContent(/^Field$/);
    expect(optionTexts(picker())).not.toContain("This event's own");
    expect(saveButton()).toBeDisabled();
    expect(saveButton()).toHaveAttribute('title', 'The same as Field.');
    expect(card().getByLabelText('Speed unit')).toHaveValue('Mph');
    expectNoRawIds();
  });

  it('is still the same as the profile with the seats the Director keeps beside the timing', async () => {
    await open({ timing: { ...FIELD_PARTS, seats: ['a', 'b', 'c', 'd'] }, saved: [FIELD] });
    expect(picker()).toHaveValue(`profile:${FIELD.id}`);
    expect(saveButton()).toBeDisabled();
  });

  it('one timer that a saved profile also is shows as the profile', async () => {
    await open({ timing: only(BACKUP), saved: [GARAGE] });
    expect(picker()).toHaveValue(`profile:${GARAGE.id}`);
    expect(saveButton()).toBeDisabled();
    expect(saveButton()).toHaveAttribute('title', 'The same as Garage.');
  });

  it('for a mix that is neither one timer nor a saved profile: "This event’s own"', async () => {
    // The saved profile with the unit changed: the event's own now.
    await open({ timing: { ...FIELD_PARTS, speed_unit: 'Kmh' }, saved: [FIELD, GARAGE] });
    expect(picker()).toHaveValue('own');
    expect(grouped(picker())).toEqual([
      'No timer',
      "This event's own",
      { 'One timer': ['Gate', 'Backup', 'Far Gate'] },
      { 'Saved profiles': ['Field', 'Garage'] }
    ]);
    expect(saveButton()).toBeEnabled();
    expect(saveButton().getAttribute('title')).not.toContain('The same as');
    expectNoRawIds();
  });

  it('shows the split gates and traps of the event’s timing, with timers by name', async () => {
    await open({ timing: FIELD_PARTS });
    const gate = card().getByRole('listitem', { name: 'Far end' });
    expect(within(gate).getByLabelText('Name of split gate 1')).toHaveValue('Far end');
    expect(within(gate).getByTestId('split-timers')).toHaveTextContent(/^Far Gate$/);
    expect(card().getByLabelText('Name of speed trap 1')).toHaveValue('Straight');
    expect(card().getByLabelText('Metres of Straight')).toHaveValue('25');
    expectNoRawIds();
  });
});

describe('changing the event’s timing', () => {
  it('picking a timer makes it the event’s one timer', async () => {
    const { setEventTiming, state } = await open({ saved: [FIELD] });
    await choose(picker(), `timer:${BACKUP.timer.id}`);
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    expect(sentTiming(setEventTiming)).toStrictEqual(only(BACKUP));
    // Read back from the Director.
    await waitFor(() => expect(picker()).toHaveValue(`timer:${BACKUP.timer.id}`));
    expect(state.timing).toEqual(only(BACKUP));
    expect(screen.queryByTestId('event-timing-problem')).toBeNull();
    expectNoRawIds();
  });

  it('picking a timer drops the alternates, gates and traps, and keeps the speed unit', async () => {
    const { setEventTiming } = await open({ timing: FIELD_PARTS, saved: [FIELD] });
    await choose(picker(), `timer:${FAR.timer.id}`);
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    expect(sentTiming(setEventTiming)).toStrictEqual(only(FAR, 'Mph'));
    await waitFor(() => expect(picker()).toHaveValue(`timer:${FAR.timer.id}`));
    expect(card().queryByRole('listitem', { name: 'Far end' })).toBeNull();
  });

  it('picking a saved profile sends a copy of its parts, with no name and no id', async () => {
    const { setEventTiming, updateTimingProfileImpl, createTimingProfileImpl, state } = await open({
      timing: only(GATE),
      saved: [GARAGE, FIELD]
    });
    await choose(picker(), `profile:${FIELD.id}`);
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    const sent = sentTiming(setEventTiming);
    expect(sent).toStrictEqual(FIELD_PARTS);
    expect(Object.keys(sent).sort()).toEqual([
      'alternates',
      'primary',
      'speed_unit',
      'splits',
      'traps'
    ]);
    expect(JSON.stringify(sent)).not.toContain(FIELD.id);
    expect(JSON.stringify(sent)).not.toContain('"name":"Field"');
    await waitFor(() => expect(picker()).toHaveValue(`profile:${FIELD.id}`));
    // The saved profiles are untouched.
    expect(updateTimingProfileImpl).not.toHaveBeenCalled();
    expect(createTimingProfileImpl).not.toHaveBeenCalled();
    expect(state.saved).toEqual([GARAGE, FIELD]);
  });

  it('picking a saved profile with no primary leaves the event with no timer', async () => {
    const empty: TimingProfile = { id: 'timing-empty-1q2w', name: 'Blank', ...NOTHING };
    const { setEventTiming } = await open({ timing: only(GATE), saved: [empty] });
    await choose(picker(), `profile:${empty.id}`);
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    const sent = sentTiming(setEventTiming);
    expect(sent).toStrictEqual(NOTHING);
    expect('primary' in sent).toBe(false);
    await waitFor(() => expect(picker()).toHaveValue(''));
  });

  it('picking "No timer" clears every part and keeps the speed unit', async () => {
    const { setEventTiming } = await open({ timing: FIELD_PARTS });
    await choose(picker(), '');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    const sent = sentTiming(setEventTiming);
    expect(sent).toStrictEqual({ ...NOTHING, speed_unit: 'Mph' });
    expect('primary' in sent).toBe(false);
    await waitFor(() => expect(picker()).toHaveValue(''));
    expect(card().queryByRole('list', { name: 'Timer parts' })).toBeNull();
  });

  it('picking what is already picked sends nothing', async () => {
    const { setEventTiming } = await open({ timing: only(GATE) });
    await choose(picker(), `timer:${GATE.timer.id}`);
    expect(setEventTiming).not.toHaveBeenCalled();
    cleanup();
    const own = await open({ timing: { ...FIELD_PARTS, speed_unit: 'Kmh' }, saved: [FIELD] });
    await choose(picker(), 'own');
    expect(own.setEventTiming).not.toHaveBeenCalled();
  });

  it('picking a part for a timer sends the whole timing with that part changed', async () => {
    const { setEventTiming } = await open({ timing: only(GATE) });
    const parts = () => within(card().getByRole('list', { name: 'Timer parts' }));
    await choose(parts().getByLabelText('Part of Backup'), 'alternate');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    expect(sentTiming(setEventTiming)).toStrictEqual({
      ...only(GATE),
      alternates: [BACKUP.timer.id]
    });
    await waitFor(() => expect(parts().getByLabelText('Part of Backup')).toHaveValue('alternate'));
    // No longer one timer, and no saved profile: the event's own.
    expect(picker()).toHaveValue('own');

    // Nothing else can be changed until the write has landed.
    await waitFor(() => expect(parts().getByLabelText('Part of Far Gate')).toBeEnabled());
    await choose(parts().getByLabelText('Part of Far Gate'), 'split:new');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(2));
    expect(sentTiming(setEventTiming, 1)).toStrictEqual({
      ...only(GATE),
      alternates: [BACKUP.timer.id],
      splits: [{ name: 'Split 1', timers: [FAR.timer.id] }]
    });
    await waitFor(() => expect(parts().getByLabelText('Part of Far Gate')).toHaveValue('split:0'));
    expectNoRawIds();
  });

  it('making an alternate the primary swaps the two', async () => {
    const { setEventTiming } = await open({ timing: FIELD_PARTS });
    await choose(card().getByLabelText('Part of Backup'), 'primary');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    expect(sentTiming(setEventTiming)).toStrictEqual({
      ...FIELD_PARTS,
      primary: BACKUP.timer.id,
      alternates: [GATE.timer.id]
    });
  });

  it('never sends back the seats the Director keeps beside the timing', async () => {
    const { setEventTiming } = await open({
      timing: { ...only(GATE), seats: ['red', 'blue'] }
    });
    await choose(card().getByLabelText('Part of Backup'), 'alternate');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    const sent = sentTiming(setEventTiming);
    expect('seats' in sent).toBe(false);
    expect(sent).toStrictEqual({ ...only(GATE), alternates: [BACKUP.timer.id] });
  });

  it('sets the unit speeds are shown in', async () => {
    const { setEventTiming } = await open({ timing: FIELD_PARTS, saved: [FIELD] });
    const unit = card().getByLabelText('Speed unit') as HTMLSelectElement;
    expect(optionTexts(unit)).toEqual(['km/h', 'mph']);
    await choose(unit, 'Kmh');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    expect(sentTiming(setEventTiming)).toStrictEqual({ ...FIELD_PARTS, speed_unit: 'Kmh' });
    // It is no longer the saved profile.
    await waitFor(() => expect(picker()).toHaveValue('own'));
    await waitFor(() => expect(saveButton()).toBeEnabled());
  });

  it('renames a split gate in the event, with no name of a profile sent', async () => {
    const { setEventTiming, updateTimingProfileImpl } = await open({
      timing: FIELD_PARTS,
      saved: [FIELD]
    });
    await choose(card().getByLabelText('Name of split gate 1'), 'Back straight');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    const sent = sentTiming(setEventTiming);
    expect(sent).toStrictEqual({
      ...FIELD_PARTS,
      splits: [{ name: 'Back straight', timers: [FAR.timer.id] }]
    });
    expect('name' in sent).toBe(false);
    expect(updateTimingProfileImpl).not.toHaveBeenCalled();
  });

  it('puts back a trap change that would not hold together, and says why on its row', async () => {
    const { setEventTiming, state } = await open({ timing: FIELD_PARTS });
    const to = card().getByLabelText('To gate of Straight') as HTMLSelectElement;
    expect(to.value).toBe('1');
    await choose(to, '0');
    await waitFor(() => expect(card().getByLabelText('To gate of Straight')).not.toBe(to));
    expect((card().getByLabelText('To gate of Straight') as HTMLSelectElement).value).toBe('1');
    const straight = card().getByRole('listitem', { name: 'Straight' });
    const why = within(straight).getByTestId('trap-trouble');
    expect(why).toHaveTextContent(/^Pick two different gates\.$/);
    expect(why).toHaveAttribute('role', 'status');

    const metres = card().getByLabelText('Metres of Straight');
    await choose(metres, 'far');
    await waitFor(() => expect(card().getByLabelText('Metres of Straight')).not.toBe(metres));
    expect(card().getByLabelText('Metres of Straight')).toHaveValue('25');
    expect(card().getByTestId('trap-trouble')).toHaveTextContent(/^Give the distance in metres\.$/);
    expect(setEventTiming).not.toHaveBeenCalled();
    expect(state.timing).toEqual(FIELD_PARTS);

    // A change that is saved takes the sentence away.
    await choose(card().getByLabelText('Metres of Straight'), '30');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    expect(sentTiming(setEventTiming).traps).toEqual([
      { name: 'Straight', from: 0, to: 1, distance_mm: 30_000 }
    ]);
    await waitFor(() => expect(card().queryByTestId('trap-trouble')).toBeNull());
    await waitFor(() => expect(card().getByLabelText('Metres of Straight')).toHaveValue('30'));
    expectNoRawIds();
  });

  it('puts an emptied gate or trap name back to the saved one', async () => {
    const { setEventTiming } = await open({ timing: FIELD_PARTS });
    const gate = card().getByLabelText('Name of split gate 1');
    await choose(gate, '  ');
    await waitFor(() => expect(card().getByLabelText('Name of split gate 1')).not.toBe(gate));
    expect(card().getByLabelText('Name of split gate 1')).toHaveValue('Far end');
    const trap = card().getByLabelText('Name of speed trap 1');
    await choose(trap, '');
    await waitFor(() => expect(card().getByLabelText('Name of speed trap 1')).not.toBe(trap));
    expect(card().getByLabelText('Name of speed trap 1')).toHaveValue('Straight');
    expect(setEventTiming).not.toHaveBeenCalled();
    expect(card().queryByTestId('trap-trouble')).toBeNull();
  });

  it('puts a gate’s name and a trap’s distance back when the Director refuses the change', async () => {
    const { setEventTiming, state } = await open({ timing: FIELD_PARTS });
    const gate = card().getByLabelText('Name of split gate 1');
    state.refuse = 'A race is running on Gate. Stop it first.';
    await choose(gate, 'Hill');
    expect(await screen.findByTestId('event-timing-problem')).toHaveTextContent(
      'A race is running on Gate. Stop it first.'
    );
    await waitFor(() => expect(card().getByLabelText('Name of split gate 1')).not.toBe(gate));
    await waitFor(() => expect(card().getByLabelText('Name of split gate 1')).toBeEnabled());
    expect(card().getByLabelText('Name of split gate 1')).toHaveValue('Far end');

    const metres = card().getByLabelText('Metres of Straight');
    state.refuse = 'A race is running on Gate. Stop it first.';
    await choose(metres, '30');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(card().getByLabelText('Metres of Straight')).not.toBe(metres));
    await waitFor(() => expect(card().getByLabelText('Metres of Straight')).toBeEnabled());
    expect(card().getByLabelText('Metres of Straight')).toHaveValue('25');
    // The Director's sentence is in the banner; the row itself has nothing to add.
    expect(card().queryByTestId('trap-trouble')).toBeNull();
    expect(state.timing).toEqual(FIELD_PARTS);
  });

  it('removes a split gate in two steps, with the trap that used it', async () => {
    const { setEventTiming } = await open({ timing: FIELD_PARTS });
    const gate = card().getByRole('listitem', { name: 'Far end' });
    await fireEvent.click(within(gate).getByRole('button', { name: 'Remove Far end' }));
    expect(setEventTiming).not.toHaveBeenCalled();
    await fireEvent.click(within(gate).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    expect(sentTiming(setEventTiming)).toStrictEqual({ ...FIELD_PARTS, splits: [], traps: [] });
  });

  it('shows the Director’s sentence when a change is refused, and puts the picker back', async () => {
    const { setEventTiming, state } = await open({ timing: only(GATE), saved: [FIELD] });
    state.refuse = 'A race is running on Gate. Stop it first.';
    await choose(picker(), `profile:${FIELD.id}`);
    const problem = await screen.findByTestId('event-timing-problem');
    expect(problem).toHaveTextContent('The timing was not changed.');
    expect(problem).toHaveTextContent('A race is running on Gate. Stop it first.');
    expect(setEventTiming).toHaveBeenCalledTimes(1);
    expect(state.timing).toEqual(only(GATE));
    await waitFor(() => expect(picker()).toHaveValue(`timer:${GATE.timer.id}`));
    expectNoRawIds();

    // The next change that works clears it.
    await choose(picker(), `timer:${BACKUP.timer.id}`);
    await waitFor(() => expect(picker()).toHaveValue(`timer:${BACKUP.timer.id}`));
    expect(screen.queryByTestId('event-timing-problem')).toBeNull();
  });

  it('puts a part picker back when its change is refused', async () => {
    const { state } = await open({ timing: only(GATE) });
    state.refuse = 'Backup is not connected.';
    await choose(card().getByLabelText('Part of Backup'), 'alternate');
    expect(await screen.findByTestId('event-timing-problem')).toHaveTextContent(
      'Backup is not connected.'
    );
    await waitFor(() => expect(card().getByLabelText('Part of Backup')).toHaveValue('none'));
  });

  it('a change cancelled at the token prompt changes nothing and shows no problem', async () => {
    const { setEventTiming, state } = await open({ timing: only(GATE) });
    state.cancel = true;
    await choose(picker(), `timer:${BACKUP.timer.id}`);
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(picker()).toHaveValue(`timer:${GATE.timer.id}`));
    expect(screen.queryByTestId('event-timing-problem')).toBeNull();
    expect(state.timing).toEqual(only(GATE));
  });
});

describe('Save to Setup', () => {
  const dialog = () => screen.getByRole('form', { name: 'Save timing to Setup' });
  const footerSave = () => screen.getByRole('button', { name: 'Save' });
  /** The event's own mix: the saved profile, in km/h. */
  const OWN: EventTiming = { ...FIELD_PARTS, speed_unit: 'Kmh' };

  it('saves the event’s timing as a new profile by name, and does not change the event', async () => {
    const { createTimingProfileImpl, updateTimingProfileImpl, setEventTiming, state } = await open({
      timing: { ...OWN, seats: ['a', 'b'] },
      saved: [FIELD]
    });
    await fireEvent.click(saveButton());
    const form = dialog();
    const saveAs = within(form).getByLabelText('Save as') as HTMLSelectElement;
    expect(optionTexts(saveAs)).toEqual(['A new profile', 'Over Field']);
    expect(saveAs).toHaveValue('');
    // A new profile needs a name.
    expect(footerSave()).toBeDisabled();
    await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: '   ' } });
    expect(footerSave()).toBeDisabled();
    await fireEvent.input(within(form).getByLabelText('Name'), {
      target: { value: '  Club field ' }
    });
    expectNoRawIds();
    await fireEvent.click(footerSave());

    await waitFor(() => expect(createTimingProfileImpl).toHaveBeenCalledTimes(1));
    const request = createTimingProfileImpl.mock.calls[0][1];
    // The name typed, trimmed, and the event's parts: no seats, no id.
    expect(request).toStrictEqual({ ...OWN, name: 'Club field' });
    expect(updateTimingProfileImpl).not.toHaveBeenCalled();
    expect(setEventTiming).not.toHaveBeenCalled();
    expect(state.timing).toEqual({ ...OWN, seats: ['a', 'b'] });

    // The dialog closes, the card says so, and the event's timing now matches what was saved.
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'Save timing to Setup' })).toBeNull()
    );
    expect(card().getByRole('status')).toHaveTextContent('Saved as Club field.');
    await waitFor(() => expect(picker().selectedOptions[0]).toHaveTextContent(/^Club field$/));
    expect(optionTexts(picker())).not.toContain("This event's own");
    expect(saveButton()).toBeDisabled();
    expect(saveButton()).toHaveAttribute('title', 'The same as Club field.');
    expectNoRawIds();
  });

  it('submitting the form saves too', async () => {
    const { createTimingProfileImpl } = await open({ timing: only(GATE) });
    await fireEvent.click(saveButton());
    await fireEvent.input(within(dialog()).getByLabelText('Name'), {
      target: { value: 'Solo' }
    });
    await fireEvent.submit(dialog());
    await waitFor(() => expect(createTimingProfileImpl).toHaveBeenCalledTimes(1));
    expect(createTimingProfileImpl.mock.calls[0][1]).toStrictEqual({ ...only(GATE), name: 'Solo' });
  });

  it('saves over a profile that is there, keeping that profile’s name', async () => {
    const { createTimingProfileImpl, updateTimingProfileImpl, setEventTiming, state } = await open({
      timing: OWN,
      saved: [GARAGE, FIELD]
    });
    await fireEvent.click(saveButton());
    const form = dialog();
    expect(optionTexts(within(form).getByLabelText('Save as') as HTMLSelectElement)).toEqual([
      'A new profile',
      'Over Garage',
      'Over Field'
    ]);
    await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: 'Ignored' } });
    await choose(within(form).getByLabelText('Save as'), GARAGE.id);
    // Nothing to name: it keeps the name it has.
    expect(within(form).queryByLabelText('Name')).toBeNull();
    expect(footerSave()).toBeEnabled();
    await fireEvent.click(footerSave());

    await waitFor(() => expect(updateTimingProfileImpl).toHaveBeenCalledTimes(1));
    const [, id, request] = updateTimingProfileImpl.mock.calls[0];
    expect(id).toBe(GARAGE.id);
    expect(request).toStrictEqual({ ...OWN, name: 'Garage' });
    expect(createTimingProfileImpl).not.toHaveBeenCalled();
    expect(setEventTiming).not.toHaveBeenCalled();
    expect(state.timing).toEqual(OWN);
    // The other profile is untouched.
    expect(state.saved).toEqual([{ id: GARAGE.id, ...OWN, name: 'Garage' }, FIELD]);

    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'Save timing to Setup' })).toBeNull()
    );
    expect(card().getByRole('status')).toHaveTextContent('Saved as Garage.');
    await waitFor(() => expect(picker()).toHaveValue(`profile:${GARAGE.id}`));
    expect(saveButton()).toBeDisabled();
    expectNoRawIds();
  });

  it('cannot be opened when the event’s timing is the same as a saved profile, or empty', async () => {
    await open({ timing: FIELD_PARTS, saved: [FIELD] });
    expect(saveButton()).toBeDisabled();
    cleanup();
    await open({ saved: [FIELD] });
    expect(saveButton()).toBeDisabled();
  });

  it('shows the Director’s sentence when the save is refused, and keeps the dialog open', async () => {
    const { state, createTimingProfileImpl } = await open({ timing: only(GATE), saved: [FIELD] });
    await fireEvent.click(saveButton());
    await fireEvent.input(within(dialog()).getByLabelText('Name'), {
      target: { value: 'Field' }
    });
    state.refuse = 'A timing profile is already called Field.';
    await fireEvent.click(footerSave());
    const alert = await within(dialog()).findByText('A timing profile is already called Field.');
    expect(alert).toBeVisible();
    expect(dialog()).toHaveTextContent('The profile was not saved.');
    expect(card().queryByRole('status')).toBeNull();
    expect(screen.queryByTestId('event-timing-problem')).toBeNull();
    expect(state.saved).toEqual([FIELD]);

    // Another name goes through.
    await fireEvent.input(within(dialog()).getByLabelText('Name'), {
      target: { value: 'Field 2' }
    });
    await fireEvent.click(footerSave());
    await waitFor(() => expect(createTimingProfileImpl).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'Save timing to Setup' })).toBeNull()
    );
    expect(card().getByRole('status')).toHaveTextContent('Saved as Field 2.');
  });

  it('stops saying "Saved as" at the next change to the event’s timing', async () => {
    const { createTimingProfileImpl, setEventTiming } = await open({ timing: only(GATE) });
    await fireEvent.click(saveButton());
    await fireEvent.input(within(dialog()).getByLabelText('Name'), { target: { value: 'Solo' } });
    await fireEvent.click(footerSave());
    await waitFor(() => expect(createTimingProfileImpl).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(card().getByRole('status')).toHaveTextContent(/^Saved as Solo\.$/));
    // The event's timing changes: it is no longer what was saved as Solo.
    await waitFor(() => expect(card().getByLabelText('Speed unit')).toBeEnabled());
    await choose(card().getByLabelText('Speed unit'), 'Mph');
    await waitFor(() => expect(setEventTiming).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(card().queryByRole('status')).toBeNull());
    expect(screen.getByTestId('event-timing')).not.toHaveTextContent('Saved as');
  });

  it('goes back to "A new profile" when the profile picked to save over is deleted meanwhile', async () => {
    const { state, live, createTimingProfileImpl, updateTimingProfileImpl } = await open({
      timing: OWN,
      saved: [GARAGE, FIELD]
    });
    await fireEvent.click(saveButton());
    const saveAs = () => within(dialog()).getByLabelText('Save as') as HTMLSelectElement;
    await choose(saveAs(), GARAGE.id);
    expect(within(dialog()).queryByLabelText('Name')).toBeNull();
    expect(footerSave()).toBeEnabled();

    // Garage is deleted on another screen, and this one reads the saved profiles again.
    state.saved = state.saved.filter((profile) => profile.id !== GARAGE.id);
    await live.reloadTimers();
    await waitFor(() => expect(optionTexts(saveAs())).toEqual(['A new profile', 'Over Field']));
    await waitFor(() => expect(saveAs()).toHaveValue(''));
    // A new profile needs a name, so Save waits for one instead of doing nothing.
    const name = await within(dialog()).findByLabelText('Name');
    expect(name).toHaveValue('');
    expect(footerSave()).toBeDisabled();
    await fireEvent.input(name, { target: { value: 'Shed' } });
    expect(footerSave()).toBeEnabled();
    await fireEvent.click(footerSave());
    await waitFor(() => expect(createTimingProfileImpl).toHaveBeenCalledTimes(1));
    expect(createTimingProfileImpl.mock.calls[0][1]).toStrictEqual({ ...OWN, name: 'Shed' });
    expect(updateTimingProfileImpl).not.toHaveBeenCalled();
    await waitFor(() => expect(card().getByRole('status')).toHaveTextContent('Saved as Shed.'));
    expectNoRawIds();
  });

  it('keeps the profile picked to save over while it is still there', async () => {
    const { state, live } = await open({ timing: OWN, saved: [GARAGE, FIELD] });
    await fireEvent.click(saveButton());
    const saveAs = () => within(dialog()).getByLabelText('Save as') as HTMLSelectElement;
    await choose(saveAs(), GARAGE.id);
    // Another profile goes; the one picked stays picked.
    state.saved = state.saved.filter((profile) => profile.id !== FIELD.id);
    await live.reloadTimers();
    await waitFor(() => expect(optionTexts(saveAs())).toEqual(['A new profile', 'Over Garage']));
    expect(saveAs()).toHaveValue(GARAGE.id);
    expect(footerSave()).toBeEnabled();
  });

  it('Cancel closes the dialog and saves nothing', async () => {
    const { createTimingProfileImpl, updateTimingProfileImpl } = await open({
      timing: only(GATE),
      saved: [FIELD]
    });
    await fireEvent.click(saveButton());
    await fireEvent.input(within(dialog()).getByLabelText('Name'), { target: { value: 'Solo' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'Save timing to Setup' })).toBeNull();
    expect(createTimingProfileImpl).not.toHaveBeenCalled();
    expect(updateTimingProfileImpl).not.toHaveBeenCalled();
    // Opened again, it starts clean.
    await fireEvent.click(saveButton());
    expect(within(dialog()).getByLabelText('Name')).toHaveValue('');
    expect(within(dialog()).getByLabelText('Save as')).toHaveValue('');
  });
});

describe('the clock warning beside a timer’s part', () => {
  const WARNED = 'Clock only known to within 12 ms. Split times and speeds may be off.';
  const partRow = (name: string) =>
    within(card().getByRole('list', { name: 'Timer parts' })).getByRole('listitem', { name });
  const mark = (name: string) => within(partRow(name)).queryByTestId('clock-warning');
  const withClocks = (gate?: number, backup?: number, far?: number): TimerView[] => [
    timerView(GATE.timer.id, 'Gate', 4, { clock_error_micros: gate }),
    timerView(BACKUP.timer.id, 'Backup', 4, { clock_error_micros: backup }),
    timerView(FAR.timer.id, 'Far Gate', 1, { clock_error_micros: far })
  ];

  it('marks each timer of the timing whose clock is unmeasured or poorly known, words in the tooltip', async () => {
    await open({ timing: FIELD_PARTS, timers: withClocks(300, undefined, 12_000) });
    expect(mark('Gate')).toBeNull();
    expect(mark('Backup')).toHaveAttribute('title', 'Clock not measured yet.');
    expect(mark('Far Gate')).toHaveAttribute('title', WARNED);
    expect(mark('Far Gate')).toHaveAccessibleName(WARNED);
    // A mark, not a sentence on the page.
    expect(card().queryByText(/Clock/)).toBeNull();
    expectNoRawIds();
  });

  it('marks nothing when every clock is known well enough', async () => {
    await open({ timing: FIELD_PARTS, timers: withClocks(300, 5_000, 0) });
    expect(card().queryByTestId('clock-warning')).toBeNull();
  });

  it('does not mark a timer that has no part in the timing', async () => {
    const two: EventTiming = { ...only(GATE), alternates: [BACKUP.timer.id] };
    await open({ timing: two, timers: withClocks(undefined, undefined, undefined) });
    expect(mark('Gate')).not.toBeNull();
    expect(mark('Backup')).not.toBeNull();
    expect(mark('Far Gate')).toBeNull();
  });

  it('does not mark a timer that times the event alone', async () => {
    await open({ timing: only(GATE), timers: withClocks(undefined, undefined, 90_000) });
    expect(card().getByRole('list', { name: 'Timer parts' })).toBeVisible();
    expect(card().queryByTestId('clock-warning')).toBeNull();
  });

  it('does not mark a timer that is not connected', async () => {
    const down = withClocks(300, undefined, undefined);
    down[1] = { ...down[1], status: { connected: false, seats: [] } };
    await open({ timing: FIELD_PARTS, timers: down });
    expect(mark('Backup')).toBeNull();
    expect(mark('Far Gate')).not.toBeNull();
  });
});
