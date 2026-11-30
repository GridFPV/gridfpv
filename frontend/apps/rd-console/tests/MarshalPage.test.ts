/**
 * The Marshal page against a stand-in live store: the to-do list and why each race is on it,
 * the race review with its rulings, the trace, protests, the locked (read-only) case, a
 * refusal in the Director's words, and no raw id on the screen.
 *
 * The trace is a canvas, which jsdom does not draw; `tests/signal.test.ts` covers what it
 * draws from. Here it has to be present and named, and a click on it has to pick a crossing
 * or offer a lap at the exact time under the pointer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/svelte';
import { fireEvent, waitFor } from '@testing-library/dom';
import type {
  EventMeta,
  EventView,
  LapView,
  Pilot,
  RaceSignal,
  RaceView,
  SeatSignal
} from '@gridfpv/types';
import MarshalPage from '../src/screens/MarshalPage.svelte';
import type { LiveSession } from '../src/lib/eventLive.svelte.js';
import { traceMarks } from '../src/lib/marshal.js';
import { RaceTrace, timeAtX, wholeWindow } from '../src/lib/signal.js';
import { eventView, group, heat, race, raceSeat, timerView } from './competition.js';
import { openLive } from './support.js';

const EVENT: EventMeta = { id: 'evt-77', name: 'Club Night', created_at: 0, persistent: true };
const PILOTS: Pilot[] = [
  { id: 'p-1a', callsign: 'Ace', vtx_types: [] },
  { id: 'p-2b', callsign: 'Bee', vtx_types: [] }
];
const HEAT = 'quali-x9z1';
const S = 1_000_000;
const START = 100 * S;

const lap = (crossing: number, from: number, to: number, restart = false): LapView => ({
  crossing,
  started_at: START + from * S,
  ended_at: START + to * S,
  micros: (to - from) * S,
  restart,
  timer_restarted: false,
  gap: false
});

const placed = (pilot: string, position: number, laps: number, over = {}) => ({
  pilot,
  position,
  disqualified: false,
  position_set: false,
  flew: true,
  wins: 0,
  points: 0,
  laps,
  ...over
});

/** A saved bench race: Ace flew two laps with a stray crossing between; Bee one lap. */
function savedRace(over: Partial<RaceView> = {}): RaceView {
  return race(HEAT, 1, 'Saved', {
    started_at: START,
    stopped_at: START + 30 * S,
    needs_marshal: true,
    note: 'Ace may have a stray lap',
    seats: [
      raceSeat(0, 'p-1a', {
        finish: 1,
        hole_shot: { crossing: 10, at: START + 1 * S },
        laps: [lap(11, 1, 9), lap(12, 9, 10.5), lap(13, 10.5, 18)],
        best_lap_micros: 1.5 * S,
        total_micros: 17 * S,
        uncounted: [
          { crossing: 14, at: START + 18.4 * S, why: 'UnderMinLap' },
          { crossing: 15, at: START + 22 * S, why: 'Removed', reason: 'FalseDetection' }
        ]
      }),
      raceSeat(1, 'p-2b', {
        finish: 2,
        hole_shot: { crossing: 20, at: START + 2 * S },
        laps: [lap(21, 2, 11)],
        best_lap_micros: 9 * S
      })
    ],
    ...over
  });
}

const quali = (over = {}) =>
  heat(HEAT, 'Qualifying Heat 1', ['p-1a', 'p-2b'], {
    parent: 'quali',
    ranking: [placed('p-1a', 1, 3), placed('p-2b', 2, 1)],
    ...over
  });
const tree = (over = {}, top = {}) => [group('quali', 'Qualifying', undefined, top), quali(over)];

async function open(
  view: EventView,
  raceId?: string,
  over: Partial<LiveSession> = {},
  timers = [timerView('gate-x1y2', 'Gate', 2)],
  props: { videoUrl?: (event: string, race: string, which: string) => string } = {}
) {
  const { session, live } = await openLive(
    view,
    {
      listPilots: vi.fn(async () => PILOTS),
      listTimers: vi.fn(async () => timers),
      ...over
    },
    EVENT.id
  );
  const nav = { onopen: vi.fn(), onrun: vi.fn() };
  render(MarshalPage, { live, race: raceId, ...nav, ...props });
  return { session, live, nav };
}

