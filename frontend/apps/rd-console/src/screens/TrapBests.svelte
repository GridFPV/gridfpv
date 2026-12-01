<script lang="ts">
  /**
   * TrapBests — the fastest pass through each speed trap of a race, one short line a trap:
   * the trap, the speed and who flew it (docs/primitives.md §12.1). Nothing at all for a
   * race with no trap, or one nobody has been through. A speed is shown, never scored.
   */
  import type { TrapBestRow } from '../lib/run.js';

  let { rows }: { rows: readonly TrapBestRow[] } = $props();
</script>

{#if rows.length > 0}
  <ul class="traps" aria-label="Fastest through each trap">
    {#each rows as best (best.trap)}
      <li title={best.stretch}>
        <span class="trap">{best.name}</span>
        <span class="speed">{best.speed}</span>
        <span class="by">{best.who}</span>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .traps {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--gf-space-1) var(--gf-space-4);
    font-size: var(--gf-font-size-sm);
  }
  li {
    display: inline-flex;
    align-items: baseline;
    gap: var(--gf-space-2);
  }
  .trap {
    font-size: var(--gf-font-size-xs);
    text-transform: uppercase;
    letter-spacing: var(--gf-tracking-caps);
    color: var(--gf-text-muted);
  }
  .speed {
    font-family: var(--gf-font-mono);
    font-variant-numeric: tabular-nums;
    font-weight: var(--gf-font-weight-semibold);
  }
</style>
