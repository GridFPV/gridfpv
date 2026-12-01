<script lang="ts">
  /**
   * EventPage — the open event's Details page: what it is, the lap rules every race in it runs under, and
   * the classes racing in it.
   *
   * - **Details**: date, location, organizer and a description. **Edit** changes them and
   *   the name.
   * - **Lap rules**: the minimum lap time, and how long after the start crossings are
   *   ignored. They are set once here and hold for every race of the event, the ones
   *   already flown included. Each saves when its field is left, and what is shown
   *   afterwards is what the Director has.
   * - **Timing**: which timer does what at this event ({@link EventTimingCard}).
   * - **Classes**: each class at the event with its roster and standings.
   *
   * What is raced is on the Phases page; the saved results are on the Results page.
   */
  import { Banner, Button, Card, Dialog, Field, Input, toast } from '@gridfpv/components';
  import type { EventMeta, LapRules, Pilot } from '@gridfpv/types';
  import Page from '../Page.svelte';
  import type { EventLive } from '../lib/eventLive.svelte.js';
  import { isHeat } from '../lib/phases.js';
  import type { Session } from '../lib/session.svelte.js';
  import ClassRosterDialog from './ClassRosterDialog.svelte';
  import EventClasses from './EventClasses.svelte';
  import EventPilotsDialog from './EventPilotsDialog.svelte';
  import { eventPilots } from '../lib/eventPilots.js';
  import { addedToEvent, serverLinked } from '../lib/serverPilots.js';
  import PilotsFromServer from './PilotsFromServer.svelte';
  import EventTimingCard from './EventTimingCard.svelte';

  let {
    session,
    event,
    live
  }: {
    session: Session;
    event: EventMeta;
    /** The live competition of this event. */
    live: EventLive;
  } = $props();

  const say = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const SECOND = 1_000_000;

  const view = $derived(live.view);
  const details = $derived([
    { label: 'Date', value: event.date },
    { label: 'Location', value: event.location },
    { label: 'Organizer', value: event.organizer },
    { label: 'Description', value: event.description }
  ]);
  /** What the event holds, in a few numbers. */
  const counts = $derived.by(() => {
    if (!view) return [];
    return [
      { label: 'Pilots', value: eventPilots(view).length },
      { label: 'Classes', value: view.rosters.length },
      { label: 'Heats', value: view.phases.filter((phase) => isHeat(phase.def)).length },
      { label: 'Saved races', value: view.races.filter((race) => race.state === 'Saved').length }
    ];
  });

  // ── Lap rules ──────────────────────────────────────────────────────────────
  // Each field shows what the Director has until it is typed in. Leaving it sends the pair.
  // An emptied number field binds `null`; it is kept as `''` so it reads as "typed, and
  // empty" (no rule) rather than "not typed" (which would show the Director's value again).
  let typed = $state<{
    minLap?: number | string;
    ignore?: number | string;
    window?: number | string;
  }>({});
  let rulesBusy = $state(false);
  let rulesError = $state<string | undefined>(undefined);
  let rulesSaved = $state(false);
  const seconds = (micros: number | undefined): number | string =>
    micros === undefined ? '' : micros / SECOND;
  const minLap = $derived(typed.minLap ?? seconds(view?.lap_rules.min_lap_micros));
  const ignore = $derived(typed.ignore ?? seconds(view?.lap_rules.ignore_before_micros));
  const passWindow = $derived(typed.window ?? seconds(view?.lap_rules.pass_window_micros));
  /** The longest pass window a timer can be given, in seconds. */
  const PASS_WINDOW_MAX = 10;

  /** Seconds from a field as microseconds. Empty or 0 is "none". `null` is not a time. */
  function micros(value: number | string): number | undefined | null {
    if (typeof value === 'string' && value.trim() === '') return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n === 0 ? undefined : Math.round(n * SECOND);
  }

  async function saveRules() {
    if (rulesBusy || !view) return;
    const min = micros(minLap);
    const ign = micros(ignore);
    const win = micros(passWindow);
    rulesSaved = false;
    if (min === null || ign === null || win === null) {
      rulesError = 'A lap rule is a number of seconds, 0 or more.';
      return;
    }
    if (win !== undefined && win > PASS_WINDOW_MAX * SECOND) {
      rulesError = `The pass window can be ${PASS_WINDOW_MAX} seconds at most.`;
      return;
    }
    const rules: LapRules = {
      ...(min === undefined ? {} : { min_lap_micros: min }),
      ...(ign === undefined ? {} : { ignore_before_micros: ign }),
      ...(win === undefined ? {} : { pass_window_micros: win })
    };
    const now = view.lap_rules;
    if (
      rules.min_lap_micros === now.min_lap_micros &&
      rules.ignore_before_micros === now.ignore_before_micros &&
      rules.pass_window_micros === now.pass_window_micros
    ) {
      typed = {};
      rulesError = undefined;
      return;
    }
    rulesBusy = true;
    rulesError = undefined;
    try {
      if (await live.send({ Record: { LapRulesSet: { rules } } })) {
        typed = {};
        rulesSaved = true;
      }
    } catch (e) {
      rulesError = say(e);
    } finally {
      rulesBusy = false;
    }
  }

  // ── Edit the details ───────────────────────────────────────────────────────
  let editOpen = $state(false);
  let edit = $state({ name: '', date: '', location: '', organizer: '', description: '' });
  let editBusy = $state(false);
  let editError = $state<string | undefined>(undefined);

  function openEdit() {
    edit = {
      name: event.name,
      date: event.date ?? '',
      location: event.location ?? '',
      organizer: event.organizer ?? '',
      description: event.description ?? ''
    };
    editError = undefined;
    editOpen = true;
  }

  async function submitEdit(e?: Event) {
    e?.preventDefault();
    if (editBusy || !edit.name.trim()) return;
    editBusy = true;
    editError = undefined;
    try {
      if (await session.updateEvent(event.id, edit)) editOpen = false;
    } catch (err) {
      editError = say(err);
    } finally {
      editBusy = false;
    }
  }

  let addClassOpen = $state(false);
  let pilotsOpen = $state(false);
  /** Who is at the event, by callsign. */
  const here = $derived(eventPilots(view));

  /** Whether this event goes to a club on a server, so pilots can come from it. */
  let linked = $state(false);
  let bringing = $state(false);
  $effect(() => {
    session
      .getServerLink()
      .then((link) => (linked = serverLinked(link)))
      // Not knowing is the same as no server: the page works as it always has.
      .catch(() => (linked = false));
  });

  /**
   * Pilots came in from the server. They are in Grid's pilot list now (§4.1: Grid's list
   * first), and they were asked for from this event, so they go on its list too.
   */
  async function broughtIn(added: Pilot[]) {
    bringing = false;
    await live.reloadPilots();
    const pilots = [
      ...here.map((pilot) => pilot.id),
      ...added.map((pilot) => pilot.id).filter((id) => !here.some((pilot) => pilot.id === id))
    ];
    try {
      if (await live.send({ Record: { EventPilotsSet: { pilots } } })) {
        toast.success(addedToEvent(added.length));
      }
    } catch (err) {
      // They are in Grid's list either way, and can be ticked by hand.
      toast.error(`${say(err)} Tick them with Edit pilots.`);
    }
  }
