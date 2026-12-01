/**
 * The one place that answers "is this interval a lap?".
 *
 * A seat's `laps` in a race snapshot are every interval between two counted crossings.
 * Most are laps. Three kinds are not, and none of them has a lap time or counts:
 * a marked **restart**, a stretch across a **timer restart**, and a **gap** (the seat was
 * quiet for as long as the format's "new lap after a gap" time, so the next crossing
 * started a lap; docs/primitives.md §5.6).
 */
import type { LapView } from '@gridfpv/types';

/** Whether an interval is a lap that counts. */
export function isLap(lap: Pick<LapView, 'restart' | 'timer_restarted' | 'gap'>): boolean {
  return !lap.restart && !lap.timer_restarted && !lap.gap;
}
