/**
 * The Event page: the open event's details and the dialog that edits them, what the event
 * holds in a few numbers, the lap rules every race of the event runs under, and the classes
 * with their rosters and standings. Rendered against a stand-in live store.
 */
import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/svelte';
import { fireEvent, waitFor } from '@testing-library/dom';
import type {
  Class,
  Command,
  EventMeta,
  EventView,
  LinkView,
  Pilot,
  PullRequest
} from '@gridfpv/types';
import EventPage from '../src/screens/EventPage.svelte';
import type { LiveSession } from '../src/lib/eventLive.svelte.js';
import { eventView, group, heat, race } from './competition.js';
import { makeTestSession, openLive, type SessionSeams } from './support.js';

const EVENT: EventMeta = {
  id: 'evt-77',
  name: 'Club Night',
  created_at: 0,
  persistent: true,
  date: '2026-11-14',
  location: 'The old gym'
};
const PILOTS: Pilot[] = [
  { id: 'p-1a', callsign: 'Ace', vtx_types: [] },
  { id: 'p-2b', callsign: 'Bee', vtx_types: [] },
  { id: 'p-3c', callsign: 'Cat', vtx_types: [] }
];
const CLASSES: Class[] = [
  { id: 'cls-open', name: 'Open' },
  { id: 'cls-spec', name: 'Spec' },
  { id: 'cls-old', name: 'Old', hidden: true }
];

/** Everyone in the pilot list, for a test where they are all at the event. */
const HERE = PILOTS.map((pilot) => pilot.id);

async function open(
  view: EventView,
  over: Partial<LiveSession> = {},
  seams: SessionSeams = {},
  event: EventMeta = EVENT
) {
  const { session: liveSession, live } = await openLive(view, {
    listPilots: vi.fn(async () => PILOTS),
    listClasses: vi.fn(async () => CLASSES),
    ...over
  });
  const { session } = makeTestSession({ event, ...seams });
  render(EventPage, { session, event, live });
  return { session, liveSession, live };
}

const sent = (session: LiveSession): Command[] =>
  vi.mocked(session.sendCommand).mock.calls.map((call) => call[1]);

/** Every raw handle in these fixtures. None may be on the page. */
function expectNoRawIds() {
  const text = document.body.textContent ?? '';
  for (const raw of ['evt-77', 'finals', 'q-1', '#1', 'bench', 'seat-1', 'p-1a', 'p-2b', 'cls-']) {
    expect(text).not.toContain(raw);
  }
}