</script>

<Page
  title={event.name}
  help="event"
  lede="What this event is, its lap rules, and who is racing in it."
>
  {#snippet actions()}
    <Button variant="secondary" onclick={openEdit}>Edit</Button>
  {/snippet}

  {#if live.loadError}
    <Banner tone="danger" title="The event could not be read.">{live.loadError}</Banner>
  {/if}

  <div class="two">
    <Card title="Details" elevation="sm">
      <dl class="facts" aria-label="Event details">
        {#each details as row (row.label)}
          <div>
            <dt>{row.label}</dt>
            <dd class:unset={!row.value?.trim()}>{row.value?.trim() || '—'}</dd>
          </div>
        {/each}
      </dl>
    </Card>
    <Card title="In this event" elevation="sm">
      {#if !view}
        {#if !live.loadError}<p class="muted" role="status">Loading…</p>{/if}
      {:else}
        <dl class="facts" aria-label="In this event">
          {#each counts as row (row.label)}
            <div>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          {/each}
        </dl>
      {/if}
    </Card>
  </div>

  {#if view}
    <Card title="Lap rules" elevation="sm">
      <form
        class="rules"
        aria-label="Lap rules"
        onsubmit={(e) => {
          e.preventDefault();
          void saveRules();
        }}
      >
        <Field
          label="Minimum lap time (seconds)"
          hint="A crossing sooner than this is not counted as a lap. Empty means no minimum."
        >
          <Input
            type="number"
            inputmode="decimal"
            min="0"
            step="0.1"
            aria-label="Minimum lap time, in seconds"
            bind:value={
              () => minLap, (value) => ((typed.minLap = value ?? ''), (rulesSaved = false))
            }
            onblur={() => void saveRules()}
            disabled={rulesBusy}
          />
        </Field>
        <Field
          label="Ignore crossings before (seconds)"
          hint="Crossings this soon after the start are not counted. Empty ignores none."
        >
          <Input
            type="number"
            inputmode="decimal"
            min="0"
            step="0.1"
            aria-label="Ignore crossings before, in seconds"
            bind:value={
              () => ignore, (value) => ((typed.ignore = value ?? ''), (rulesSaved = false))
            }
            onblur={() => void saveRules()}
            disabled={rulesBusy}
          />
        </Field>
        <Field
          label="Pass window (seconds)"
          hint="Crossings this close together are one pass, and the strongest counts. For a track that flies by the gate just before going through it. Empty is off."
        >
          <Input
            type="number"
            inputmode="decimal"
            min="0"
            max={PASS_WINDOW_MAX}
            step="0.1"
            aria-label="Pass window, in seconds"
            bind:value={
              () => passWindow, (value) => ((typed.window = value ?? ''), (rulesSaved = false))
            }
            onblur={() => void saveRules()}
            disabled={rulesBusy}
          />
        </Field>
        <!-- Enter in a field saves, as leaving it does. -->
        <button type="submit" class="hidden-submit" tabindex="-1" aria-hidden="true"></button>
      </form>
      <p class="rules-state" role="status" data-testid="lap-rules-state">
        {#if rulesError}
          <span class="bad">{rulesError}</span>
        {:else if rulesBusy}
          Saving…
        {:else if rulesSaved}
          Saved. The Director has these rules.
        {/if}
      </p>
    </Card>

    <EventTimingCard {session} {live} />

    <Card title="Pilots" elevation="sm">
      {#snippet actions()}
        {#if linked}
          <Button
            size="sm"
            variant="secondary"
            title="Bring in your club's pilots from the server. They go on this event's list."
            onclick={() => (bringing = true)}>From the server</Button
          >
        {/if}
        <Button
          size="sm"
          variant="secondary"
          title="Tick who is here. They get sign-in codes, with or without a class."
          onclick={() => (pilotsOpen = true)}>Edit pilots</Button
        >
      {/snippet}
      {#if here.length === 0}
        <p class="muted" data-testid="no-event-pilots">Nobody yet.</p>
      {:else}
        <ul class="here" aria-label="Pilots at this event">
          {#each here as pilot (pilot.id)}
            <li>{live.names.pilot(pilot.id)}</li>
          {/each}
        </ul>
      {/if}
    </Card>

    <Card title="Classes" elevation="sm">
      {#snippet actions()}
        <Button size="sm" variant="secondary" onclick={() => (addClassOpen = true)}>
          + Add class
        </Button>
      {/snippet}
      <EventClasses {live} />
    </Card>
  {/if}
</Page>

{#if addClassOpen}
  <ClassRosterDialog {live} onclose={() => (addClassOpen = false)} />
{/if}
{#if pilotsOpen}
  <EventPilotsDialog {live} onclose={() => (pilotsOpen = false)} />
{/if}
{#if bringing}
  <PilotsFromServer
    {session}
    mine={live.pilots}
    onclose={() => (bringing = false)}
    onadded={broughtIn}
  />
{/if}

<Dialog bind:open={editOpen} title="Edit the event" onclose={() => (editError = undefined)}>
  <form class="edit" aria-label="Edit the event" onsubmit={submitEdit}>
    <Field label="Event name" required error={editError}>
      <Input bind:value={edit.name} aria-label="Event name" autocomplete="off" />
    </Field>
    <Field label="Date">
      <Input type="date" bind:value={edit.date} aria-label="Event date" />
    </Field>
    <Field label="Location">
      <Input bind:value={edit.location} aria-label="Event location" autocomplete="off" />
    </Field>
    <Field label="Organizer">
      <Input bind:value={edit.organizer} aria-label="Event organizer" autocomplete="off" />
    </Field>
    <Field label="Description">
      <Input bind:value={edit.description} aria-label="Event description" autocomplete="off" />
    </Field>
  </form>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (editOpen = false)} disabled={editBusy}>Cancel</Button>
    <Button variant="primary" onclick={() => submitEdit()} disabled={editBusy || !edit.name.trim()}>
      {editBusy ? 'Saving…' : 'Save'}
    </Button>
  {/snippet}
</Dialog>

<style>
  .here {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--gf-space-2);
  }
  .here li {
    padding: var(--gf-space-1) var(--gf-space-2);
    border: 1px solid var(--gf-border);
    border-radius: var(--gf-radius-sm);
    background: var(--gf-surface-sunken);
    font-weight: var(--gf-font-weight-semibold);
  }
  .two {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
    gap: var(--gf-space-4);
  }
  .facts {
    margin: 0;
    display: grid;
    gap: var(--gf-space-2);
  }
  .facts div {
    display: grid;
    grid-template-columns: 8rem 1fr;
    gap: var(--gf-space-3);
    align-items: baseline;
  }
  .facts dt {
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .facts dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .facts dd.unset {
    color: var(--gf-text-faint);
  }
  .muted {
    margin: var(--gf-space-3) 0 0;
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .rules {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
    gap: var(--gf-space-4);
  }
  .hidden-submit {
    display: none;
  }
  .rules-state {
    margin: var(--gf-space-2) 0 0;
    min-height: 1.2em;
    font-size: var(--gf-font-size-sm);
    color: var(--gf-success);
  }
  .rules-state .bad {
    color: var(--gf-danger);
  }
  .edit {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-4);
  }
</style>
