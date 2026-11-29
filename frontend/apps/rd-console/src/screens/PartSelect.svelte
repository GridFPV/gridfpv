<script lang="ts">
  /**
   * PartSelect — the part one timer plays in a timing (docs/primitives.md §12.1): none,
   * the primary, an alternate, or a split gate. Used on a timer's row on the Timers page
   * (a saved profile) and on the event's Timing card (the event's own timing).
   */
  import { Select } from '@gridfpv/components';
  import type { TimerView } from '@gridfpv/types';
  import { roleOf, roleValue, type TimingParts } from '../lib/timing.js';

  let {
    parts,
    timer,
    disabled = false,
    why = undefined,
    onchoose
  }: {
    /** The timing the part is in, or `undefined` while there is none yet. */
    parts: TimingParts | undefined;
    timer: TimerView;
    disabled?: boolean;
    /** Said in place of the usual tooltip, when the picker is disabled for a reason. */
    why?: string | undefined;
    /** A part was picked: "none", "primary", "alternate", "split:0", "split:new". */
    onchoose: (value: string) => void;
  } = $props();

  const part = $derived(roleValue(roleOf(parts, timer.timer.id)));
</script>

<div
  class="part"
  title={why ??
    'Primary: the start/finish. Alternate: backs the primary up at the same gate. Split: another gate on the course.'}
>
  <Select
    value={part}
    aria-label="Part of {timer.timer.name}"
    {disabled}
    onchange={(e: Event) => onchoose((e.currentTarget as HTMLSelectElement).value)}
  >
    <option value="none">No part</option>
    <option value="primary">Primary</option>
    {#if parts?.primary !== undefined && parts.primary !== timer.timer.id}
      <option value="alternate">Alternate</option>
      {#each parts.splits as gate, index (gate.name)}
        <option value="split:{index}">{gate.name}</option>
      {/each}
      <option value="split:new">New split gate</option>
    {/if}
  </Select>
</div>

<style>
  .part {
    width: 10.5rem;
  }
</style>
