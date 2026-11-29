/**
 * RaceLaps: the "Lap times" box of the pilot and spectator page. In a race with split gates
 * or speed traps (docs/primitives.md §12.1) each lap has its splits and speeds under it,
 * each pilot has their top speeds, and the top of the box names the fastest through each
 * trap. A race on one timer looks as it always did.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import type { RaceView, SpeedUnit } from '@gridfpv/types';
import { buildNames } from '../src/lib/names.js';
import RaceLaps from '../src/screens/RaceLaps.svelte';
import { heat, race } from './competition.js';
import {
  TIMED_PILOTS,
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

afterEach(cleanup);

const HEAT = 'quali-x9z1';
const PHASES = [heat(HEAT, 'Qualifying Heat 1', ['p-1a', 'p-2b'])];
const names = buildNames(PHASES, TIMED_PILOTS, TIMED_TIMERS);
const RAW = [...TIMED_RAW, HEAT, '#1'];

const timedRace = (unit: SpeedUnit = 'Kmh', over: Partial<RaceView> = {}): RaceView =>
  race(HEAT, 1, 'Saved', { timing: timing(unit), seats: [ace(), bee()], ...over });
/** The same seats and laps on one timer. */
const plainRace = (): RaceView =>
  race(HEAT, 1, 'Saved', { seats: [onOneTimer(ace()), onOneTimer(bee())] });

function open(shown: RaceView, over: { runLength?: number; pilot?: string } = {}) {
  const onclose = vi.fn();
  render(RaceLaps, { name: 'Qualifying Heat 1 race 1', race: shown, names, onclose, ...over });
  return { dialog: screen.getByRole('dialog'), onclose };
}
const column = (callsign: string) => screen.getByRole('region', { name: `Laps of ${callsign}` });
/**
 * A pilot's laps as words, a string a lap: its number and time, then each split and each
 * speed under it, in the order they are drawn.
 */
const lapsOf = (callsign: string) =>
  [...column(callsign).querySelectorAll('ol > li')].map((item) =>
    [
      `${words(item.querySelector(':scope > .label'))} ${words(item.querySelector(':scope > .num'))}`,
      ...[...item.querySelectorAll('[data-lap-timing] > [data-timing]')].map((part) => words(part))
    ].join(' ')
  );
/** A pilot's totals: each name and its number. */
const totalsOf = (callsign: string) => {
  const list = column(callsign).querySelector('dl')!;
  const terms = [...list.querySelectorAll('dt')];
  return terms.map((term) => [words(term), words(term.nextElementSibling)]);
};
const traps = () => screen.queryByRole('list', { name: 'Fastest through each trap' });

describe('RaceLaps in a race on one timer', () => {
  it('has each pilot’s laps and totals, and nothing of splits or speeds', () => {
    const { dialog } = open(plainRace());
    expect(within(dialog).getByRole('heading')).toHaveTextContent(
      'Lap times: Qualifying Heat 1 race 1'
    );
    expect(lapsOf('Ace')).toEqual(['Start 1.000', '1 10.000', '2 8.000']);
    expect(lapsOf('Bee')).toEqual(['Start 2.000', '1 9.000']);
    expect(totalsOf('Ace')).toEqual([
      ['Best lap', '8.000'],
      ['Total', '18.000']
    ]);
    expect(dialog.querySelector('[data-lap-timing]')).toBeNull();
    expect(dialog.querySelector('[data-timing]')).toBeNull();
    expect(dialog.querySelector('[data-top-speed]')).toBeNull();
    expect(traps()).toBeNull();
    expect(dialog.querySelector('.fastest')).toBeNull();
    expect(dialog).not.toHaveTextContent('km/h');
    expect(dialog).not.toHaveTextContent('mph');
    expectNoRaw(RAW);
  });

  it('shows none even when the seats carry splits, for a race that names no timing', () => {
    const { dialog } = open(race(HEAT, 1, 'Saved', { seats: [ace(), bee()] }));
    expect(lapsOf('Ace')).toEqual(['Start 1.000', '1 10.000', '2 8.000']);
    expect(dialog.querySelector('[data-lap-timing]')).toBeNull();
    expect(dialog.querySelector('[data-top-speed]')).toBeNull();
  });

  it('a race with only alternate timers shows none either', () => {
    const alternatesOnly = timedRace('Kmh', {
      timing: timing('Kmh', { splits: [], traps: [] }),
      seats: [ace({ splits: [] }), bee({ splits: [] })]
    });
    const { dialog } = open(alternatesOnly);
    expect(lapsOf('Ace')).toEqual(['Start 1.000', '1 10.000', '2 8.000']);
    expect(dialog.querySelector('[data-lap-timing]')).toBeNull();
    expect(dialog.querySelector('[data-top-speed]')).toBeNull();
    expect(traps()).toBeNull();
    // Which timer heard a pass is the marshal's business, not this box's.
    expect(dialog).not.toHaveTextContent('Backup');
    expectNoRaw(RAW);
  });
});

