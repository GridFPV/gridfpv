<script lang="ts">
  /**
   * ClockMark — the small warning mark beside a timer whose clock is not known well enough
   * to trust a time measured between two timers (see `clockTroubleIn` in `lib/timing.ts`).
   * The words are the tooltip. Draws nothing when there is nothing to warn about.
   */
  import type { AdapterId, TimerStatus } from '@gridfpv/types';
  import { clockTroubleIn, type TimingParts } from '../lib/timing.js';

  let {
    parts,
    timer,
    status
  }: {
    /** The timing the timer has a part in. */
    parts: TimingParts | undefined;
    timer: AdapterId;
    status: Pick<TimerStatus, 'connected' | 'clock_error_micros'> | undefined;
  } = $props();

  const trouble = $derived(clockTroubleIn(parts, timer, status));
</script>

{#if trouble}
  <span class="mark" role="img" data-testid="clock-warning" aria-label={trouble} title={trouble}
    >⚠</span
  >
{/if}

<style>
  .mark {
    color: var(--gf-warn, var(--gf-text-muted));
    cursor: help;
    line-height: 1;
  }
</style>
