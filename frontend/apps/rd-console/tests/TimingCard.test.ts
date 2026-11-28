/**
 * Each timer's part and the Timing card on the Timers page (docs/primitives.md §12.1),
 * against a stand-in Director that keeps the timing profiles as the real one does: the
 * first profile saved is put in use, and every change is read back.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/svelte';
import { fireEvent, waitFor } from '@testing-library/dom';
import type {
  TimerView,
  TimingProfile,
  TimingProfileRequest,
  TimingProfiles
} from '@gridfpv/types';
import TimersPage from '../src/screens/TimersPage.svelte';
import { timerView } from './competition.js';
import { makeTestSession } from './support.js';

const NH = timerView('nh-1a2b', 'NuclearHazard', 8);
const B1 = timerView('b1-3c4d', 'Backup', 1);
const B2 = timerView('b2-5e6f', 'Far end', 1);
const B3 = timerView('b3-7g8h', 'Tree gate', 1);
const ALL = [NH, B1, B2, B3];

afterEach(() => vi.useRealTimers());

/** A stand-in for the Director's timing routes. `refuse` makes the next write fail. */
function director(start: TimingProfiles = { profiles: [] }, timers: TimerView[] = ALL) {
  const state: { timing: TimingProfiles; refuse?: string; writes: TimingProfileRequest[] } = {
    timing: structuredClone(start),
    writes: []
  };
  let made = 0;
  const check = () => {
    if (state.refuse) {
      const said = state.refuse;
      state.refuse = undefined;
      throw new Error(said);
    }
  };
  const seams = {
    noEnter: true as const,
    listTimersImpl: vi.fn(async () => timers),
    getTimingImpl: vi.fn(async () => structuredClone(state.timing)),
    createTimingProfileImpl: vi.fn(async (_base: string, request: TimingProfileRequest) => {
      check();
      state.writes.push(request);
      made += 1;
      const saved: TimingProfile = { id: `timing-${made}`, ...structuredClone(request) };
      if (state.timing.profiles.length === 0) state.timing.active = saved.id;
      state.timing.profiles.push(saved);
      return saved;
    }),
    updateTimingProfileImpl: vi.fn(
      async (_base: string, id: string, request: TimingProfileRequest) => {
        check();
        state.writes.push(request);
        const saved: TimingProfile = { id, ...structuredClone(request) };
        state.timing.profiles = state.timing.profiles.map((p) => (p.id === id ? saved : p));
        return saved;
      }
    ),
    deleteTimingProfileImpl: vi.fn(async (_base: string, id: string) => {
      check();
      state.timing.profiles = state.timing.profiles.filter((p) => p.id !== id);
      if (state.timing.active === id) delete state.timing.active;
    }),
    useTimingProfileImpl: vi.fn(async (_base: string, id: string | undefined) => {
      check();
      if (id === undefined) delete state.timing.active;
      else state.timing.active = id;
      return structuredClone(state.timing);
    })
  };
  return { state, seams };
}

const FIELD: TimingProfile = {
  id: 'timing-field',
  name: 'Field',
  primary: NH.timer.id,
  alternates: [B1.timer.id],
  splits: [
    { name: 'Far end', timers: [B2.timer.id] },
    { name: 'Tree', timers: [B3.timer.id] }
  ],
  traps: [{ name: 'Straight', from: 0, to: 1, distance_mm: 25_000 }],
  speed_unit: 'Kmh'
};
const withField = (): TimingProfiles => ({ active: FIELD.id, profiles: [structuredClone(FIELD)] });

const row = async (name: string) =>
  within(await screen.findByRole('list', { name: 'Timers' })).getByRole('listitem', { name });
const card = () => within(screen.getByTestId('timing-card'));
const part = async (name: string) =>
  within(await row(name)).getByLabelText(`Part of ${name}`) as HTMLSelectElement;
const options = (select: HTMLSelectElement) => [...select.options].map((o) => o.textContent);
const choose = (select: HTMLElement, value: string) =>
  fireEvent.change(select, { target: { value } });
const inUse = (state: { timing: TimingProfiles }) =>
  state.timing.profiles.find((p) => p.id === state.timing.active);

