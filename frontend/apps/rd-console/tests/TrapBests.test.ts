/**
 * TrapBests: the fastest pass through each speed trap of a race, a short line a trap
 * (docs/primitives.md §12.1). Nothing at all when there is no line to show.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/svelte';
import { buildNames } from '../src/lib/names.js';
import { trapBestRows, type TrapBestRow } from '../src/lib/run.js';
import TrapBests from '../src/screens/TrapBests.svelte';
import { heat, race } from './competition.js';
import {
  TIMED_PILOTS,
  TIMED_RAW,
  TIMED_TIMERS,
  ace,
  bee,
  expectNoRaw,
  forVisitor,
  timing,
  visitorTiming,
  words
} from './timingFixtures.js';

afterEach(cleanup);

const list = () => screen.queryByRole('list', { name: 'Fastest through each trap' });

const ROWS: TrapBestRow[] = [
  {
    trap: 0,
    name: 'Straight',
    stretch: 'Start/finish to Far end, 25 m',
    speed: '90.0 km/h',
    who: 'Ace'
  },
  { trap: 2, name: 'Home', stretch: 'Tree to Start/finish, 40 m', speed: '33.6 mph', who: 'Seat 2' }
];

describe('TrapBests', () => {
  it('renders nothing at all with no row', () => {
    const { container } = render(TrapBests, { rows: [] });
    expect(list()).toBeNull();
    expect(container.querySelector('ul, li')).toBeNull();
    expect(words(container)).toBe('');
  });

  it('has a line a row, in the order given: the trap, the speed and who flew it', () => {
    render(TrapBests, { rows: ROWS });
    const lines = within(list()!).getAllByRole('listitem');
    expect(lines.map(words)).toEqual(['Straight 90.0 km/h Ace', 'Home 33.6 mph Seat 2']);
    expect(lines[0].querySelector('.trap')).toHaveTextContent('Straight');
    expect(lines[0].querySelector('.speed')).toHaveTextContent('90.0 km/h');
    expect(lines[0].querySelector('.by')).toHaveTextContent('Ace');
  });

  it('says what each trap measures in the line’s tooltip', () => {
    render(TrapBests, { rows: ROWS });
    expect(
      within(list()!)
        .getAllByRole('listitem')
        .map((line) => line.getAttribute('title'))
    ).toEqual(['Start/finish to Far end, 25 m', 'Tree to Start/finish, 40 m']);
  });

  it('shows a trap’s number nowhere: two traps of one name are still two lines', () => {
    render(TrapBests, {
      rows: [
        { ...ROWS[0], trap: 7 },
        { ...ROWS[0], trap: 8, speed: '80.0 km/h', who: 'Bee' }
      ]
    });
    const lines = within(list()!).getAllByRole('listitem');
    expect(lines.map(words)).toEqual(['Straight 90.0 km/h Ace', 'Straight 80.0 km/h Bee']);
  });

  it('draws a race’s rows by name only, a visitor’s race the same', () => {
    const phases = [heat('quali-x9z1', 'Qualifying Heat 1', ['p-1a', 'p-2b'])];
    const names = buildNames(phases, TIMED_PILOTS, TIMED_TIMERS);
    const full = race('quali-x9z1', 1, 'Saved', { timing: timing(), seats: [ace(), bee()] });
    const visitors = race('quali-x9z1', 1, 'Saved', {
      timing: visitorTiming(),
      seats: [forVisitor(ace()), forVisitor(bee())]
    });
    expect(trapBestRows(visitors, names)).toEqual(trapBestRows(full, names));
    render(TrapBests, { rows: trapBestRows(visitors, names) });
    // Ace's 90.0 km/h was on the lap in the air when the race stopped, so Bee has Straight.
    expect(within(list()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 79.2 km/h Bee',
      'Home 54.0 km/h Ace'
    ]);
    expectNoRaw([...TIMED_RAW, 'quali-x9z1', '#1']);
  });
});
