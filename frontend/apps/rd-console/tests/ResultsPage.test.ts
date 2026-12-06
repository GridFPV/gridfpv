/**
 * The Results page: each class's standings, and one phase's ranking at a time with the
 * numbers behind each place. Rendered against a stand-in live store. Every order shown is
 * the Director's; the page ranks nobody.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/svelte';
import { fireEvent } from '@testing-library/dom';
import type { Class, EventView, Format, Pilot, RaceView } from '@gridfpv/types';
import ResultsPage from '../src/screens/ResultsPage.svelte';
import type { LiveSession } from '../src/lib/eventLive.svelte.js';
import {
  eventView,
  FIRST_TO_3,
  group,
  heat,
  lap,
  OPEN_PRACTICE,
  placed,
  race,
  raceSeat,
  TWO_MINUTE_QUALI
} from './competition.js';
import { openLive } from './support.js';
import {
  TIMED_RAW,
  TIMED_TIMERS,
  ace,
  bee,
  expectNoRaw,
  flownLap,
  forVisitor,
  lapSplits,
  onOneTimer,
  timing,
  visitorTiming,
  words
} from './timingFixtures.js';

const PILOTS: Pilot[] = [
  { id: 'p-1a', callsign: 'Ace', vtx_types: [] },
  { id: 'p-2b', callsign: 'Bee', vtx_types: [] },
  { id: 'p-3c', callsign: 'Cat', vtx_types: [] }
];
const CLASSES: Class[] = [{ id: 'cls-open', name: 'Open' }];

async function open(view: EventView, over: Partial<LiveSession> = {}) {
  const { live } = await openLive(view, {
    listPilots: vi.fn(async () => PILOTS),
    listClasses: vi.fn(async () => CLASSES),
    ...over
  });
  render(ResultsPage, { live });
}

/** A table as text: one string per row, cells joined by " | ". */
const rowsOf = (table: HTMLElement): string[] =>
  within(table)
    .getAllByRole('row')
    .map((row) =>
      [...row.querySelectorAll('th, td')]
        .map((cell) => cell.textContent?.replace(/\s+/g, ' ').trim())
        .join(' | ')
        .trim()
    );

const picker = () => screen.getByLabelText('Phase') as HTMLSelectElement;

function expectNoRawIds() {
  const text = document.body.textContent ?? '';
  for (const raw of ['q-1', 'q-2', 'f-1', '#1', 'bench', 'seat-1', 'p-1a', 'cls-']) {
    expect(text).not.toContain(raw);
  }
}

/**
 * Qualifying on best 3 laps in a row, over two heats. Ace's best run is in heat 2
 * (30 s), Bee's in heat 1 (33 s). The final is one race to 3 laps.
 */
function raceDay(over: Partial<EventView> = {}): EventView {
  const quali = group('quali', 'Qualifying', undefined, {
    format: TWO_MINUTE_QUALI,
    ranking: [
      placed('p-1a', 1, { laps: 4, best_lap_micros: 9_500_000 }),
      placed('p-2b', 2, { laps: 3, best_lap_micros: 10_500_000 }),
      placed('p-3c', 3, { flew: false })
    ]
  });
  return eventView({
    phases: [
      quali,
      heat('q-1', 'Qualifying Heat 1', ['p-1a', 'p-2b'], {
        parent: 'quali',
        format: TWO_MINUTE_QUALI,
        ranking: [placed('p-2b', 1, { laps: 3 }), placed('p-1a', 2, { laps: 3 })]
      }),
      heat('q-2', 'Qualifying Heat 2', ['p-1a'], {
        parent: 'quali',
        format: TWO_MINUTE_QUALI,
        ranking: [placed('p-1a', 1, { laps: 4 })]
      }),
      heat('f-1', 'Final', ['p-1a', 'p-2b'], {
        complete: true,
        ranking: [
          placed('p-2b', 1, { laps: 3, wins: 1, best_lap_micros: 10_000_000, position_set: true }),
          placed('p-1a', 2, { laps: 2, disqualified: true })
        ]
      })
    ],
    races: [
      race('q-1', 1, 'Saved', {
        seats: [
          raceSeat(0, 'p-1a', { laps: [lap(1, 12), lap(2, 12), lap(3, 12)], finish: 2 }),
          raceSeat(1, 'p-2b', { laps: [lap(4, 11), lap(5, 11), lap(6, 11)], finish: 1 })
        ]
      }),
      race('q-2', 1, 'Saved', {
        seats: [
          raceSeat(0, 'p-1a', {
            laps: [lap(7, 14), lap(8, 10), lap(9, 10), lap(10, 10)],
            finish: 1
          })
        ]
      }),
      race('f-1', 1, 'Discarded', { note: 'Gate fell over' }),
      race('f-1', 2, 'Saved', {
        seats: [
          raceSeat(0, 'p-1a', { laps: [lap(11, 12), lap(12, 12)], finish: 2 }),
          raceSeat(1, 'p-2b', { laps: [lap(13, 10), lap(14, 10), lap(15, 10)], finish: 1 })
        ]
      })
    ],
    ...over
  });
}

