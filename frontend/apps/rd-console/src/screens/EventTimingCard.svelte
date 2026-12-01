<script lang="ts">
  /**
   * EventTimingCard — the event's own timing (docs/primitives.md §12.1): which timer does
   * what at this event.
   *
   * The event owns it. It is picked as **one timer** or as a copy of a **saved profile**,
   * and from then on it is changed here: each timer's part, the split gates and the speed
   * traps. A change holds from the next race started, so a timer that breaks down
   * mid-event is swapped here once and every heat still to fly follows. Races already
   * flown keep the timers they were flown on.
   *
   * **Save to Setup** keeps the event's timing as a saved profile: a new one, or over one
   * that is there. Nothing saved in Setup changes otherwise.
   *
   * The card never shows a timer's or a profile's id.
   */
  import { Banner, Button, Card, Dialog, Field, Input, Select } from '@gridfpv/components';
  import type { AdapterId, EventTiming, SpeedUnit } from '@gridfpv/types';
  import type { EventLive } from '../lib/eventLive.svelte.js';
  import type { Session } from '../lib/session.svelte.js';
  import {
    isEmpty,
    oneTimer,
    partsOf,
    sameAsSaved,
    setRole,
    SPEED_UNITS,
    type TimingParts
  } from '../lib/timing.js';
  import ClockMark from './ClockMark.svelte';
  import PartSelect from './PartSelect.svelte';
  import TimingGates from './TimingGates.svelte';

  let { session, live }: { session: Session; live: EventLive } = $props();

  const say = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const valueOf = (e: Event): string => (e.currentTarget as HTMLInputElement).value;
  const NOTHING: TimingParts = { alternates: [], splits: [], traps: [], speed_unit: 'Kmh' };

  /** The event's timing, without what the Director keeps beside it for itself. */
  const parts = $derived.by((): TimingParts => {
    const { seats: _seats, ...own } = live.eventTiming ?? { ...NOTHING };
    return own;
  });
  const saved = $derived(live.timing?.profiles ?? []);
  /** The saved profile the event's timing is the same as, if any. */
  const matches = $derived(sameAsSaved(parts, live.timing));
  /** The one timer the event is timed by, when that is all its timing says. */
  const alone = $derived(
    parts.primary !== undefined &&
      parts.alternates.length === 0 &&
      parts.splits.length === 0 &&
      parts.traps.length === 0
      ? parts.primary
      : undefined
  );
  /** What the picker shows: nothing, a saved profile, one timer, or the event's own mix. */
  const picked = $derived(
    isEmpty(parts)
      ? ''
      : matches
        ? `profile:${matches.id}`
        : alone !== undefined
          ? `timer:${alone}`
          : 'own'
  );

  let busy = $state(false);
  /** The name the timing was last saved to Setup under, until the timing changes again. */
  let savedAs = $state<string | undefined>(undefined);
  let error = $state<string | undefined>(undefined);
  /** Counts up after every try, so a picker a refusal left on the wrong option is redrawn. */
  let tries = $state(0);

  async function save(next: TimingParts) {
    if (busy) return;
    busy = true;
    error = undefined;
    try {
      // The note about the last save to Setup is about the timing as it was.
      if (await live.setTiming(next as EventTiming)) savedAs = undefined;
    } catch (e) {
      error = say(e);
    } finally {
      busy = false;
      tries += 1;
    }
  }

  function pick(value: string) {
    if (value === picked || value === 'own') return;
    if (value === '') return save({ ...NOTHING, speed_unit: parts.speed_unit });
    if (value.startsWith('timer:')) {
      return save({ ...oneTimer(value.slice(6)), speed_unit: parts.speed_unit });
    }
    const profile = saved.find((candidate) => `profile:${candidate.id}` === value);
    if (profile) {
      const { id: _id, ...request } = profile;
      return save(partsOf(request));
    }
  }

  const choosePart = (timer: AdapterId, value: string) => save(setRole(parts, timer, value));

  // ── Save to Setup ──────────────────────────────────────────────────────────
  let saving = $state(false);
  /** The saved profile to write over, or `''` for a new one. */
  let over = $state('');
  let typedName = $state('');
  let saveError = $state<string | undefined>(undefined);
  let saveBusy = $state(false);

  // A profile picked to save over can be deleted from another screen meanwhile. The
  // choice then goes back to "a new profile", so Save never does nothing.
  $effect(() => {
    if (over !== '' && !saved.some((candidate) => candidate.id === over)) over = '';
  });

  function openSave() {
    over = '';
    typedName = '';
    saveError = undefined;
    saving = true;
  }

  async function saveToSetup(e?: Event) {
    e?.preventDefault();
    const target = saved.find((candidate) => candidate.id === over);
    const name = target?.name ?? typedName.trim();
    if (!name || saveBusy) return;
    saveBusy = true;
    saveError = undefined;
    try {
      const request = { ...parts, name };
      const done = target
        ? await session.updateTimingProfile(target.id, request)
        : await session.createTimingProfile(request);
      if (done) {
        saving = false;
        savedAs = name;
        await live.reloadTimers();
      }
    } catch (err) {
      saveError = say(err);
    } finally {
      saveBusy = false;
    }
  }