describe('EventPage details', () => {
  it('is titled with the event name and shows each detail, with a dash for one not set', async () => {
    await open(eventView());
    expect(screen.getByRole('heading', { level: 1, name: /Club Night/ })).toBeVisible();
    const rows = [...screen.getByLabelText('Event details').children].map((row) =>
      (row.textContent ?? '').replace(/\s+/g, ' ').trim()
    );
    expect(rows).toEqual([
      'Date 2026-11-14',
      'Location The old gym',
      'Organizer —',
      'Description —'
    ]);
    expectNoRawIds();
  });

  it('has a ? beside the title that opens the help for this page', async () => {
    await open(eventView());
    expect(screen.getByRole('link', { name: 'Help for Club Night' })).toHaveAttribute(
      'href',
      '#/help/event'
    );
  });

  it('counts the classes, the pilots in them once each, the heats and the saved races', async () => {
    await open(
      eventView({
        phases: [
          group('quali', 'Qualifying'),
          heat('q-1', 'Qualifying Heat 1', ['p-1a'], { parent: 'quali' }),
          heat('q-2', 'Qualifying Heat 2', ['p-2b'], { parent: 'quali' })
        ],
        races: [race('q-1', 1, 'Saved'), race('q-1', 2, 'Discarded'), race('q-2', 1, 'Running')],
        rosters: [
          {
            class: 'cls-open',
            pilots: ['p-1a', 'p-2b'],
            counted_phases: [],
            phases: [],
            standings: []
          },
          {
            class: 'cls-spec',
            pilots: ['p-2b', 'p-3c'],
            counted_phases: [],
            phases: [],
            standings: []
          }
        ]
      })
    );
    const rows = [...screen.getByLabelText('In this event').children].map((row) =>
      (row.textContent ?? '').replace(/\s+/g, ' ').trim()
    );
    // Bee is in both classes and is counted once. A group is not a heat. Only saved races count.
    expect(rows).toEqual(['Pilots 3', 'Classes 2', 'Heats 2', 'Saved races 1']);
    // The card is the numbers and no more: nothing sends the director off to another page.
    expect(screen.queryByRole('link', { name: 'Phases page' })).toBeNull();
  });

  describe('the pilots at the event', () => {
    const openRoster = {
      class: 'cls-open',
      pilots: ['p-2b'],
      counted_phases: [],
      phases: [],
      standings: []
    };

    /** The open event goes to a club on a server that has one pilot Grid does not. */
    const LINK: LinkView = {
      clubs: [{ id: 'k1', name: '', url: 'https://grid.example.org', trust: 'System' }],
      open: 'friday',
      club: 'k1',
      state: 'Connected',
      events: []
    };
    const fromServer = () => ({
      getServerLinkImpl: vi.fn(async () => LINK),
      getServerPeopleImpl: vi.fn(async () => ({
        members: [],
        pilots: [
          { id: 'p-1a', callsign: 'Ace' },
          { id: 'p-9z', callsign: 'Zed' }
        ]
      })),
      pullFromServerImpl: vi.fn(async (_base: string, request: PullRequest) =>
        request.pilots.map((id): Pilot => ({ id, callsign: 'Zed', vtx_types: [] }))
      )
    });

    it('offers nothing from a server when the event goes to none', async () => {
      await open(eventView());
      await screen.findByRole('button', { name: 'Edit pilots' });
      expect(screen.queryByRole('button', { name: 'From the server' })).toBeNull();
    });

    it('brings pilots in from the server and puts them on the event list, after who is here', async () => {
      const seams = fromServer();
      const { liveSession } = await open(eventView({ pilots: ['p-3c'] }), {}, seams);
      await fireEvent.click(await screen.findByRole('button', { name: 'From the server' }));
      const dialog = await screen.findByTestId('pilots-from-server');
      // Ace is in Grid already, so only Zed is offered.
      expect(within(dialog).queryByLabelText(/Ace/)).toBeNull();
      await fireEvent.click(await within(dialog).findByLabelText(/Zed/));
      await fireEvent.click(screen.getByRole('button', { name: 'Add 1 pilot' }));
      await waitFor(() =>
        expect(sent(liveSession)).toEqual([
          { Record: { EventPilotsSet: { pilots: ['p-3c', 'p-9z'] } } }
        ])
      );
      expect(seams.pullFromServerImpl.mock.calls[0][1]).toEqual({ pilots: ['p-9z'], members: [] });
      await waitFor(() => expect(screen.queryByTestId('pilots-from-server')).toBeNull());
    });

    it('sends nothing to the event when the dialog is closed with nobody picked', async () => {
      const seams = fromServer();
      const { liveSession } = await open(eventView(), {}, seams);
      await fireEvent.click(await screen.findByRole('button', { name: 'From the server' }));
      await screen.findByTestId('pilots-from-server');
      await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('pilots-from-server')).toBeNull());
      expect(seams.pullFromServerImpl).not.toHaveBeenCalled();
      expect(sent(liveSession)).toEqual([]);
    });

    it('says nobody yet for a new event, and lists who is here by callsign', async () => {
      await open(eventView());
      expect(await screen.findByTestId('no-event-pilots')).toHaveTextContent('Nobody yet.');
      cleanup();

      // Cat is on the list. Bee is only in a class, and is at the event all the same.
      await open(eventView({ pilots: ['p-3c'], rosters: [openRoster] }));
      const here = await screen.findByRole('list', { name: 'Pilots at this event' });
      expect(
        within(here)
          .getAllByRole('listitem')
          .map((li) => li.textContent)
      ).toEqual(['Cat', 'Bee']);
      expect(here.textContent).not.toMatch(/p-3c|p-2b/);
      const rows = [...screen.getByLabelText('In this event').children].map((row) =>
        (row.textContent ?? '').replace(/\s+/g, ' ').trim()
      );
      expect(rows[0]).toBe('Pilots 2');
    });

    it('ticks who is here and sends the whole list, with no class in the event', async () => {
      const { liveSession } = await open(eventView());
      await fireEvent.click(screen.getByRole('button', { name: 'Edit pilots' }));
      const form = await screen.findByRole('form', { name: 'Pilots at this event' });
      // Every pilot Grid has is offered, by callsign, none ticked.
      const boxes = within(form).getAllByRole('checkbox');
      expect(boxes).toHaveLength(3);
      expect(boxes.every((box) => !(box as HTMLInputElement).checked)).toBe(true);
      await fireEvent.click(within(form).getByLabelText('Cat'));
      await fireEvent.click(within(form).getByLabelText('Ace'));
      expect(within(form).getByTestId('chosen-count')).toHaveTextContent('2 of 3');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(liveSession.sendCommand).toHaveBeenCalled());
      expect(sent(liveSession)).toEqual([
        { Record: { EventPilotsSet: { pilots: ['p-1a', 'p-3c'] } } }
      ]);
      await waitFor(() =>
        expect(screen.queryByRole('form', { name: 'Pilots at this event' })).toBeNull()
      );
    });

    it('keeps the order of the list, and a pilot in a class cannot be taken off', async () => {
      const { liveSession } = await open(eventView({ pilots: ['p-3c'], rosters: [openRoster] }));
      await fireEvent.click(screen.getByRole('button', { name: 'Edit pilots' }));
      const form = await screen.findByRole('form', { name: 'Pilots at this event' });
      // Bee is in Open: ticked, and not to be unticked here.
      const bee = within(form).getByLabelText('Bee') as HTMLInputElement;
      expect(bee.checked).toBe(true);
      expect(bee.disabled).toBe(true);
      expect(bee.closest('label')).toHaveAttribute('title', expect.stringMatching(/^In Open\./));
      // "None" leaves the pilots a class holds. "All" ticks everyone.
      await fireEvent.click(within(form).getByRole('button', { name: 'None' }));
      expect((within(form).getByLabelText('Cat') as HTMLInputElement).checked).toBe(false);
      expect(bee.checked).toBe(true);
      await fireEvent.click(within(form).getByRole('button', { name: 'All' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(liveSession.sendCommand).toHaveBeenCalled());
      // Cat keeps first place, Bee (from the class) is next, Ace is new and goes on the end.
      expect(sent(liveSession)).toEqual([
        { Record: { EventPilotsSet: { pilots: ['p-3c', 'p-2b', 'p-1a'] } } }
      ]);
    });

    it("shows the Director's words when the list is refused, and stays open", async () => {
      await open(eventView(), {
        sendCommand: vi.fn(async () =>
          Promise.reject(Object.assign(new Error('The event is locked.'), { status: 409 }))
        )
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Edit pilots' }));
      const form = await screen.findByRole('form', { name: 'Pilots at this event' });
      await fireEvent.click(within(form).getByLabelText('Ace'));
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await within(form).findByRole('alert')).toHaveTextContent('The event is locked.');
      expect((within(form).getByLabelText('Ace') as HTMLInputElement).checked).toBe(true);
    });
  });

  it('no longer holds the phases, the run queue or the buttons that add a heat', async () => {
    await open(
      eventView({
        phases: [heat('q-1', 'Qualifying Heat 1', ['p-1a'])],
        queue: ['q-1']
      })
    );
    expect(screen.queryByRole('list', { name: 'Phases' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Up next' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Add heat' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Add bracket' })).toBeNull();
  });

  it('says so when the event cannot be read', async () => {
    await open(eventView(), {
      getEventState: vi.fn(async () => Promise.reject(new Error('The Director is not answering.')))
    });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('The event could not be read.');
    expect(alert).toHaveTextContent('The Director is not answering.');
    // With nothing read there are no lap rules to set and no class to add.
    expect(screen.queryByRole('form', { name: 'Lap rules' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Add class' })).toBeNull();
  });
});

describe('Edit the event', () => {
  it('starts from what the event has and saves the name and details through the session', async () => {
    const updateEvent = vi.fn<NonNullable<SessionSeams['updateEventImpl']>>(
      async (_base, id, request) => ({ ...EVENT, id, ...request })
    );
    const { session } = await open(eventView(), {}, { updateEventImpl: updateEvent });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('form', { name: 'Edit the event' });
    expect(within(form).getByLabelText('Event name')).toHaveValue('Club Night');
    expect(within(form).getByLabelText('Event date')).toHaveValue('2026-11-14');
    expect(within(form).getByLabelText('Event location')).toHaveValue('The old gym');
    expect(within(form).getByLabelText('Event organizer')).toHaveValue('');

    await fireEvent.input(within(form).getByLabelText('Event name'), {
      target: { value: 'Club Night 2' }
    });
    await fireEvent.input(within(form).getByLabelText('Event organizer'), {
      target: { value: 'Ryan' }
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1));
    const [, id, request] = updateEvent.mock.calls[0];
    expect(id).toBe('evt-77');
    expect(request).toEqual({
      name: 'Club Night 2',
      date: '2026-11-14',
      location: 'The old gym',
      organizer: 'Ryan',
      description: ''
    });
    // The open event follows, and the dialog closes.
    await waitFor(() => expect(session.currentEvent?.name).toBe('Club Night 2'));
    await waitFor(() =>
      expect(
        (screen.getByRole('form', { name: 'Edit the event', hidden: true }) as HTMLElement).closest(
          'dialog'
        )
      ).not.toHaveAttribute('open')
    );
  });

  it('does not save an event with no name', async () => {
    const updateEvent = vi.fn<NonNullable<SessionSeams['updateEventImpl']>>();
    await open(eventView(), {}, { updateEventImpl: updateEvent });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('form', { name: 'Edit the event' });
    await fireEvent.input(within(form).getByLabelText('Event name'), { target: { value: '  ' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await fireEvent.submit(form);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it("shows the Director's sentence in the dialog when it says no, and stays open", async () => {
    const SAID = 'Another event is already called Club Night 2.';
    await open(
      eventView(),
      {},
      {
        updateEventImpl: vi.fn(async () =>
          Promise.reject(Object.assign(new Error(SAID), { status: 409, code: 'Refused' }))
        )
      }
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('form', { name: 'Edit the event' });
    await fireEvent.input(within(form).getByLabelText('Event name'), {
      target: { value: 'Club Night 2' }
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await within(form).findByText(SAID)).toBeVisible();
    expect(form.closest('dialog')).toHaveAttribute('open');
    expect(within(form).getByLabelText('Event name')).toHaveValue('Club Night 2');
  });
});

describe('Lap rules', () => {
  const minLap = () => screen.getByLabelText('Minimum lap time, in seconds') as HTMLInputElement;
  const ignore = () =>
    screen.getByLabelText('Ignore crossings before, in seconds') as HTMLInputElement;
  const state = () => screen.getByTestId('lap-rules-state');

  /** A live session whose snapshot follows the lap rules it is sent, as the Director's does. */
  function following(start: EventView['lap_rules']) {
    let view = eventView({ lap_rules: start });
    const sendCommand = vi.fn<LiveSession['sendCommand']>(async (_id, command) => {
      if (typeof command === 'object' && 'Record' in command) {
        const fact = command.Record;
        if (typeof fact === 'object' && 'LapRulesSet' in fact) {
          view = { ...view, cursor: view.cursor + 1, lap_rules: fact.LapRulesSet.rules };
        }
      }
      return { cursor: view.cursor };
    });
    return { first: view, over: { getEventState: vi.fn(async () => view), sendCommand } };
  }

  it('shows the rules the Director has, in seconds, and empty for a rule not set', async () => {
    await open(eventView({ lap_rules: { min_lap_micros: 2_500_000 } }));
    expect(minLap()).toHaveValue(2.5);
    expect(ignore()).toHaveValue(null);
    expect(state()).toHaveTextContent('');
  });

  it('sends both rules when a field is left, and says the Director has them', async () => {
    const { first, over } = following({ min_lap_micros: 2_000_000 });
    const { liveSession } = await open(first, over);
    await fireEvent.input(ignore(), { target: { value: '1.5' } });
    await fireEvent.blur(ignore());
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        {
          Record: {
            LapRulesSet: { rules: { min_lap_micros: 2_000_000, ignore_before_micros: 1_500_000 } }
          }
        }
      ])
    );
    await waitFor(() => expect(state()).toHaveTextContent('Saved. The Director has these rules.'));
    // What is shown afterwards is what the Director has.
    expect(ignore()).toHaveValue(1.5);
    expect(minLap()).toHaveValue(2);
  });

  const passWindow = () => screen.getByLabelText('Pass window, in seconds') as HTMLInputElement;

  it('shows the pass window beside the other two, empty when the event sets none', async () => {
    await open(eventView({ lap_rules: { pass_window_micros: 400_000 } }));
    expect(passWindow()).toHaveValue(0.4);
    expect(minLap()).toHaveValue(null);
    cleanup();
    await open(eventView({ lap_rules: { min_lap_micros: 2_000_000 } }));
    expect(passWindow()).toHaveValue(null);
  });

  it('sends the pass window with the other rules, and leaves them as they were', async () => {
    const { first, over } = following({ min_lap_micros: 2_000_000 });
    const { liveSession } = await open(first, over);
    await fireEvent.input(passWindow(), { target: { value: '0.4' } });
    await fireEvent.blur(passWindow());
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        {
          Record: {
            LapRulesSet: { rules: { min_lap_micros: 2_000_000, pass_window_micros: 400_000 } }
          }
        }
      ])
    );
    await waitFor(() => expect(passWindow()).toHaveValue(0.4));
    await waitFor(() => expect(state()).toHaveTextContent('Saved.'));
    // Changing another rule afterwards keeps the window.
    await fireEvent.input(minLap(), { target: { value: '3' } });
    await fireEvent.blur(minLap());
    await waitFor(() =>
      expect(sent(liveSession)[1]).toEqual({
        Record: {
          LapRulesSet: { rules: { min_lap_micros: 3_000_000, pass_window_micros: 400_000 } }
        }
      })
    );
  });

  it('emptied or set to 0, the pass window is off and is left out of what is sent', async () => {
    for (const typed of ['', '0']) {
      const { first, over } = following({ pass_window_micros: 400_000 });
      const { liveSession } = await open(first, over);
      await fireEvent.input(passWindow(), { target: { value: typed } });
      await fireEvent.blur(passWindow());
      await waitFor(() =>
        expect(sent(liveSession)).toEqual([{ Record: { LapRulesSet: { rules: {} } } }])
      );
      cleanup();
    }
  });

  it('refuses a pass window longer than a timer can be given, before sending anything', async () => {
    const { first, over } = following({});
    const { liveSession } = await open(first, over);
    await fireEvent.input(passWindow(), { target: { value: '10.5' } });
    await fireEvent.blur(passWindow());
    await waitFor(() =>
      expect(state()).toHaveTextContent('The pass window can be 10 seconds at most.')
    );
    expect(sent(liveSession)).toEqual([]);
    // Ten exactly is taken.
    await fireEvent.input(passWindow(), { target: { value: '10' } });
    await fireEvent.blur(passWindow());
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        { Record: { LapRulesSet: { rules: { pass_window_micros: 10_000_000 } } } }
      ])
    );
  });

  it('saves on Enter as it does on leaving the field', async () => {
    const { first, over } = following({});
    const { liveSession } = await open(first, over);
    await fireEvent.input(minLap(), { target: { value: '3' } });
    await fireEvent.submit(screen.getByRole('form', { name: 'Lap rules' }));
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        { Record: { LapRulesSet: { rules: { min_lap_micros: 3_000_000 } } } }
      ])
    );
  });

  it('sends nothing when a field is left as the Director has it', async () => {
    const { liveSession } = await open(eventView({ lap_rules: { min_lap_micros: 2_000_000 } }));
    await fireEvent.blur(minLap());
    await fireEvent.input(minLap(), { target: { value: '2' } });
    await fireEvent.blur(minLap());
    expect(liveSession.sendCommand).not.toHaveBeenCalled();
    expect(state()).toHaveTextContent('');
  });

  it('takes 0 as no rule, and leaves the rule out of what it sends', async () => {
    const { first, over } = following({ min_lap_micros: 2_000_000, ignore_before_micros: 500_000 });
    const { liveSession } = await open(first, over);
    await fireEvent.input(minLap(), { target: { value: '0' } });
    await fireEvent.blur(minLap());
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        { Record: { LapRulesSet: { rules: { ignore_before_micros: 500_000 } } } }
      ])
    );
    await waitFor(() => expect(minLap()).toHaveValue(null));
  });

  it('takes an emptied field as no rule', async () => {
    const { first, over } = following({ min_lap_micros: 2_000_000 });
    const { liveSession } = await open(first, over);
    await fireEvent.input(minLap(), { target: { value: '' } });
    await fireEvent.blur(minLap());
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([{ Record: { LapRulesSet: { rules: {} } } }])
    );
  });

  it('refuses a time below 0 with a sentence and sends nothing', async () => {
    const { liveSession } = await open(eventView());
    await fireEvent.input(minLap(), { target: { value: '-1' } });
    await fireEvent.blur(minLap());
    expect(state()).toHaveTextContent('A lap rule is a number of seconds, 0 or more.');
    expect(liveSession.sendCommand).not.toHaveBeenCalled();
  });

  it("shows the Director's sentence when it refuses, and keeps what was typed", async () => {
    const SAID = 'The event is locked.';
    await open(
      eventView(),
      {
        sendCommand: vi.fn(async () =>
          Promise.reject(Object.assign(new Error(SAID), { status: 409, code: 'Refused' }))
        )
      },
      {}
    );
    await fireEvent.input(minLap(), { target: { value: '4' } });
    await fireEvent.blur(minLap());
    await waitFor(() => expect(state()).toHaveTextContent(SAID));
    expect(minLap()).toHaveValue(4);
  });

  it('says each lap rule in one short line, and nothing about the timer or other pages', async () => {
    await open(eventView());
    const rules = screen.getByRole('form', { name: 'Lap rules' });
    expect(rules).toHaveTextContent('A crossing sooner than this is not counted as a lap.');
    expect(rules).toHaveTextContent('Crossings this soon after the start are not counted.');
    expect(screen.queryByRole('link', { name: 'Seats page' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/lap cooldown/i);
  });

  it('has no pilot sign-in: the codes are on their own page', async () => {
    await open(eventView());
    expect(screen.queryByRole('button', { name: 'Show codes' })).toBeNull();
    expect(screen.queryByText('Pilot sign-in')).toBeNull();
    expect(screen.queryByText('Sign-in codes')).toBeNull();
  });
});