describe('RaceLaps in a race with split gates and speed traps', () => {
  it('puts each lap’s splits, then its speeds, under that lap', () => {
    open(timedRace());
    expect(lapsOf('Ace')).toEqual([
      'Start 1.000',
      '1 10.000 Far end 3.000 Tree 7.000 Straight 72.0 km/h Home 36.0 km/h',
      // The Far end gate missed the pilot on lap 2: no Far end split, no Straight speed.
      '2 8.000 Tree 6.500 Home 54.0 km/h'
    ]);
    expect(lapsOf('Bee')).toEqual(['Start 2.000', '1 9.000 Straight 79.2 km/h']);
    const laps = [...column('Ace').querySelectorAll('ol > li')];
    // The hole shot has no block. Each lap has one, holding only its own.
    expect(laps.map((lap) => lap.querySelectorAll('[data-lap-timing]').length)).toEqual([0, 1, 1]);
    expect(
      laps.map((lap) => [
        lap.querySelectorAll('[data-timing="split"]').length,
        lap.querySelectorAll('[data-timing="speed"]').length
      ])
    ).toEqual([
      [0, 0],
      [2, 2],
      [1, 1]
    ]);
    expectNoRaw(RAW);
  });

  it('shows a split as the gate’s name and the time from the lap’s start, with the sector in its tooltip', () => {
    open(timedRace());
    const splits = [...column('Ace').querySelectorAll('[data-timing="split"]')];
    expect(splits.map((split) => [words(split), split.getAttribute('title')])).toEqual([
      ['Far end 3.000', 'Sector 3.000'],
      ['Tree 7.000', 'Sector 4.000'],
      // The gate before it missed the pilot: the sector is from the start of the lap.
      ['Tree 6.500', 'Sector 6.500']
    ]);
    // A speed has no sector to tell.
    for (const speed of column('Ace').querySelectorAll('[data-timing="speed"]')) {
      expect(speed).not.toHaveAttribute('title');
    }
  });

  it('never lists the lap in the air: its split and speed are under no lap', () => {
    open(timedRace());
    expect(column('Ace').querySelector('ol')).not.toHaveTextContent('2.500');
    expect(column('Ace').querySelector('ol')).not.toHaveTextContent('90.0');
  });

  it('shows nothing of the lap in the air for a race that is over: no top speed, no fastest', () => {
    for (const state of ['Stopped', 'Saved', 'Discarded'] as const) {
      const { dialog } = open(timedRace('Kmh', { state }));
      expect(dialog).not.toHaveTextContent('90.0');
      expect(dialog).not.toHaveTextContent('2.500');
      expect(totalsOf('Ace').slice(2)).toEqual([
        ['Straight', '72.0 km/h'],
        ['Home', '54.0 km/h']
      ]);
      cleanup();
    }
  });

  it('counts the lap in the air toward a top speed and the fastest while the race is on', () => {
    open(timedRace('Kmh', { state: 'Running' }));
    expect(totalsOf('Ace').slice(2)).toEqual([
      ['Straight', '90.0 km/h'],
      ['Home', '54.0 km/h']
    ]);
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 90.0 km/h Ace',
      'Home 54.0 km/h Ace'
    ]);
    // Still no lap of the list holds it.
    expect(column('Ace').querySelector('ol')).not.toHaveTextContent('90.0');
  });

  it('gives a split heard before the gate before it no sector tooltip', () => {
    // Lap 1: Tree heard at 2 s, then Far end at 3 s. Out of course order.
    const stray = ace({
      splits: [
        lapSplits(11, 1, [
          [1, 3],
          [2, 2]
        ])
      ]
    });
    open(timedRace('Kmh', { seats: [stray, bee()] }));
    const splits = [...column('Ace').querySelectorAll('[data-timing="split"]')];
    expect(splits.map((split) => [words(split), split.getAttribute('title')])).toEqual([
      ['Far end 3.000', 'Sector 3.000'],
      ['Tree 2.000', null]
    ]);
    expect(splits[1]).not.toHaveAttribute('title');
    expect(column('Ace')).not.toHaveTextContent('-');
  });

  it('gives each pilot a row for their top speed through each trap they flew', () => {
    open(timedRace());
    expect(totalsOf('Ace')).toEqual([
      ['Best lap', '8.000'],
      ['Total', '18.000'],
      // The 90.0 km/h of the lap left in the air does not count: the race is over.
      ['Straight', '72.0 km/h'],
      ['Home', '54.0 km/h']
    ]);
    // Bee never flew through Home, and nobody flew through Back.
    expect(totalsOf('Bee')).toEqual([
      ['Best lap', '9.000'],
      ['Total', '9.000'],
      ['Straight', '79.2 km/h']
    ]);
    expect(
      [...column('Ace').querySelectorAll('[data-top-speed]')].map((cell) => words(cell))
    ).toEqual(['72.0 km/h', '54.0 km/h']);
    expect(column('Bee').querySelectorAll('[data-top-speed]')).toHaveLength(1);
    expect(
      [...column('Ace').querySelectorAll('dt[title]')].map((term) => term.getAttribute('title'))
    ).toEqual(['Top speed through Straight', 'Top speed through Home']);
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Back');
  });

  it('keeps the best N in a row between the best lap and the total', () => {
    open(timedRace(), { runLength: 2 });
    expect(totalsOf('Ace')).toEqual([
      ['Best lap', '8.000'],
      ['Best 2 in a row', '18.000'],
      ['Total', '18.000'],
      ['Straight', '72.0 km/h'],
      ['Home', '54.0 km/h']
    ]);
    const laps = [...column('Ace').querySelectorAll('ol > li')];
    expect(laps.map((lap) => lap.classList.contains('run'))).toEqual([false, true, true]);
    expect(laps.map((lap) => lap.classList.contains('best'))).toEqual([false, false, true]);
  });

  it('names the fastest through each trap at the top of the box, above the pilots', () => {
    const { dialog } = open(timedRace());
    const lines = within(traps()!).getAllByRole('listitem');
    expect(lines.map(words)).toEqual(['Straight 79.2 km/h Bee', 'Home 54.0 km/h Ace']);
    expect(lines.map((line) => line.getAttribute('title'))).toEqual([
      'Start/finish to Far end, 25 m',
      'Tree to Start/finish, 40 m'
    ]);
    expect(dialog).toContainElement(traps());
    expect(
      traps()!.compareDocumentPosition(column('Ace')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('has no line at the top with traps nobody has been through, and still shows the splits', () => {
    const noSpeeds = timedRace('Kmh', {
      seats: [ace({ splits: [lapSplits(11, 1, [[1, 3]])] }), bee({ splits: [] })]
    });
    const { dialog } = open(noSpeeds);
    expect(traps()).toBeNull();
    expect(dialog.querySelector('.fastest')).toBeNull();
    expect(dialog.querySelector('[data-top-speed]')).toBeNull();
    expect(lapsOf('Ace')).toEqual(['Start 1.000', '1 10.000 Far end 3.000', '2 8.000']);
    expect(lapsOf('Bee')).toEqual(['Start 2.000', '1 9.000']);
  });

  it('with split gates and no trap, shows splits and no speed anywhere', () => {
    // With no trap there is no speed to carry: the seats have their splits only.
    const splitsOnly = (seat: ReturnType<typeof ace>) => ({
      ...seat,
      splits: seat.splits.map((lap) => ({ ...lap, speeds: [] }))
    });
    const { dialog } = open(
      timedRace('Kmh', {
        timing: timing('Kmh', { traps: [] }),
        seats: [splitsOnly(ace()), splitsOnly(bee())]
      })
    );
    expect(lapsOf('Ace')).toEqual([
      'Start 1.000',
      '1 10.000 Far end 3.000 Tree 7.000',
      '2 8.000 Tree 6.500'
    ]);
    expect(traps()).toBeNull();
    expect(dialog.querySelector('[data-top-speed]')).toBeNull();
    expect(dialog.querySelector('[data-timing="speed"]')).toBeNull();
    expect(dialog).not.toHaveTextContent('km/h');
  });

  it('shows miles an hour everywhere when the race asks for them', () => {
    const { dialog } = open(timedRace('Mph'));
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 49.2 mph Bee',
      'Home 33.6 mph Ace'
    ]);
    expect(lapsOf('Ace')).toEqual([
      'Start 1.000',
      '1 10.000 Far end 3.000 Tree 7.000 Straight 44.7 mph Home 22.4 mph',
      '2 8.000 Tree 6.500 Home 33.6 mph'
    ]);
    expect(totalsOf('Ace').slice(2)).toEqual([
      ['Straight', '44.7 mph'],
      ['Home', '33.6 mph']
    ]);
    expect(totalsOf('Bee').slice(2)).toEqual([['Straight', '49.2 mph']]);
    expect(dialog).not.toHaveTextContent('km/h');
  });

  it('leaves a restart out, the laps after it keeping their own splits', () => {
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
    open(timedRace('Kmh', { seats: [restarted, bee()] }));
    expect(lapsOf('Ace')).toEqual([
      'Start 1.000',
      '1 10.000 Far end 3.000 Tree 7.000 Straight 72.0 km/h Home 36.0 km/h',
      '2 8.000 Tree 6.500 Home 54.0 km/h'
    ]);
  });

  it('keeps the columns in finishing order, each pilot’s splits and speeds with them', () => {
    open(timedRace('Kmh', { seats: [ace({ finish: 2 }), bee({ finish: 1 })] }));
    expect(
      screen
        .getAllByRole('region')
        .map((section) => section.getAttribute('aria-label'))
        .filter((label) => label?.startsWith('Laps of'))
    ).toEqual(['Laps of Bee', 'Laps of Ace']);
    expect(column('Bee')).toHaveTextContent('1st');
    expect(lapsOf('Bee')).toEqual(['Start 2.000', '1 9.000 Straight 79.2 km/h']);
    expect(totalsOf('Ace').slice(2)).toEqual([
      ['Straight', '72.0 km/h'],
      ['Home', '54.0 km/h']
    ]);
  });

  it('still marks the looking pilot’s column, and only theirs', () => {
    open(timedRace(), { pilot: 'p-2b' });
    expect(column('Bee')).toHaveClass('me');
    expect(column('Ace')).not.toHaveClass('me');
    cleanup();
    open(timedRace());
    expect(column('Bee')).not.toHaveClass('me');
    expect(column('Ace')).not.toHaveClass('me');
  });

  it('still marks only the best lap’s own time, and still says Out and False start', () => {
    open(timedRace('Kmh', { seats: [ace(), bee({ out: true, false_start: true })] }));
    const best = column('Ace').querySelectorAll('ol > li.best');
    expect(best).toHaveLength(1);
    expect(words(best[0])).toMatch(/^2 8\.000/);
    expect(column('Bee')).toHaveTextContent('Out');
    expect(column('Bee')).toHaveTextContent('False start');
  });

  it('names an open seat by its seat, in its column and at the top', () => {
    const openSeat = bee({ pilot: undefined, splits: [lapSplits(21, 2, [], [[0, 30_000]])] });
    open(timedRace('Kmh', { seats: [ace(), openSeat] }));
    expect(within(traps()!).getAllByRole('listitem').map(words)).toEqual([
      'Straight 108 km/h Seat 2',
      'Home 54.0 km/h Ace'
    ]);
    expectNoRaw(RAW);
  });

  it('shows a visitor’s race, which names no alternate timer, exactly the same', () => {
    const { dialog } = open(timedRace());
    const full = words(dialog);
    cleanup();
    const visitors = timedRace('Kmh', {
      timing: visitorTiming(),
      seats: [forVisitor(ace()), forVisitor(bee())]
    });
    const again = open(visitors, { pilot: 'p-1a' });
    expect(words(again.dialog)).toBe(full);
    expect(again.dialog.querySelectorAll('[data-lap-timing]')).toHaveLength(3);
    expect(again.dialog.querySelectorAll('[data-top-speed]')).toHaveLength(3);
    expect(column('Ace')).toHaveClass('me');
  });

  it('shows names only: no timer id, gate number or handle, in words or tooltips', () => {
    const { dialog } = open(timedRace(), { pilot: 'p-1a' });
    expectNoRaw(RAW);
    // No alternate timer is named: who heard a pass is not this box's to say.
    for (const timer of ['Main', 'Backup', 'Spare']) expect(dialog).not.toHaveTextContent(timer);
    // A gate or a trap is never "Split 1" or "Speed 1" when the race names it.
    expect(dialog).not.toHaveTextContent(/Split \d|Speed \d/);
  });

  it('only shows: the one button closes it', async () => {
    const { dialog, onclose } = open(timedRace());
    expect(within(dialog).getAllByRole('button')).toHaveLength(1);
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(onclose).toHaveBeenCalled();
  });
});
