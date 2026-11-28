<script lang="ts">
  /**
   * TimingCard — the timing profiles on the Timers page (docs/primitives.md §12.1).
   *
   * A timing profile says which timer does what. Which timer has which part is picked on
   * each timer's own row; this card holds what is left:
   *
   * - the **profile** in use, and saving, renaming and deleting profiles;
   * - the **split gates**: their names and their order round the course;
   * - the **speed traps**: two gates and the distance between them, and the unit speeds
   *   are shown in.
   *
   * Every change is saved as it is made. The card never shows a timer's id: a timer is
   * named by the name on its row.
   */
  import { Button, Card, Dialog, Field, Input, Select } from '@gridfpv/components';
  import type {
    AdapterId,
    SpeedTrap,
    SpeedUnit,
    TimerView,
    TimingProfileRequest,
    TimingProfiles
  } from '@gridfpv/types';
  import ConfirmButton from '../lib/ConfirmButton.svelte';
  import { timerName } from '../lib/seats.js';
  import {
    formatMetres,
    gateOptions,
    parseMetres,
    profileInUse,
    removeSplit,
    SPEED_UNITS,
    trapTrouble
  } from '../lib/timing.js';

  let {
    timing,
    timers,
    busy = false,
    onsave,
    oncreate,
    onuse,
    ondelete
  }: {
    timing: TimingProfiles;
    timers: readonly TimerView[];
    /** True while a change is being saved: nothing else can be changed meanwhile. */
    busy?: boolean;
    /** Save the profile in use as this. */
    onsave: (next: TimingProfileRequest) => void;
    /** Save a new, empty profile with this name. */
    oncreate: (name: string) => void;
    /** Put a profile in use, or none. */
    onuse: (id: string | undefined) => void;
    ondelete: (id: string) => void;
  } = $props();

  const inUse = $derived(profileInUse(timing));
  /** The profile in use without its handle: what a save sends. */
  const profile = $derived.by((): TimingProfileRequest | undefined => {
    if (!inUse) return undefined;
    const { id: _id, ...rest } = inUse;
    return rest;
  });
  const gates = $derived(profile ? gateOptions(profile) : []);

  const names = (ids: readonly AdapterId[]): string =>
    ids.map((id) => timerName(timers, id)).join(', ');

  // ── Profiles ───────────────────────────────────────────────────────────────
  /** The name dialog: making a new profile, or renaming the one in use. */
  let naming = $state<'new' | 'rename' | undefined>(undefined);
  let typedName = $state('');

  function openNaming(what: 'new' | 'rename') {
    typedName = what === 'rename' ? (profile?.name ?? '') : '';
    naming = what;
  }

  function submitName(e?: Event) {
    e?.preventDefault();
    const name = typedName.trim();
    if (!name) return;
    if (naming === 'new') oncreate(name);
    else if (profile) onsave({ ...profile, name });
    naming = undefined;
  }

  // ── Split gates ────────────────────────────────────────────────────────────
  function renameSplit(index: number, name: string) {
    if (!profile || !name.trim() || name.trim() === profile.splits[index].name) return;
    const splits = profile.splits.map((gate, at) =>
      at === index ? { ...gate, name: name.trim() } : gate
    );
    onsave({ ...profile, splits });
  }

  /** Swap a split gate with the one before it. The traps that name either follow them. */
  function moveSplitUp(index: number) {
    if (!profile || index < 1) return;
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
  const draftTrouble = $derived(profile && draftTrap ? trapTrouble(profile, draftTrap) : undefined);

  function addTrap() {
    if (!profile || !draftTrap || draftTrouble) return;
    onsave({ ...profile, traps: [...profile.traps, { name: '', ...draftTrap }] });
    draft = undefined;
  }

  function changeTrap(index: number, change: Partial<SpeedTrap>) {
    if (!profile) return;
    const next = { ...profile.traps[index], ...change };
    if (trapTrouble(profile, next) !== undefined) return;
    onsave({
      ...profile,
      traps: profile.traps.map((trap, at) => (at === index ? next : trap))
    });
  }

  function removeTrap(index: number) {
    if (!profile) return;
    onsave({ ...profile, traps: profile.traps.filter((_, at) => at !== index) });
  }

  const valueOf = (e: Event): string => (e.currentTarget as HTMLInputElement).value;
</script>

<Card elevation="sm" title="Timing">
  <div class="wrap" data-testid="timing-card">
    <div class="row">
      <div class="pick" title="Which timer does what. Saved, so a course can be set up again.">
        <Select
          value={timing.active ?? ''}
          aria-label="Timing profile"
          disabled={busy}
          onchange={(e: Event) => onuse(valueOf(e) || undefined)}
        >
          <option value="">No profile</option>
          {#each timing.profiles as saved (saved.id)}
            <option value={saved.id}>{saved.name}</option>
          {/each}
        </Select>
      </div>
      <Button variant="secondary" disabled={busy} onclick={() => openNaming('new')}>New</Button>
      {#if inUse}
        <Button variant="secondary" disabled={busy} onclick={() => openNaming('rename')}>
          Rename
        </Button>
        <ConfirmButton
          variant="danger"
          disabled={busy}
          title="Delete {inUse.name}"
          onconfirm={() => ondelete(inUse.id)}>Delete</ConfirmButton
        >
        <div class="unit" title="The unit speeds are shown in.">
          <Select
            value={inUse.speed_unit}
            aria-label="Speed unit"
            disabled={busy}
            onchange={(e: Event) =>
              profile && onsave({ ...profile, speed_unit: valueOf(e) as SpeedUnit })}
          >
            {#each SPEED_UNITS as choice (choice.unit)}
              <option value={choice.unit}>{choice.label}</option>
            {/each}
          </Select>
        </div>
      {/if}
    </div>

    {#if profile && profile.splits.length > 0}
      <section aria-label="Split gates">
        <h3>Split gates</h3>
        <ol class="rows">
          {#each profile.splits as gate, index (gate.name)}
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
          {#each profile.traps as trap, index (index)}
            <li class="line" aria-label={trap.name}>
              <div class="grow">
                <Input
                  value={trap.name}
                  aria-label="Name of speed trap {index + 1}"
                  disabled={busy}
                  autocomplete="off"
                  onchange={(e: Event) =>
                    valueOf(e).trim() && changeTrap(index, { name: valueOf(e).trim() })}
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
  </div>
</Card>

{#if naming}
  <Dialog
    open={true}
    title={naming === 'new' ? 'New timing profile' : 'Rename timing profile'}
    onclose={() => (naming = undefined)}
  >
    <form class="form" aria-label="Timing profile name" onsubmit={submitName}>
      <Field label="Name" required>
        <Input
          bind:value={typedName}
          aria-label="Name"
          placeholder="e.g. Club field"
          autocomplete="off"
        />
      </Field>
    </form>
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (naming = undefined)}>Cancel</Button>
      <Button variant="primary" disabled={!typedName.trim()} onclick={() => submitName()}>
        Save
      </Button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .wrap {
    padding: var(--gf-space-2);
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-4);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--gf-space-2);
    flex-wrap: wrap;
  }
  .pick {
    width: 14rem;
  }
  .unit {
    width: 6rem;
    margin-left: auto;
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
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-4);
  }
</style>