describe('ResultsPage', () => {
  it('says so when no ranked phase has a result yet', async () => {
    await open(
      eventView({
        phases: [
          // A heat with a ranked format but nothing raced, and a practice heat that ranks nobody.
          heat('q-1', 'Qualifying Heat 1', ['p-1a']),
          heat('pr-1', 'Practice', ['p-1a'], {
            format: OPEN_PRACTICE,
            ranking: [placed('p-1a', 1)]
          })
        ]
      })
    );
    expect(screen.getByTestId('no-results')).toHaveTextContent('No ranked phase has a result yet.');
    expect(screen.queryByLabelText('Phase')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('link', { name: 'Help for Results' })).toHaveAttribute(
      'href',
      '#/help/results'
    );
  });

  it('says so when the event cannot be read', async () => {
    await open(eventView(), {
      getEventState: vi.fn(async () => Promise.reject(new Error('The Director is not answering.')))
    });
    expect(screen.getByRole('alert')).toHaveTextContent('The Director is not answering.');
    expect(screen.queryByTestId('no-results')).toBeNull();
  });

  it('offers every ranked phase by its place in the tree and opens on the phase raced last', async () => {
    await open(raceDay());
    expect([...picker().options].map((option) => option.textContent)).toEqual([
      'Qualifying',
      'Qualifying › Qualifying Heat 1',
      'Qualifying › Qualifying Heat 2',
      'Final'
    ]);
    // The last saved race was in the Final.
    expect(picker()).toHaveValue('f-1');
    expect(screen.getByRole('table', { name: 'Results of Final' })).toBeVisible();
    expectNoRawIds();
  });

  it('opens on the phase that holds the heat raced last: it is the fuller table', async () => {
    const day = raceDay();
    await open({ ...day, races: day.races.slice(0, 2) });
    expect(picker()).toHaveValue('quali');
  });

  it("shows a phase's ranking in the Director's order with the numbers behind each place", async () => {
    const day = raceDay();
    await open({ ...day, races: day.races.slice(0, 2) });
    expect(rowsOf(screen.getByRole('table', { name: 'Results of Qualifying' }))).toEqual([
      'Place | Pilot | Best 3 in a row | Best lap | Most laps | Notes',
      // Ace's fastest three in a row are the last three laps of heat 2, not the 36 s of heat 1.
      // Each best run names the race it was flown in.
      '1 | Ace | 30.000 Qualifying Heat 2 race 1 | 9.500 | 4 |',
      '2 | Bee | 33.000 Qualifying Heat 1 race 1 | 10.500 | 3 |',
      '3 | Cat | — | — | 0 | Did not fly'
    ]);
    const state = screen.getByTestId('result-state');
    expect(state).toHaveTextContent('Provisional');
    expect(state).toHaveTextContent('Still being raced.');
    expect(state).toHaveTextContent('2 minute qualifying');
    // A phase that holds heats lists the races of every heat under it, newest first.
    const items = within(screen.getByRole('list', { name: 'Races of Qualifying' })).getAllByRole(
      'listitem'
    );
    expect(items.map((item) => within(item).getAllByRole('button')[0].textContent?.trim())).toEqual(
      ['Qualifying Heat 2 race 1', 'Qualifying Heat 1 race 1']
    );
  });

  it('shows the columns the format ranks by, and marks hand-set and disqualified places', async () => {
    const wins: Format = { ...FIRST_TO_3, ranking: { sort: ['Wins', 'LastFinish'] } };
    const day = raceDay();
    day.phases[3] = { ...day.phases[3], format: wins };
    await open(day);
    expect(rowsOf(screen.getByRole('table', { name: 'Results of Final' }))).toEqual([
      'Place | Pilot | Wins | Best lap | Most laps | Notes',
      // The best lap names its race when a saved race holds that lap.
      '1 | Bee | 1 | 10.000 Race 2 | 3 | Set by hand',
      '2 | Ace | 0 | — | 2 | Disqualified'
    ]);
    expect(screen.getByTestId('result-state')).toHaveTextContent('Complete, not locked yet.');
  });

  it('shows a points column only for a format ranked on points', async () => {
    const points: Format = {
      ...FIRST_TO_3,
      ranking: { sort: ['Points', 'BestFinish'] },
      points: [10, 8]
    };
    const day = raceDay();
    day.phases[3] = {
      ...day.phases[3],
      format: points,
      ranking: [placed('p-2b', 1, { points: 18, laps: 3 }), placed('p-1a', 2, { points: 16 })]
    };
    await open(day);
    expect(rowsOf(screen.getByRole('table', { name: 'Results of Final' })).slice(0, 2)).toEqual([
      'Place | Pilot | Points | Best lap | Most laps | Notes',
      '1 | Bee | 18 | — | 3 |'
    ]);
  });

  it("lists a heat's races newest first, each with its finish order and a link to Marshal", async () => {
    await open(raceDay());
    const items = within(screen.getByRole('list', { name: 'Races of Final' })).getAllByRole(
      'listitem'
    );
    expect(items.map((item) => item.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Race 2 Saved 1. Bee (3 laps)2. Ace (2 laps) Open in Marshal',
      'Race 1 Discarded “Gate fell over” Open in Marshal'
    ]);
    // The address holds the race's id; nothing a person reads does.
    expect(within(items[0]).getByRole('link', { name: 'Open in Marshal' })).toHaveAttribute(
      'href',
      `#/event/marshal/${encodeURIComponent('f-1#2')}`
    );
    expectNoRawIds();
  });

  it('shows another phase when the director picks it', async () => {
    await open(raceDay());
    await fireEvent.change(picker(), { target: { value: 'q-1' } });
    expect(rowsOf(screen.getByRole('table', { name: 'Results of Qualifying Heat 1' }))).toEqual([
      'Place | Pilot | Best 3 in a row | Best lap | Most laps | Notes',
      '1 | Bee | 33.000 Race 1 | — | 3 |',
      '2 | Ace | 36.000 Race 1 | — | 3 |'
    ]);
    expect(screen.getByRole('list', { name: 'Races of Qualifying Heat 1' })).toBeVisible();
  });

  it('opens the race a best run came from, with every lap, and leads back to the phase', async () => {
    await open(raceDay());
    await fireEvent.change(picker(), { target: { value: 'quali' } });
    await fireEvent.click(
      screen.getByRole('button', { name: "Ace's best run: Qualifying Heat 2 race 1" })
    );
    // The phase's table gives way to the race.
    expect(screen.queryByRole('table', { name: 'Results of Qualifying' })).toBeNull();
    const section = screen.getByRole('region', { name: 'Qualifying Heat 2 race 1' });
    expect(within(section).getByRole('heading')).toHaveTextContent('Qualifying Heat 2 race 1');
    expect(within(section).getByRole('link', { name: 'Open in Marshal' })).toHaveAttribute(
      'href',
      `#/event/marshal/${encodeURIComponent('q-2#1')}`
    );
    expect(
      rowsOf(within(section).getByRole('table', { name: 'Pilots of Qualifying Heat 2 race 1' }))
    ).toEqual([
      'Place | Pilot | Laps | Best 3 in a row | Best lap | Total | Every lap',
      '1 | Ace | 4 | 30.000 | 10.000 | — | L1 14.000L2 10.000L3 10.000L4 10.000'
    ]);
    // The laps of the best run are marked.
    const laps = within(screen.getByRole('list', { name: 'Laps of Ace' })).getAllByRole('listitem');
    expect(laps.map((li) => li.classList.contains('in-run'))).toEqual([false, true, true, true]);
    expectNoRawIds();

    // The trail leads back up to the phase.
    const trail = screen.getByRole('navigation', { name: 'Where this race is' });
    await fireEvent.click(within(trail).getByRole('button', { name: 'Qualifying' }));
    expect(screen.getByRole('table', { name: 'Results of Qualifying' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Qualifying Heat 2 race 1' })).toBeNull();
  });

  it('opens any race from the list, a discarded one too, and says it does not count', async () => {
    await open(raceDay());
    await fireEvent.change(picker(), { target: { value: 'f-1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Open Final race 1' }));
    const section = screen.getByRole('region', { name: 'Final race 1' });
    expect(section).toHaveTextContent('Discarded');
    expect(section).toHaveTextContent('It does not count toward the results.');
    expect(section).toHaveTextContent('“Gate fell over”');
    // Picking another phase closes the race.
    await fireEvent.change(picker(), { target: { value: 'q-1' } });
    expect(screen.queryByRole('region', { name: 'Final race 1' })).toBeNull();
    expect(screen.getByRole('table', { name: 'Results of Qualifying Heat 1' })).toBeVisible();
  });

  it('marks a phase with a race that needs a look, and the race itself; it still counts', async () => {
    const day = raceDay();
    day.races[0] = { ...day.races[0], needs_marshal: true };
    await open(day);
    await fireEvent.change(picker(), { target: { value: 'quali' } });
    const state = screen.getByTestId('result-state');
    expect(state).toHaveTextContent('Provisional');
    const mark = within(state).getByRole('link', { name: 'Needs a look' });
    expect(mark).toHaveAttribute('title', 'Qualifying Heat 1 race 1');
    expect(mark.getAttribute('href')).toContain('marshal');
    // The ranking is unchanged: the race counts while it waits.
    expect(screen.getByRole('table', { name: 'Results of Qualifying' })).toHaveTextContent('Ace');
    // The heat beside it carries no mark.
    await fireEvent.change(picker(), { target: { value: 'q-2' } });
    expect(within(screen.getByTestId('result-state')).queryByText('Needs a look')).toBeNull();
    // The race says so when opened.
    await fireEvent.change(picker(), { target: { value: 'q-1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Open Qualifying Heat 1 race 1' }));
    expect(screen.getByRole('region', { name: 'Qualifying Heat 1 race 1' })).toHaveTextContent(
      'Needs a look'
    );
  });

  it('says a locked phase is official', async () => {
    const day = raceDay();
    day.phases[3] = { ...day.phases[3], locked: true, locked_here: true };
    await open(day);
    const state = screen.getByTestId('result-state');
    expect(state).toHaveTextContent('Official');
    expect(state).toHaveTextContent('Locked.');
    expect(state).not.toHaveTextContent('Provisional');
  });
});

describe('class standings', () => {
  it('shows each class from 1 to n with the phase that placed each pilot', async () => {
    await open(
      raceDay({
        rosters: [
          {
            class: 'cls-open',
            pilots: ['p-1a', 'p-2b', 'p-3c'],
            counted_phases: ['f-1', 'quali'],
            phases: [
              { phase: 'f-1', counts: true },
              { phase: 'quali', counts: true }
            ],
            standings: [
              { pilot: 'p-2b', position: 1, placed_by: 'f-1' },
              { pilot: 'p-1a', position: 2, placed_by: 'quali' },
              { pilot: 'p-3c', position: 3 }
            ]
          }
        ]
      })
    );
    expect(screen.getByRole('heading', { name: 'Open standings' })).toBeVisible();
    expect(screen.getByText('From Final, then Qualifying.')).toBeVisible();
    expect(rowsOf(screen.getByRole('table', { name: 'Standings of Open' }))).toEqual([
      'Place | Pilot | Placed by',
      '1 | Bee | Final',
      '2 | Ace | Qualifying',
      '3 | Cat | Not placed yet'
    ]);
    expectNoRawIds();
  });

  it('says so when no phase counts toward a class, and points at the Details page', async () => {
    await open(
      eventView({
        rosters: [
          { class: 'cls-open', pilots: ['p-1a'], counted_phases: [], phases: [], standings: [] }
        ]
      })
    );
    expect(screen.getByText(/No phase counts toward this class yet\./)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Details page' })).toHaveAttribute('href', '#/event');
    expect(screen.queryByRole('table', { name: 'Standings of Open' })).toBeNull();
  });

  it('with nothing counting, shows no table of blanks even when the Director sends the roster in order', async () => {
    // The Director lists every pilot of the class with a position and no phase. That is the
    // roster again, not a result, and it used to push the real results off the screen.
    await open(
      raceDay({
        rosters: [
          {
            class: 'cls-open',
            pilots: ['p-1a', 'p-2b', 'p-3c'],
            counted_phases: [],
            phases: [],
            standings: [
              { pilot: 'p-1a', position: 1 },
              { pilot: 'p-2b', position: 2 },
              { pilot: 'p-3c', position: 3 }
            ]
          }
        ]
      })
    );
    expect(screen.getByRole('heading', { name: 'Open standings' })).toBeVisible();
    expect(screen.queryByRole('table', { name: 'Standings of Open' })).toBeNull();
    expect(document.body.textContent).not.toContain('Not placed yet');
  });

  it('comes after the phase results, which are what the page is opened for', async () => {
    await open(
      raceDay({
        rosters: [
          { class: 'cls-open', pilots: ['p-1a'], counted_phases: [], phases: [], standings: [] },
          { class: 'cls-spec', pilots: ['p-2b'], counted_phases: [], phases: [], standings: [] }
        ]
      })
    );
    const titles = [...document.querySelectorAll('.gf-card-title')].map((t) => t.textContent);
    expect(titles[0]).toBe('Phase results');
    expect(titles.slice(1)).toHaveLength(2);
    expect(titles.slice(1).every((title) => title?.endsWith(' standings'))).toBe(true);
  });
});

describe('ResultsPage: an opened race with split gates and speed traps', () => {
  const HEAT = 'quali-x9z1';
  const RAW = [...TIMED_RAW, HEAT, '#1'];
  const BEST_2: Format = {
    ...TWO_MINUTE_QUALI,
    name: 'Best 2 in a row',
    ranking: { sort: [{ BestConsecutive: 2 }] }
  };
  const timedRace = (over: Partial<RaceView> = {}): RaceView =>
    race(HEAT, 1, 'Saved', { timing: timing(), seats: [ace(), bee()], ...over });

  /** Open the page on the heat and then its one race. */
  async function openRace(shown: RaceView, format: Format = FIRST_TO_3) {
    const view = eventView({
      phases: [
        heat(HEAT, 'Qualifying Heat 1', ['p-1a', 'p-2b'], {
          format,
          ranking: [placed('p-1a', 1, { laps: 2 }), placed('p-2b', 2, { laps: 1 })]
        })
      ],
      races: [shown]
    });
    await open(view, { listTimers: vi.fn(async () => TIMED_TIMERS) });
    await fireEvent.click(screen.getByRole('button', { name: 'Open Qualifying Heat 1 race 1' }));
    const section = screen.getByRole('region', { name: 'Qualifying Heat 1 race 1' });
    const table = within(section).getByRole('table', {
      name: 'Pilots of Qualifying Heat 1 race 1'
    });
    return { section, table };
  }
  const traps = () => screen.queryByRole('list', { name: 'Fastest through each trap' });
  /** A pilot's lap chips: each one's words and its tooltip (`null` for none). */
  const chips = (callsign: string): [string, string | null][] =>
    within(screen.getByRole('list', { name: `Laps of ${callsign}` }))
      .getAllByRole('listitem')
      .map((chip) => [words(chip), chip.getAttribute('title')]);

  it('a race on one timer has the columns it always had, and no trap line', async () => {
    const { section, table } = await openRace(
      race(HEAT, 1, 'Saved', { seats: [onOneTimer(ace()), onOneTimer(bee())] })
    );
    expect(rowsOf(table)).toEqual([
      'Place | Pilot | Laps | Best lap | Total | Every lap',
      '1 | Ace | 2 | 8.000 | 18.000 | HS 1.000L1 10.000L2 8.000',
      '2 | Bee | 1 | 9.000 | 9.000 | HS 2.000L1 9.000'
    ]);
    expect(section.querySelector('[data-top-speed]')).toBeNull();
    expect(traps()).toBeNull();
    expect(section).not.toHaveTextContent('km/h');
    expect(section).not.toHaveTextContent('mph');
    // A lap's tooltip says only what marks it.
    expect(chips('Ace')).toEqual([
      ['HS 1.000', null],
      ['L1 10.000', null],
      ['L2 8.000', 'Best lap']
    ]);
    expectNoRaw(RAW);
  });

  it('has a column for each trap, flown or not, with each pilot’s top speed or a dash', async () => {
    const { table } = await openRace(timedRace());
    expect(rowsOf(table)).toEqual([
      'Place | Pilot | Laps | Best lap | Total | Straight | Back | Home | Every lap',
      // Ace's 90.0 km/h was on the lap left in the air: a race that is over does not count it.
      '1 | Ace | 2 | 8.000 | 18.000 | 72.0 km/h | – | 54.0 km/h | HS 1.000L1 10.000L2 8.000',
      '2 | Bee | 1 | 9.000 | 9.000 | 79.2 km/h | – | – | HS 2.000L1 9.000'
    ]);
    const ace1 = within(table).getByRole('row', { name: /Ace/ });
    expect([...ace1.querySelectorAll('[data-top-speed]')].map(words)).toEqual([
      '72.0 km/h',
      '–',
      '54.0 km/h'
    ]);
    const bee1 = within(table).getByRole('row', { name: /Bee/ });
    expect([...bee1.querySelectorAll('[data-top-speed]')].map(words)).toEqual([
      '79.2 km/h',
      '–',
      '–'
    ]);
  });

  it('says what each trap measures in its column’s tooltip', async () => {
    const { table } = await openRace(timedRace());
    const headers = within(table).getAllByRole('columnheader');
    expect(
      headers.map((header) => [words(header), header.getAttribute('title')]).slice(5, 8)
    ).toEqual([
      ['Straight', 'Top speed: Start/finish to Far end, 25 m'],
      ['Back', 'Top speed: Far end to Tree, 12.5 m'],
      ['Home', 'Top speed: Tree to Start/finish, 40 m']
    ]);
  });

  it('puts each lap’s splits and speeds in its chip’s tooltip, after what marks it', async () => {
    await openRace(timedRace());
    expect(chips('Ace')).toEqual([
      // The hole shot has no split and no mark: no tooltip at all.
      ['HS 1.000', null],
      // Not the best lap: the splits and speeds alone.
      ['L1 10.000', 'Far end 3.000 · Tree 7.000 · Straight 72.0 km/h · Home 36.0 km/h'],
      ['L2 8.000', 'Best lap · Tree 6.500 · Home 54.0 km/h']
    ]);
    expect(chips('Bee')).toEqual([
      ['HS 2.000', null],
      ['L1 9.000', 'Best lap · Straight 79.2 km/h']
    ]);
    // The lap in the air is no chip, and its split is in no tooltip.
    expect(document.body.querySelector('[title*="2.500"]')).toBeNull();
    expectNoRaw(RAW);
  });

  it('a lap with no split data and no mark has no tooltip, between laps that have one', async () => {
    const seat = ace({
      laps: [flownLap(11, 1, 11), flownLap(16, 11, 20), flownLap(12, 20, 28)]
    });
    await openRace(timedRace({ seats: [seat, bee()] }));
    expect(chips('Ace')).toEqual([
      ['HS 1.000', null],
      ['L1 10.000', 'Far end 3.000 · Tree 7.000 · Straight 72.0 km/h · Home 36.0 km/h'],
      ['L2 9.000', null],
      ['L3 8.000', 'Best lap · Tree 6.500 · Home 54.0 km/h']
    ]);
  });

  it('says a lap is part of the best run, then its splits and speeds', async () => {
    const { table } = await openRace(timedRace(), BEST_2);
    expect(rowsOf(table)[0]).toBe(
      'Place | Pilot | Laps | Best 2 in a row | Best lap | Total | Straight | Back | Home | Every lap'
    );
    expect(rowsOf(table)[1]).toBe(
      '1 | Ace | 2 | 18.000 | 8.000 | 18.000 | 72.0 km/h | – | 54.0 km/h | HS 1.000L1 10.000L2 8.000'
    );
    expect(chips('Ace')).toEqual([
      ['HS 1.000', null],
      [
        'L1 10.000',
        'Part of the best run · Far end 3.000 · Tree 7.000 · Straight 72.0 km/h · Home 36.0 km/h'
      ],
      ['L2 8.000', 'Part of the best run · Tree 6.500 · Home 54.0 km/h']
    ]);
    // Bee has one lap: too few for a run of two.
    expect(chips('Bee')[1]).toEqual(['L1 9.000', 'Best lap · Straight 79.2 km/h']);
  });

  it('leaves a restart out of the chips, each lap after it keeping its own splits', async () => {
    const restarted = ace({
      laps: [
        flownLap(11, 1, 11),
        flownLap(14, 11, 11, { restart: true }),
        flownLap(15, 11, 11, { timer_restarted: true }),
        flownLap(12, 11, 19)
      ],
      splits: [
        lapSplits(14, 11, [[1, 1.25]], [[1, 41_000]]),
        ...ace().splits,
        lapSplits(15, 11, [[1, 1.75]])
      ]
    });
    await openRace(timedRace({ seats: [restarted, bee()] }));
    expect(chips('Ace')).toEqual([
      ['HS 1.000', null],
      ['L1 10.000', 'Far end 3.000 · Tree 7.000 · Straight 72.0 km/h · Home 36.0 km/h'],
      ['L2 8.000', 'Best lap · Tree 6.500 · Home 54.0 km/h']
    ]);
  });

  it('names the fastest through each trap above the table', async () => {
    const { section, table } = await openRace(timedRace());
    const lines = within(traps()!).getAllByRole('listitem');
    expect(lines.map(words)).toEqual(['Straight 79.2 km/h Bee', 'Home 54.0 km/h Ace']);
    expect(lines.map((line) => line.getAttribute('title'))).toEqual([
      'Start/finish to Far end, 25 m',
      'Tree to Start/finish, 40 m'
    ]);
    expect(section).toContainElement(traps());
    expect(traps()!.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('with traps nobody has been through, has the columns, all dashes, and no line above', async () => {
    const { table } = await openRace(
      timedRace({ seats: [ace({ splits: [lapSplits(11, 1, [[1, 3]])] }), bee({ splits: [] })] })
    );
    expect(traps()).toBeNull();
    expect(rowsOf(table)).toEqual([
      'Place | Pilot | Laps | Best lap | Total | Straight | Back | Home | Every lap',
      '1 | Ace | 2 | 8.000 | 18.000 | – | – | – | HS 1.000L1 10.000L2 8.000',
      '2 | Bee | 1 | 9.000 | 9.000 | – | – | – | HS 2.000L1 9.000'
    ]);
    expect(chips('Ace')).toEqual([
      ['HS 1.000', null],
      ['L1 10.000', 'Far end 3.000'],
      ['L2 8.000', 'Best lap']
    ]);
  });

  it('with split gates and no trap, has no trap column and still tells the splits', async () => {
    const splitsOnly = (seat: ReturnType<typeof ace>) => ({
      ...seat,
      splits: seat.splits.map((lap) => ({ ...lap, speeds: [] }))
    });
    const { section, table } = await openRace(
      timedRace({
        timing: timing('Kmh', { traps: [] }),
        seats: [splitsOnly(ace()), splitsOnly(bee())]
      })
    );
    expect(rowsOf(table)[0]).toBe('Place | Pilot | Laps | Best lap | Total | Every lap');
    expect(section.querySelector('[data-top-speed]')).toBeNull();
    expect(traps()).toBeNull();
    expect(chips('Ace')).toEqual([
      ['HS 1.000', null],
      ['L1 10.000', 'Far end 3.000 · Tree 7.000'],
      ['L2 8.000', 'Best lap · Tree 6.500']
    ]);
  });

  it('shows miles an hour everywhere when the race asks for them', async () => {
    const { section, table } = await openRace(timedRace({ timing: timing('Mph') }));
    expect(rowsOf(table).slice(1)).toEqual([
      '1 | Ace | 2 | 8.000 | 18.000 | 44.7 mph | – | 33.6 mph | HS 1.000L1 10.000L2 8.000',
      '2 | Bee | 1 | 9.000 | 9.000 | 49.2 mph | – | – | HS 2.000L1 9.000'
    ]);
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 49.2 mph Bee',
      'Home 33.6 mph Ace'
    ]);
    expect(chips('Ace')[1][1]).toBe(
      'Far end 3.000 · Tree 7.000 · Straight 44.7 mph · Home 22.4 mph'
    );
    expect(section).not.toHaveTextContent('km/h');
    expect(section.querySelector('[title*="km/h"]')).toBeNull();
  });

  it('keeps the finishing order, each pilot’s speeds and tooltips going with them', async () => {
    const { table } = await openRace(
      timedRace({ seats: [ace({ finish: 2 }), bee({ finish: 1 })] })
    );
    expect(rowsOf(table).slice(1)).toEqual([
      '1 | Bee | 1 | 9.000 | 9.000 | 79.2 km/h | – | – | HS 2.000L1 9.000',
      '2 | Ace | 2 | 8.000 | 18.000 | 72.0 km/h | – | 54.0 km/h | HS 1.000L1 10.000L2 8.000'
    ]);
    expect(chips('Bee')[1]).toEqual(['L1 9.000', 'Best lap · Straight 79.2 km/h']);
  });

  it('does not need the alternates: a race that names none reads the same', async () => {
    const { table } = await openRace(
      timedRace({ timing: visitorTiming(), seats: [forVisitor(ace()), forVisitor(bee())] })
    );
    expect(rowsOf(table)[1]).toBe(
      '1 | Ace | 2 | 8.000 | 18.000 | 72.0 km/h | – | 54.0 km/h | HS 1.000L1 10.000L2 8.000'
    );
    expect(chips('Ace')[2]).toEqual(['L2 8.000', 'Best lap · Tree 6.500 · Home 54.0 km/h']);
    expect(traps()).not.toBeNull();
  });

  it('shows names only: no timer, gate number or handle, in words or tooltips', async () => {
    const { section } = await openRace(timedRace());
    expectNoRaw(RAW);
    // Which timer heard a pass is the marshal's to see. Results names no timer at all.
    for (const timer of ['Main', 'Backup', 'Spare']) expect(section).not.toHaveTextContent(timer);
    for (const element of section.querySelectorAll('[title]')) {
      expect(element.getAttribute('title')).not.toMatch(/Split \d|Speed \d|Main|Backup|Spare/);
    }
    expect(section).not.toHaveTextContent(/Split \d|Speed \d/);
  });

  it('the list of a phase’s races says nothing of splits or speeds', async () => {
    const view = eventView({
      phases: [
        heat(HEAT, 'Qualifying Heat 1', ['p-1a', 'p-2b'], {
          ranking: [placed('p-1a', 1, { laps: 2 }), placed('p-2b', 2, { laps: 1 })]
        })
      ],
      races: [timedRace()]
    });
    await open(view, { listTimers: vi.fn(async () => TIMED_TIMERS) });
    expect(screen.getByRole('table', { name: 'Results of Qualifying Heat 1' })).toBeVisible();
    expect(traps()).toBeNull();
    expect(document.body.querySelector('[data-top-speed]')).toBeNull();
    expect(document.body).not.toHaveTextContent('km/h');
  });
});