/** A table row as its cells' words, joined by single spaces. */
const cells = (row: HTMLElement): string =>
  [...row.querySelectorAll('th, td')]
    .map((cell) => cell.textContent?.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');

/** An element's words, with every run of white space as one space. */
const words = (element: Element | null | undefined): string =>
  (element?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** Click once the last ruling has landed (the buttons are off while one is being sent). */
async function clickWhenReady(button: HTMLElement) {
  await waitFor(() => expect(button).toBeEnabled());
  await fireEvent.click(button);
}

const sent = (session: LiveSession) =>
  vi.mocked(session.sendCommand).mock.calls.map((call) => call[1]);

/** Every raw handle in these fixtures. None may be on the page. */
function expectNoRawIds() {
  const text = document.body.textContent ?? '';
  for (const raw of [HEAT, '#1', '#2', 'bench', 'seat-1', 'p-1a', 'p-2b', EVENT.id, 'gate-x1y2']) {
    expect(text).not.toContain(raw);
  }
  for (const element of document.body.querySelectorAll('[aria-label], [title]')) {
    const words = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`;
    for (const raw of [HEAT, 'p-1a', 'p-2b', 'gate-x1y2']) expect(words).not.toContain(raw);
  }
}

afterEach(() => vi.restoreAllMocks());

/** The seat picker under the races. */
const seatPicks = () => within(screen.getByRole('list', { name: 'Seat to marshal' }));
/** Pick the seat of the pilot called `who` to marshal. */
async function pickSeat(who: string) {
  await fireEvent.click(seatPicks().getByRole('button', { name: new RegExp(`^${who}\\b`) }));
}

describe('MarshalPage lists', () => {
  it('lists what needs a look with why, and the other races by heat', async () => {
    const flagged = savedRace();
    const protested = race(HEAT, 2, 'Saved');
    const stopped = race(HEAT, 4, 'Stopped');
    const view = eventView({
      phases: tree(),
      races: [
        flagged,
        protested,
        race(HEAT, 3, 'Discarded', { discard_reason: 'Other' }),
        stopped,
        race(HEAT, 5, 'Saved'),
        race(HEAT, 6, 'Saved')
      ],
      current_race: stopped.race,
      protests: [{ protest: 'pr-9z', race: protested.race }]
    });
    const { nav } = await open(view);

    const todo = within(screen.getByRole('list', { name: 'Races that need a look' }));
    const items = todo.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('Qualifying Heat 1 · race 1');
    expect(items[0]).toHaveTextContent('Needs a look.');
    expect(items[0]).toHaveTextContent('Ace may have a stray lap');
    expect(items[1]).toHaveTextContent('Qualifying Heat 1 · race 2');
    expect(items[1]).toHaveTextContent('1 open protest.');
    expect(items[2]).toHaveTextContent('Stopped. Not saved or discarded yet.');

    // The other races: newest first, without the ones on the to-do list and without the
    // discarded one. A race keeps its number in the heat whatever is left out around it.
    const rest = within(screen.getByRole('region', { name: 'Qualifying Heat 1' }));
    expect(
      rest.getAllByRole('listitem').map((item) => item.textContent?.replace(/\s+/g, ' ').trim())
    ).toEqual(['Race 6 Saved', 'Race 5 Saved']);
    await fireEvent.click(rest.getByRole('button', { name: /race 5, Saved/ }));
    expect(nav.onopen).toHaveBeenCalledWith(`${HEAT}#5`);

    await fireEvent.click(todo.getByRole('button', { name: /race 2/ }));
    expect(nav.onopen).toHaveBeenCalledWith(protested.race);
    expectNoRawIds();
  });

  it('hides discarded races until they are asked for', async () => {
    const view = eventView({
      phases: tree(),
      races: [
        race(HEAT, 1, 'Saved'),
        race(HEAT, 2, 'Discarded', { discard_reason: 'Other' }),
        race(HEAT, 3, 'Saved')
      ]
    });
    const { nav } = await open(view);
    const rest = () => within(screen.getByRole('region', { name: 'Qualifying Heat 1' }));
    const listed = () =>
      rest()
        .getAllByRole('listitem')
        .map((item) => item.textContent?.replace(/\s+/g, ' ').trim());
    const box = screen.getByRole('checkbox', { name: 'Show discarded races' });
    expect(box).not.toBeChecked();
    expect(listed()).toEqual(['Race 3 Saved', 'Race 1 Saved']);

    await fireEvent.click(box);
    expect(listed()).toEqual(['Race 3 Saved', 'Race 2 Discarded: other', 'Race 1 Saved']);
    await fireEvent.click(rest().getByRole('button', { name: /race 2, Discarded: other/ }));
    expect(nav.onopen).toHaveBeenCalledWith(`${HEAT}#2`);
    expectNoRawIds();
  });

  it('says so when the only other races are discarded ones', async () => {
    await open(
      eventView({
        phases: tree(),
        races: [savedRace(), race(HEAT, 2, 'Discarded')]
      })
    );
    expect(screen.getByText('No other race to show.')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Qualifying Heat 1' })).toBeNull();
  });

  it('says so when nothing needs a look and nothing has been flown', async () => {
    await open(eventView({ phases: tree() }));
    expect(screen.getByText('Nothing needs a look.')).toBeVisible();
    expect(screen.getByText('No race has been flown yet.')).toBeVisible();
  });

  it('says so for a race that is not in the event', async () => {
    await open(eventView({ phases: tree() }), 'gone#1');
    expect(screen.getByText('This race is not in the event.')).toBeVisible();
    expect(document.body.textContent).not.toContain('gone#1');
  });
});

describe('MarshalPage with no race named', () => {
  it('opens on the first race that needs a look', async () => {
    const view = eventView({
      phases: tree(),
      races: [race(HEAT, 1, 'Saved'), savedRace({ race: `${HEAT}#2` }), race(HEAT, 3, 'Saved')]
    });
    const { session } = await open(view);
    expect(screen.getByTestId('review-title')).toHaveTextContent('Qualifying Heat 1 · race 2');
    // It is marked in the to-do list as the one on the right, and its signal is read.
    const todo = within(screen.getByRole('list', { name: 'Races that need a look' }));
    expect(todo.getByRole('button', { name: /race 2/ })).toHaveAttribute('aria-current', 'true');
    await waitFor(() => expect(session.getRaceSignal).toHaveBeenCalledWith(EVENT.id, `${HEAT}#2`));
  });

  it('with nothing to look at, opens on the newest race that was not discarded', async () => {
    const view = eventView({
      phases: tree(),
      races: [race(HEAT, 1, 'Saved'), race(HEAT, 2, 'Saved'), race(HEAT, 3, 'Discarded')]
    });
    await open(view);
    expect(screen.getByTestId('review-title')).toHaveTextContent('Qualifying Heat 1 · race 2');
    const rest = within(screen.getByRole('region', { name: 'Qualifying Heat 1' }));
    expect(rest.getByRole('button', { name: /race 2, Saved/ })).toHaveAttribute(
      'aria-current',
      'true'
    );
    expect(rest.getByRole('button', { name: /race 1, Saved/ })).not.toHaveAttribute('aria-current');
  });

  it('says there is nothing to look at when no race has been flown', async () => {
    const { session } = await open(eventView({ phases: tree() }));
    expect(
      screen.getByText('No race has been flown yet. There is nothing to look at.')
    ).toBeVisible();
    expect(screen.queryByTestId('review-title')).toBeNull();
    expect(session.getRaceSignal).not.toHaveBeenCalled();
  });

  it('shows the race the URL names, not the one that needs a look', async () => {
    const view = eventView({
      phases: tree(),
      races: [race(HEAT, 1, 'Saved'), savedRace({ race: `${HEAT}#2` })]
    });
    await open(view, `${HEAT}#1`);
    expect(screen.getByTestId('review-title')).toHaveTextContent('Qualifying Heat 1 · race 1');
  });
});

describe('MarshalPage: which phase the list shows', () => {
  const FINAL = 'final-k3k3';
  const day = (races: RaceView[]) =>
    eventView({
      phases: [
        ...tree(),
        heat('quali-2b2b', 'Qualifying Heat 2', ['p-2b'], { parent: 'quali' }),
        group('finals', 'Finals'),
        heat(FINAL, 'Final', ['p-1a', 'p-2b'], { parent: 'finals' })
      ],
      races
    });
  const RACES = () => [
    race(HEAT, 1, 'Saved'),
    race('quali-2b2b', 1, 'Saved'),
    race(HEAT, 2, 'Saved'),
    race(FINAL, 1, 'Saved'),
    race(FINAL, 2, 'Saved')
  ];
  const picker = () => screen.getByLabelText('Show the races of') as HTMLSelectElement;
  const sections = () =>
    within(screen.getByRole('navigation', { name: 'Races' }))
      .queryAllByRole('region')
      .map((section) => section.getAttribute('aria-label'));

  it('has no phase box when every heat is in one phase', async () => {
    await open(eventView({ phases: tree(), races: [race(HEAT, 1, 'Saved')] }));
    expect(screen.queryByLabelText('Show the races of')).toBeNull();
  });

  it('follows the phase of the race under review, and lists only its heats', async () => {
    await open(day(RACES()), `${HEAT}#1`);
    expect([...picker().options].map((option) => option.textContent)).toEqual([
      'All phases',
      'Qualifying',
      'Finals'
    ]);
    expect(picker().selectedOptions[0]).toHaveTextContent('Qualifying');
    expect(sections()).toEqual(['Qualifying Heat 1', 'Qualifying Heat 2']);
  });

  it('with no race named it follows the newest race, so the race just flown is at hand', async () => {
    await open(day(RACES()));
    expect(screen.getByTestId('review-title')).toHaveTextContent('Final · race 2');
    expect(picker().selectedOptions[0]).toHaveTextContent('Finals');
    expect(sections()).toEqual(['Final']);
  });

  it('shows another phase, or all of them, when the director picks', async () => {
    await open(day(RACES()), `${FINAL}#2`);
    const valueOf = (label: string) =>
      [...picker().options].find((option) => option.textContent === label)!.value;
    await fireEvent.change(picker(), { target: { value: valueOf('Qualifying') } });
    expect(sections()).toEqual(['Qualifying Heat 1', 'Qualifying Heat 2']);
    await fireEvent.change(picker(), { target: { value: valueOf('All phases') } });
    expect(sections()).toEqual(['Qualifying Heat 1', 'Qualifying Heat 2', 'Final']);
    // The race under review does not change with the list.
    expect(screen.getByTestId('review-title')).toHaveTextContent('Final · race 2');
    expectNoRawIds();
  });

  it('says so when the phase has no other race', async () => {
    await open(day([race(HEAT, 1, 'Saved', { needs_marshal: true }), race(FINAL, 1, 'Saved')]));
    // Race 1 of qualifying needs a look, so it is on the to-do list and under review.
    expect(picker().selectedOptions[0]).toHaveTextContent('Qualifying');
    expect(screen.getByText('No other race in this phase.')).toBeVisible();
  });
});

describe('MarshalPage race review', () => {
  const view = () => eventView({ phases: tree(), races: [savedRace()] });
  const RACE = `${HEAT}#1`;

  it('shows each seat by callsign, seat and timer, with its laps, place and what does not count', async () => {
    await open(view(), RACE);
    expect(screen.getByTestId('review-title')).toHaveTextContent('Qualifying Heat 1 · race 1');
    expect(screen.getByText('Note: Ace may have a stray lap')).toBeVisible();

    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    expect(ace).toHaveTextContent('Seat 1 · Bench');
    expect(ace.querySelector('[data-stat="place"]')).toHaveTextContent('1st');
    expect(ace.querySelector('[data-stat="laps"]')).toHaveTextContent('3 laps');
    const rows = within(within(ace).getByRole('table', { name: 'Laps for Ace' })).getAllByRole(
      'row'
    );
    // Header, hole shot, three laps.
    expect(rows.map(cells)).toEqual([
      'Lap Time Into the race Rulings',
      expect.stringMatching(/^Hole shot Starts lap 1 1\.000 s/),
      expect.stringMatching(/^Lap 1 8\.000 9\.000 s/),
      expect.stringMatching(/^Lap 2 1\.500 Best 10\.500 s/),
      expect.stringMatching(/^Lap 3 7\.500 18\.000 s/)
    ]);
    const uncounted = within(ace).getByRole('list', {
      name: 'Crossings of Ace that do not count'
    });
    expect(uncounted).toHaveTextContent('18.400 s');
    expect(uncounted).toHaveTextContent('under the minimum lap time');
    expect(uncounted).toHaveTextContent('Removed by a marshal: false detection.');
    // Only the removed one can be restored; the one a lap rule left out can be counted.
    expect(within(uncounted).getAllByRole('button', { name: /Restore/ })).toHaveLength(1);
    expect(within(uncounted).getAllByRole('button', { name: /^Count/ })).toHaveLength(1);

    const ranking = within(screen.getByRole('list', { name: 'Heat ranking' })).getAllByRole(
      'listitem'
    );
    expect(ranking[0]).toHaveTextContent('Ace');
    expect(ranking[1]).toHaveTextContent('Bee');
    // A bench seat has no signal: one plain sentence, and everything else works.
    expect(await within(ace).findByTestId('no-signal')).toHaveTextContent(
      'Bench crossings are logged by hand, so there is no signal trace for this seat.'
    );
    expectNoRawIds();
  });

  it('Remove asks for an optional reason in one tap and sends LapRemoved', async () => {
    const { session } = await open(view(), RACE);
    await fireEvent.click(screen.getByRole('button', { name: 'Remove lap 2 of Ace' }));
    const why = within(screen.getByRole('group', { name: 'Why remove lap 2?' }));
    await fireEvent.click(why.getByRole('button', { name: 'False detection' }));
    await waitFor(() =>
      expect(sent(session)).toEqual([
        { Record: { LapRemoved: { race: RACE, crossing: 12, reason: 'FalseDetection' } } }
      ])
    );
    // The reason row closes once the Director took it.
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Why remove lap 2?' })).toBeNull()
    );

    await pickSeat('Bee');
    await fireEvent.click(screen.getByRole('button', { name: 'Remove the hole shot of Bee' }));
    await clickWhenReady(screen.getByRole('button', { name: 'No reason' }));
    await waitFor(() =>
      expect(sent(session)[1]).toEqual({ Record: { LapRemoved: { race: RACE, crossing: 20 } } })
    );
  });

  it('Keep it closes the reason row without sending anything', async () => {
    const { session } = await open(view(), RACE);
    await fireEvent.click(screen.getByRole('button', { name: 'Remove lap 1 of Ace' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('group', { name: 'Why remove lap 1?' })).toBeNull();
    expect(session.sendCommand).not.toHaveBeenCalled();
  });

  it('Count it rules that a crossing a lap rule left out was a real lap', async () => {
    const early = savedRace();
    early.seats[1].uncounted = [{ crossing: 19, at: START - 0.5 * S, why: 'BeforeStart' }];
    const { session } = await open(eventView({ phases: tree(), races: [early] }), RACE);

    const ace = within(
      within(screen.getByRole('listitem', { name: 'Seat 1, Ace' })).getByRole('list', {
        name: 'Crossings of Ace that do not count'
      })
    ).getAllByRole('listitem');
    // Under the minimum lap: Count it, and no Restore (nobody removed it).
    expect(ace[0]).toHaveTextContent('18.400 s');
    expect(within(ace[0]).getByRole('button', { name: /^Count the crossing/ })).toHaveTextContent(
      'Count it'
    );
    expect(within(ace[0]).queryByRole('button', { name: /^Restore/ })).toBeNull();
    // Removed by a marshal: Restore only.
    expect(within(ace[1]).getByRole('button', { name: /^Restore the crossing/ })).toBeVisible();
    expect(within(ace[1]).queryByRole('button', { name: /^Count/ })).toBeNull();

    await fireEvent.click(
      screen.getByRole('button', { name: 'Count the crossing of Ace at 18.400 s' })
    );
    await waitFor(() =>
      expect(sent(session)).toEqual([{ Record: { LapCounted: { race: RACE, crossing: 14 } } }])
    );

    // A crossing before the start can be counted too.
    await pickSeat('Bee');
    await clickWhenReady(screen.getByRole('button', { name: /^Count the crossing of Bee/ }));
    await waitFor(() =>
      expect(sent(session)[1]).toEqual({ Record: { LapCounted: { race: RACE, crossing: 19 } } })
    );
    expectNoRawIds();
  });

  it("a refused Count it is shown in the Director's words", async () => {
    const SAID = 'That crossing is already a lap.';
    await open(view(), RACE, {
      sendCommand: vi.fn(async () =>
        Promise.reject(Object.assign(new Error(SAID), { status: 409, code: 'Refused' }))
      )
    });
    await fireEvent.click(
      screen.getByRole('button', { name: 'Count the crossing of Ace at 18.400 s' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(SAID);
  });

  it('Restore, Mark as restart and Unmark restart each send their fact', async () => {
    const withRestart = savedRace();
    withRestart.seats[1].laps = [lap(21, 2, 11, true), lap(22, 11, 19)];
    const { session } = await open(eventView({ phases: tree(), races: [withRestart] }), RACE);

    await fireEvent.click(screen.getByRole('button', { name: /Restore the crossing of Ace/ }));
    await waitFor(() => expect(sent(session)).toHaveLength(1));
    await clickWhenReady(screen.getByRole('button', { name: 'Mark lap 3 of Ace as a restart' }));
    await waitFor(() => expect(sent(session)).toHaveLength(2));
    // Bee's first lap is a marked restart: no number, no time, and it can be unmarked.
    await pickSeat('Bee');
    const bee = screen.getByRole('listitem', { name: 'Seat 2, Bee' });
    expect(within(bee).getByText('No lap time')).toBeVisible();
    expect(within(bee).getByRole('button', { name: /^Lap 1$/ })).toBeVisible();
    await clickWhenReady(screen.getByRole('button', { name: 'Unmark the restart of Bee' }));
    await waitFor(() => expect(sent(session)).toHaveLength(3));
    expect(sent(session)).toEqual([
      { Record: { LapRestored: { race: RACE, crossing: 15 } } },
      { Record: { RestartMarked: { race: RACE, crossing: 13 } } },
      { Record: { RestartUnmarked: { race: RACE, crossing: 21 } } }
    ]);
  });

  it('adds a lap at a time typed as seconds into the race', async () => {
    const { session } = await open(view(), RACE);
    await pickSeat('Bee');
    const box = screen.getByRole('textbox', { name: 'Seconds into the race, for Bee' });
    const form = screen.getByRole('form', { name: 'Add a lap for Bee' });
    await fireEvent.input(box, { target: { value: 'soon' } });
    await fireEvent.submit(form);
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      'Type a time in seconds, like 12.5.'
    );
    expect(session.sendCommand).not.toHaveBeenCalled();

    await fireEvent.input(box, { target: { value: '19.25' } });
    await fireEvent.submit(form);
    await waitFor(() =>
      expect(sent(session)).toEqual([
        {
          Record: {
            LapInserted: { race: RACE, adapter: 'bench', seat: 'seat-2', at: START + 19_250_000 }
          }
        }
      ])
    );
  });

  it('records a false start against a pilot, and clears one', async () => {
    const flagged = savedRace();
    flagged.seats[1].false_start = true;
    const { session } = await open(eventView({ phases: tree(), races: [flagged] }), RACE);
    await fireEvent.click(screen.getByRole('button', { name: 'False start by Ace' }));
    await waitFor(() => expect(sent(session)).toHaveLength(1));
    await pickSeat('Bee');
    await clickWhenReady(screen.getByRole('button', { name: 'Clear the false start for Bee' }));
    await waitFor(() => expect(sent(session)).toHaveLength(2));
    expect(sent(session)).toEqual([
      { Record: { FalseStart: { race: RACE, pilot: 'p-1a' } } },
      { Record: { FalseStartCleared: { race: RACE, pilot: 'p-2b' } } }
    ]);
  });

  it('"Looked at" clears the flag, and a quiet "Needs a look" puts it back', async () => {
    const first = await open(view(), RACE);
    expect(screen.queryByRole('button', { name: 'Needs a look' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Looked at' }));
    await waitFor(() =>
      expect(sent(first.session)).toEqual([
        { Record: { MarshalFlagSet: { race: RACE, needs_marshal: false } } }
      ])
    );
    document.body.innerHTML = '';

    const second = await open(
      eventView({ phases: tree(), races: [savedRace({ needs_marshal: false })] }),
      RACE
    );
    expect(screen.queryByRole('button', { name: 'Looked at' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Needs a look' }));
    await waitFor(() =>
      expect(sent(second.session)).toEqual([
        { Record: { MarshalFlagSet: { race: RACE, needs_marshal: true } } }
      ])
    );
  });

  it('shows the laps the Director worked out after a ruling', async () => {
    const before = view();
    const after = savedRace();
    // Lap 2 removed: lap 1 is as it was, and the next lap starts where lap 1 ended.
    after.seats[0].laps = [lap(11, 1, 9), lap(13, 9, 18)];
    after.seats[0].best_lap_micros = 8 * S;
    const getEventState = vi
      .fn<LiveSession['getEventState']>()
      .mockResolvedValueOnce(before)
      .mockResolvedValue(eventView({ cursor: 2, phases: tree(), races: [after] }));
    await open(before, RACE, { getEventState });
    await fireEvent.click(screen.getByRole('button', { name: 'Remove lap 2 of Ace' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Incorrect lap' }));
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    await waitFor(() =>
      expect(ace.querySelector('[data-stat="laps"]')).toHaveTextContent('2 laps')
    );
    const rows = within(within(ace).getByRole('table')).getAllByRole('row');
    expect(rows[2]).toHaveTextContent('8.000');
    expect(rows[3]).toHaveTextContent('9.000');
  });

  it("a refusal is shown in the Director's words", async () => {
    const SAID = 'Qualifying is locked. Unlock it to make a ruling.';
    await open(view(), RACE, {
      sendCommand: vi.fn(async () =>
        Promise.reject(Object.assign(new Error(SAID), { status: 409, code: 'Refused' }))
      )
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Looked at' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(SAID);
  });

  it('a locked race is read-only and names the phase that is locked', async () => {
    await open(
      eventView({
        phases: tree({ locked: true }, { locked: true, locked_here: true }),
        races: [savedRace({ locked: true })]
      }),
      RACE
    );
    expect(screen.getByTestId('review-status')).toHaveTextContent(
      'Qualifying is locked, so this race is official and cannot be changed.'
    );
    // The laps are still there to read.
    expect(screen.getByRole('table', { name: 'Laps for Ace' })).toBeVisible();
    for (const name of [/^Remove/, /Mark .* as a restart/, /Restore/, /^Count/, /False start by/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('button', { name: 'Looked at' })).toBeNull();
    expect(screen.queryByRole('form', { name: /Add a lap/ })).toBeNull();
    expect(screen.queryByRole('form', { name: 'File a protest' })).toBeNull();
    expectNoRawIds();
  });

  it('a discarded race is read-only and says why', async () => {
    await open(eventView({ phases: tree(), races: [savedRace({ state: 'Discarded' })] }), RACE);
    expect(screen.getByTestId('review-status')).toHaveTextContent('This race was discarded.');
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Count/ })).toBeNull();
  });

  it('Run this heat leads to the Run page of the race heat', async () => {
    const { nav } = await open(view(), RACE);
    await fireEvent.click(screen.getByRole('button', { name: 'Run this heat' }));
    expect(nav.onrun).toHaveBeenCalledWith(HEAT);
  });

  describe('MarshalPage: one seat at a time', () => {
    it('lists every seat of the race to pick from, and shows the first', async () => {
      await open(view(), RACE);
      const picks = seatPicks().getAllByRole('button');
      expect(picks).toHaveLength(2);
      expect(picks[0]).toHaveTextContent('Ace');
      expect(picks[0]).toHaveTextContent('Seat 1');
      expect(picks[1]).toHaveTextContent('Bee');
      expect(picks[1]).toHaveTextContent('Seat 2');
      expect(picks[0]).toHaveAttribute('aria-pressed', 'true');
      expect(picks[1]).toHaveAttribute('aria-pressed', 'false');
      // Only the picked seat's laps are on the page.
      const shown = within(screen.getByRole('list', { name: 'Seats' })).getAllByRole('listitem', {
        name: /^Seat \d, /
      });
      expect(shown).toHaveLength(1);
      expect(shown[0]).toHaveAccessibleName('Seat 1, Ace');
      // No raw id reaches the picker.
      expect(screen.getByRole('list', { name: 'Seat to marshal' }).textContent).not.toMatch(
        /p-\d|bench/
      );
    });

    it('shows the seat that is picked, and only that one', async () => {
      await open(view(), RACE);
      await pickSeat('Bee');
      expect(screen.getByRole('listitem', { name: 'Seat 2, Bee' })).toBeVisible();
      expect(screen.queryByRole('listitem', { name: 'Seat 1, Ace' })).toBeNull();
      const picks = seatPicks().getAllByRole('button');
      expect(picks[1]).toHaveAttribute('aria-pressed', 'true');
      expect(picks[0]).toHaveAttribute('aria-pressed', 'false');
    });

    it('says how many laps each seat has, and how many crossings do not count', async () => {
      await open(view(), RACE);
      const picks = seatPicks().getAllByRole('button');
      expect(picks.map((p) => p.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
        'Ace Seat 1 · 3 laps · 2 not counted',
        'Bee Seat 2 · 1 lap'
      ]);
    });

    it('a saved race that can be ruled on carries no sentences of advice', async () => {
      await open(view(), RACE);
      expect(screen.queryByTestId('review-status')).toBeNull();
      expect(screen.queryByTestId('add-hint')).toBeNull();
      expect(document.body.textContent).not.toMatch(
        /Missed the hole shot|Removing a lap joins|Or click an empty spot/
      );
    });

    it('puts adding a lap above the lap list, under the trace', async () => {
      await open(view(), RACE);
      const seat = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
      const form = within(seat).getByRole('form', { name: 'Add a lap for Ace' });
      const laps = within(seat).getByRole('table', { name: 'Laps for Ace' });
      expect(form.compareDocumentPosition(laps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });
});

describe('MarshalPage protests', () => {
  const RACE = `${HEAT}#1`;

  it('files a protest with an optional pilot and note', async () => {
    const { session } = await open(eventView({ phases: tree(), races: [savedRace()] }), RACE);
    expect(screen.getByText('No protest has been filed against this race.')).toBeVisible();
    const form = within(screen.getByRole('form', { name: 'File a protest' }));
    await fireEvent.click(form.getByRole('button', { name: 'File protest' }));
    await waitFor(() => expect(sent(session)).toEqual([{ FileProtest: { race: RACE } }]));
    await waitFor(() => expect(form.getByRole('button', { name: 'File protest' })).toBeEnabled());

    await fireEvent.change(form.getByRole('combobox', { name: 'Protest by' }), {
      target: { value: 'p-2b' }
    });
    await fireEvent.input(form.getByRole('textbox', { name: 'What is protested' }), {
      target: { value: ' Ace cut gate 3 ' }
    });
    await clickWhenReady(form.getByRole('button', { name: 'File protest' }));
    await waitFor(() =>
      expect(sent(session)[1]).toEqual({
        FileProtest: { race: RACE, by: 'p-2b', note: 'Ace cut gate 3' }
      })
    );
  });

  it('lists the protests by number and resolves an open one with a note', async () => {
    const { session } = await open(
      eventView({
        phases: tree(),
        races: [savedRace()],
        protests: [
          { protest: 'pr-1q', race: RACE, by: 'p-2b', note: 'Ace cut gate 3' },
          { protest: 'pr-2w', race: RACE, outcome: 'Denied' },
          { protest: 'pr-3e', race: 'other#1' }
        ]
      }),
      RACE
    );
    const list = within(screen.getByRole('list', { name: 'Protests against this race' }));
    const first = list.getByRole('listitem', { name: 'Protest 1' });
    expect(first).toHaveTextContent('Open');
    expect(first).toHaveTextContent('By Bee');
    expect(first).toHaveTextContent('Ace cut gate 3');
    const second = list.getByRole('listitem', { name: 'Protest 2' });
    expect(second).toHaveTextContent('Denied');
    expect(second).toHaveTextContent('No pilot named');
    expect(within(second).queryByRole('button')).toBeNull();
    expect(list.queryByRole('listitem', { name: 'Protest 3' })).toBeNull();
    expect(document.body.textContent).not.toContain('pr-1q');

    await fireEvent.input(
      within(first).getByRole('textbox', { name: 'Note for the outcome of protest 1' }),
      { target: { value: 'Video shows a clean pass' } }
    );
    await fireEvent.click(within(first).getByRole('button', { name: 'Denied: protest 1' }));
    await waitFor(() =>
      expect(sent(session)).toEqual([
        {
          Record: {
            ProtestResolved: {
              protest: 'pr-1q',
              outcome: 'Denied',
              note: 'Video shows a clean pass'
            }
          }
        }
      ])
    );
  });
});

describe('MarshalPage trace', () => {
  const RACE = `${HEAT}#1`;
  const GATE = 'gate-x1y2';

  /** The saved race, flown on the Gate timer, with signal logged for the first seat. */
  function onGate(): { view: EventView; signal: RaceSignal } {
    const flown = savedRace();
    flown.seats = flown.seats.map((seat, index) => ({
      ...seat,
      adapter: GATE,
      seat: String(index)
    }));
    const signal: RaceSignal = {
      race: RACE,
      seats: [
        {
          adapter: GATE,
          seat: '0',
          start_at: START,
          chunks: [
            {
              adapter: GATE,
              seat: '0',
              from: START,
              period_micros: 100_000,
              levels: Array.from({ length: 300 }, (_, i) => (i % 80 === 10 ? -500 : -900)),
              unit: 'TenthsDbm'
            }
          ],
          thresholds: [{ adapter: GATE, seat: '0', enter: -600, exit: -700, unit: 'TenthsDbm' }]
        },
        { adapter: GATE, seat: '1', start_at: START, chunks: [], thresholds: [] }
      ]
    };
    return { view: eventView({ phases: tree(), races: [flown] }), signal };
  }

  /** jsdom lays nothing out, so give the canvas a width to click on. */
  function layOut() {
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 100,
      width: 1000,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({})
    });
  }

  const clickAt = async (canvas: Element, x: number) => {
    await fireEvent.mouseDown(canvas, { clientX: x, button: 0 });
    await fireEvent.mouseUp(canvas, { clientX: x, button: 0 });
  };

  it('reads the signal for the race and shows a named trace where a seat has one', async () => {
    const { view, signal } = onGate();
    const { session } = await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const picture = await within(ace).findByRole('img');
    expect(session.getRaceSignal).toHaveBeenCalledWith(EVENT.id, RACE);
    expect(picture.getAttribute('aria-label')).toContain('Signal for Ace on Seat 1');
    expect(picture.querySelector('canvas')).not.toBeNull();
    expect(ace).toHaveTextContent('Seat 1 · Gate');
    // The other seat logged nothing: one plain sentence naming the timer.
    await pickSeat('Bee');
    const bee = screen.getByRole('listitem', { name: 'Seat 2, Bee' });
    expect(within(bee).getByTestId('no-signal')).toHaveTextContent(
      'Gate logged no signal for this seat, so there is no trace.'
    );
    expectNoRawIds();
  });

  it('a click on a crossing picks its lap in the list, and picking in the list shows on the trace', async () => {
    layOut();
    const { view, signal } = onGate();
    await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    const marks = traceMarks(view.races[0].seats[0], START);
    const whole = wholeWindow(new RaceTrace(signal.seats[0].chunks), marks)!;
    // Lap 2 ended 10.5 s into the race.
    const x = ((START + 10.5 * S - whole.from) / (whole.to - whole.from)) * 1000;
    await clickAt(canvas, x + 2);
    const lap2 = within(ace).getByRole('button', { name: /^Lap 2$/ });
    await waitFor(() => expect(lap2).toHaveAttribute('aria-pressed', 'true'));
    // Picking another row moves the highlight; picking it again clears it.
    const lap1 = within(ace).getByRole('button', { name: /^Lap 1$/ });
    await fireEvent.click(lap1);
    expect(lap1).toHaveAttribute('aria-pressed', 'true');
    expect(lap2).toHaveAttribute('aria-pressed', 'false');
    await fireEvent.click(lap1);
    expect(lap1).toHaveAttribute('aria-pressed', 'false');
  });

  // ── Moving a crossing ──────────────────────────────────────────────────────
  /** Where a moment of the race sits across the 1000 px canvas, and back. */
  function scale(view: EventView, signal: RaceSignal) {
    const marks = traceMarks(view.races[0].seats[0], START);
    const whole = wholeWindow(new RaceTrace(signal.seats[0].chunks), marks)!;
    return {
      x: (seconds: number) => ((START + seconds * S - whole.from) / (whole.to - whole.from)) * 1000,
      at: (x: number) => Math.round(whole.from + (x / 1000) * (whole.to - whole.from))
    };
  }

  it('dragging a crossing previews the move, and nothing is sent until "Move it"', async () => {
    layOut();
    const { view, signal } = onGate();
    const { session } = await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    const { x, at } = scale(view, signal);
    // Lap 2 ended 10.5 s into the race. Drag it to about 12 s.
    const to = x(12);
    await fireEvent.mouseDown(canvas, { clientX: x(10.5) + 1, button: 0 });
    await fireEvent.mouseMove(canvas, { clientX: to });
    await fireEvent.mouseUp(canvas, { clientX: to, button: 0 });

    const bar = within(ace).getByRole('group', { name: 'Move lap 2 of Ace' });
    expect(bar).toHaveTextContent('Move lap 2 from 10.500 s to');
    expect(within(bar).getByTestId('move-laps')).toHaveTextContent(
      /lap 2 becomes .+, lap 3 becomes .+\./
    );
    expect(within(ace).getByTestId('trace-moving')).toHaveTextContent('2');
    expect(within(ace).getByRole('button', { name: /^Lap 2$/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(session.sendCommand).not.toHaveBeenCalled();

    await fireEvent.click(within(bar).getByRole('button', { name: 'Move it' }));
    await waitFor(() =>
      expect(sent(session)).toEqual([
        { Record: { LapAdjusted: { race: RACE, crossing: 12, at: at(to) } } }
      ])
    );
    await waitFor(() => expect(within(ace).queryByTestId('trace-moving')).toBeNull());
  });

  it('a move can be cancelled, and a drag on an empty spot still slides the trace', async () => {
    layOut();
    const { view, signal } = onGate();
    const { session } = await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    const { x } = scale(view, signal);
    await fireEvent.mouseDown(canvas, { clientX: x(10.5), button: 0 });
    await fireEvent.mouseMove(canvas, { clientX: x(13) });
    await fireEvent.mouseUp(canvas, { clientX: x(13), button: 0 });
    const bar = within(ace).getByRole('group', { name: 'Move lap 2 of Ace' });
    await fireEvent.click(within(bar).getByRole('button', { name: 'Cancel' }));
    expect(within(ace).queryByRole('group', { name: 'Move lap 2 of Ace' })).toBeNull();
    // Away from any crossing, a drag moves nothing.
    await fireEvent.mouseDown(canvas, { clientX: x(14), button: 0 });
    await fireEvent.mouseMove(canvas, { clientX: x(16) });
    await fireEvent.mouseUp(canvas, { clientX: x(16), button: 0 });
    expect(within(ace).queryByRole('group', { name: /^Move .* of Ace$/ })).toBeNull();
    expect(session.sendCommand).not.toHaveBeenCalled();
  });

  // ── Moving along a zoomed-in trace ─────────────────────────────────────────
  /** The stretch on screen, as the two times written under the plot. */
  const showing = (seat: HTMLElement) =>
    (within(seat).getByTestId('trace-window').textContent ?? '').match(/-?\d+\.\d+/g)!.map(Number);

  /** Open the gate race with the trace zoomed in twice (a quarter of the race on screen). */
  async function zoomedIn() {
    layOut();
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 10,
      width: 1000,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => ({})
    });
    const { view, signal } = onGate();
    const { session } = await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    expect(within(ace).queryByRole('scrollbar')).toBeNull();
    const zoomIn = within(ace).getByRole('button', { name: 'Zoom in' });
    await fireEvent.click(zoomIn);
    await fireEvent.click(zoomIn);
    return { ace, canvas, session, bar: within(ace).getByRole('scrollbar') };
  }

  it('zoomed in, a scroll bar shows which part is on screen and goes away at the whole race', async () => {
    const { ace, bar } = await zoomedIn();
    // Zooming with the buttons keeps the middle, so the plot is halfway along.
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    expect(bar).toHaveAttribute('aria-orientation', 'horizontal');
    expect(document.getElementById(bar.getAttribute('aria-controls')!)?.tagName).toBe('CANVAS');
    const thumb = within(ace).getByTestId('trace-thumb');
    expect(thumb.style.width).toBe('250px');
    expect(thumb.style.left).toBe('375px');
    await fireEvent.click(within(ace).getByRole('button', { name: 'Whole race' }));
    expect(within(ace).queryByRole('scrollbar')).toBeNull();
  });

  it('dragging the scroll bar handle, or pressing beside it, slides the trace', async () => {
    const { ace, bar, session } = await zoomedIn();
    const [from, to] = showing(ace);
    // Grab the handle (375–625 px) and take it 100 px right.
    await fireEvent.mouseDown(bar, { clientX: 400, button: 0 });
    expect(showing(ace)).toEqual([from, to]);
    await fireEvent.mouseMove(document.body, { clientX: 500 });
    await fireEvent.mouseUp(document.body, { clientX: 500, button: 0 });
    const [later] = showing(ace);
    expect(later).toBeGreaterThan(from);
    expect(showing(ace)[1] - later).toBeCloseTo(to - from, 2);
    expect(within(ace).getByTestId('trace-thumb').style.left).toBe('475px');
    // Once let go, the mouse no longer moves it.
    await fireEvent.mouseMove(document.body, { clientX: 900 });
    expect(showing(ace)[0]).toBe(later);
    // A press at the far left of the bar goes to the start of the race.
    await fireEvent.mouseDown(bar, { clientX: 2, button: 0 });
    await fireEvent.mouseUp(document.body, { clientX: 2, button: 0 });
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    expect(within(ace).getByRole('button', { name: 'Earlier' })).toBeDisabled();
    // A finger does the same.
    await fireEvent.touchStart(bar, { touches: [{ clientX: 125 }] });
    await fireEvent.touchMove(bar, { touches: [{ clientX: 875 }] });
    await fireEvent.touchEnd(bar, { changedTouches: [{ clientX: 875 }] });
    expect(bar).toHaveAttribute('aria-valuenow', '100');
    expect(session.sendCommand).not.toHaveBeenCalled();
  });

  it('the scroll bar takes the arrow keys, Home and End', async () => {
    const { ace, bar } = await zoomedIn();
    const [from] = showing(ace);
    await fireEvent.keyDown(bar, { key: 'ArrowRight' });
    expect(showing(ace)[0]).toBeGreaterThan(from);
    await fireEvent.keyDown(bar, { key: 'ArrowLeft' });
    expect(showing(ace)[0]).toBeCloseTo(from, 2);
    await fireEvent.keyDown(bar, { key: 'End' });
    expect(bar).toHaveAttribute('aria-valuenow', '100');
    expect(within(ace).getByRole('button', { name: 'Later' })).toBeDisabled();
    await fireEvent.keyDown(bar, { key: 'Home' });
    expect(bar).toHaveAttribute('aria-valuenow', '0');
  });

  it('a sideways scroll slides the trace, and an up-and-down one still zooms', async () => {
    const { ace, canvas } = await zoomedIn();
    const [from, to] = showing(ace);
    // A trackpad swipe: 100 px across a 1000 px plot is a tenth of what is on screen.
    await fireEvent.wheel(canvas, { deltaX: 100, deltaY: 3, clientX: 500 });
    expect(showing(ace)[0]).toBeCloseTo(from + (to - from) / 10, 2);
    expect(showing(ace)[1] - showing(ace)[0]).toBeCloseTo(to - from, 2);
    // Shift and the wheel, on a browser that leaves it as up-and-down.
    await fireEvent.wheel(canvas, { deltaY: -100, shiftKey: true, clientX: 500 });
    expect(showing(ace)[0]).toBeCloseTo(from, 2);
    // The plain wheel zooms, as before.
    await fireEvent.wheel(canvas, { deltaY: -100, clientX: 500 });
    expect(showing(ace)[1] - showing(ace)[0]).toBeLessThan(to - from);
  });

  it('a drag on an empty spot slides the trace, and carries on outside the plot', async () => {
    const { ace, canvas, session } = await zoomedIn();
    const [from, to] = showing(ace);
    // Away from any crossing. The mouse leaves the canvas and the drag goes on.
    await fireEvent.mouseDown(canvas, { clientX: 700, button: 0 });
    await fireEvent.mouseLeave(canvas);
    await fireEvent.mouseMove(document.body, { clientX: 500 });
    await fireEvent.mouseUp(document.body, { clientX: 500, button: 0 });
    // 200 px left on a 1000 px plot: a fifth of what is on screen, later.
    expect(showing(ace)[0]).toBeCloseTo(from + (to - from) / 5, 2);
    expect(within(ace).queryByRole('group', { name: /^Move .* of Ace$/ })).toBeNull();
    expect(session.sendCommand).not.toHaveBeenCalled();
  });

  it('a finger drags a crossing the same way', async () => {
    layOut();
    const { view, signal } = onGate();
    await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    const { x } = scale(view, signal);
    await fireEvent.touchStart(canvas, { touches: [{ clientX: x(10.5) }] });
    await fireEvent.touchMove(canvas, { touches: [{ clientX: x(12) }] });
    await fireEvent.touchEnd(canvas, { changedTouches: [{ clientX: x(12) }] });
    expect(within(ace).getByRole('group', { name: 'Move lap 2 of Ace' })).toBeInTheDocument();
  });

  it('"Move here" moves the picked lap to the spot picked on the trace', async () => {
    layOut();
    const { view, signal } = onGate();
    const { session } = await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    const { x, at } = scale(view, signal);
    await fireEvent.click(within(ace).getByRole('button', { name: /^Lap 2$/ }));
    // Nowhere to move it to yet.
    expect(within(ace).queryByRole('button', { name: 'Move lap 2 of Ace here' })).toBeNull();
    await clickAt(canvas, x(12));
    await fireEvent.click(
      await within(ace).findByRole('button', { name: 'Move lap 2 of Ace here' })
    );
    const bar = within(ace).getByRole('group', { name: 'Move lap 2 of Ace' });
    await fireEvent.click(within(bar).getByRole('button', { name: 'Move it' }));
    await waitFor(() =>
      expect(sent(session)).toEqual([
        { Record: { LapAdjusted: { race: RACE, crossing: 12, at: at(x(12)) } } }
      ])
    );
  });

  // ── The race's video, lined up with the trace ──────────────────────────────
  /** The race started 100 s on the Director's clock, and its video 5 s before that. */
  function filmed(video: Partial<NonNullable<RaceView['video']>> = {}) {
    const { view, signal } = onGate();
    view.races[0] = {
      ...view.races[0],
      started_at: 100 * S,
      video: {
        file: 'C:\\Videos\\Night race 1 - Clean.mp4',
        first_frame_at: 95 * S,
        clean: true,
        old_overlaid_file: 'C:\\Videos\\Night race 1 - Overlay.mp4',
        overlay: 'NeedsRender',
        ...video
      }
    };
    return { view, signal };
  }
  const videoUrl = (event: string, race: string, which: string) =>
    `http://d.local/${event}/${encodeURIComponent(race)}/${which}`;
  const openFilmed = async (video?: Partial<NonNullable<RaceView['video']>>) => {
    const { view, signal } = filmed(video);
    const { session } = await open(
      view,
      RACE,
      { getRaceSignal: vi.fn(async () => signal) },
      undefined,
      { videoUrl }
    );
    return { view, signal, session };
  };
  /** The player, with a clock jsdom lets a test read and set. */
  function player(): HTMLVideoElement {
    const video = document.querySelector('video')!;
    if (!Object.getOwnPropertyDescriptor(video, 'currentTime')) {
      let at = 0;
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => at,
        set: (value: number) => (at = value)
      });
      video.pause = () => {};
    }
    return video;
  }

  it('offers no video for a race that has none, or a console that cannot reach the files', async () => {
    const { view, signal } = onGate();
    await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) }, undefined, { videoUrl });
    expect(screen.queryByRole('region', { name: 'Video of the race' })).toBeNull();
    expect(screen.queryByRole('button', { name: /video/i })).toBeNull();
  });

  it('plays the overlay video first, even when its laps are out of date, and says so', async () => {
    globalThis.localStorage?.removeItem('gridfpv.marshal.video');
    await openFilmed();
    const region = screen.getByRole('region', { name: 'Video of the race' });
    const video = player();
    expect(video).toHaveAttribute(
      'src',
      `http://d.local/${EVENT.id}/${encodeURIComponent(RACE)}/overlay`
    );
    expect(within(region).getByTestId('video-out-of-date')).toHaveTextContent('Laps changed since');
    expect(region).toHaveTextContent('Its clock is still right.');
    // The clean recording can be picked instead.
    await fireEvent.click(within(region).getByRole('radio', { name: 'Clean, no overlay' }));
    expect(document.querySelector('video')).toHaveAttribute(
      'src',
      `http://d.local/${EVENT.id}/${encodeURIComponent(RACE)}/recording`
    );
    expect(within(region).queryByTestId('video-out-of-date')).toBeNull();
    expectNoRawIds();
  });

  it('opens on the start of the race, and the line on the trace follows the video', async () => {
    layOut();
    await openFilmed();
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    await within(ace).findByRole('img');
    const video = player();
    // Loaded: it goes to the start, which sits 5 s into the file.
    await fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(5);
    await waitFor(() =>
      expect(screen.getByTestId('video-moment')).toHaveTextContent('0.000 s into the race')
    );
    const line = await within(ace).findByTestId('trace-cursor');
    const leftAtStart = Number.parseFloat(line.style.left);
    // 15.5 s into the file is 10.5 s into the race: the line has moved right.
    video.currentTime = 15.5;
    await fireEvent.timeUpdate(video);
    await waitFor(() =>
      expect(screen.getByTestId('video-moment')).toHaveTextContent('10.500 s into the race')
    );
    expect(Number.parseFloat(within(ace).getByTestId('trace-cursor').style.left)).toBeGreaterThan(
      leftAtStart
    );
  });

  it('a click on the trace, or on a lap, moves the video to that moment', async () => {
    layOut();
    const { view, signal } = await openFilmed();
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    const video = player();
    await fireEvent.loadedMetadata(video);
    const marks = traceMarks(view.races[0].seats[0], START);
    const whole = wholeWindow(new RaceTrace(signal.seats[0].chunks), marks)!;

    // An empty spot: exactly the time clicked, 5 s later in the file than in the race.
    const at = timeAtX(whole, 1000, 480);
    await clickAt(canvas, 480);
    expect(video.currentTime).toBeCloseTo((at - START) / S + 5, 5);

    // A crossing: the crossing itself. Lap 2 ended 10.5 s into the race.
    const x = ((START + 10.5 * S - whole.from) / (whole.to - whole.from)) * 1000;
    await clickAt(canvas, x + 2);
    expect(video.currentTime).toBeCloseTo(15.5, 5);

    // And picking a lap in the list does the same. Lap 1 ended before lap 2.
    await fireEvent.click(within(ace).getByRole('button', { name: /^Lap 1$/ }));
    expect(video.currentTime).toBeLessThan(15.5);
    expect(video.currentTime).toBeGreaterThan(5);
  });

  it('"add a lap" is always where the video is, and typing a time moves the video', async () => {
    layOut();
    const { session } = await openFilmed();
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    await within(ace).findByRole('img');
    const video = player();
    await fireEvent.loadedMetadata(video);
    const box = within(ace).getByRole('textbox', { name: 'Seconds into the race, for Ace' });
    // Opened on the start: the box says so.
    await waitFor(() => expect(box).toHaveValue('0.000'));

    // The video plays on to 12.25 s into the race (17.25 s into the file): the box follows.
    video.currentTime = 17.25;
    await fireEvent.timeUpdate(video);
    await waitFor(() => expect(box).toHaveValue('12.250'));
    await fireEvent.click(within(ace).getByRole('button', { name: 'Add a lap here' }));
    await waitFor(() =>
      expect(sent(session)).toEqual([
        {
          Record: {
            LapInserted: { race: RACE, adapter: GATE, seat: '0', at: START + 12.25 * S }
          }
        }
      ])
    );
    // The box stays on the video's moment after the lap is added.
    expect(box).toHaveValue('12.250');

    // Typing a time moves the video there, and the typing is not overwritten.
    await fireEvent.focus(box);
    await fireEvent.input(box, { target: { value: '20.5' } });
    expect(video.currentTime).toBeCloseTo(25.5, 5);
    expect(box).toHaveValue('20.5');

    // Before the start there is no lap to add.
    await fireEvent.blur(box);
    video.currentTime = 2;
    await fireEvent.timeUpdate(video);
    await waitFor(() => expect(box).toHaveValue(''));
    expect(within(ace).getByRole('button', { name: 'Add lap' })).toBeDisabled();
  });

  it('the space bar plays and pauses from anywhere on the page, but not while typing', async () => {
    layOut();
    await openFilmed();
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    await within(ace).findByRole('img');
    const video = player();
    let paused = true;
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused });
    video.play = vi.fn(async () => {
      paused = false;
    });
    video.pause = vi.fn(() => {
      paused = true;
    });
    const press = async (target: Element) => {
      const down = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
      target.dispatchEvent(down);
      await Promise.resolve();
      return down.defaultPrevented;
    };

    // From the page itself: it plays, and the page does not scroll.
    expect(await press(document.body)).toBe(true);
    expect(video.play).toHaveBeenCalledTimes(1);
    // From a button under the focus: it pauses, and the button is not pressed.
    const lap = within(ace).getByRole('button', { name: /^Lap 1$/ });
    expect(await press(lap)).toBe(true);
    expect(video.pause).toHaveBeenCalledTimes(1);
    const up = new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true });
    lap.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    // In a text box a space is a space: nothing is stolen, and the video is left alone.
    const note = screen.getByPlaceholderText('What is protested (optional)');
    expect(await press(note)).toBe(false);
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(video.pause).toHaveBeenCalledTimes(1);
    // Other keys, and the space bar with Ctrl held, are not touched.
    const other = new KeyboardEvent('keydown', {
      key: ' ',
      ctrlKey: true,
      bubbles: true,
      cancelable: true
    });
    document.body.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
    expect(video.play).toHaveBeenCalledTimes(1);
  });

  it('the video can be hidden, and the choice is kept', async () => {
    globalThis.localStorage?.removeItem('gridfpv.marshal.video');
    layOut();
    await openFilmed();
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    await within(ace).findByRole('img');
    await fireEvent.loadedMetadata(player());
    await within(ace).findByTestId('trace-cursor');
    await fireEvent.click(screen.getByRole('button', { name: 'Hide video' }));
    expect(document.querySelector('video')).toBeNull();
    // With no video open there is no line on the trace.
    await waitFor(() => expect(within(ace).queryByTestId('trace-cursor')).toBeNull());
    expect(globalThis.localStorage?.getItem('gridfpv.marshal.video')).toBe('off');
    await fireEvent.click(screen.getByRole('button', { name: 'Show video' }));
    expect(document.querySelector('video')).not.toBeNull();
    globalThis.localStorage?.removeItem('gridfpv.marshal.video');
  });

  it('says so in words when the video cannot be played, with where the file is', async () => {
    globalThis.localStorage?.removeItem('gridfpv.marshal.video');
    await openFilmed();
    await fireEvent.error(player());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This video cannot be played here.');
    expect(alert).toHaveTextContent('Night race 1 - Overlay.mp4');
  });

  it('a click on an empty spot offers "Add a lap here" at that exact time', async () => {
    layOut();
    const { view, signal } = onGate();
    const { session } = await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    const canvas = (await within(ace).findByRole('img')).querySelector('canvas')!;
    const marks = traceMarks(view.races[0].seats[0], START);
    const whole = wholeWindow(new RaceTrace(signal.seats[0].chunks), marks)!;
    const at = timeAtX(whole, 1000, 480);

    await clickAt(canvas, 480);
    const box = within(ace).getByRole('textbox', { name: 'Seconds into the race, for Ace' });
    await waitFor(() => expect(box).toHaveValue(((at - START) / S).toFixed(6)));
    await fireEvent.click(within(ace).getByRole('button', { name: 'Add a lap here' }));
    await waitFor(() =>
      expect(sent(session)).toEqual([
        { Record: { LapInserted: { race: RACE, adapter: GATE, seat: '0', at } } }
      ])
    );
  });

  it('the buttons zoom and pan the trace, and Whole race puts it back', async () => {
    const { view, signal } = onGate();
    await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    await within(ace).findByRole('img');
    const shown = within(ace).getByTestId('trace-window');
    const whole = shown.textContent;
    expect(within(ace).getByRole('button', { name: 'Zoom out' })).toBeDisabled();
    await fireEvent.click(within(ace).getByRole('button', { name: 'Zoom in' }));
    const zoomed = shown.textContent;
    expect(zoomed).not.toBe(whole);
    await fireEvent.click(within(ace).getByRole('button', { name: 'Later' }));
    expect(shown.textContent).not.toBe(zoomed);
    await fireEvent.click(within(ace).getByRole('button', { name: 'Whole race' }));
    expect(shown.textContent).toBe(whole);
  });

  it('draws the start, each crossing with its number, what does not count, and the levels', async () => {
    // jsdom has no canvas, so stand one in that records what is written on it.
    const written: string[] = [];
    const context = new Proxy(
      { fillText: (text: string) => written.push(text) },
      {
        get: (target, key) =>
          key in target ? target[key as keyof typeof target] : () => undefined,
        set: () => true
      }
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      context as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(160);
    const { view, signal } = onGate();
    await open(view, RACE, { getRaceSignal: vi.fn(async () => signal) });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    await within(ace).findByRole('img');
    await waitFor(() => expect(written).toContain('Start'));
    // The hole shot, laps 1 to 3, the two crossings that do not count, and both levels.
    for (const text of ['HS', '1', '2', '3', 'Enter', 'Exit']) expect(written).toContain(text);
    expect(written.filter((text) => text === '×')).toHaveLength(2);
    expect(written.some((text) => text.endsWith(' dBm'))).toBe(true);

    // Picking a lap in the list draws the trace again.
    const before = written.length;
    await fireEvent.click(within(ace).getByRole('button', { name: /^Lap 2$/ }));
    await waitFor(() => expect(written.length).toBeGreaterThan(before));
  });

  it('says so when the signal cannot be read, and the lap list still works', async () => {
    const { view } = onGate();
    await open(view, RACE, {
      getRaceSignal: vi.fn(async () => Promise.reject(new Error('unreachable')))
    });
    const ace = screen.getByRole('listitem', { name: 'Seat 1, Ace' });
    expect(
      await within(ace).findByText(
        'The signal for this race could not be read. The lap list still works.'
      )
    ).toBeVisible();
    expect(within(ace).getByRole('button', { name: 'Remove lap 1 of Ace' })).toBeEnabled();
  });
});

describe('MarshalPage: which timer to look at', () => {
  const GATE = 'gate-x1y2';
  const BACKUP = 'backup-c3d4';
  const SPARE = 'spare-e5f6';
  const TIMERS = [
    timerView(GATE, 'Gate', 2),
    timerView(BACKUP, 'Backup', 2),
    timerView(SPARE, 'Spare', 2)
  ];
  const levels = Array.from({ length: 300 }, (_, i) => (i % 80 === 10 ? -500 : -900));
  /** A seat's logged signal: a trace when `traced`, and nothing but the start when not. */
  const logged = (
    adapter: string,
    seat: string,
    traced: boolean,
    standsFor?: string
  ): SeatSignal => ({
    adapter,
    seat,
    ...(standsFor === undefined ? {} : { stands_for: standsFor }),
    start_at: START,
    chunks: traced
      ? [{ adapter, seat, from: START, period_micros: 100_000, levels, unit: 'TenthsDbm' }]
      : [],
    thresholds: []
  });

  /**
   * Race `number` of the heat, flown on Gate with the given alternates. Its laps are
   * counted from Gate unless `over` says another timer.
   *
   * - Ace, seat 1: Gate logged no trace; Backup did. Backup heard Ace's passes as a hole
   *   shot and three laps of its own, the last at 25 s: a pass Gate has no crossing for
   *   (a missed pass). Backup also has a crossing it did not count.
   * - Bee, seat 2: Gate logged a trace; Backup heard and logged nothing for the seat.
   */
  function flown(
    number: number,
    alternates: string[],
    over: Partial<NonNullable<RaceView['timing']>> = {},
    raceOver: Partial<RaceView> = {}
  ): { race: RaceView; signal: RaceSignal } {
    const on = savedRace({
      race: `${HEAT}#${number}`,
      needs_marshal: false,
      note: undefined,
      ...raceOver
    });
    on.seats = on.seats.map((seat, index) => ({ ...seat, adapter: GATE, seat: String(index) }));
    if (alternates.length > 0) {
      on.seats[0].missed = [{ crossing: 31, at: START + 25 * S, timer: BACKUP }];
      on.seats[0].other_timers = [
        {
          timer: BACKUP,
          hole_shot: { crossing: 30, at: START + 1.1 * S },
          laps: [lap(32, 1.1, 9), lap(33, 9, 18), lap(31, 18, 25)],
          uncounted: [{ crossing: 34, at: START + 18.3 * S, why: 'UnderMinLap' }]
        }
      ];
      on.timing = {
        primary: GATE,
        alternates,
        splits: [],
        traps: [],
        speed_unit: 'Kmh',
        lap_timer: GATE,
        heard: [
          { timer: GATE, heard: 4, passes: 5 },
          { timer: BACKUP, heard: 5, passes: 5 }
        ],
        ...over
      };
    }
    const signal: RaceSignal = {
      race: on.race,
      seats: [
        // The alternate's are first, and Backup's own handles are the same as Gate's, so
        // only `stands_for` tells them apart.
        logged(BACKUP, '0', true, '0'),
        logged(GATE, '0', false),
        logged(GATE, '1', true)
      ]
    };
    return { race: on, signal };
  }

  async function openOn(
    races: { race: RaceView; signal: RaceSignal }[],
    raceId: string,
    sessionOver: Partial<LiveSession> = {}
  ) {
    const view = eventView({ phases: tree(), races: races.map((entry) => entry.race) });
    const getRaceSignal = vi.fn(
      async (_event: string, id: string) => races.find((entry) => entry.race.race === id)!.signal
    );
    const { session, live } = await openLive(
      view,
      {
        listPilots: vi.fn(async () => PILOTS),
        listTimers: vi.fn(async () => TIMERS),
        getRaceSignal,
        ...sessionOver
      },
      EVENT.id
    );
    const rendered = render(MarshalPage, { live, race: raceId, onopen: vi.fn(), onrun: vi.fn() });
    await waitFor(() => expect(getRaceSignal).toHaveBeenCalledWith(EVENT.id, raceId));
    return { session, ...rendered };
  }

  const picker = () => screen.getByLabelText('Timer to look at') as HTMLSelectElement;
  const options = () => [...picker().options].map((option) => option.textContent?.trim());
  const ace = () => screen.getByRole('listitem', { name: 'Seat 1, Ace' });
  const rowsOf = (who: 'Ace' | 'Bee') =>
    within(within(document.body).getByRole('table', { name: `Laps for ${who}` }))
      .getAllByRole('row')
      .slice(1)
      .map(cells);
  const countFrom = (timer: string) =>
    screen.queryByRole('button', { name: `Count from ${timer}` });
  const noTimerIds = () => {
    expectNoRawIds();
    const text = document.body.textContent ?? '';
    const said = [...document.body.querySelectorAll('[aria-label], [title]')]
      .map((el) => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`)
      .join(' ');
    for (const raw of [GATE, BACKUP, SPARE]) {
      expect(text).not.toContain(raw);
      expect(said).not.toContain(raw);
    }
  };
  /** What Gate, the counted timer, has for Ace. */
  const GATE_ROWS = [
    expect.stringMatching(/^Hole shot Starts lap 1 1\.000 s/),
    expect.stringMatching(/^Lap 1 8\.000 9\.000 s/),
    expect.stringMatching(/^Lap 2 1\.500 Best 10\.500 s/),
    expect.stringMatching(/^Lap 3 7\.500 18\.000 s/)
  ];
  /** What Backup heard of Ace: its own crossings, none of them rulable. */
  const BACKUP_ROWS = [
    'Hole shot Starts lap 1 1.100 s',
    'Lap 1 7.900 9.000 s',
    'Lap 2 9.000 18.000 s',
    'Lap 3 7.000 Best 25.000 s'
  ];
  const RULINGS = [/^Remove/, /^Mark/, /^Add/, /^Move/, /^Restore/, /^Count the/, /alse start/];

  it('has no timer to pick for a race on one timer', async () => {
    const one = flown(1, []);
    await openOn([one], one.race.race);
    await within(ace()).findByTestId('no-signal');
    expect(screen.queryByLabelText('Timer to look at')).toBeNull();
    expect(screen.queryByTestId('look-only')).toBeNull();
    expect(screen.queryByTestId('hit-rate')).toBeNull();
    expect(screen.queryByTestId('lap-timer-auto')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Count from/ })).toBeNull();
    expect(screen.queryByRole('list', { name: /^Missed passes/ })).toBeNull();
    // The seats are still there to pick from.
    expect(screen.getByRole('list', { name: 'Seat to marshal' })).toBeVisible();
  });

  it('has no timer to pick for a bench race', async () => {
    await open(eventView({ phases: tree(), races: [savedRace()] }), `${HEAT}#1`);
    expect(screen.queryByLabelText('Timer to look at')).toBeNull();
  });

  it('offers the primary and each alternate by name and part, opens on the counted timer and marks it', async () => {
    const two = flown(1, [BACKUP, SPARE]);
    await openOn([two], two.race.race);
    expect(options()).toEqual([
      'Gate (Primary) · counted',
      'Backup (Alternate)',
      'Spare (Alternate 2)'
    ]);
    expect(picker()).toHaveValue(GATE);
    expect(picker()).toHaveAttribute(
      'title',
      'Laps count from one timer. Pick another to see what it heard.'
    );
    // On the counted timer: the seat's own laps and signal, rulings on, and nothing to
    // switch to. Gate logged no trace for Ace, and did for Bee.
    expect(screen.queryByTestId('look-only')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Count from/ })).toBeNull();
    expect(screen.queryByTestId('lap-timer-auto')).toBeNull();
    expect(rowsOf('Ace')).toEqual(GATE_ROWS);
    expect(within(ace()).getByRole('button', { name: 'Remove lap 1 of Ace' })).toBeEnabled();
    expect(await within(ace()).findByTestId('no-signal')).toHaveTextContent(
      'Gate logged no signal for this seat, so there is no trace.'
    );
    await pickSeat('Bee');
    const bee = screen.getByRole('listitem', { name: 'Seat 2, Bee' });
    const picture = within(bee).getByRole('img');
    expect(picture.getAttribute('aria-label')).toContain('Signal for Bee on Seat 2 over');
    expect(picture.getAttribute('aria-label')).not.toContain('heard it');
    noTimerIds();
  });

  it('opens on the alternate, marked counted, when the race is counted from it', async () => {
    const two = flown(1, [BACKUP, SPARE], { lap_timer: BACKUP });
    await openOn([two], two.race.race);
    expect(picker()).toHaveValue(BACKUP);
    expect(options()).toEqual([
      'Gate (Primary)',
      'Backup (Alternate) · counted',
      'Spare (Alternate 2)'
    ]);
    // The counted timer is the one to rule on, whichever part it has.
    expect(screen.queryByTestId('look-only')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Count from/ })).toBeNull();
    expect(within(ace()).getByRole('button', { name: 'Remove lap 1 of Ace' })).toBeEnabled();
    // The trace is the counted timer's.
    const picture = await within(ace()).findByRole('img');
    expect(picture.getAttribute('aria-label')).toContain('as Backup heard it');
    // Gate is now the one to look at only, and the one to switch back to.
    await fireEvent.change(picker(), { target: { value: GATE } });
    expect(words(screen.getByTestId('look-only'))).toBe('Gate · look only');
    expect(countFrom('Gate')).toBeEnabled();
    expect(countFrom('Backup')).toBeNull();
    noTimerIds();
  });

  it('choosing another timer shows that timer’s own laps and signal, to look at only', async () => {
    const two = flown(1, [BACKUP, SPARE]);
    await openOn([two], two.race.race);
    await within(ace()).findByTestId('no-signal');
    await fireEvent.change(picker(), { target: { value: BACKUP } });
    expect(picker()).toHaveValue(BACKUP);

    const note = within(ace()).getByTestId('look-only');
    expect(words(note)).toBe('Backup · look only');
    expect(note).toHaveAttribute('title', 'These laps do not count. Nothing here can be changed.');
    expect(ace()).toHaveClass('look-only');
    // Backup's trace for the seat, where Gate had none.
    const picture = await within(ace()).findByRole('img');
    expect(picture.getAttribute('aria-label')).toContain(
      'Signal for Ace on Seat 1 as Backup heard it over the whole race'
    );
    expect(within(ace()).queryByTestId('no-signal')).toBeNull();
    // Backup's laps, not Gate's: the pass Gate missed is a lap here.
    expect(rowsOf('Ace')).toEqual(BACKUP_ROWS);
    const uncounted = within(ace()).getByRole('list', {
      name: 'Crossings of Ace that do not count'
    });
    expect(uncounted.children).toHaveLength(1);
    // Nothing to rule on, nothing to add, and no missed pass: those are the counted timer's.
    for (const name of RULINGS) expect(within(ace()).queryByRole('button', { name })).toBeNull();
    expect(within(ace()).queryByRole('form')).toBeNull();
    expect(screen.queryByRole('list', { name: /^Missed passes/ })).toBeNull();
    expect(ace().querySelector('[data-stat="place"]')).toBeNull();

    // Bee: Backup heard nothing and logged nothing. Gate's laps and trace are not shown as its.
    await pickSeat('Bee');
    const bee = screen.getByRole('listitem', { name: 'Seat 2, Bee' });
    expect(words(within(bee).getByTestId('look-only'))).toBe('Backup · look only');
    expect(bee).toHaveTextContent('No laps.');
    expect(within(bee).queryByRole('table')).toBeNull();
    expect(within(bee).queryByRole('img')).toBeNull();
    expect(within(bee).getByTestId('no-signal')).toHaveTextContent(
      'Backup logged no signal for this seat, so there is no trace.'
    );
    noTimerIds();
  });

  it('a timer that heard nothing in the race can still be looked at, and shows no laps', async () => {
    const two = flown(1, [BACKUP, SPARE]);
    await openOn([two], two.race.race);
    await within(ace()).findByTestId('no-signal');
    await fireEvent.change(picker(), { target: { value: SPARE } });
    expect(words(within(ace()).getByTestId('look-only'))).toBe('Spare · look only');
    expect(ace()).toHaveTextContent('No laps.');
    expect(countFrom('Spare')).toBeEnabled();
  });

  describe('Count from', () => {
    it('is beside the picker only while another timer is looked at, with a short tooltip', async () => {
      const two = flown(1, [BACKUP, SPARE]);
      await openOn([two], two.race.race);
      expect(screen.queryByRole('button', { name: /^Count from/ })).toBeNull();
      await fireEvent.change(picker(), { target: { value: BACKUP } });
      const button = countFrom('Backup')!;
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute(
        'title',
        'Count the whole race from this timer. You can switch back.'
      );
      expect(picker().closest('.timer-pick')).toContainElement(button);
      await fireEvent.change(picker(), { target: { value: SPARE } });
      expect(countFrom('Backup')).toBeNull();
      expect(countFrom('Spare')).toBeEnabled();
      await fireEvent.change(picker(), { target: { value: GATE } });
      expect(screen.queryByRole('button', { name: /^Count from/ })).toBeNull();
      noTimerIds();
    });

    it('sends the race and the timer looked at, once', async () => {
      const two = flown(1, [BACKUP, SPARE]);
      const { session } = await openOn([two], two.race.race);
      await fireEvent.change(picker(), { target: { value: SPARE } });
      await fireEvent.click(countFrom('Spare')!);
      await waitFor(() => expect(sent(session)).toHaveLength(1));
      expect(session.sendCommand).toHaveBeenCalledWith(EVENT.id, {
        Record: { LapTimerSet: { race: two.race.race, timer: SPARE } }
      });
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('switches back to the primary the same way', async () => {
      const two = flown(1, [BACKUP], { lap_timer: BACKUP });
      const { session } = await openOn([two], two.race.race);
      await fireEvent.change(picker(), { target: { value: GATE } });
      await fireEvent.click(countFrom('Gate')!);
      await waitFor(() =>
        expect(sent(session)).toEqual([
          { Record: { LapTimerSet: { race: two.race.race, timer: GATE } } }
        ])
      );
    });

    it("shows a refusal in the Director's words, and stays on the timer looked at", async () => {
      const SAID = 'This race is locked.';
      const two = flown(1, [BACKUP]);
      await openOn([two], two.race.race, {
        sendCommand: vi.fn(async () =>
          Promise.reject(Object.assign(new Error(SAID), { status: 409, code: 'Refused' }))
        )
      });
      await fireEvent.change(picker(), { target: { value: BACKUP } });
      await fireEvent.click(countFrom('Backup')!);
      expect(await screen.findByRole('alert')).toHaveTextContent(SAID);
      expect(picker()).toHaveValue(BACKUP);
      expect(options()[0]).toBe('Gate (Primary) · counted');
      await waitFor(() => expect(countFrom('Backup')).toBeEnabled());
    });

    it('is offered on a race that is still running: only a lock takes it away', async () => {
      const two = flown(1, [BACKUP], {}, { state: 'Running', stopped_at: undefined });
      await openOn([two], two.race.race);
      await fireEvent.change(picker(), { target: { value: BACKUP } });
      expect(countFrom('Backup')).toBeEnabled();
    });

    it('is not offered on a locked race, which can still be looked at through any timer', async () => {
      const two = flown(1, [BACKUP], {}, { locked: true });
      const { session } = await openOn([two], two.race.race);
      await fireEvent.change(picker(), { target: { value: BACKUP } });
      expect(words(within(ace()).getByTestId('look-only'))).toBe('Backup · look only');
      expect(rowsOf('Ace')).toEqual(BACKUP_ROWS);
      expect(screen.queryByRole('button', { name: /^Count from/ })).toBeNull();
      expect(session.sendCommand).not.toHaveBeenCalled();
    });
  });

  describe('when Grid switched the timer itself', () => {
    it('says the primary dropped out and where the laps are counted from, by name', async () => {
      const two = flown(1, [BACKUP, SPARE], { lap_timer: BACKUP, lap_timer_auto: true });
      await openOn([two], two.race.race);
      const banner = within(screen.getByTestId('lap-timer-auto')).getByRole('alert');
      expect(words(banner)).toBe('Gate dropped out Laps are counted from Backup.');
      expect(picker()).toHaveValue(BACKUP);
      noTimerIds();
    });

    it('says nothing when a person switched it, or when nothing was switched', async () => {
      const byHand = flown(1, [BACKUP], { lap_timer: BACKUP });
      const plain = flown(2, [BACKUP], { lap_timer_auto: false });
      const { rerender } = await openOn([byHand, plain], byHand.race.race);
      await screen.findByRole('listitem', { name: 'Seat 1, Ace' });
      expect(screen.queryByTestId('lap-timer-auto')).toBeNull();
      await rerender({ race: plain.race.race });
      await waitFor(() => expect(screen.getByTestId('review-title')).toHaveTextContent('race 2'));
      expect(screen.queryByTestId('lap-timer-auto')).toBeNull();
    });
  });

  describe('the hit rate', () => {
    it('is beside the picker: what each timer heard out of every pass, primary first, by name', async () => {
      const two = flown(1, [BACKUP, SPARE]);
      await openOn([two], two.race.race);
      const line = screen.getByTestId('hit-rate');
      expect(words(line)).toBe('Gate 4/5 · Backup 5/5');
      expect(line).toHaveAttribute(
        'title',
        'Passes each timer heard, out of every pass any of them heard.'
      );
      expect(picker().closest('.timer-pick')).toContainElement(line);
      // It is about the race, so it stays whichever timer is looked at.
      await fireEvent.change(picker(), { target: { value: BACKUP } });
      expect(words(screen.getByTestId('hit-rate'))).toBe('Gate 4/5 · Backup 5/5');
      noTimerIds();
    });

    it('is hidden when the Director gives none', async () => {
      const empty = flown(1, [BACKUP], { heard: [] });
      const absent = flown(2, [BACKUP], { heard: undefined });
      const { rerender } = await openOn([empty, absent], empty.race.race);
      expect(picker()).toHaveValue(GATE);
      expect(screen.queryByTestId('hit-rate')).toBeNull();
      await rerender({ race: absent.race.race });
      await waitFor(() => expect(screen.getByTestId('review-title')).toHaveTextContent('race 2'));
      expect(screen.queryByTestId('hit-rate')).toBeNull();
    });
  });

  describe('missed passes', () => {
    const missedList = () => screen.queryByRole('list', { name: 'Missed passes of Ace' });
    const add = () =>
      screen.getByRole('button', { name: 'Add the pass of Ace at 25.000 s as a lap' });

    it('are listed on the counted timer, one short line each: the time, who heard it, Add', async () => {
      const two = flown(1, [BACKUP, SPARE]);
      await openOn([two], two.race.race);
      await within(ace()).findByTestId('no-signal');
      expect([...missedList()!.children].map(words)).toEqual(['25.000 s heard by Backup Add']);
      expect(add()).toBeEnabled();
      expect(add()).toHaveAttribute('title', 'Add this pass as a lap.');
      // It is not a lap: the laps are still Gate's three.
      expect(rowsOf('Ace')).toEqual(GATE_ROWS);
      // A seat with none has no list.
      await pickSeat('Bee');
      expect(screen.queryByRole('list', { name: /^Missed passes/ })).toBeNull();
      noTimerIds();
    });

    it('Add sends a lap for the seat at the pass’s own time', async () => {
      const two = flown(1, [BACKUP, SPARE]);
      const { session } = await openOn([two], two.race.race);
      await within(ace()).findByTestId('no-signal');
      await fireEvent.click(add());
      await waitFor(() => expect(sent(session)).toHaveLength(1));
      expect(session.sendCommand).toHaveBeenCalledWith(EVENT.id, {
        Record: {
          LapInserted: { race: two.race.race, adapter: GATE, seat: '0', at: START + 25 * S }
        }
      });
    });

    it("a refused Add is shown in the Director's words", async () => {
      const SAID = 'There is already a lap there.';
      const two = flown(1, [BACKUP]);
      await openOn([two], two.race.race, {
        sendCommand: vi.fn(async () =>
          Promise.reject(Object.assign(new Error(SAID), { status: 409, code: 'Refused' }))
        )
      });
      await within(ace()).findByTestId('no-signal');
      await fireEvent.click(add());
      expect(await screen.findByRole('alert')).toHaveTextContent(SAID);
    });

    it('a locked race still lists them, with Add disabled', async () => {
      const two = flown(1, [BACKUP], {}, { locked: true });
      const { session } = await openOn([two], two.race.race);
      await within(ace()).findByTestId('no-signal');
      expect([...missedList()!.children].map(words)).toEqual(['25.000 s heard by Backup Add']);
      expect(add()).toBeDisabled();
      expect(session.sendCommand).not.toHaveBeenCalled();
    });

    it('are not listed while another timer is looked at', async () => {
      const two = flown(1, [BACKUP]);
      await openOn([two], two.race.race);
      await within(ace()).findByTestId('no-signal');
      await fireEvent.change(picker(), { target: { value: BACKUP } });
      expect(missedList()).toBeNull();
      await fireEvent.change(picker(), { target: { value: GATE } });
      expect(missedList()).not.toBeNull();
    });
  });

  it('still names the seat’s own timer in the seat’s header when looking through an alternate', async () => {
    const two = flown(1, [BACKUP, SPARE]);
    await openOn([two], two.race.race);
    await within(ace()).findByTestId('no-signal');
    expect(ace()).toHaveTextContent('Seat 1 · Gate');
    await fireEvent.change(picker(), { target: { value: BACKUP } });
    await within(ace()).findByTestId('look-only');
    // The seat is still Gate's seat: Backup is only whose data is shown.
    expect(ace()).toHaveTextContent('Seat 1 · Gate');
    expect(ace()).not.toHaveTextContent('Seat 1 · Backup');
    await pickSeat('Bee');
    const bee = screen.getByRole('listitem', { name: 'Seat 2, Bee' });
    expect(bee).toHaveTextContent('Seat 2 · Gate');
    expect(bee).not.toHaveTextContent('Seat 2 · Backup');
    noTimerIds();
  });

  it('reads another timer’s times from the race’s start on the seat’s own timer', async () => {
    const two = flown(1, [BACKUP]);
    // Backup's signal for the seat says the race started a quarter second later than Gate's.
    two.signal.seats[0] = { ...two.signal.seats[0], start_at: START + 0.25 * S };
    await openOn([two], two.race.race);
    await within(ace()).findByTestId('no-signal');
    expect(rowsOf('Ace')).toEqual(GATE_ROWS);
    await fireEvent.change(picker(), { target: { value: BACKUP } });
    await within(ace()).findByRole('img');
    // Counted from the race's start on Gate still: not 0.850 s, 8.750 s and so on.
    expect(rowsOf('Ace')).toEqual(BACKUP_ROWS);
  });

  it('going back to the counted timer shows the seat’s own laps, signal and rulings again', async () => {
    const two = flown(1, [BACKUP]);
    await openOn([two], two.race.race);
    await within(ace()).findByTestId('no-signal');
    await fireEvent.change(picker(), { target: { value: BACKUP } });
    await within(ace()).findByRole('img');
    await fireEvent.change(picker(), { target: { value: GATE } });
    expect(screen.queryByTestId('look-only')).toBeNull();
    expect(ace()).not.toHaveClass('look-only');
    expect(within(ace()).queryByRole('img')).toBeNull();
    expect(within(ace()).getByTestId('no-signal')).toHaveTextContent('Gate logged no signal');
    expect(rowsOf('Ace')).toEqual(GATE_ROWS);
    expect(within(ace()).getByRole('button', { name: 'Remove lap 1 of Ace' })).toBeEnabled();
    expect(within(ace()).getByLabelText('Seconds into the race, for Ace')).toBeVisible();
  });

  it('goes back to the counted timer when another race is opened', async () => {
    const first = flown(1, [BACKUP]);
    const second = flown(2, [BACKUP]);
    const { rerender } = await openOn([first, second], first.race.race);
    await within(ace()).findByTestId('no-signal');
    await fireEvent.change(picker(), { target: { value: BACKUP } });
    expect(within(ace()).getByTestId('look-only')).toBeVisible();

    await rerender({ race: second.race.race });
    await waitFor(() =>
      expect(screen.getByTestId('review-title')).toHaveTextContent('Qualifying Heat 1 · race 2')
    );
    await waitFor(() => expect(picker()).toHaveValue(GATE));
    expect(screen.queryByTestId('look-only')).toBeNull();
    expect(await within(ace()).findByTestId('no-signal')).toHaveTextContent(
      'Gate logged no signal'
    );
  });

  it('opens each race on its own counted timer', async () => {
    const first = flown(1, [BACKUP]);
    const second = flown(2, [BACKUP], { lap_timer: BACKUP });
    const { rerender } = await openOn([first, second], first.race.race);
    expect(picker()).toHaveValue(GATE);
    await rerender({ race: second.race.race });
    await waitFor(() => expect(picker()).toHaveValue(BACKUP));
    expect(screen.queryByTestId('look-only')).toBeNull();
  });

  it('drops the picker, and the alternate, on opening a race flown on one timer', async () => {
    const first = flown(1, [BACKUP]);
    const second = flown(2, []);
    const { rerender } = await openOn([first, second], first.race.race);
    await within(ace()).findByTestId('no-signal');
    await fireEvent.change(picker(), { target: { value: BACKUP } });
    await rerender({ race: second.race.race });
    await waitFor(() => expect(screen.queryByLabelText('Timer to look at')).toBeNull());
    expect(screen.queryByTestId('look-only')).toBeNull();
    expect(await within(ace()).findByTestId('no-signal')).toHaveTextContent(
      'Gate logged no signal'
    );
  });
});
