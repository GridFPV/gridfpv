/**
 * The spectator's screen: the race on now, what is coming up, and the results.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { EventView, Pilot, RaceView, SpeedUnit } from '@gridfpv/types';
import SpectatorView from '../src/screens/SpectatorView.svelte';
import {
  TWO_MINUTE_QUALI,
  eventView,
  group,
  heat,
  lap,
  placed,
  race,
  raceSeat
} from './competition.js';
import { SIGNUP_PILOTS, signupEvent, signupSheet } from './signupFixtures.js';
import { openLive } from './support.js';
import {
  TIMED_PILOTS,
  TIMED_RAW,
  ace,
  bee,
  expectNoRaw,
  forVisitor,
  lapSplits,
  onOneTimer,
  visitorTiming,
  words
} from './timingFixtures.js';

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const S = 1_000_000;
const pilot = (id: string, callsign: string, color?: string): Pilot => ({
  id,
  callsign,
  vtx_types: [],
  ...(color ? { color } : {})
});
const PILOTS = [pilot('p-ace', 'Ace', '#FF0000'), pilot('p-bee', 'Bee'), pilot('p-cat', 'Cat')];

/** A running race: Bee leads Ace on laps. The Director's clock is 12 s past the start. */
function running(): EventView {
  const on = race('h1', 1, 'Running', {
    started_at: 100 * S,
    tone_at: 100 * S,
    seats: [
      raceSeat(0, 'p-ace', {
        finish: 2,
        hole_shot: { crossing: 1, at: 101 * S },
        laps: [lap(2, 5.5)],
        best_lap_micros: 5.5 * S
      }),
      raceSeat(1, 'p-bee', {
        finish: 1,
        hole_shot: { crossing: 3, at: 101 * S },
        laps: [lap(4, 5), lap(5, 4.25)],
        best_lap_micros: 4.25 * S
      })
    ]
  });
  return eventView({
    now: 112 * S,
    phases: [
      heat('h1', 'Qualifying Heat 1', ['p-ace', 'p-bee']),
      heat('h2', 'Qualifying Heat 2', ['p-cat'])
    ],
    queue: ['h1', 'h2'],
    races: [on],
    current_race: on.race
  });
}

async function open(view: EventView, pilots: Pilot[] = PILOTS) {
  const { live, session } = await openLive(view, { listPilots: vi.fn(async () => pilots) });
  render(SpectatorView, { live });
  return { live, session };
}

const tab = (name: string | RegExp) => screen.getByRole('tab', { name });
describe('SpectatorView: the race on now', () => {
  it('names the heat, says it is racing, and runs a clock', async () => {
    await open(running());
    expect(tab('Current race')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('race-heat')).toHaveTextContent('Qualifying Heat 1');
    expect(screen.getByTestId('race-word')).toHaveTextContent('Racing');
    expect(screen.getByRole('timer')).toHaveTextContent(/^0:1\d\.\d$/);
  });

  it('lists the pilots in race order with laps, last lap and best lap', async () => {
    await open(running());
    const table = screen.getByRole('table', { name: 'Pilots in this race' });
    const names = within(table)
      .getAllByRole('rowheader')
      .map((cell) => cell.textContent?.trim());
    expect(names).toEqual(['Bee', 'Ace']);
    const bee = within(table).getByRole('row', { name: /Bee/ });
    expect(bee).toHaveTextContent('1st');
    expect(
      within(bee)
        .getAllByRole('cell')
        .map((cell) => cell.textContent?.trim())
    ).toEqual(['1st', '2', '4.250', '4.250']);
    const ace = within(table).getByRole('row', { name: /Ace/ });
    expect(
      within(ace)
        .getAllByRole('cell')
        .map((cell) => cell.textContent?.trim())
    ).toEqual(['2nd', '1', '5.500', '5.500']);
  });

  it("shows a pilot's colour as a dot, and none for a pilot without one", async () => {
    await open(running());
    const table = screen.getByRole('table', { name: 'Pilots in this race' });
    const ace = within(table).getByRole('rowheader', { name: /Ace/ });
    const bee = within(table).getByRole('rowheader', { name: /Bee/ });
    expect(ace.querySelector('.dot')).not.toBeNull();
    expect(bee.querySelector('.dot')).toBeNull();
  });

  it('keeps the clock moving while the race is on', async () => {
    await open(running());
    const first = screen.getByRole('timer').textContent;
    await vi.advanceTimersByTimeAsync(2500);
    expect(screen.getByRole('timer').textContent).not.toBe(first);
  });

  it('counts down to the start while the race is starting', async () => {
    const view = running();
    view.races[0] = { ...view.races[0], state: 'Staging', started_at: undefined, tone_at: 115 * S };
    await open(view);
    expect(screen.getByTestId('race-word')).toHaveTextContent('Starting');
    expect(screen.getByRole('timer')).toBeVisible();
  });

  it('a stopped race says finished and is still the race on top', async () => {
    const view = running();
    view.races[0] = { ...view.races[0], state: 'Stopped', stopped_at: 111 * S };
    await open(view);
    expect(screen.getByTestId('race-word')).toHaveTextContent('Finished');
    expect(tab('Current race')).toBeVisible();
  });

  it('with the heat on the timer flown, shows how it ended, with the clock stopped on its time', async () => {
    const view = running();
    view.races[0] = { ...view.races[0], state: 'Saved', stopped_at: 111 * S };
    view.current_race = undefined;
    view.on_timer = 'h1';
    view.queue = ['h2'];
    await open(view);
    expect(tab('Current race')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('race-heat')).toHaveTextContent('Qualifying Heat 1');
    expect(screen.getByTestId('race-word')).toHaveTextContent('Result');
    // The clock is always there. For a result it is the race's own time, and it does not run.
    expect(screen.getByRole('timer').textContent).toBe('0:11.0');
    // However long it is left, the result stays: the director has not moved on.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(screen.getByRole('timer')).toHaveTextContent('0:11.0');
    expect(screen.getByTestId('race-word')).toHaveTextContent('Result');
    expect(
      within(screen.getByRole('table', { name: 'Pilots in this race' }))
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent?.trim())
    ).toEqual(['Bee', 'Ace']);
  });

  it('shows the heat the director put on the timer, out of the run order', async () => {
    const view = eventView({
      phases: [heat('h1', 'Heat 1', ['p-ace']), heat('h2', 'Heat 2', ['p-bee', 'p-cat'])],
      queue: ['h1', 'h2'],
      on_timer: 'h2'
    });
    await open(view);
    expect(screen.getByTestId('race-heat')).toHaveTextContent('Heat 2');
    expect(screen.getByTestId('race-word')).toHaveTextContent('Up next');
    // It is on the Current race tab, so it is not listed again under Up next.
    expect(tab(/Up next/)).toHaveTextContent('1');
    await fireEvent.click(tab(/Up next/));
    expect(
      within(screen.getByRole('region', { name: 'Up next' }))
        .getAllByRole('heading')
        .map((h) => h.textContent)
    ).toEqual(['Heat 1']);
  });

  it('with nothing raced yet, shows the heat that is up next: seats, pilots and a clock at zero', async () => {
    await open(
      eventView({
        phases: [heat('h1', 'Heat 1', ['p-ace', 'p-bee']), heat('h2', 'Heat 2', ['p-cat'])],
        queue: ['h1', 'h2']
      })
    );
    expect(tab('Current race')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('race-heat')).toHaveTextContent('Heat 1');
    expect(screen.getByTestId('race-word')).toHaveTextContent('Up next');
    expect(screen.getByRole('timer')).toHaveTextContent('0:00.0');
    const table = screen.getByRole('table', { name: 'Pilots in this race' });
    expect(
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) => [...row.children].map((cell) => cell.textContent?.trim()))
    ).toEqual([
      ['Seat 1', 'Ace'],
      ['Seat 2', 'Bee']
    ]);
    // The clock does not start by itself.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(screen.getByRole('timer')).toHaveTextContent('0:00.0');
  });

  it('follows the director: on the timer, the race, its result, then the next heat when it is put on', async () => {
    const start = eventView({
      now: 100 * S,
      phases: [heat('h1', 'Heat 1', ['p-ace']), heat('h2', 'Heat 2', ['p-bee'])],
      queue: ['h1', 'h2'],
      on_timer: 'h1'
    });
    const { live } = await open(start);
    const word = () => screen.getByTestId('race-word').textContent?.trim();
    const name = () => screen.getByTestId('race-heat').textContent?.trim();
    expect([name(), word()]).toEqual(['Heat 1', 'Up next']);
    const on = race('h1', 1, 'Running', {
      started_at: 100 * S,
      seats: [raceSeat(0, 'p-ace', { finish: 1, laps: [lap(1, 5)] })]
    });
    live.view = { ...start, cursor: 2, races: [on], current_race: on.race };
    await waitFor(() => expect([name(), word()]).toEqual(['Heat 1', 'Racing']));
    const saved = { ...on, state: 'Saved' as const, stopped_at: live.nowMicros() };
    const flown = { ...start, cursor: 3, races: [saved], current_race: undefined, queue: ['h2'] };
    live.view = flown;
    await waitFor(() => expect([name(), word()]).toEqual(['Heat 1', 'Result']));
    // It stays on the result for as long as heat 1 is on the timer.
    await vi.advanceTimersByTimeAsync(300_000);
    expect([name(), word()]).toEqual(['Heat 1', 'Result']);
    live.view = { ...flown, cursor: 4, on_timer: 'h2' };
    await waitFor(() => expect([name(), word()]).toEqual(['Heat 2', 'Up next']));
  });

  it('the tab is always called Current race, whatever it shows', async () => {
    for (const view of [
      running(),
      eventView({ phases: [heat('h1', 'Heat 1', ['p-ace'])], queue: ['h1'] }),
      eventView()
    ]) {
      await open(view);
      expect(screen.getAllByRole('tab')[0]).toHaveTextContent(/^Current race$/);
      cleanup();
    }
  });

  it('says so when nothing has been raced and nothing is lined up', async () => {
    await open(eventView({ phases: [heat('h1', 'Heat 1', ['p-ace'])] }));
    expect(screen.getByTestId('no-race')).toHaveTextContent('No race yet.');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a thrown-out race is not shown as a result', async () => {
    await open(
      eventView({ phases: [heat('h1', 'Heat 1', ['p-ace'])], races: [race('h1', 1, 'Discarded')] })
    );
    expect(screen.getByTestId('no-race')).toBeVisible();
  });

  it('shows the best run of laps when the heat is ranked on one', async () => {
    const view = running();
    view.phases[0] = { ...view.phases[0], format: TWO_MINUTE_QUALI };
    view.races[0].seats[1] = {
      ...view.races[0].seats[1],
      laps: [lap(4, 5), lap(5, 4), lap(6, 3)]
    };
    await open(view);
    const table = screen.getByRole('table', { name: 'Pilots in this race' });
    expect(within(table).getByRole('columnheader', { name: 'Best 3' })).toBeVisible();
    const bee = within(table).getByRole('row', { name: /Bee/ });
    expect(within(bee).getAllByRole('cell').at(-1)).toHaveTextContent('12.000');
    // Ace has one lap: no run of three yet.
    const ace = within(table).getByRole('row', { name: /Ace/ });
    expect(within(ace).getAllByRole('cell').at(-1)?.textContent?.trim()).not.toMatch(/\d/);
  });

  it('names an open seat by its seat', async () => {
    const view = running();
    view.races[0].seats.push(raceSeat(2));
    await open(view);
    const table = screen.getByRole('table', { name: 'Pilots in this race' });
    expect(within(table).getByRole('rowheader', { name: 'Seat 3' })).toBeVisible();
  });

  it('draws a name as text, whatever is in it', async () => {
    const view = running();
    await open(view, [pilot('p-ace', '<img src=x onerror=alert(1)>'), pilot('p-bee', 'Bee')]);
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeVisible();
  });
});

