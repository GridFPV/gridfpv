<script lang="ts">
  /**
   * EventPilotsDialog — tick the pilots who are at this event (docs/primitives.md §4.1).
   *
   * Every pilot in Grid's pilot list is offered, by callsign. A pilot who is in one of the
   * event's classes is at the event already and cannot be unticked here: they leave when
   * they are taken out of the class. It sends one `EventPilotsSet` fact with the whole list.
   *
   * The parent mounts this only while it is open.
   */
  import { Banner, Button, Dialog } from '@gridfpv/components';
  import type { PilotId } from '@gridfpv/types';
  import type { EventLive } from '../lib/eventLive.svelte.js';
  import { eventPilots, savedList } from '../lib/eventPilots.js';

  let { live, onclose }: { live: EventLive; onclose: () => void } = $props();

  const here = $derived(eventPilots(live.view));
  const inClass = $derived(
    new Map(here.filter((pilot) => pilot.classes.length > 0).map((pilot) => [pilot.id, pilot]))
  );
  /** Every pilot Grid has, by callsign. */
  const offered = $derived([...live.pilots].sort((a, b) => a.callsign.localeCompare(b.callsign)));
  // The dialog starts from who is there now.
  // svelte-ignore state_referenced_locally
  let chosen = $state(new Set<PilotId>(here.map((pilot) => pilot.id)));
  let busy = $state(false);
  let error = $state<string | undefined>(undefined);

  // The pilot list may have changed since the event page opened.
  $effect(() => {
    void live.reloadPilots();
  });

  function toggle(id: PilotId, on: boolean) {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    chosen = next;
  }
  function everyone() {
    chosen = new Set(offered.map((pilot) => pilot.id));
  }
  function nobody() {
    chosen = new Set(inClass.keys());
  }

  async function submit(e?: Event) {
    e?.preventDefault();
    if (busy) return;
    error = undefined;
    const pilots = savedList(
      live.view,
      chosen,
      offered.map((pilot) => pilot.id)
    );
    busy = true;
    try {
      if (await live.send({ Record: { EventPilotsSet: { pilots } } })) onclose();
    } catch (err) {
      // The Director's own sentence, shown as it is.
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }
</script>

<Dialog open={true} title="Pilots at this event" {onclose}>
  <form class="form" aria-label="Pilots at this event" onsubmit={submit}>
    {#if offered.length === 0}
      <p class="muted">There are no pilots yet. Add pilots on the Pilots page first.</p>
    {:else}
      <div class="all">
        <Button size="sm" variant="ghost" disabled={busy} onclick={everyone}>All</Button>
        <Button size="sm" variant="ghost" disabled={busy} onclick={nobody}>None</Button>
        <span class="muted" data-testid="chosen-count">{chosen.size} of {offered.length}</span>
      </div>
      <ul class="pilots" aria-label="Pilots">
        {#each offered as pilot (pilot.id)}
          {@const held = inClass.get(pilot.id)}
          <li>
            <label
              title={held
                ? `In ${held.classes.map((id) => live.names.klass(id)).join(', ')}. Take them out of the class to take them off.`
                : undefined}
            >
              <input
                type="checkbox"
                checked={chosen.has(pilot.id) || held !== undefined}
                disabled={busy || held !== undefined}
                onchange={(e) => toggle(pilot.id, (e.currentTarget as HTMLInputElement).checked)}
              />
              {pilot.callsign}
            </label>
          </li>
        {/each}
      </ul>
    {/if}
    {#if error}
      <Banner tone="danger">{error}</Banner>
    {/if}
  </form>
  {#snippet footer()}
    <Button variant="ghost" onclick={onclose} disabled={busy}>Cancel</Button>
    <Button variant="primary" onclick={() => submit()} disabled={busy || offered.length === 0}>
      Save
    </Button>
  {/snippet}
</Dialog>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-3);
  }
  .all {
    display: flex;
    align-items: center;
    gap: var(--gf-space-2);
  }
  .pilots {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
    gap: var(--gf-space-1) var(--gf-space-3);
    max-height: 50vh;
    overflow-y: auto;
  }
  .pilots label {
    display: inline-flex;
    align-items: center;
    gap: var(--gf-space-2);
  }
  .muted {
    margin: 0;
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
</style>
