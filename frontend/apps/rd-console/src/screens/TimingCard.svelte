<script lang="ts">
  /**
   * TimingCard — the saved timing profiles on the Timers page (docs/primitives.md §12.1).
   *
   * A timing profile says which timer does what. A saved one is a template: an event
   * starts with a copy of the one picked here, and then owns and changes its copy. Which
   * timer has which part is picked on each timer's own row; this card holds what is left:
   *
   * - the **profile** picked, and saving, renaming and deleting profiles;
   * - the **split gates**: their names and their order round the course;
   * - the **speed traps**: two gates and the distance between them, and the unit speeds
   *   are shown in.
   *
   * Every change is saved as it is made. The card never shows a timer's id: a timer is
   * named by the name on its row.
   */
  import { Button, Card, Dialog, Field, Input, Select } from '@gridfpv/components';
  import type { SpeedUnit, TimerView, TimingProfileRequest, TimingProfiles } from '@gridfpv/types';
  import ConfirmButton from '../lib/ConfirmButton.svelte';
  import { clockTroubleIn, profileInUse, SPEED_UNITS, timersIn } from '../lib/timing.js';
  import ClockMark from './ClockMark.svelte';
  import TimingGates from './TimingGates.svelte';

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
  /** The timers of the profile in use whose clock there is a warning about. Often none. */
  const clockWarned = $derived(
    timersIn(profile)
      .flatMap((id) => timers.filter((view) => view.timer.id === id))
      .filter((view) => clockTroubleIn(profile, view.timer.id, view.status) !== undefined)
  );
  const valueOf = (e: Event): string => (e.currentTarget as HTMLInputElement).value;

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
</script>

<Card elevation="sm" title="Timing">
  <div class="wrap" data-testid="timing-card">
    <div class="row">
      <div
        class="pick"
        title="Which timer does what. A new event starts with a copy of the one picked here."
      >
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

    {#if profile && clockWarned.length > 0}
      <ul class="parts" aria-label="Clock warnings">
        {#each clockWarned as view (view.timer.id)}
          <li>
            {view.timer.name}
            <ClockMark parts={profile} timer={view.timer.id} status={view.status} />
          </li>
        {/each}
      </ul>
    {/if}

    {#if profile}
      <TimingGates
        parts={profile}
        {timers}
        {busy}
        onsave={(next) => onsave({ ...next, name: profile.name })}
      />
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
  .parts {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--gf-space-1) var(--gf-space-4);
    font-size: var(--gf-font-size-sm);
    color: var(--gf-text-secondary);
  }
  .unit {
    width: 6rem;
    margin-left: auto;
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-4);
  }
</style>