describe('SpectatorView: up next', () => {
  it('counts the heats coming up on the tab and lists who is in each', async () => {
    await open(running());
    const next = tab(/Up next/);
    expect(next).toHaveTextContent('1');
    await fireEvent.click(next);
    const list = screen.getByRole('region', { name: 'Up next' });
    const heat2 = within(list).getByRole('listitem', { name: 'Qualifying Heat 2' });
    expect(heat2).toHaveTextContent('Seat 1');
    expect(heat2).toHaveTextContent('Cat');
    // The heat on now is not "next".
    expect(within(list).queryByRole('listitem', { name: 'Qualifying Heat 1' })).toBeNull();
  });

  it('says so when nothing is lined up', async () => {
    await open(eventView());
    await fireEvent.click(tab(/Up next/));
    expect(screen.getByTestId('no-upcoming')).toHaveTextContent('Nothing is lined up yet.');
    expect(tab(/Up next/).textContent?.trim()).toBe('Up next');
  });
});

describe('SpectatorView: results', () => {
  function withResults(): EventView {
    return eventView({
      phases: [
        group('quali', 'Qualifying', undefined, {
          format: TWO_MINUTE_QUALI,
          ranking: [
            placed('p-bee', 1, { laps: 9, best_lap_micros: 4.25 * S }),
            placed('p-ace', 2, { laps: 7, best_lap_micros: 5.5 * S }),
            placed('p-cat', 3, { flew: false })
          ]
        }),
        heat('h1', 'Heat 1', ['p-ace', 'p-bee'], {
          parent: 'quali',
          ranking: [
            placed('p-ace', 1, { laps: 3 }),
            placed('p-bee', 2, { laps: 2, disqualified: true })
          ]
        })
      ],
      races: [race('h1', 1, 'Saved')]
    });
  }

  it('opens on the phase raced last and lists it in ranked order', async () => {
    await open(withResults());
    await fireEvent.click(tab('Results'));
    const pickerEl = screen.getByRole('combobox', { name: 'Phase' }) as HTMLSelectElement;
    expect(pickerEl.selectedOptions[0].textContent).toBe('Qualifying');
    const table = screen.getByRole('table', { name: 'Results' });
    expect(
      within(table)
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent?.trim().replace(/\s+/g, ' '))
    ).toEqual(['Bee', 'Ace', 'Cat did not fly']);
    expect(within(table).getByRole('columnheader', { name: 'Best 3' })).toBeVisible();
    const bee = within(table).getByRole('row', { name: /Bee/ });
    expect(bee).toHaveTextContent('1st');
    expect(bee).toHaveTextContent('4.250');
  });

  it('picks the phase first, then its overall table or one of its heats', async () => {
    const view = withResults();
    view.races = [
      race('h1', 1, 'Saved', {
        seats: [raceSeat(0, 'p-ace', { finish: 1 }), raceSeat(1, 'p-bee', { finish: 2 })]
      })
    ];
    await open(view);
    await fireEvent.click(tab('Results'));
    const phase = screen.getByRole('combobox', { name: 'Phase' });
    const show = screen.getByRole('combobox', { name: 'Show' }) as HTMLSelectElement;
    const options = (el: HTMLElement) =>
      within(el)
        .getAllByRole('option')
        .map((o) => o.textContent);
    // A heat inside a phase is reached through the phase, not listed beside it.
    expect(options(phase)).toEqual(['Qualifying']);
    expect(options(show)).toEqual(['Overall', 'Heat 1']);
    expect(show.selectedOptions[0].textContent).toBe('Overall');
    expect(screen.getByRole('table', { name: 'Results' })).toBeVisible();
    await fireEvent.change(show, { target: { value: 'h1' } });
    // The overall table gives way to the heat's race.
    expect(screen.queryByRole('table', { name: 'Results' })).toBeNull();
    const table = screen.getByRole('table', { name: 'Heat 1 race 1' });
    expect(screen.getByTestId('result-race')).toHaveTextContent('Heat 1');
    // Someone disqualified from the heat is marked in its race.
    expect(within(table).getByRole('row', { name: /Bee/ })).toHaveTextContent('Disqualified');
    expect(within(table).getByRole('row', { name: /Ace/ })).not.toHaveTextContent('Disqualified');
    // Back to overall.
    await fireEvent.change(show, { target: { value: '' } });
    expect(screen.getByRole('table', { name: 'Results' })).toBeVisible();
  });

  /** Two phases. Mains has a final raced twice and a heat still to fly. */
  function twoPhases(): EventView {
    const finalRace = (number: number, aceLaps: number[], beeLaps: number[]) =>
      race('final', number, 'Saved', {
        seats: [
          raceSeat(0, 'p-ace', {
            finish: number === 1 ? 1 : 2,
            laps: aceLaps.map((seconds, i) => lap(i + 1, seconds)),
            best_lap_micros: Math.min(...aceLaps) * S,
            total_micros: aceLaps.reduce((a, b) => a + b, 0) * S
          }),
          raceSeat(1, 'p-bee', {
            finish: number === 1 ? 2 : 1,
            laps: beeLaps.map((seconds, i) => lap(i + 10, seconds)),
            best_lap_micros: Math.min(...beeLaps) * S,
            total_micros: beeLaps.reduce((a, b) => a + b, 0) * S
          })
        ]
      });
    return eventView({
      phases: [
        group('quali', 'Qualifying', undefined, {
          format: TWO_MINUTE_QUALI,
          ranking: [placed('p-cat', 1, { laps: 4 })]
        }),
        heat('q1', 'Qualifying Heat 1', ['p-cat'], {
          parent: 'quali',
          ranking: [placed('p-cat', 1, { laps: 4 })]
        }),
        group('mains', 'Mains', undefined, {
          format: TWO_MINUTE_QUALI,
          ranking: [placed('p-ace', 1, { wins: 1 }), placed('p-bee', 2, { wins: 1 })]
        }),
        heat('final', 'A-Main', ['p-ace', 'p-bee'], {
          parent: 'mains',
          format: TWO_MINUTE_QUALI,
          ranking: [
            placed('p-ace', 1, { wins: 1, laps: 5 }),
            placed('p-bee', 2, { wins: 1, laps: 4 })
          ]
        }),
        heat('b-main', 'B-Main', ['p-cat'], { parent: 'mains' })
      ],
      races: [
        race('q1', 1, 'Saved', { seats: [raceSeat(0, 'p-cat', { finish: 1, laps: [lap(1, 9)] })] }),
        finalRace(1, [5, 4.5, 4.75], [6, 5.5]),
        race('final', 2, 'Discarded'),
        finalRace(3, [5.25, 5.5], [4, 4.1])
      ]
    });
  }

  it('offers only the heats of the phase picked that have a saved race', async () => {
    await open(twoPhases());
    await fireEvent.click(tab('Results'));
    const phase = screen.getByRole('combobox', { name: 'Phase' }) as HTMLSelectElement;
    const show = () => screen.getByRole('combobox', { name: 'Show' }) as HTMLSelectElement;
    const shown = () =>
      within(show())
        .getAllByRole('option')
        .map((o) => o.textContent);
    // It opens on the phase raced last.
    expect(phase.selectedOptions[0].textContent).toBe('Mains');
    // B-Main has not been flown: it is not offered.
    expect(shown()).toEqual(['Overall', 'A-Main']);
    await fireEvent.change(phase, { target: { value: 'quali' } });
    expect(shown()).toEqual(['Overall', 'Qualifying Heat 1']);
  });

  it('picking another phase goes back to its overall table', async () => {
    await open(twoPhases());
    await fireEvent.click(tab('Results'));
    const show = () => screen.getByRole('combobox', { name: 'Show' }) as HTMLSelectElement;
    await fireEvent.change(show(), { target: { value: 'final' } });
    expect(screen.queryByRole('table', { name: 'Results' })).toBeNull();
    await fireEvent.change(screen.getByRole('combobox', { name: 'Phase' }), {
      target: { value: 'quali' }
    });
    expect(show().selectedOptions[0].textContent).toBe('Overall');
    expect(screen.getByRole('table', { name: 'Results' })).toHaveTextContent('Cat');
  });

  it('a heat raced more than once shows its own result, then each race that counts', async () => {
    await open(twoPhases());
    await fireEvent.click(tab('Results'));
    await fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), {
      target: { value: 'final' }
    });
    const heatTable = screen.getByRole('table', { name: 'Result of A-Main' });
    expect(
      within(heatTable)
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent?.trim())
    ).toEqual(['Ace', 'Bee']);
    // The race that was thrown out is not a result, and the numbers are the ones every page uses.
    expect(screen.getAllByTestId('result-race').map((el) => el.textContent?.trim())).toEqual([
      'Race 1',
      'Race 3'
    ]);
    const third = screen.getByRole('table', { name: 'A-Main race 3' });
    expect(
      within(third)
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent?.trim())
    ).toEqual(['Bee', 'Ace']);
    expect(
      within(within(third).getByRole('row', { name: /Bee/ }))
        .getAllByRole('cell')
        .map((cell) => cell.textContent?.trim())
      // Two laps is too few for a best three in a row: a dash, not a made-up time.
    ).toEqual(['1st', '2', '—', '4.000', '8.100']);
  });

  it("a heat raced once shows just its race, under the heat's name", async () => {
    await open(twoPhases());
    await fireEvent.click(tab('Results'));
    await fireEvent.change(screen.getByRole('combobox', { name: 'Phase' }), {
      target: { value: 'quali' }
    });
    await fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), {
      target: { value: 'q1' }
    });
    expect(screen.queryByRole('table', { name: 'Result of Qualifying Heat 1' })).toBeNull();
    expect(screen.getAllByTestId('result-race').map((el) => el.textContent?.trim())).toEqual([
      'Qualifying Heat 1'
    ]);
  });

  it("opens a race's lap times large, with every pilot's laps and the best one marked", async () => {
    await open(twoPhases());
    await fireEvent.click(tab('Results'));
    await fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), {
      target: { value: 'final' }
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Lap times of A-Main race 1' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading')).toHaveTextContent('Lap times: A-Main race 1');
    const ace = within(dialog).getByRole('region', { name: 'Laps of Ace' });
    expect(
      within(ace)
        .getAllByRole('listitem')
        .map((item) => item.textContent?.replace(/\s+/g, ' ').trim())
    ).toEqual(['1 5.000', '2 4.500', '3 4.750']);
    expect(ace.querySelectorAll('li.best')).toHaveLength(1);
    expect(ace.querySelector('li.best')).toHaveTextContent('4.500');
    expect(ace).toHaveTextContent('1st');
    expect(ace).toHaveTextContent('Total 14.250');
    expect(within(dialog).getByRole('region', { name: 'Laps of Bee' })).toHaveTextContent('2nd');
    // Nothing in it changes anything: the one button closes it.
    expect(within(dialog).getAllByRole('button')).toHaveLength(1);
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent).not.toContain('final#');
  });

  it('says so when there are no results', async () => {
    await open(running());
    await fireEvent.click(tab('Results'));
    expect(screen.getByTestId('no-results')).toHaveTextContent('No results yet.');
  });

  it('a pilot with no best lap shows a dash, not a zero', async () => {
    await open(withResults());
    await fireEvent.click(tab('Results'));
    const cat = within(screen.getByRole('table', { name: 'Results' })).getByRole('row', {
      name: /Cat/
    });
    expect(within(cat).getAllByRole('cell').at(-1)).toHaveTextContent('—');
  });
});

