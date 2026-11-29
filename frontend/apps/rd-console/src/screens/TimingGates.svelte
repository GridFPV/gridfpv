<script lang="ts">
  /**
   * TimingGates — the split gates and speed traps of a timing (docs/primitives.md §12.1):
   * the gates' names and their order round the course, and each trap's two gates and the
   * distance between them. Which timer is at which gate is picked on the timer itself.
   *
   * The same on the Timers page, for a saved profile, and on an event's Timing card, for
   * the event's own timing. Every change is handed back whole through `onsave`. A timer
   * is named by its name, never its id.
   */
  import { Button, Input, Select } from '@gridfpv/components';
  import type { AdapterId, SpeedTrap, TimerView } from '@gridfpv/types';
  import ConfirmButton from '../lib/ConfirmButton.svelte';
  import { timerName } from '../lib/seats.js';
  import {
    formatMetres,
    gateOptions,
    parseMetres,
    removeSplit,
    trapTrouble,
    type TimingParts
  } from '../lib/timing.js';

  let {
    parts: profile,
    timers,
    busy = false,
    onsave
  }: {
    parts: TimingParts;
    timers: readonly TimerView[];
    /** True while a change is being saved: nothing else can be changed meanwhile. */
    busy?: boolean;
    onsave: (next: TimingParts) => void;
  } = $props();

  const gates = $derived(gateOptions(profile));

  /**
   * Counts up whenever a change is not saved: one this card would not send, or one the
   * Director refused. The rows are drawn again, so a box never keeps showing a pick or a
   * number that was not taken.
   */
  let redraws = $state(0);
  /** Why the last change to a trap was not sent, and which trap. */
  let ignored = $state<{ index: number; why: string } | undefined>(undefined);
  // While a save is under way the boxes are disabled; when it ends they are drawn again,
  // so a refused change (the parent shows why) does not stay in its box.
  let wasBusy = false;
  $effect(() => {
    if (wasBusy && !busy) redraws += 1;
    wasBusy = busy;
  });
  // What is saved changed: whatever was said about the old rows is out of date.
  $effect(() => {
    void profile;
    ignored = undefined;
  });

  const names = (ids: readonly AdapterId[]): string =>
    ids.map((id) => timerName(timers, id)).join(', ');

  // ── Split gates ────────────────────────────────────────────────────────────
  function renameSplit(index: number, name: string) {
    if (!name.trim() || name.trim() === profile.splits[index].name) {
      redraws += 1;
      ignored = undefined;
      return;
    }
    const splits = profile.splits.map((gate, at) =>
      at === index ? { ...gate, name: name.trim() } : gate
    );
    onsave({ ...profile, splits });
  }

  /** Swap a split gate with the one before it. The traps that name either follow them. */
  function moveSplitUp(index: number) {
    if (index < 1) return;
    const splits = [...profile.splits];
    [splits[index - 1], splits[index]] = [splits[index], splits[index - 1]];
    const swap = (gate: number): number =>
      gate === index ? index + 1 : gate === index + 1 ? index : gate;
    const traps = profile.traps
      .map((trap) => ({ ...trap, from: swap(trap.from), to: swap(trap.to) }))
      // A trap whose two gates changed places would now run backwards.
      .filter((trap) => trapTrouble({ splits }, trap) === undefined);
    onsave({ ...profile, splits, traps });
  }

  // ── Speed traps ────────────────────────────────────────────────────────────
  /** A trap being added: kept here until it holds together, then saved. */
  let draft = $state<{ from: number; to: number; metres: string } | undefined>(undefined);
  const draftTrap = $derived(
    draft
      ? { from: draft.from, to: draft.to, distance_mm: parseMetres(draft.metres) ?? 0 }
      : undefined
  );
  const draftTrouble = $derived(draftTrap ? trapTrouble(profile, draftTrap) : undefined);

  function addTrap() {
    if (!draftTrap || draftTrouble) return;
    onsave({ ...profile, traps: [...profile.traps, { name: '', ...draftTrap }] });
    draft = undefined;
  }

  function changeTrap(index: number, change: Partial<SpeedTrap>) {
    const next = { ...profile.traps[index], ...change };
    const trouble = trapTrouble(profile, next);
    if (trouble !== undefined) {
      // Not sent. Say why on the row, and put the box back to what is saved.
      redraws += 1;
      ignored = { index, why: trouble };
      return;
    }
    onsave({
      ...profile,
      traps: profile.traps.map((trap, at) => (at === index ? next : trap))
    });
  }

  function removeTrap(index: number) {
    onsave({ ...profile, traps: profile.traps.filter((_, at) => at !== index) });
  }

  const valueOf = (e: Event): string => (e.currentTarget as HTMLInputElement).value;
</script>