</script>

<Card elevation="sm" title="Timing">
  <div class="wrap" data-testid="event-timing">
    <div class="row">
      <div
        class="pick"
        title="What times this event: one timer, or a copy of a saved profile. Changes here stay in the event."
      >
        {#key tries}
          <Select
            value={picked}
            aria-label="Event timing"
            disabled={busy}
            onchange={(e: Event) => void pick(valueOf(e))}
          >
            <option value="">No timer</option>
            {#if picked === 'own'}
              <option value="own">This event's own</option>
            {/if}
            {#if live.timers.length > 0}
              <optgroup label="One timer">
                {#each live.timers as view (view.timer.id)}
                  <option value="timer:{view.timer.id}">{view.timer.name}</option>
                {/each}
              </optgroup>
            {/if}
            {#if saved.length > 0}
              <optgroup label="Saved profiles">
                {#each saved as profile (profile.id)}
                  <option value="profile:{profile.id}">{profile.name}</option>
                {/each}
              </optgroup>
            {/if}
          </Select>
        {/key}
      </div>
      <Button
        variant="secondary"
        disabled={busy || isEmpty(parts) || matches !== undefined}
        title={matches
          ? `The same as ${matches.name}.`
          : 'Keep this timing as a saved profile, to use at another event.'}
        onclick={openSave}>Save to Setup</Button
      >
      {#if savedAs}
        <span class="muted" role="status">Saved as {savedAs}.</span>
      {/if}
      {#if !isEmpty(parts)}
        <div class="unit" title="The unit speeds are shown in.">
          <Select
            value={parts.speed_unit}
            aria-label="Speed unit"
            disabled={busy}
            onchange={(e: Event) => void save({ ...parts, speed_unit: valueOf(e) as SpeedUnit })}
          >
            {#each SPEED_UNITS as choice (choice.unit)}
              <option value={choice.unit}>{choice.label}</option>
            {/each}
          </Select>
        </div>
      {/if}
    </div>

    {#if error}
      <div data-testid="event-timing-problem">
        <Banner
          tone="danger"
          title="The timing was not changed."
          ondismiss={() => (error = undefined)}>{error}</Banner
        >
      </div>
    {/if}

    {#if live.timers.length > 1 && !isEmpty(parts)}
      <ul class="timers" aria-label="Timer parts">
        {#each live.timers as view (view.timer.id)}
          <li aria-label={view.timer.name}>
            <span class="name">
              {view.timer.name}
              <ClockMark {parts} timer={view.timer.id} status={view.status} />
            </span>
            {#key tries}
              <PartSelect
                {parts}
                timer={view}
                disabled={busy}
                onchoose={(value) => void choosePart(view.timer.id, value)}
              />
            {/key}
          </li>
        {/each}
      </ul>
    {/if}

    <TimingGates {parts} timers={live.timers} {busy} onsave={(next) => void save(next)} />
  </div>
</Card>

{#if saving}
  <Dialog open={true} title="Save timing to Setup" onclose={() => (saving = false)}>
    <form class="form" aria-label="Save timing to Setup" onsubmit={saveToSetup}>
      <Field label="Save as">
        <Select bind:value={over} aria-label="Save as">
          <option value="">A new profile</option>
          {#each saved as profile (profile.id)}
            <option value={profile.id}>Over {profile.name}</option>
          {/each}
        </Select>
      </Field>
      {#if over === ''}
        <Field label="Name" required>
          <Input
            bind:value={typedName}
            aria-label="Name"
            placeholder="e.g. Club field"
            autocomplete="off"
          />
        </Field>
      {/if}
      {#if saveError}
        <Banner tone="danger" title="The profile was not saved.">{saveError}</Banner>
      {/if}
    </form>
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (saving = false)}>Cancel</Button>
      <Button
        variant="primary"
        disabled={saveBusy || (over === '' && !typedName.trim())}
        onclick={() => void saveToSetup()}>Save</Button
      >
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
    width: 16rem;
  }
  .unit {
    width: 6rem;
    margin-left: auto;
  }
  .timers {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-2);
  }
  .timers li {
    display: flex;
    align-items: center;
    gap: var(--gf-space-3);
  }
  .name {
    flex: 0 1 14rem;
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-4);
  }
</style>