describe('a timer’s part', () => {
  it('starts with no part, and offers only Primary until there is one', async () => {
    const { seams } = director();
    render(TimersPage, { session: makeTestSession(seams).session });
    const select = await part('NuclearHazard');
    expect(select.value).toBe('none');
    expect(options(select)).toEqual(['No part', 'Primary']);
  });

  it('makes a profile called Default, in use, the first time a part is given', async () => {
    const { state, seams } = director();
    render(TimersPage, { session: makeTestSession(seams).session });
    await choose(await part('NuclearHazard'), 'primary');
    await waitFor(() => expect(inUse(state)?.primary).toBe(NH.timer.id));
    expect(inUse(state)?.name).toBe('Default');
    expect(seams.createTimingProfileImpl).toHaveBeenCalledTimes(1);
    // The picker shows it once read back, and the other timers now have more to pick.
    await waitFor(async () => expect((await part('NuclearHazard')).value).toBe('primary'));
    expect(options(await part('Backup'))).toEqual([
      'No part',
      'Primary',
      'Alternate',
      'New split gate'
    ]);
    // The primary itself is not offered a part that needs a primary.
    expect(options(await part('NuclearHazard'))).toEqual(['No part', 'Primary']);
  });

  it('shows each timer’s part from the profile in use, and names split gates', async () => {
    const { seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    expect((await part('NuclearHazard')).value).toBe('primary');
    expect((await part('Backup')).value).toBe('alternate');
    expect((await part('Far end')).value).toBe('split:0');
    const tree = await part('Tree gate');
    expect(tree.value).toBe('split:1');
    expect(options(tree)).toEqual([
      'No part',
      'Primary',
      'Alternate',
      'Far end',
      'Tree',
      'New split gate'
    ]);
  });

  it('saves an alternate, then a new split gate, into the profile in use', async () => {
    const { state, seams } = director({
      active: 'p',
      profiles: [
        {
          id: 'p',
          name: 'Field',
          primary: NH.timer.id,
          alternates: [],
          splits: [],
          traps: [],
          speed_unit: 'Kmh'
        }
      ]
    });
    render(TimersPage, { session: makeTestSession(seams).session });
    await choose(await part('Backup'), 'alternate');
    await waitFor(() => expect(inUse(state)?.alternates).toEqual([B1.timer.id]));
    await waitFor(async () => expect((await part('Backup')).disabled).toBe(false));
    await choose(await part('Far end'), 'split:new');
    await waitFor(() =>
      expect(inUse(state)?.splits).toEqual([{ name: 'Split 1', timers: [B2.timer.id] }])
    );
    // No second profile was made: both went into the one in use.
    expect(seams.createTimingProfileImpl).not.toHaveBeenCalled();
    expect(state.timing.profiles).toHaveLength(1);
  });

  it('swaps the primary with an alternate that is made the primary', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    await choose(await part('Backup'), 'primary');
    await waitFor(() => expect(inUse(state)?.primary).toBe(B1.timer.id));
    expect(inUse(state)?.alternates).toEqual([NH.timer.id]);
    await waitFor(async () => expect((await part('NuclearHazard')).value).toBe('alternate'));
  });

  it('shows the Director’s sentence when a change is refused, and puts the picker back', async () => {
    const { state, seams } = director(withField());
    state.refuse = 'A timer can have one part only.';
    render(TimersPage, { session: makeTestSession(seams).session });
    await choose(await part('Tree gate'), 'alternate');
    expect(await screen.findByTestId('timing-problem')).toHaveTextContent(
      'A timer can have one part only.'
    );
    // Nothing changed, and the picker says so.
    expect(inUse(state)).toEqual(FIELD);
    await waitFor(async () => expect((await part('Tree gate')).value).toBe('split:1'));
  });

  it('says so when a following timer is not on the primary’s channels', async () => {
    const off = timerView('b1-3c4d', 'Backup', 1, {
      follow_problem: '“RotorHazard” has control of Backup.'
    });
    const { seams } = director(withField(), [NH, off]);
    render(TimersPage, { session: makeTestSession(seams).session });
    const said = within(await row('Backup')).getByTestId('timer-follow');
    expect(said).toHaveTextContent("Backup is not on the primary's channels.");
    expect(said).toHaveAttribute('title', '“RotorHazard” has control of Backup.');
    expect(within(await row('NuclearHazard')).queryByTestId('timer-follow')).toBeNull();
  });

  it('never shows a timer’s handle', async () => {
    const { seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    await screen.findByRole('region', { name: 'Split gates' });
    for (const view of ALL) expect(document.body.textContent).not.toContain(view.timer.id);
    expect(document.body.textContent).not.toContain(FIELD.id);
  });
});

describe('the Timing card', () => {
  it('is not shown with no timers', async () => {
    const { seams } = director(withField(), []);
    render(TimersPage, { session: makeTestSession(seams).session });
    await screen.findByText('No timer is added yet. Heats can still be run on the bench seats.');
    expect(screen.queryByLabelText('Timing profile')).toBeNull();
  });

  it('has no gates or traps to show for a profile with none', async () => {
    const { seams } = director();
    render(TimersPage, { session: makeTestSession(seams).session });
    const picker = (await screen.findByLabelText('Timing profile')) as HTMLSelectElement;
    expect(picker.value).toBe('');
    expect(screen.queryByRole('region', { name: 'Split gates' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Speed traps' })).toBeNull();
    // With no profile there is nothing to rename, delete or set a unit on.
    expect(card().queryByRole('button', { name: 'Rename' })).toBeNull();
    expect(card().queryByRole('button', { name: /^Delete/ })).toBeNull();
    expect(card().queryByLabelText('Speed unit')).toBeNull();
    expect(card().getByRole('button', { name: 'New' })).toBeEnabled();
  });

  it('lists the split gates in course order with the timers at each, by name', async () => {
    const { seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const gates = await screen.findByRole('region', { name: 'Split gates' });
    const items = within(gates).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('aria-label'))).toEqual(['Far end', 'Tree']);
    expect(within(items[0]).getByTestId('split-timers')).toHaveTextContent('Far end');
    expect(within(items[1]).getByTestId('split-timers')).toHaveTextContent('Tree gate');
  });

  it('renames a split gate, and ignores an empty name', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const name = await screen.findByLabelText('Name of split gate 1');
    await fireEvent.change(name, { target: { value: '   ' } });
    expect(seams.updateTimingProfileImpl).not.toHaveBeenCalled();
    await fireEvent.change(name, { target: { value: ' Back straight ' } });
    await waitFor(() => expect(inUse(state)?.splits[0].name).toBe('Back straight'));
    // The trap that names the gate by its number still does.
    expect(inUse(state)?.traps).toEqual(FIELD.traps);
  });

  it('moves a split gate earlier, and its traps follow it', async () => {
    const start = withField();
    start.profiles[0].traps = [
      { name: 'To far end', from: 0, to: 1, distance_mm: 25_000 },
      { name: 'From tree', from: 2, to: 0, distance_mm: 9_000 },
      { name: 'Between', from: 1, to: 2, distance_mm: 5_000 }
    ];
    const { state, seams } = director(start);
    render(TimersPage, { session: makeTestSession(seams).session });
    const first = await screen.findByRole('button', { name: 'Move Far end earlier' });
    expect(first).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Move Tree earlier' }));
    await waitFor(() =>
      expect(inUse(state)?.splits.map((gate) => gate.name)).toEqual(['Tree', 'Far end'])
    );
    // Far end is now gate 2 and Tree gate 1. The trap between them would run backwards
    // (far end, then tree), so it is dropped; the other two keep their gates.
    expect(inUse(state)?.traps).toEqual([
      { name: 'To far end', from: 0, to: 2, distance_mm: 25_000 },
      { name: 'From tree', from: 1, to: 0, distance_mm: 9_000 }
    ]);
  });

  it('removes a split gate in two steps, with the traps that used it', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const gates = await screen.findByRole('region', { name: 'Split gates' });
    const farEnd = within(gates).getAllByRole('listitem')[0];
    await fireEvent.click(within(farEnd).getByRole('button', { name: 'Remove Far end' }));
    // The first click only arms it.
    expect(seams.updateTimingProfileImpl).not.toHaveBeenCalled();
    await fireEvent.click(within(farEnd).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(inUse(state)?.splits.map((g) => g.name)).toEqual(['Tree']));
    expect(inUse(state)?.traps).toEqual([]);
    // The timer that was at it now has no part.
    await waitFor(async () => expect((await part('Far end')).value).toBe('none'));
  });

  it('adds a speed trap once it holds together, in metres', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    await fireEvent.click(await screen.findByRole('button', { name: '+ Speed trap' }));
    const draft = screen.getByRole('listitem', { name: 'New speed trap' });
    const add = within(draft).getByRole('button', { name: 'Add' });
    // No distance yet.
    expect(add).toBeDisabled();
    expect(add).toHaveAttribute('title', 'Give the distance in metres.');
    await fireEvent.input(within(draft).getByLabelText('Metres'), { target: { value: '12,5' } });
    expect(add).toBeEnabled();
    // Backwards: tree, then far end.
    await choose(within(draft).getByLabelText('From gate'), '2');
    await waitFor(() => expect(add).toBeDisabled());
    expect(add).toHaveAttribute('title', 'The second gate must come after the first.');
    // Tree to the start/finish is fine: the lap ends there.
    await choose(within(draft).getByLabelText('To gate'), '0');
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    await waitFor(() => expect(inUse(state)?.traps).toHaveLength(2));
    expect(inUse(state)?.traps[1]).toEqual({ name: '', from: 2, to: 0, distance_mm: 12_500 });
    expect(screen.queryByRole('listitem', { name: 'New speed trap' })).toBeNull();
  });

  it('cancels a trap being added without saving anything', async () => {
    const { seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    await fireEvent.click(await screen.findByRole('button', { name: '+ Speed trap' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('listitem', { name: 'New speed trap' })).toBeNull();
    expect(seams.updateTimingProfileImpl).not.toHaveBeenCalled();
  });

  it('changes a trap’s distance and gates, and ignores what would not hold together', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const metres = await screen.findByLabelText('Metres of Straight');
    expect(metres).toHaveValue('25');
    await fireEvent.change(metres, { target: { value: 'far' } });
    await fireEvent.change(metres, { target: { value: '0' } });
    expect(seams.updateTimingProfileImpl).not.toHaveBeenCalled();
    await fireEvent.change(metres, { target: { value: '30.5' } });
    await waitFor(() => expect(inUse(state)?.traps[0].distance_mm).toBe(30_500));
    // The same gate at both ends is not a trap.
    await waitFor(() => expect(screen.getByLabelText('To gate of Straight')).toBeEnabled());
    await choose(screen.getByLabelText('To gate of Straight'), '0');
    expect(seams.updateTimingProfileImpl).toHaveBeenCalledTimes(1);
    await choose(screen.getByLabelText('To gate of Straight'), '2');
    await waitFor(() => expect(inUse(state)?.traps[0].to).toBe(2));
  });

  it('removes a trap in two steps', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const traps = await screen.findByRole('region', { name: 'Speed traps' });
    const straight = within(traps).getByRole('listitem', { name: 'Straight' });
    await fireEvent.click(within(straight).getByRole('button', { name: 'Remove Straight' }));
    await fireEvent.click(within(straight).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(inUse(state)?.traps).toEqual([]));
  });

  it('sets the unit speeds are shown in', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const unit = (await screen.findByLabelText('Speed unit')) as HTMLSelectElement;
    expect(unit.value).toBe('Kmh');
    expect(options(unit)).toEqual(['km/h', 'mph']);
    await choose(unit, 'Mph');
    await waitFor(() => expect(inUse(state)?.speed_unit).toBe('Mph'));
  });

  it('saves a new profile by name, and switches between profiles and none', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    await fireEvent.click(await screen.findByRole('button', { name: 'New' }));
    const form = screen.getByRole('form', { name: 'Timing profile name' });
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: ' Garage ' } });
    await fireEvent.click(save);
    await waitFor(() =>
      expect(state.timing.profiles.map((p) => p.name)).toEqual(['Field', 'Garage'])
    );
    // A new profile is empty, and the one in use is still in use.
    expect(state.timing.profiles[1].primary).toBeUndefined();
    expect(state.timing.active).toBe(FIELD.id);

    const picker = screen.getByLabelText('Timing profile') as HTMLSelectElement;
    await waitFor(() => expect(options(picker)).toEqual(['No profile', 'Field', 'Garage']));
    await choose(picker, state.timing.profiles[1].id);
    await waitFor(() => expect(state.timing.active).toBe(state.timing.profiles[1].id));
    // The empty profile gives every timer no part and shows no gates.
    await waitFor(async () => expect((await part('NuclearHazard')).value).toBe('none'));
    expect(screen.queryByRole('region', { name: 'Split gates' })).toBeNull();

    await waitFor(() => expect(picker).toBeEnabled());
    await choose(picker, '');
    await waitFor(() => expect(state.timing.active).toBeUndefined());
    expect(seams.useTimingProfileImpl).toHaveBeenLastCalledWith('http://d.local', undefined, 'tok');
  });

  it('renames the profile in use and keeps everything else about it', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    await screen.findByLabelText('Speed unit');
    await fireEvent.click(card().getByRole('button', { name: 'Rename' }));
    const form = screen.getByRole('form', { name: 'Timing profile name' });
    const name = within(form).getByLabelText('Name');
    expect(name).toHaveValue('Field');
    await fireEvent.input(name, { target: { value: 'Club field' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(inUse(state)?.name).toBe('Club field'));
    expect(inUse(state)).toEqual({ ...FIELD, name: 'Club field' });
  });

  it('deletes the profile in use in two steps, leaving none in use', async () => {
    const { state, seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const del = await screen.findByRole('button', { name: 'Delete Field' });
    await fireEvent.click(del);
    expect(seams.deleteTimingProfileImpl).not.toHaveBeenCalled();
    await fireEvent.click(card().getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(state.timing.profiles).toEqual([]));
    await waitFor(async () => expect((await part('NuclearHazard')).value).toBe('none'));
    expect(screen.queryByLabelText('Speed unit')).toBeNull();
  });

  it('does not redraw a field being typed in when the page reads the same timing again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { seams } = director(withField());
    render(TimersPage, { session: makeTestSession(seams).session });
    const name = (await screen.findByLabelText('Name of split gate 1')) as HTMLInputElement;
    await fireEvent.input(name, { target: { value: 'Back str' } });
    const reads = seams.getTimingImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4100);
    expect(seams.getTimingImpl.mock.calls.length).toBeGreaterThan(reads);
    // Same field, same half-typed text.
    expect(screen.getByLabelText('Name of split gate 1')).toBe(name);
    expect(name.value).toBe('Back str');
  });
});
