/**
 * The event's pilot list (docs/primitives.md §4.1): who is at the event.
 *
 * Grid has one pilot list for everything. An event's list is the part of it that is at
 * this event. A pilot is at the event when the director put them on the list, and also
 * when they are in one of its classes: a class is filled from the pilots who are there.
 * So a day of open practice, with no class at all, still has pilots, and they get sign-in
 * codes.
 */
import type { EventView, PilotId } from '@gridfpv/types';

/** A pilot at the event, and the classes that hold them there. */
export interface EventPilot {
  id: PilotId;
  /** The classes the pilot is in at this event, by id. Empty: only on the list. */
  classes: string[];
}

/**
 * Everyone at the event: the list in the director's order, then pilots who are only in a
 * class, in roster order.
 */
export function eventPilots(view: Pick<EventView, 'pilots' | 'rosters'> | undefined): EventPilot[] {
  if (!view) return [];
  const classesOf = new Map<PilotId, string[]>();
  for (const roster of view.rosters) {
    for (const pilot of roster.pilots) {
      classesOf.set(pilot, [...(classesOf.get(pilot) ?? []), roster.class]);
    }
  }
  const seen = new Set<PilotId>();
  const all: EventPilot[] = [];
  for (const id of [...(view.pilots ?? []), ...classesOf.keys()]) {
    if (seen.has(id)) continue;
    seen.add(id);
    all.push({ id, classes: classesOf.get(id) ?? [] });
  }
  return all;
}

/**
 * The list to save after the director ticked `chosen`: the pilots already on it keep
 * their place, and new ones go on the end in the order given. A pilot in a class stays
 * on, ticked or not: they are at the event for as long as they are in the class.
 */
export function savedList(
  view: Pick<EventView, 'pilots' | 'rosters'> | undefined,
  chosen: ReadonlySet<PilotId>,
  order: readonly PilotId[]
): PilotId[] {
  const now = eventPilots(view);
  const kept = now.filter((pilot) => chosen.has(pilot.id) || pilot.classes.length > 0);
  const have = new Set(kept.map((pilot) => pilot.id));
  return [
    ...kept.map((pilot) => pilot.id),
    ...order.filter((id) => chosen.has(id) && !have.has(id))
  ];
}