describe('SpectatorView: the connection, and looking only', () => {
  it('has nothing on it that changes anything', async () => {
    await open(running());
    for (const name of ['Current race', /Up next/, 'Results']) {
      await fireEvent.click(tab(name));
      // No button but the three tabs; no link; no text box.
      expect(screen.queryAllByRole('button')).toEqual([]);
      expect(screen.queryAllByRole('link')).toEqual([]);
      expect(screen.queryAllByRole('textbox')).toEqual([]);
    }
  });

  it('never sends a command', async () => {
    const { session } = await open(running());
    for (const name of ['Current race', /Up next/, 'Results']) await fireEvent.click(tab(name));
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.sendCommand).not.toHaveBeenCalled();
    expect(session.postPass).not.toHaveBeenCalled();
    expect(session.createBracket).not.toHaveBeenCalled();
  });

  it('says loading before the first snapshot, and that Grid cannot be reached when it fails', async () => {
    const loading = {
      view: undefined,
      names: (await openLive(eventView())).live.names,
      pilots: [],
      classes: [],
      timers: [],
      loadError: undefined as string | undefined,
      nowMicros: () => 0,
      reloadPilots: vi.fn(async () => {}),
      reloadClasses: vi.fn(async () => {}),
      reloadTimers: vi.fn(async () => {})
    };
    render(SpectatorView, { live: loading });
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    cleanup();
    render(SpectatorView, { live: { ...loading, loadError: 'Failed to fetch' } });
    expect(screen.getByTestId('spectator-offline')).toHaveTextContent(
      'Could not reach Grid. Trying again.'
    );
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('keeps showing the last snapshot when a later read fails, and says it is not live', async () => {
    const { live } = await openLive(running(), { listPilots: vi.fn(async () => PILOTS) });
    live.loadError = 'Failed to fetch';
    render(SpectatorView, { live });
    expect(screen.getByTestId('spectator-stale')).toHaveTextContent('Not live right now.');
    expect(screen.getByRole('table', { name: 'Pilots in this race' })).toBeVisible();
  });

  it('asks for names again when the snapshot names someone new', async () => {
    const listPilots = vi
      .fn<() => Promise<Pilot[]>>()
      .mockResolvedValueOnce([pilot('p-bee', 'Bee')])
      .mockResolvedValue(PILOTS);
    const { live } = await openLive(running(), { listPilots });
    render(SpectatorView, { live });
    // Ace was not in the first list: the page asks again and then has the name.
    await waitFor(() => expect(listPilots).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        within(screen.getByRole('table', { name: 'Pilots in this race' })).getByRole('rowheader', {
          name: /Ace/
        })
      ).toBeVisible()
    );
  });

  it('does not ask for names again when it has them all', async () => {
    const { session } = await open(running());
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.listPilots).toHaveBeenCalledOnce();
    expect(session.listClasses).toHaveBeenCalledOnce();
    expect(session.listTimers).toHaveBeenCalledOnce();
  });
});