describe('classes at the event', () => {
  const roster = (over = {}) => ({
    class: 'cls-open',
    pilots: ['p-1a', 'p-2b'],
    counted_phases: ['finals'],
    phases: [
      { phase: 'finals', counts: true },
      { phase: 'quali', counts: false }
    ],
    standings: [
      { pilot: 'p-2b', position: 1, placed_by: 'finals' },
      { pilot: 'p-1a', position: 2 }
    ],
    ...over
  });
  const phases = [
    group('finals', 'Finals'),
    group('quali', 'Qualifying'),
    heat('q-1', 'Qualifying Heat 1', ['p-1a'], { parent: 'quali' })
  ];

  it('says so when no class is in the event', async () => {
    await open(eventView());
    expect(screen.getByText(/No class is in this event yet\./)).toBeVisible();
  });

  /** Open a class's block. Every class starts shut. */
  const openClass = async (name: string) => {
    const item = screen.getByRole('listitem', { name });
    await fireEvent.click(within(item).getByRole('button', { name: new RegExp(`^${name}`) }));
    return item;
  };

  it('each class starts shut: its name, how many pilots, and nothing of who they are', async () => {
    await open(
      eventView({
        phases,
        rosters: [roster({ counted_phases: [], phases: [], standings: [] })]
      })
    );
    const open_ = screen.getByRole('listitem', { name: 'Open' });
    const toggle = within(open_).getByRole('button', { name: /^Open/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('2 pilots');
    // Nothing counts yet, so nothing is said of standings, and there are no chips of pilots.
    expect(within(open_).getByTestId('counted')).toHaveTextContent('');
    expect(within(open_).queryByRole('list')).toBeNull();
    expect(within(open_).queryByRole('form')).toBeNull();
    expect(within(open_).queryByRole('table')).toBeNull();
    expect(document.body.textContent).not.toContain('Not placed yet');
    expect(document.body.textContent).not.toContain('p-1a');
  });

  it('opened, a class is its roster to change in place, in roster order by callsign', async () => {
    await open(
      eventView({
        pilots: HERE,
        phases,
        rosters: [roster({ counted_phases: [], phases: [], standings: [] })]
      })
    );
    const open_ = await openClass('Open');
    expect(within(open_).getByRole('button', { name: /^Open/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    const form = within(open_).getByRole('form', { name: 'Roster of Open' });
    // The pilots in it can be taken out, and the one who is not can be put in.
    expect(within(form).getByRole('button', { name: 'Remove Ace' })).toBeVisible();
    expect(within(form).getByRole('button', { name: 'Remove Bee' })).toBeVisible();
    expect(within(form).getByRole('button', { name: 'Cat' })).toBeVisible();
    // Nothing to save until something is changed.
    expect(within(form).queryByRole('button', { name: 'Save roster' })).toBeNull();
    expect(within(open_).queryByRole('table')).toBeNull();
    expect(document.body.textContent).not.toContain('p-1a');
  });

  it('a roster is filled from the pilots at the event, not from every pilot Grid has', async () => {
    // Ace and Bee are in the class, so they are at the event. Cat is not at it.
    await open(
      eventView({ phases, rosters: [roster({ counted_phases: [], phases: [], standings: [] })] })
    );
    const form = within(await openClass('Open')).getByRole('form', { name: 'Roster of Open' });
    expect(within(form).getByRole('button', { name: 'Remove Ace' })).toBeVisible();
    expect(within(form).queryByRole('button', { name: 'Cat' })).toBeNull();
    // Taken out of the class, a pilot is still offered until the roster is saved.
    await fireEvent.click(within(form).getByRole('button', { name: 'Remove Ace' }));
    expect(within(form).getByRole('button', { name: 'Ace' })).toBeVisible();
  });

  it('a new class offers only the pilots on the event list', async () => {
    await open(eventView({ pilots: ['p-3c'], phases, rosters: [] }));
    await fireEvent.click(screen.getByRole('button', { name: '+ Add class' }));
    const form = await screen.findByRole('form', { name: 'Add a class' });
    expect(within(form).getByRole('button', { name: 'Cat' })).toBeVisible();
    expect(within(form).queryByRole('button', { name: 'Ace' })).toBeNull();
    expect(within(form).queryByRole('button', { name: 'Bee' })).toBeNull();
  });

  it('with nobody at the event, a new class says where to tick them', async () => {
    await open(eventView({ phases, rosters: [] }));
    await fireEvent.click(screen.getByRole('button', { name: '+ Add class' }));
    const form = await screen.findByRole('form', { name: 'Add a class' });
    expect(within(form).getByTestId('nobody-here')).toHaveTextContent(
      'Nobody is at this event yet. Tick who is here on the Details page.'
    );
    expect(within(form).queryByRole('group', { name: 'Pilots to choose from' })).toBeNull();
  });

  it('a class with nobody in it says so in its line, and opens to an empty roster', async () => {
    await open(
      eventView({
        phases,
        rosters: [roster({ pilots: [], counted_phases: [], phases: [], standings: [] })]
      })
    );
    const open_ = await openClass('Open');
    expect(open_).toHaveTextContent('0 pilots');
    expect(within(open_).queryByRole('table')).toBeNull();
    expect(within(open_).queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('shows each class by name with its standings and what placed each pilot', async () => {
    await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    // Shut, the line already says where the standings come from.
    expect(
      within(screen.getByRole('listitem', { name: 'Open' })).getByTestId('counted')
    ).toHaveTextContent('Standings from Finals');
    const open_ = await openClass('Open');
    expect(open_).toHaveTextContent('2 pilots');
    const rows = within(within(open_).getByRole('table', { name: 'Standings of Open' }))
      .getAllByRole('row')
      .map((row) =>
        [...row.querySelectorAll('th, td')].map((cell) => cell.textContent?.trim()).join(' | ')
      );
    expect(rows).toEqual([
      'Position | Pilot | Placed by',
      '1 | Bee | Finals',
      '2 | Ace | Not placed yet'
    ]);
    expectNoRawIds();
  });

  it('adds a class from the directory with a roster from the pilot directory', async () => {
    const { liveSession } = await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    await fireEvent.click(screen.getByRole('button', { name: '+ Add class' }));
    const form = await screen.findByRole('form', { name: 'Add a class' });
    // Open is already in the event and Old is hidden, so only Spec is offered.
    const options = within(within(form).getByLabelText('Class')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Spec']);
    await fireEvent.click(within(form).getByRole('button', { name: 'Cat' }));
    await fireEvent.click(within(form).getByRole('button', { name: 'Ace' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Add class' }));
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        { Record: { RosterSet: { class: 'cls-spec', pilots: ['p-3c', 'p-1a'] } } }
      ])
    );
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Add a class' })).toBeNull());
  });

  it('edits a roster, starting from the pilots in it', async () => {
    const { liveSession } = await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    const open_ = await openClass('Open');
    const form = within(open_).getByRole('form', { name: 'Roster of Open' });
    await fireEvent.click(within(form).getByRole('button', { name: 'Remove Ace' }));
    // Nothing is sent as the roster is changed: only Save sends it, all at once.
    expect(sent(liveSession)).toEqual([]);
    await fireEvent.click(within(form).getByRole('button', { name: 'Cat' }));
    await fireEvent.click(within(form).getByRole('button', { name: 'Save roster' }));
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        { Record: { RosterSet: { class: 'cls-open', pilots: ['p-2b', 'p-3c'] } } }
      ])
    );
    // Sent, there is nothing left to save.
    await waitFor(() =>
      expect(within(form).queryByRole('button', { name: 'Save roster' })).toBeNull()
    );
  });

  it('Discard puts a changed roster back, and a roster changed back by hand has nothing to save', async () => {
    const { liveSession } = await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    const open_ = await openClass('Open');
    const form = within(open_).getByRole('form', { name: 'Roster of Open' });
    await fireEvent.click(within(form).getByRole('button', { name: 'Remove Ace' }));
    await fireEvent.click(within(form).getByRole('button', { name: 'Discard' }));
    expect(within(form).getByRole('button', { name: 'Remove Ace' })).toBeVisible();
    expect(within(form).queryByRole('button', { name: 'Save roster' })).toBeNull();
    // Added and taken out again: the same roster as the Director has.
    await fireEvent.click(within(form).getByRole('button', { name: 'Cat' }));
    expect(within(form).getByRole('button', { name: 'Save roster' })).toBeVisible();
    await fireEvent.click(within(form).getByRole('button', { name: 'Remove Cat' }));
    expect(within(form).queryByRole('button', { name: 'Save roster' })).toBeNull();
    expect(sent(liveSession)).toEqual([]);
  });

  it("shows the Director's words when a roster is refused, and keeps what was picked", async () => {
    const { liveSession } = await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    vi.mocked(liveSession.sendCommand).mockRejectedValueOnce(
      new Error('Ace is in a heat that has been raced.')
    );
    const open_ = await openClass('Open');
    const form = within(open_).getByRole('form', { name: 'Roster of Open' });
    await fireEvent.click(within(form).getByRole('button', { name: 'Remove Ace' }));
    await fireEvent.click(within(form).getByRole('button', { name: 'Save roster' }));
    expect(await within(form).findByText('Ace is in a heat that has been raced.')).toBeVisible();
    expect(within(form).queryByRole('button', { name: 'Remove Ace' })).toBeNull();
    expect(within(form).getByRole('button', { name: 'Save roster' })).toBeEnabled();
  });

  it('lists the phases the standings come from, worked out by Grid, with no dialog to pick them', async () => {
    await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    expect(screen.queryByRole('button', { name: 'Choose what counts for Open' })).toBeNull();
    const open_ = await openClass('Open');
    const from = within(open_).getByRole('region', {
      name: 'What the standings of Open come from'
    });
    const rows = within(within(from).getByRole('list', { name: 'Phases of Open' })).getAllByRole(
      'listitem'
    );
    // The one that counts, numbered; then the one that does not, struck through and unnumbered.
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['Finals', 'Qualifying']);
    expect(rows[0]).toHaveTextContent(/^1\s*Finals/);
    expect(within(rows[0]).getByRole('checkbox', { name: 'Finals counts' })).toBeChecked();
    expect(rows[1]).toHaveClass('off');
    expect(within(rows[1]).getByRole('checkbox', { name: 'Qualifying counts' })).not.toBeChecked();
    // With one phase counting there is nothing to put in order.
    expect(within(from).queryByRole('button', { name: /^Move / })).toBeNull();
    expectNoRawIds();
  });

  it('says a phase does not count, or counts again, with one tick', async () => {
    const { liveSession } = await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    const open_ = await openClass('Open');
    await fireEvent.click(within(open_).getByRole('checkbox', { name: 'Finals counts' }));
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        { Record: { PhaseCounts: { phase: 'finals', counts: false } } }
      ])
    );
    // The boxes are held while the first change is on its way.
    const quali = within(open_).getByRole('checkbox', { name: 'Qualifying counts' });
    await waitFor(() => expect(quali).toBeEnabled());
    await fireEvent.click(quali);
    await waitFor(() =>
      expect(sent(liveSession)[1]).toEqual({
        Record: { PhaseCounts: { phase: 'quali', counts: true } }
      })
    );
  });

  it('moves a phase up or down in the order the standings are read', async () => {
    const two = roster({
      counted_phases: ['finals', 'quali'],
      phases: [
        { phase: 'finals', counts: true },
        { phase: 'quali', counts: true }
      ]
    });
    const { liveSession } = await open(eventView({ pilots: HERE, phases, rosters: [two] }));
    const open_ = await openClass('Open');
    // The first one decides, and says so. It cannot go up; the last cannot go down.
    const rows = within(within(open_).getByRole('list', { name: 'Phases of Open' })).getAllByRole(
      'listitem'
    );
    expect(rows[0]).toHaveTextContent('decides');
    expect(rows[1]).not.toHaveTextContent('decides');
    expect(within(open_).getByRole('button', { name: 'Move Finals up' })).toBeDisabled();
    expect(within(open_).getByRole('button', { name: 'Move Qualifying down' })).toBeDisabled();
    await fireEvent.click(within(open_).getByRole('button', { name: 'Move Qualifying up' }));
    await waitFor(() =>
      expect(sent(liveSession)).toEqual([
        { Record: { StandingsSet: { class: 'cls-open', phases: ['quali', 'finals'] } } }
      ])
    );
  });

  it('says where to make one when no ranked phase is for the class', async () => {
    await open(
      eventView({
        phases,
        rosters: [roster({ counted_phases: [], phases: [], standings: [] })]
      })
    );
    const open_ = await openClass('Open');
    expect(within(open_).getByTestId('no-class-phases')).toHaveTextContent(
      'No ranked phase is for this class yet.'
    );
    expect(within(open_).queryByRole('list', { name: 'Phases of Open' })).toBeNull();
  });

  it("shows the Director's words when a change to the phases is refused", async () => {
    const { liveSession } = await open(eventView({ pilots: HERE, phases, rosters: [roster()] }));
    vi.mocked(liveSession.sendCommand).mockRejectedValueOnce(new Error('Finals is locked.'));
    const open_ = await openClass('Open');
    await fireEvent.click(within(open_).getByRole('checkbox', { name: 'Finals counts' }));
    expect(await within(open_).findByText('Finals is locked.')).toBeVisible();
    // The box goes back to what the Director has: it still counts.
    await waitFor(() =>
      expect(within(open_).getByRole('checkbox', { name: 'Finals counts' })).toBeChecked()
    );
  });
});
