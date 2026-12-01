/** The event's pilot list: who is at the event, and what is saved when it is edited. */
import { describe, expect, it } from 'vitest';
import { eventPilots, savedList } from '../src/lib/eventPilots.js';

const roster = (klass: string, ...pilots: string[]) => ({
  class: klass,
  pilots,
  counted_phases: [],
  phases: [],
  standings: []
});

describe('eventPilots', () => {
  it('is empty with no snapshot, no list and no class', () => {
    expect(eventPilots(undefined)).toEqual([]);
    expect(eventPilots({ rosters: [] })).toEqual([]);
  });

  it('lists the event list in its order, then pilots who are only in a class', () => {
    const view = { pilots: ['cat', 'ace'], rosters: [roster('open', 'bee', 'ace')] };
    expect(eventPilots(view)).toEqual([
      { id: 'cat', classes: [] },
      { id: 'ace', classes: ['open'] },
      { id: 'bee', classes: ['open'] }
    ]);
  });

  it('names every class a pilot is in, and lists the pilot once', () => {
    const view = { rosters: [roster('open', 'bee'), roster('spec', 'bee', 'cat')] };
    expect(eventPilots(view)).toEqual([
      { id: 'bee', classes: ['open', 'spec'] },
      { id: 'cat', classes: ['spec'] }
    ]);
  });
});

describe('savedList', () => {
  const order = ['ace', 'bee', 'cat', 'dan'];

  it('keeps the places already held and puts new pilots on the end, in the order given', () => {
    const view = { pilots: ['dan', 'ace'], rosters: [] };
    expect(savedList(view, new Set(['ace', 'dan', 'cat', 'bee']), order)).toEqual([
      'dan',
      'ace',
      'bee',
      'cat'
    ]);
  });

  it('takes off a pilot who was unticked', () => {
    const view = { pilots: ['dan', 'ace'], rosters: [] };
    expect(savedList(view, new Set(['ace']), order)).toEqual(['ace']);
    expect(savedList(view, new Set(), order)).toEqual([]);
  });

  it('never takes off a pilot a class holds, ticked or not', () => {
    const view = { pilots: ['cat'], rosters: [roster('open', 'bee')] };
    expect(savedList(view, new Set(), order)).toEqual(['bee']);
    expect(savedList(view, new Set(['cat']), order)).toEqual(['cat', 'bee']);
  });

  it('starts a list from nothing', () => {
    expect(savedList(undefined, new Set(['bee', 'ace']), order)).toEqual(['ace', 'bee']);
  });
});
