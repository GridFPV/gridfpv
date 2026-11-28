<script lang="ts">
  /**
   * StandInMark — the small tag on a lap or hole shot that only an alternate timer heard:
   * the primary missed the pass, so the alternate's crossing stands in for it
   * (docs/primitives.md §12.1). The tooltip names the timer.
   */
  let {
    timer,
    label = 'Alt'
  }: {
    /** The alternate timer's name, as people see it. Never its id. */
    timer: string;
    /** The words on the tag. */
    label?: string;
  } = $props();
</script>

<span class="alt" data-standin title="Heard by {timer} only">{label}</span>

<style>
  .alt {
    display: inline-block;
    margin-left: 0.4em;
    padding: 0 0.35em;
    font-family: var(--gf-font-family);
    font-size: var(--gf-font-size-xs);
    font-weight: var(--gf-font-weight-semibold);
    line-height: 1.4;
    color: var(--gf-warn, var(--gf-text-muted));
    border: 1px solid currentColor;
    border-radius: var(--gf-radius-xs);
    white-space: nowrap;
    vertical-align: baseline;
    cursor: help;
  }
</style>