describe('SpectatorView: a signed-in pilot', () => {
  const ACE = { id: 'p-ace', callsign: 'Ace' };
  const CAT = { id: 'p-cat', callsign: 'Cat' };
  const CHANNELS = [{ adapter: 'bench', seat: 'seat-1', freq_mhz: 5658 }];

  async function openAs(
    view: EventView,
    who: { id: string; callsign: string } | undefined,
    channels = CHANNELS
  ) {
    const { live } = await openLive(view, {
      listPilots: vi.fn(async () => PILOTS),
      listChannels: vi.fn(async () => channels)
    });
    // The channels come with the event, like every other name on the page.
    await live.reloadChannels();
    const buzz = vi.fn();
    const rendered = render(SpectatorView, { live, pilot: who, buzz });
    return { live, buzz, rendered };
  }

  /** Three heats queued, none on. Ace is in the first and the third. */
  function queued(): EventView {
    return eventView({
      phases: [
        heat('h1', 'Heat 1', ['p-ace', 'p-bee']),
        heat('h2', 'Heat 2', ['p-bee', 'p-cat']),
        heat('h3', 'Heat 3', ['p-ace'])
      ],
      queue: ['h1', 'h2', 'h3']
    });
  }

  it('a spectator has no Me tab and no alert', async () => {
    await openAs(queued(), undefined);
    expect(screen.queryByRole('tab', { name: /^Me/ })).toBeNull();
    expect(screen.queryByTestId('pilot-alert')).toBeNull();
  });

  it('a pilot lands on Me, with their heats in order and how far off each is', async () => {
    await openAs(queued(), ACE);
    expect(tab(/^Me/)).toHaveAttribute('aria-selected', 'true');
    expect(tab(/^Me/)).toHaveTextContent('2');
    const mine = within(screen.getByRole('list', { name: 'My heats' })).getAllByRole('listitem');
    expect(mine.map((item) => item.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Next Heat 1 Seat 1 · R1 · 5658 MHz',
      '2 heats away Heat 3 Seat 1 · R1 · 5658 MHz'
    ]);
  });

  it('shows one tab at a time: Me has no race table and no results under it', async () => {
    const view = running();
    view.phases[0] = { ...view.phases[0], ranking: [placed('p-ace', 1, { laps: 1 })] };
    await openAs(view, ACE);
    expect(tab(/^Me/)).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Me' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Results' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    // And each other tab shows only itself.
    for (const [name, region] of [
      ['Current race', 'Current race'],
      [/Up next/, 'Up next'],
      ['Results', 'Results']
    ] as const) {
      await fireEvent.click(tab(name));
      expect(screen.getAllByRole('region').map((el) => el.getAttribute('aria-label'))).toEqual([
        region
      ]);
    }
  });

  it('shows no channel for a seat the timer has not spoken for', async () => {
    await openAs(queued(), ACE, []);
    expect(screen.queryByTestId('my-channel')).toBeNull();
    expect(screen.getByRole('list', { name: 'My heats' })).toHaveTextContent('Seat 1');
  });

  it('tells a pilot they are next, on every tab, and buzzes once', async () => {
    const { buzz } = await openAs(queued(), ACE);
    const alert = screen.getByTestId('pilot-alert');
    expect(alert).toHaveTextContent('You are next');
    expect(alert).toHaveTextContent('Heat 1 · Seat 1 · R1 · 5658 MHz');
    expect(alert).toHaveAttribute('data-nearness', 'next');
    for (const name of ['Current race', /Up next/, 'Results']) {
      await fireEvent.click(tab(name));
      expect(screen.getByTestId('pilot-alert')).toHaveTextContent('You are next');
    }
    await vi.advanceTimersByTimeAsync(3000);
    expect(buzz).toHaveBeenCalledOnce();
  });

  it('tells a pilot how many heats away they are, and nothing when that is far off', async () => {
    await openAs(queued(), CAT);
    expect(screen.getByTestId('pilot-alert')).toHaveTextContent('You are 1 heat away');
    expect(screen.getByTestId('pilot-alert')).toHaveAttribute('data-nearness', 'soon');
    cleanup();
    const far = queued();
    far.phases.push(heat('h4', 'Heat 4', ['p-bee']), heat('h5', 'Heat 5', ['p-cat']));
    far.phases[1] = heat('h2', 'Heat 2', ['p-bee']);
    far.queue = ['h1', 'h2', 'h3', 'h4', 'h5'];
    const { buzz } = await openAs(far, CAT);
    expect(screen.queryByTestId('pilot-alert')).toBeNull();
    expect(buzz).not.toHaveBeenCalled();
    // The heat is still listed for them.
    expect(screen.getByRole('list', { name: 'My heats' })).toHaveTextContent('4 heats away');
  });

  it('buzzes again when the pilot gets closer, and says they are flying when their race is on', async () => {
    const view = queued();
    const { live, buzz } = await openAs(view, CAT);
    expect(buzz).toHaveBeenCalledTimes(1);
    // Heat 1 is flown and saved: Heat 2, with Cat in it, is next.
    live.view = {
      ...view,
      cursor: 2,
      queue: ['h2', 'h3'],
      races: [race('h1', 1, 'Saved')]
    };
    await waitFor(() =>
      expect(screen.getByTestId('pilot-alert')).toHaveTextContent('You are next')
    );
    expect(buzz).toHaveBeenCalledTimes(2);
    // Heat 2 starts.
    const on = race('h2', 1, 'Running', {
      started_at: 100 * S,
      seats: [raceSeat(0, 'p-bee'), raceSeat(1, 'p-cat')]
    });
    live.view = {
      ...live.view,
      cursor: 3,
      races: [race('h1', 1, 'Saved'), on],
      current_race: on.race
    };
    await waitFor(() =>
      expect(screen.getByTestId('pilot-alert')).toHaveTextContent('You are flying now')
    );
    expect(screen.getByTestId('pilot-alert')).toHaveAttribute('data-nearness', 'now');
    expect(buzz).toHaveBeenCalledTimes(3);
    // The same snapshot again buzzes nobody.
    live.view = { ...live.view, cursor: 4 };
    await vi.advanceTimersByTimeAsync(1000);
    expect(buzz).toHaveBeenCalledTimes(3);
  });

  it('a phone that cannot buzz still shows the alert', async () => {
    const { live } = await openLive(queued(), { listPilots: vi.fn(async () => PILOTS) });
    render(SpectatorView, {
      live,
      pilot: ACE,
      buzz: () => {
        throw new Error('NotAllowedError');
      }
    });
    expect(screen.getByTestId('pilot-alert')).toHaveTextContent('You are next');
  });

  it('says so when the pilot is in no heat that is coming up', async () => {
    await openAs(queued(), { id: 'p-new', callsign: 'New' });
    expect(screen.getByTestId('no-heats')).toHaveTextContent(
      'You are not in a heat that is coming up.'
    );
    expect(screen.getByTestId('no-races')).toBeVisible();
    expect(tab(/^Me/).textContent?.trim()).toBe('Me');
  });

  it("lists the pilot's races lap by lap, newest first, with the best lap marked", async () => {
    const view = queued();
    view.races = [
      race('h1', 1, 'Saved', {
        seats: [
          raceSeat(0, 'p-ace', {
            finish: 2,
            laps: [lap(1, 7), lap(2, 6.5), lap(3, 6.9)],
            best_lap_micros: 6.5 * S,
            total_micros: 20.4 * S
          })
        ]
      }),
      race('h3', 1, 'Saved', {
        seats: [raceSeat(0, 'p-ace', { finish: 1, false_start: true, out: true, laps: [] })]
      })
    ];
    await openAs(view, ACE);
    const races = within(screen.getByRole('list', { name: 'My races' }));
    const names = races.getAllByText(/· race \d/).map((el) => el.textContent);
    // Each race opens to its lap times, large, with the pilot's own column marked.
    await fireEvent.click(races.getByRole('button', { name: 'Lap times of Heat 1 · race 1' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading')).toHaveTextContent('Lap times: Heat 1 race 1');
    expect(within(dialog).getByRole('region', { name: 'Laps of Ace' })).toHaveClass('me');
    for (const other of within(dialog).getAllByRole('region')) {
      if (other.getAttribute('aria-label') !== 'Laps of Ace') expect(other).not.toHaveClass('me');
    }
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(names).toEqual(['Heat 3 · race 1', 'Heat 1 · race 1']);
    const laps = within(screen.getByRole('list', { name: 'Laps of Heat 1 · race 1' }))
      .getAllByRole('listitem')
      .map((item) => item.textContent?.replace(/\s+/g, ' ').trim());
    expect(laps).toEqual(['1 7.000', '2 6.500', '3 6.900']);
    const best = screen
      .getByRole('list', { name: 'Laps of Heat 1 · race 1' })
      .querySelectorAll('li.best');
    expect(best).toHaveLength(1);
    expect(best[0]).toHaveTextContent('6.500');
    const first = screen.getByText('Heat 1 · race 1').closest('li')!;
    expect(first).toHaveTextContent('2nd');
    expect(first).toHaveTextContent('Best 6.500');
    expect(first).toHaveTextContent('Total 20.400');
    const second = screen.getByText('Heat 3 · race 1').closest('li')!;
    expect(second).toHaveTextContent('False start');
    expect(within(second).getByText('Out')).toBeVisible();
    expect(within(first).queryByText('Out')).toBeNull();
    expect(second).toHaveTextContent('No laps.');
  });

  describe('practice with open seats', () => {
    const practice = (seats: Parameters<typeof race>[3]) =>
      eventView({
        phases: [heat('prac', 'Open Practice', ['Open', 'Open'])],
        races: [race('prac', 1, 'Running', { started_at: 100 * S, ...seats })]
      });
    const mine = (open: boolean, seconds: number[]) => ({
      pilot: 'p-ace',
      open,
      laps: seconds.map((s, index) => lap(index + 1, s)),
      best_lap_micros: seconds.length > 0 ? Math.min(...seconds) * S : undefined
    });

    it('offers the open seats on the Me tab and takes one for the pilot', async () => {
      const { live } = await openLive(practice({ seats: [raceSeat(0), raceSeat(1)] }), {
        listPilots: vi.fn(async () => PILOTS)
      });
      const checkin = { take: vi.fn(async () => undefined), drop: vi.fn(async () => undefined) };
      render(SpectatorView, { live, pilot: ACE, buzz: vi.fn(), checkin });
      expect(screen.getByRole('heading', { name: 'Fly now: Open Practice' })).toBeVisible();
      await fireEvent.click(screen.getByRole('button', { name: 'Take Seat 1' }));
      await waitFor(() => expect(checkin.take).toHaveBeenCalled());
      expect(checkin.take).toHaveBeenCalledWith(
        'prac#1',
        expect.objectContaining({ adapter: 'bench', seat: 'seat-1' })
      );
    });

    it("lists the pilot's practice laps, whether or not practice ranks anybody", async () => {
      await openAs(
        practice({
          seats: [
            raceSeat(0, undefined, {
              holder: 'p-ace',
              laps: [lap(1, 30), lap(2, 9), lap(3, 8)],
              stints: [mine(true, [9, 8])]
            }),
            raceSeat(1)
          ]
        }),
        ACE
      );
      const runs = within(screen.getByRole('list', { name: 'My practice' }));
      // The seat is named as everywhere else, with its channel when the timer says.
      expect(runs.getByText(/^Open Practice · Seat 1/)).toBeVisible();
      expect(runs.getByText('Flying now')).toBeVisible();
      const laps = within(runs.getByRole('list', { name: /^Laps of Open Practice · Seat 1/ }))
        .getAllByRole('listitem')
        .map((item) => item.textContent?.replace(/\s+/g, ' ').trim());
      // The 30 s lap on the seat was not hers, so it is not listed.
      expect(laps).toEqual(['1 9.000', '2 8.000']);
      expect(screen.getByText(/^You have Seat 1/)).toBeVisible();
    });

    it('shows neither part when no race with open seats is on and nothing was flown', async () => {
      await openAs(queued(), ACE);
      expect(screen.queryByRole('heading', { name: /^Fly now/ })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'My practice' })).toBeNull();
    });
  });

  it("marks the pilot's own row in the race, in what is coming up, and in the results", async () => {
    const view = running();
    view.phases[0] = {
      ...view.phases[0],
      ranking: [placed('p-bee', 1, { laps: 2 }), placed('p-ace', 2, { laps: 1 })]
    };
    view.phases.push(heat('h3', 'Qualifying Heat 3', ['p-bee', 'p-ace']));
    view.queue = ['h1', 'h2', 'h3'];
    await openAs(view, ACE);
    await fireEvent.click(tab('Current race'));
    const table = screen.getByRole('table', { name: 'Pilots in this race' });
    expect(within(table).getByRole('row', { name: /Ace/ })).toHaveClass('me');
    expect(within(table).getByRole('row', { name: /Bee/ })).not.toHaveClass('me');
    await fireEvent.click(tab(/Up next/));
    const heat3 = within(screen.getByRole('region', { name: 'Up next' })).getByRole('listitem', {
      name: 'Qualifying Heat 3'
    });
    expect(within(heat3).getByText('Ace').closest('li')).toHaveClass('me');
    expect(within(heat3).getByText('Bee').closest('li')).not.toHaveClass('me');
    await fireEvent.click(tab('Results'));
    const results = screen.getByRole('table', { name: 'Results' });
    expect(within(results).getByRole('row', { name: /Ace/ })).toHaveClass('me');
  });

  it("shows each seat's channel wherever the seat is named, to everyone", async () => {
    await openAs(queued(), undefined);
    // Heat 1 is the current race: its seats are on that tab, each with its channel.
    const current = screen.getByRole('table', { name: 'Pilots in this race' });
    expect(within(current).getByRole('row', { name: /Ace/ })).toHaveTextContent('Seat 1 · R1');
    // Seat 2 has no channel known: nothing is made up for it.
    const bee = within(current).getByRole('row', { name: /Bee/ });
    expect(bee).toHaveTextContent('Seat 2');
    expect(bee).not.toHaveTextContent('·');
    // And the same in what is coming up.
    await fireEvent.click(tab(/Up next/));
    const heat2 = within(screen.getByRole('region', { name: 'Up next' })).getByRole('listitem', {
      name: 'Heat 2'
    });
    expect(within(heat2).getByText('Bee').closest('li')).toHaveTextContent('Seat 1 · R1');
    expect(within(heat2).getByText('Cat').closest('li')).not.toHaveTextContent('·');
    // One heat to a card.
    expect(heat2).toHaveClass('card');
  });

  it('moves to Me when a pilot signs in, and off it when they sign out', async () => {
    const { rendered } = await openAs(queued(), undefined);
    expect(tab('Current race')).toHaveAttribute('aria-selected', 'true');
    await rendered.rerender({ pilot: ACE });
    await waitFor(() => expect(tab(/^Me/)).toHaveAttribute('aria-selected', 'true'));
    await rendered.rerender({ pilot: undefined });
    await waitFor(() => expect(screen.queryByRole('tab', { name: /^Me/ })).toBeNull());
    expect(tab('Current race')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('pilot-alert')).toBeNull();
  });

  it('still has nothing on it that changes anything', async () => {
    await openAs(queued(), ACE);
    for (const name of [/^Me/, 'Current race', /Up next/, 'Results']) {
      await fireEvent.click(tab(name));
      expect(screen.queryAllByRole('button')).toEqual([]);
      expect(screen.queryAllByRole('textbox')).toEqual([]);
    }
  });
});

describe('SpectatorView: the Sign up tab', () => {
  const BEE = { id: 'p-bee', callsign: 'Bee' };
  async function openSheet(who: typeof BEE | undefined, over: Record<string, unknown> = {}) {
    const view = signupEvent(signupSheet());
    const { live } = await openLive(view, { listPilots: vi.fn(async () => SIGNUP_PILOTS) });
    const props = { live, pilot: who, buzz: vi.fn(), ...over };
    const rendered = render(SpectatorView, props);
    return { live, view, rendered, props };
  }
  const tabNames = () => screen.getAllByRole('tab').map((el) => el.textContent?.trim());

  it('someone who is only looking never gets it, sign-up or not', async () => {
    await open(running());
    expect(screen.queryByRole('tab', { name: 'Sign up' })).toBeNull();
    cleanup();
    await openSheet(undefined);
    expect(tabNames()).toEqual(['Current race', 'Up next', 'Results']);
    expect(screen.queryByRole('region', { name: 'Sign-up for Qualifying' })).toBeNull();
  });

  it('a pilot gets it when a phase has sign-up, between Up next and Results', async () => {
    await openSheet(BEE);
    expect(tabNames()).toEqual(['Me', 'Current race', 'Up next', 'Sign up', 'Results']);
    cleanup();
    // A pilot at an event with no sign-up does not.
    const { live } = await openLive(running(), { listPilots: vi.fn(async () => PILOTS) });
    render(SpectatorView, { live, pilot: BEE, buzz: vi.fn() });
    expect(screen.queryByRole('tab', { name: 'Sign up' })).toBeNull();
  });

  it('shows the sheet and nothing else when it is picked', async () => {
    await openSheet(BEE);
    await fireEvent.click(tab('Sign up'));
    expect(screen.getAllByRole('region').map((el) => el.getAttribute('aria-label'))).toEqual([
      'Sign up',
      'Sign-up for Qualifying'
    ]);
  });

  it('with nothing to act through, a pilot sees the sheet and can press nothing', async () => {
    await openSheet(BEE);
    await fireEvent.click(tab('Sign up'));
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('goes back to the race when sign-up is turned off under it', async () => {
    const { live, view } = await openSheet(BEE);
    await fireEvent.click(tab('Sign up'));
    live.view = {
      ...view,
      cursor: 2,
      phases: view.phases.map((phase) => ({ ...phase, signup: undefined }))
    };
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Sign up' })).toBeNull());
    expect(tab('Current race')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Current race' })).toBeVisible();
  });

  it('goes back to the race when the pilot signs out while on it', async () => {
    const { rendered, props } = await openSheet(BEE);
    await fireEvent.click(tab('Sign up'));
    await rendered.rerender({ ...props, pilot: undefined });
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Sign up' })).toBeNull());
    expect(tab('Current race')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('region', { name: 'Sign-up for Qualifying' })).toBeNull();
  });

  it('gives a signed-in pilot the buttons, and passes on what they press', async () => {
    const signup = {
      take: vi.fn(async () => {}),
      next: vi.fn(async () => {}),
      leave: vi.fn(async () => {})
    };
    await openSheet(BEE, { signup });
    await fireEvent.click(tab('Sign up'));
    await fireEvent.click(screen.getByRole('button', { name: 'Take Seat 1 in Qualifying Heat 2' }));
    expect(signup.take).toHaveBeenCalledOnce();
  });
});

describe('SpectatorView: split times and speeds', () => {
  const HEAT = 'quali-x9z1';
  const NEXT = 'quali-k4m2';
  const RAW = [...TIMED_RAW, HEAT, NEXT, '#1', '#2'];
  const ACE = { id: 'p-1a', callsign: 'Ace' };
  const BEE = { id: 'p-2b', callsign: 'Bee' };

  /**
   * A race as a visitor is given it: its split gates, traps and unit, each seat's splits
   * and speeds, and no alternate timer anywhere.
   */
  const timedRace = (
    state: RaceView['state'],
    unit: SpeedUnit = 'Kmh',
    over: Partial<RaceView> = {}
  ): RaceView =>
    race(HEAT, 1, state, {
      started_at: 0,
      tone_at: 0,
      timing: visitorTiming(unit),
      seats: [forVisitor(ace()), forVisitor(bee())],
      ...over
    });
  /** The same seats and laps on one timer. */
  const plainRace = (state: RaceView['state'], number = 1): RaceView =>
    race(HEAT, number, state, {
      started_at: 0,
      tone_at: 0,
      seats: [onOneTimer(ace()), onOneTimer(bee())]
    });
  const phases = () => [
    heat(HEAT, 'Qualifying Heat 1', ['p-1a', 'p-2b'], {
      ranking: [
        placed('p-1a', 1, { laps: 2, best_lap_micros: 8 * S }),
        placed('p-2b', 2, { laps: 1, best_lap_micros: 9 * S })
      ]
    }),
    heat(NEXT, 'Qualifying Heat 2', ['p-3c'])
  ];
  /** A race on now. */
  const racing = (on: RaceView): EventView =>
    eventView({ now: 20 * S, phases: phases(), races: [on], current_race: on.race });
  /** Races that are saved, the heat they were flown in still on the timer. */
  const flownDay = (...races: RaceView[]): EventView =>
    eventView({ now: 60 * S, phases: phases(), races, on_timer: HEAT });

  async function openTimed(view: EventView, who?: { id: string; callsign: string }) {
    const { live } = await openLive(view, { listPilots: vi.fn(async () => TIMED_PILOTS) });
    render(SpectatorView, { live, pilot: who, buzz: vi.fn() });
  }
  const traps = (within_: HTMLElement = document.body) =>
    within(within_).queryByRole('list', { name: 'Fastest through each trap' });
  const trapLines = (within_?: HTMLElement) =>
    within(traps(within_)!)
      .getAllByRole('listitem')
      .map((line) => words(line));
  /** A table as words: a string a row, cells joined by " | ". */
  const rowsOf = (table: HTMLElement): string[] =>
    within(table)
      .getAllByRole('row')
      .map((row) => [...row.querySelectorAll('th, td')].map((cell) => words(cell)).join(' | '));
  async function showHeatResults() {
    await fireEvent.click(tab('Results'));
    await fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), {
      target: { value: HEAT }
    });
    return screen.getByRole('region', { name: 'Results' });
  }

  describe('the current race', () => {
    it('names the fastest through each trap under the table of a race that is on', async () => {
      await openTimed(racing(timedRace('Running')));
      const section = screen.getByRole('region', { name: 'Current race' });
      expect(screen.getByTestId('race-word')).toHaveTextContent('Racing');
      expect(trapLines(section)).toEqual(['Straight 90.0 km/h Ace', 'Home 54.0 km/h Ace']);
      expect(
        within(traps(section)!)
          .getAllByRole('listitem')
          .map((line) => line.getAttribute('title'))
      ).toEqual(['Start/finish to Far end, 25 m', 'Tree to Start/finish, 40 m']);
      const table = within(section).getByRole('table', { name: 'Pilots in this race' });
      expect(
        table.compareDocumentPosition(traps(section)!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expectNoRaw(RAW);
    });

    it('keeps the race table as it was: no trap column on it', async () => {
      await openTimed(racing(timedRace('Running')));
      const table = screen.getByRole('table', { name: 'Pilots in this race' });
      expect(rowsOf(table)).toEqual([
        'Place | Pilot | Laps | Last | Best',
        '1st | Ace | 2 | 8.000 | 8.000',
        '2nd | Bee | 1 | 9.000 | 9.000'
      ]);
      expect(table.querySelector('[data-top-speed]')).toBeNull();
    });

    it('orders a running race by who leads on the track, and a saved race by its result', async () => {
      const seats = [ace({ track_position: 2 }), bee({ track_position: 1 })];
      await openTimed(racing(timedRace('Running', 'Kmh', { seats })));
      expect(rowsOf(screen.getByRole('table', { name: 'Pilots in this race' })).slice(1)).toEqual([
        '1st | Bee | 1 | 9.000 | 9.000',
        '2nd | Ace | 2 | 8.000 | 8.000'
      ]);
      cleanup();
      await openTimed(flownDay(timedRace('Saved', 'Kmh', { stopped_at: 30 * S, seats })));
      const table = await screen.findByRole('table', { name: 'Pilots in this race' });
      expect(rowsOf(table).slice(1)).toEqual([
        '1st | Ace | 2 | 8.000 | 8.000',
        '2nd | Bee | 1 | 9.000 | 9.000'
      ]);
    });

    it('still names them for the race just flown', async () => {
      await openTimed(flownDay(timedRace('Saved', 'Kmh', { stopped_at: 30 * S })));
      expect(screen.getByTestId('race-word')).not.toHaveTextContent('Up next');
      expect(screen.getByTestId('race-heat')).toHaveTextContent('Qualifying Heat 1');
      expect(trapLines(screen.getByRole('region', { name: 'Current race' }))).toEqual([
        'Straight 79.2 km/h Bee',
        'Home 54.0 km/h Ace'
      ]);
    });

    it('shows miles an hour when the race asks for them', async () => {
      await openTimed(racing(timedRace('Running', 'Mph')));
      expect(trapLines()).toEqual(['Straight 55.9 mph Ace', 'Home 33.6 mph Ace']);
      expect(document.body).not.toHaveTextContent('km/h');
    });

    it('has no line while nobody has been through a trap', async () => {
      const early = timedRace('Running', 'Kmh', {
        seats: [
          forVisitor(ace({ splits: [lapSplits(undefined, 1, [[1, 2.5]])] })),
          forVisitor(bee({ splits: [] }))
        ]
      });
      await openTimed(racing(early));
      expect(screen.getByRole('table', { name: 'Pilots in this race' })).toBeVisible();
      expect(traps()).toBeNull();
    });

    it('has no line for a race on one timer', async () => {
      await openTimed(racing(plainRace('Running')));
      expect(screen.getByRole('table', { name: 'Pilots in this race' })).toBeVisible();
      expect(traps()).toBeNull();
      expect(document.body).not.toHaveTextContent('km/h');
      expect(document.body).not.toHaveTextContent('mph');
    });

    it('has no line for the heat that is up next, whatever was flown before it', async () => {
      const view = flownDay(timedRace('Saved', 'Kmh', { stopped_at: 30 * S }));
      view.on_timer = NEXT;
      view.queue = [NEXT];
      await openTimed(view);
      expect(screen.getByTestId('race-word')).toHaveTextContent('Up next');
      expect(screen.getByTestId('race-heat')).toHaveTextContent('Qualifying Heat 2');
      expect(traps()).toBeNull();
      expect(screen.getByRole('region', { name: 'Current race' })).not.toHaveTextContent('km/h');
    });

    it('names an open seat by its seat', async () => {
      const openSeat = forVisitor(
        bee({ pilot: undefined, splits: [lapSplits(21, 2, [], [[0, 30_000]])] })
      );
      await openTimed(
        racing(timedRace('Running', 'Kmh', { seats: [forVisitor(ace()), openSeat] }))
      );
      expect(trapLines()).toEqual(['Straight 108 km/h Seat 2', 'Home 54.0 km/h Ace']);
      expectNoRaw(RAW);
    });
  });

  describe('a race under Results', () => {
    it('has a column for each trap, with each pilot’s top speed or a dash', async () => {
      await openTimed(flownDay(timedRace('Saved')));
      const section = await showHeatResults();
      const table = within(section).getByRole('table', { name: 'Qualifying Heat 1 race 1' });
      expect(rowsOf(table)).toEqual([
        'Place | Pilot | Laps | Best lap | Total | Straight | Back | Home',
        // Ace's 90.0 km/h was on the lap left in the air: a race that is over does not count it.
        '1st | Ace | 2 | 8.000 | 18.000 | 72.0 km/h | – | 54.0 km/h',
        '2nd | Bee | 1 | 9.000 | 9.000 | 79.2 km/h | – | –'
      ]);
      expect(table.querySelectorAll('[data-top-speed]')).toHaveLength(6);
      expect(
        within(table)
          .getAllByRole('columnheader')
          .slice(5)
          .map((header) => header.getAttribute('title'))
      ).toEqual(['Top speed through Straight', 'Top speed through Back', 'Top speed through Home']);
      expectNoRaw(RAW);
    });

    it('names the fastest through each trap under the race’s table', async () => {
      await openTimed(flownDay(timedRace('Saved')));
      const section = await showHeatResults();
      const table = within(section).getByRole('table', { name: 'Qualifying Heat 1 race 1' });
      expect(trapLines(section)).toEqual(['Straight 79.2 km/h Bee', 'Home 54.0 km/h Ace']);
      expect(
        table.compareDocumentPosition(traps(section)!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    });

    it('shows miles an hour when the race asks for them', async () => {
      await openTimed(flownDay(timedRace('Saved', 'Mph')));
      const section = await showHeatResults();
      expect(
        rowsOf(within(section).getByRole('table', { name: 'Qualifying Heat 1 race 1' })).slice(1)
      ).toEqual([
        '1st | Ace | 2 | 8.000 | 18.000 | 44.7 mph | – | 33.6 mph',
        '2nd | Bee | 1 | 9.000 | 9.000 | 49.2 mph | – | –'
      ]);
      expect(trapLines(section)).toEqual(['Straight 49.2 mph Bee', 'Home 33.6 mph Ace']);
      expect(section).not.toHaveTextContent('km/h');
    });

    it('a race on one timer has the columns it always had, and no line under it', async () => {
      await openTimed(flownDay(plainRace('Saved')));
      const section = await showHeatResults();
      const table = within(section).getByRole('table', { name: 'Qualifying Heat 1 race 1' });
      expect(rowsOf(table)).toEqual([
        'Place | Pilot | Laps | Best lap | Total',
        '1st | Ace | 2 | 8.000 | 18.000',
        '2nd | Bee | 1 | 9.000 | 9.000'
      ]);
      expect(section.querySelector('[data-top-speed]')).toBeNull();
      expect(traps(section)).toBeNull();
      expect(section).not.toHaveTextContent('km/h');
    });

    it('gives each race of a heat its own columns and its own line', async () => {
      const second = { ...timedRace('Saved', 'Mph'), race: `${HEAT}#2` };
      await openTimed(flownDay(plainRace('Saved'), second));
      const section = await showHeatResults();
      expect(
        rowsOf(within(section).getByRole('table', { name: 'Qualifying Heat 1 race 1' }))[0]
      ).toBe('Place | Pilot | Laps | Best lap | Total');
      expect(
        rowsOf(within(section).getByRole('table', { name: 'Qualifying Heat 1 race 2' }))[0]
      ).toBe('Place | Pilot | Laps | Best lap | Total | Straight | Back | Home');
      // One line of fastest passes: the timed race's.
      expect(
        within(section).getAllByRole('list', { name: 'Fastest through each trap' })
      ).toHaveLength(1);
      expect(trapLines(section)).toEqual(['Straight 49.2 mph Bee', 'Home 33.6 mph Ace']);
      // The heat's own result over both races has no speed in it: a speed is never scored.
      const overall = within(section).getByRole('table', { name: 'Result of Qualifying Heat 1' });
      expect(overall.querySelector('[data-top-speed]')).toBeNull();
      expect(overall).not.toHaveTextContent('mph');
    });

    it('the overall table says nothing of speeds', async () => {
      await openTimed(flownDay(timedRace('Saved')));
      await fireEvent.click(tab('Results'));
      const section = screen.getByRole('region', { name: 'Results' });
      expect(within(section).getByRole('table', { name: 'Results' })).toBeVisible();
      expect(section.querySelector('[data-top-speed]')).toBeNull();
      expect(traps(section)).toBeNull();
      expect(section).not.toHaveTextContent('km/h');
    });

    it('opens to lap times with each lap’s splits and speeds, by name only', async () => {
      await openTimed(flownDay(timedRace('Saved')));
      await showHeatResults();
      await fireEvent.click(
        screen.getByRole('button', { name: 'Lap times of Qualifying Heat 1 race 1' })
      );
      const dialog = screen.getByRole('dialog');
      const aceLaps = within(dialog).getByRole('region', { name: 'Laps of Ace' });
      expect(
        [...aceLaps.querySelectorAll('[data-timing]')].map((part) => [
          part.getAttribute('data-timing'),
          words(part)
        ])
      ).toEqual([
        ['split', 'Far end 3.000'],
        ['split', 'Tree 7.000'],
        ['speed', 'Straight 72.0 km/h'],
        ['speed', 'Home 36.0 km/h'],
        ['split', 'Tree 6.500'],
        ['speed', 'Home 54.0 km/h']
      ]);
      expect([...aceLaps.querySelectorAll('[data-top-speed]')].map(words)).toEqual([
        '72.0 km/h',
        '54.0 km/h'
      ]);
      expect(trapLines(dialog)).toEqual(['Straight 79.2 km/h Bee', 'Home 54.0 km/h Ace']);
      expectNoRaw(RAW);
    });
  });

  describe('a pilot’s own races', () => {
    const totals = (name: string) =>
      screen.getByText(name).closest('li')!.querySelector('.totals') as HTMLElement;

    it('list the pilot’s top speed through each trap after the best lap and the total', async () => {
      await openTimed(flownDay(timedRace('Saved')), ACE);
      expect(tab(/^Me/)).toHaveAttribute('aria-selected', 'true');
      const line = totals('Qualifying Heat 1 · race 1');
      // The order and the words. How the dots between two traps are spaced is not pinned.
      expect(words(line)).toMatch(
        /^Best 8\.000 · Total 18\.000 ?· ?Straight 72\.0 km\/h ?· ?Home 54\.0 km\/h$/
      );
      expect([...line.querySelectorAll('[data-top-speed]')].map(words)).toEqual([
        '72.0 km/h',
        '54.0 km/h'
      ]);
      expect(
        [...line.querySelectorAll('[title]')].map((part) => [
          words(part),
          part.getAttribute('title')
        ])
      ).toEqual([
        ['Straight 72.0 km/h', 'Your top speed through Straight'],
        ['Home 54.0 km/h', 'Your top speed through Home']
      ]);
      expectNoRaw(RAW);
    });

    it('are the pilot’s own, not the race’s fastest', async () => {
      await openTimed(flownDay(timedRace('Saved')), BEE);
      const line = totals('Qualifying Heat 1 · race 1');
      // Bee never flew through Home: it is left out, not shown as a dash.
      expect([...line.querySelectorAll('[title]')].map(words)).toEqual(['Straight 79.2 km/h']);
      // Ace's top speed is not Bee's.
      expect(line).not.toHaveTextContent('72.0');
      expect(line).not.toHaveTextContent('Home');
    });

    it('are in the race’s own unit', async () => {
      await openTimed(flownDay(timedRace('Saved', 'Mph')), ACE);
      expect(
        [...totals('Qualifying Heat 1 · race 1').querySelectorAll('[data-top-speed]')].map(words)
      ).toEqual(['44.7 mph', '33.6 mph']);
    });

    it('leave the laps list as it was: no split under a lap', async () => {
      await openTimed(flownDay(timedRace('Saved')), ACE);
      const laps = screen.getByRole('list', { name: 'Laps of Qualifying Heat 1 · race 1' });
      expect(within(laps).getAllByRole('listitem').map(words)).toEqual(['1 10.000', '2 8.000']);
    });

    it('a race on one timer has the best lap and the total, and nothing after', async () => {
      await openTimed(flownDay(plainRace('Saved')), ACE);
      const line = totals('Qualifying Heat 1 · race 1');
      expect(words(line)).toBe('Best 8.000 · Total 18.000');
      expect(document.body.querySelector('[data-top-speed]')).toBeNull();
      expect(document.body).not.toHaveTextContent('km/h');
    });

    it('open to lap times with the pilot’s own column marked', async () => {
      await openTimed(flownDay(timedRace('Saved')), BEE);
      await fireEvent.click(
        screen.getByRole('button', { name: 'Lap times of Qualifying Heat 1 · race 1' })
      );
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByRole('region', { name: 'Laps of Bee' })).toHaveClass('me');
      expect(within(dialog).getByRole('region', { name: 'Laps of Ace' })).not.toHaveClass('me');
      expect(dialog.querySelectorAll('[data-lap-timing]')).toHaveLength(3);
    });
  });

  it('shows none of it differently when the race names its alternates', async () => {
    // What the Director's own pages read: the same race, with the alternates in it.
    const full = race(HEAT, 1, 'Saved', {
      started_at: 0,
      stopped_at: 30 * S,
      timing: { ...visitorTiming(), alternates: ['backup-c3d4', 'spare-e5f6'] },
      seats: [ace(), bee()]
    });
    await openTimed(flownDay(full), ACE);
    const mine = words(screen.getByRole('region', { name: 'Me' }));
    await fireEvent.click(tab('Current race'));
    const now = trapLines();
    const section = await showHeatResults();
    const results = rowsOf(
      within(section).getByRole('table', { name: 'Qualifying Heat 1 race 1' })
    );
    expectNoRaw(RAW);
    for (const timer of ['Backup', 'Spare']) expect(document.body).not.toHaveTextContent(timer);
    cleanup();

    await openTimed(flownDay(timedRace('Saved', 'Kmh', { stopped_at: 30 * S })), ACE);
    expect(words(screen.getByRole('region', { name: 'Me' }))).toBe(mine);
    await fireEvent.click(tab('Current race'));
    expect(trapLines()).toEqual(now);
    const again = await showHeatResults();
    expect(rowsOf(within(again).getByRole('table', { name: 'Qualifying Heat 1 race 1' }))).toEqual(
      results
    );
    expect(results[1]).toBe('1st | Ace | 2 | 8.000 | 18.000 | 72.0 km/h | – | 54.0 km/h');
  });
});