{#if profile.splits.length > 0}
  <section aria-label="Split gates">
    <h3>Split gates</h3>
    <ol class="rows">
      {#each profile.splits as gate, index (`${redraws}/${gate.name}`)}
        <li class="line" aria-label={gate.name}>
          <span class="order">{index + 1}</span>
          <div class="grow">
            <Input
              value={gate.name}
              aria-label="Name of split gate {index + 1}"
              disabled={busy}
              autocomplete="off"
              onchange={(e: Event) => renameSplit(index, valueOf(e))}
            />
          </div>
          <span class="who" data-testid="split-timers">{names(gate.timers)}</span>
          <Button
            variant="ghost"
            disabled={busy || index === 0}
            title="Earlier in the lap"
            aria-label="Move {gate.name} earlier"
            onclick={() => moveSplitUp(index)}>↑</Button
          >
          <ConfirmButton
            variant="danger"
            disabled={busy}
            title="Remove {gate.name}"
            onconfirm={() => onsave(removeSplit(profile, index))}>Remove</ConfirmButton
          >
        </li>
      {/each}
    </ol>
  </section>

  <section aria-label="Speed traps">
    <h3 title="The average speed between two gates a known distance apart.">Speed traps</h3>
    <ul class="rows">
      {#each profile.traps as trap, index (`${redraws}/${index}`)}
        <li class="line" aria-label={trap.name}>
          <div class="grow">
            <Input
              value={trap.name}
              aria-label="Name of speed trap {index + 1}"
              disabled={busy}
              autocomplete="off"
              onchange={(e: Event) => {
                if (valueOf(e).trim()) changeTrap(index, { name: valueOf(e).trim() });
                else {
                  redraws += 1;
                  ignored = undefined;
                }
              }}
            />
          </div>
          <div class="gate">
            <Select
              value={trap.from}
              aria-label="From gate of {trap.name}"
              disabled={busy}
              onchange={(e: Event) => changeTrap(index, { from: Number(valueOf(e)) })}
            >
              {#each gates as option (option.gate)}
                <option value={option.gate}>{option.label}</option>
              {/each}
            </Select>
          </div>
          <span aria-hidden="true">→</span>
          <div class="gate">
            <Select
              value={trap.to}
              aria-label="To gate of {trap.name}"
              disabled={busy}
              onchange={(e: Event) => changeTrap(index, { to: Number(valueOf(e)) })}
            >
              {#each gates as option (option.gate)}
                <option value={option.gate}>{option.label}</option>
              {/each}
            </Select>
          </div>
          <div class="metres" title="The straight-line distance between the two gates.">
            <Input
              value={formatMetres(trap.distance_mm)}
              aria-label="Metres of {trap.name}"
              inputmode="decimal"
              disabled={busy}
              autocomplete="off"
              onchange={(e: Event) => {
                const mm = parseMetres(valueOf(e));
                if (mm !== undefined) changeTrap(index, { distance_mm: mm });
                else {
                  redraws += 1;
                  ignored = { index, why: 'Give the distance in metres.' };
                }
              }}
            />
          </div>
          <span class="m">m</span>
          <ConfirmButton
            variant="danger"
            disabled={busy}
            title="Remove {trap.name}"
            onconfirm={() => removeTrap(index)}>Remove</ConfirmButton
          >
          {#if ignored?.index === index}
            <span class="why" role="status" data-testid="trap-trouble">{ignored.why}</span>
          {/if}
        </li>
      {/each}
      {#if draft}
        <li class="line" aria-label="New speed trap">
          <div class="gate">
            <Select bind:value={draft.from} aria-label="From gate" disabled={busy}>
              {#each gates as option (option.gate)}
                <option value={option.gate}>{option.label}</option>
              {/each}
            </Select>
          </div>
          <span aria-hidden="true">→</span>
          <div class="gate">
            <Select bind:value={draft.to} aria-label="To gate" disabled={busy}>
              {#each gates as option (option.gate)}
                <option value={option.gate}>{option.label}</option>
              {/each}
            </Select>
          </div>
          <div class="metres" title="The straight-line distance between the two gates.">
            <Input
              bind:value={draft.metres}
              aria-label="Metres"
              inputmode="decimal"
              placeholder="25"
              autocomplete="off"
            />
          </div>
          <span class="m">m</span>
          <Button
            variant="primary"
            disabled={busy || draftTrouble !== undefined}
            title={draftTrouble}
            onclick={addTrap}>Add</Button
          >
          <Button variant="ghost" onclick={() => (draft = undefined)}>Cancel</Button>
        </li>
      {/if}
    </ul>
    {#if !draft}
      <div>
        <Button
          variant="secondary"
          disabled={busy}
          onclick={() => (draft = { from: 0, to: 1, metres: '' })}>+ Speed trap</Button
        >
      </div>
    {/if}
  </section>
{/if}

<style>
  .why {
    flex: 1 0 100%;
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  section {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-2);
  }
  h3 {
    margin: 0;
    font-size: var(--gf-font-size-sm);
    font-weight: var(--gf-font-weight-semibold);
    color: var(--gf-text-muted);
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-2);
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--gf-space-2);
    flex-wrap: wrap;
  }
  .order {
    width: 1.25rem;
    text-align: center;
    color: var(--gf-text-muted);
    font-variant-numeric: tabular-nums;
  }
  .grow {
    flex: 1 1 10rem;
    min-width: 8rem;
  }
  .gate {
    width: 10rem;
  }
  .metres {
    width: 5rem;
  }
  .m,
  .who {
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .who {
    flex: 0 1 12rem;
    overflow-wrap: anywhere;
  }
</style>
