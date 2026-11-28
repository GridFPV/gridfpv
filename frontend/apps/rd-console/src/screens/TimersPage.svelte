<script lang="ts">
  /**
   * TimersPage — the app-level **Timers** page (Home › Timers).
   *
   * The list of timers the Director knows. Each row shows the timer's name and address,
   * whether the Director is connected to it, what is wrong when it is not (the Director's
   * own sentence), how many seats it reports and how well its clock is known. A timer is
   * added in a dialog and removed with a two-step button. **Settings** opens the timer's own
   * page.
   *
   * A timer's name is Grid's own and a person can change it (**Rename**). The name the timer
   * gives itself, the one it announces on the network, is shown under it and never changes
   * here.
   *
   * With more than one timer, each has a **part** (docs/primitives.md §12.1): the primary at
   * the start/finish, an alternate that backs it up, or a split gate. The part is picked on
   * the timer's row and saved straight away, into the timing profile in use. The
   * **Timing** card above the list holds the profiles, the split gates and the speed traps.
   *
   * Under the list, **Found on the network** shows the timers that advertise themselves and
   * are not added yet. Each has an Add button that adds it in one click, with the name the
   * timer gives itself and the address it was found at. It can be renamed afterwards.
   *
   * The Director holds the connection to each timer and there is no change feed for them, so
   * this page reads both lists again every {@link TIMER_POLL_MS} while it is open.
   */
  import {
    Banner,
    Button,
    Card,
    Dialog,
    Field,
    Input,
    Select,
    StatusPill,
    toast
  } from '@gridfpv/components';
  import type {
    AdapterId,
    CreateTimerRequest,
    DiscoveredTimer,
    TimerKind,
    TimerView,
    TimingProfileRequest,
    TimingProfiles
  } from '@gridfpv/types';
  import Page from '../Page.svelte';
  import ConfirmButton from '../lib/ConfirmButton.svelte';
  import TimingCard from './TimingCard.svelte';
  import {
    emptyProfile,
    followTrouble,
    profileInUse,
    roleOf,
    roleValue,
    setRole
  } from '../lib/timing.js';
  import type { Session } from '../lib/session.svelte.js';
  import {
    clockSentence,
    controlTrouble,
    timerProblems,
    notAddedYet,
    seatCount,
    seatCountSentence,
    TIMER_KINDS,
    TIMER_POLL_MS
  } from '../lib/timers.js';

  let {
    session,
    ontune
  }: {
    session: Session;
    /** Open a timer's own settings. */
    ontune?: (timer: AdapterId) => void;
  } = $props();

  /** The list, or `undefined` before the first read lands. */
  let timers = $state.raw<TimerView[] | undefined>(undefined);
  /** Why the last read failed. Cleared by the next good one. */
  let loadError = $state<string | undefined>(undefined);

  async function loadTimers() {
    try {
      timers = await session.listTimers();
      loadError = undefined;
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    }
  }

  /** The timers found on the network, or `undefined` before the first read lands. */
  let found = $state.raw<DiscoveredTimer[] | undefined>(undefined);
  /** Why the last read of them failed. Cleared by the next good one. */
  let foundError = $state<string | undefined>(undefined);
  /** The found timers a person can still add. */
  const toAdd = $derived(found ? notAddedYet(found) : undefined);

  async function loadFound() {
    try {
      found = await session.listDiscoveredTimers();
      foundError = undefined;
    } catch (e) {
      foundError = e instanceof Error ? e.message : String(e);
    }
  }

  // ── Each timer's part ──────────────────────────────────────────────────────
  /** The timing profiles, or `undefined` before the first read lands. */
  let timing = $state.raw<TimingProfiles | undefined>(undefined);
  /** The profile in use: the one a timer's part is saved into. */
  const inUse = $derived(profileInUse(timing));
  /** Why the last change to the timing was refused, in the Director's words. */
  let timingError = $state<string | undefined>(undefined);
  /** True while a change to the timing is being saved. */
  let timingSaving = $state(false);
  /**
   * Counts the changes tried. The part pickers are drawn again after each one, so a
   * picker whose change was refused goes back to showing the part the timer has.
   */
  let timingTries = $state(0);

  async function loadTiming() {
    try {
      const read = await session.getTiming();
      // The page reads every couple of seconds; only a real change is passed on, so a
      // field being typed in is not redrawn under the cursor.
      if (JSON.stringify(read) !== JSON.stringify(timing)) timing = read;
    } catch {
      // Keep what we have. The timers list says when the Director cannot be reached.
    }
  }

  /**
   * Run one change to the timing and read it back. A refusal is shown above the list in
   * the Director's own words.
   */
  async function changeTiming(change: () => Promise<unknown>) {
    if (timingSaving) return;
    timingSaving = true;
    timingError = undefined;
    try {
      await change();
    } catch (err) {
      timingError = err instanceof Error ? err.message : String(err);
    } finally {
      timingSaving = false;
      await loadTiming();
      timingTries += 1;
    }
  }

  /** Save the profile in use as `next`. With no profile yet, the first one is made. */
  function saveProfile(next: TimingProfileRequest) {
    const id = inUse?.id;
    return changeTiming(() =>
      id === undefined ? session.createTimingProfile(next) : session.updateTimingProfile(id, next)
    );
  }

  /** Give a timer a part. The first part ever given makes a profile called Default. */
  function choosePart(timer: AdapterId, value: string) {
    const { id: _id, ...now } = inUse ?? { id: '', ...emptyProfile('Default') };
    return saveProfile(setRole(now, timer, value));
  }

  /** Read every list. Each stands alone: one failing does not hide the others. */
  async function load() {
    await Promise.all([loadTimers(), loadFound(), loadTiming()]);
  }

  // Read now, then every couple of seconds until the page closes.
  $effect(() => {
    void load();
    const poll = setInterval(() => void load(), TIMER_POLL_MS);
    return () => clearInterval(poll);
  });

  // ── Add a timer ────────────────────────────────────────────────────────────
  // The dialog is mounted only while open, so a closed copy never sits in the page.
  let addOpen = $state(false);
  let name = $state('');
  let address = $state('');
  let kind = $state<TimerKind>('Oft');
  const kindInfo = $derived(TIMER_KINDS.find((choice) => choice.kind === kind) ?? TIMER_KINDS[0]);
  let saving = $state(false);
  let formError = $state<string | undefined>(undefined);

  function openAdd() {
    name = '';
    address = '';
    formError = undefined;
    addOpen = true;
  }

  async function submit(e?: Event) {
    e?.preventDefault();
    if (saving) return;
    formError = undefined;
    // The Director checks the name and the address and answers in a sentence; that sentence
    // is shown as it is, so the rule lives in one place.
    const request: CreateTimerRequest = { name: name.trim(), kind, address: address.trim() };
    saving = true;
    try {
      const created = await session.createTimer(request);
      if (!created) return;
      addOpen = false;
      toast.success(`Added “${created.name}”.`);
      await load();
    } catch (err) {
      formError = err instanceof Error ? err.message : String(err);
    } finally {
      saving = false;
    }
  }

  // ── Add a timer found on the network ───────────────────────────────────────
  /** The address of the found timer being added right now. */
  let addingFound = $state<string | undefined>(undefined);
  /** Why the last one-click add failed, in the Director's words. */
  let addFoundError = $state<string | undefined>(undefined);

  async function addFound(timer: DiscoveredTimer) {
    if (addingFound) return;
    addingFound = timer.address;
    addFoundError = undefined;
    try {
      const created = await session.createTimer({
        name: timer.name,
        kind: 'Oft',
        address: timer.address,
        // The timer's own id, so it is followed if its address changes later.
        ...(timer.id === undefined ? {} : { own_id: timer.id })
      });
      if (!created) return;
      toast.success(`Added “${created.name}”.`);
      await load();
    } catch (err) {
      addFoundError = err instanceof Error ? err.message : String(err);
    } finally {
      addingFound = undefined;
    }
  }

  // ── Rename a timer ─────────────────────────────────────────────────────────
  // The name is Grid's own: what people see in every list. The timer is not told.
  /** The timer being renamed, while the dialog is open. */
  let renaming = $state.raw<TimerView | undefined>(undefined);
  let newName = $state('');
  let renameSaving = $state(false);
  let renameError = $state<string | undefined>(undefined);

  function openRename(view: TimerView) {
    renaming = view;
    newName = view.timer.name;
    renameError = undefined;
  }

  async function submitRename(e?: Event) {
    e?.preventDefault();
    if (renameSaving || !renaming) return;
    renameError = undefined;
    renameSaving = true;
    try {
      // The Director checks the name and answers in a sentence, shown as it is.
      const renamed = await session.renameTimer(renaming.timer.id, newName.trim());
      if (!renamed) return;
      renaming = undefined;
      toast.success(`Renamed to “${renamed.name}”.`);
      await load();
    } catch (err) {
      renameError = err instanceof Error ? err.message : String(err);
    } finally {
      renameSaving = false;
    }
  }

  // ── Remove a timer ─────────────────────────────────────────────────────────
  let removing = $state<string | undefined>(undefined);

  async function remove(view: TimerView) {
    if (removing) return;
    removing = view.timer.id;
    try {
      if (!(await session.deleteTimer(view.timer.id))) return;
      toast.success(`Removed “${view.timer.name}”.`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      removing = undefined;
    }
  }
</script>

<Page
  title="Timers"
  help="seats"
  lede="The timing gates Grid listens to. A timer found on the network is added with one click."
>
  {#snippet actions()}
    <Button variant="primary" onclick={openAdd}>+ Add timer</Button>
  {/snippet}
  <div class="page-inner">
    {#if loadError}
      <Banner tone="danger" title="The timers could not be read.">{loadError}</Banner>
    {/if}

    {#if timingError}
      <div data-testid="timing-problem">
        <Banner
          tone="danger"
          title="The timing was not changed."
          ondismiss={() => (timingError = undefined)}>{timingError}</Banner
        >
      </div>
    {/if}

    {#if timers && timers.length > 0 && timing}
      <TimingCard
        {timing}
        {timers}
        busy={timingSaving}
        onsave={saveProfile}
        oncreate={(name) => changeTiming(() => session.createTimingProfile(emptyProfile(name)))}
        onuse={(id) => changeTiming(() => session.useTimingProfile(id))}
        ondelete={(id) => changeTiming(() => session.deleteTimingProfile(id))}
      />
    {/if}

    <Card elevation="sm">
      <div class="wrap">
        {#if timers === undefined}
          {#if !loadError}<p class="muted" role="status">Loading…</p>{/if}
        {:else if timers.length === 0}
          <p class="muted">No timer is added yet. Heats can still be run on the bench seats.</p>
        {:else}
          <ul class="timers" aria-label="Timers">
            {#each timers as view (view.timer.id)}
              {@const status = view.status}
              {@const control = controlTrouble(view.timer, status)}
              {@const follow = followTrouble(view.timer.name, status)}
              {@const part = roleValue(roleOf(inUse, view.timer.id))}
              <li class="timer" aria-label={view.timer.name}>
                <div class="main">
                  <div class="headline">
                    <span class="name">{view.timer.name}</span>
                    {#if status.connected}
                      <StatusPill status="Connected" label="Connected" size="sm" />
                    {:else}
                      <StatusPill status="Disconnected" label="Not connected" size="sm" />
                    {/if}
                  </div>
                  <span class="address">{view.timer.address}</span>
                  {#if view.timer.own_id}
                    <span class="own-name" data-testid="own-name">
                      Calls itself <span class="address">{view.timer.own_id}</span>
                    </span>
                  {/if}
                  {#if !status.connected && status.problem}
                    <p class="problem" data-testid="timer-problem">{status.problem}</p>
                  {/if}
                  {#if control}
                    <p class="problem" data-testid="timer-control">
                      {control.trouble} Grid cannot change this timer.
                      {#if control.page}
                        <a href={control.page} target="_blank" rel="noreferrer"
                          >Open the timer's page</a
                        > to give control to Grid.
                      {:else}
                        Give control to Grid on the timer's own page.
                      {/if}
                    </p>
                  {/if}
                  {#if follow}
                    <p class="problem" data-testid="timer-follow" title={follow.detail}>
                      {follow.trouble}
                    </p>
                  {/if}
                  {#each timerProblems(view.timer.name, status) as problem (problem.code)}
                    <p class="problem" data-testid="timer-reported" title={problem.detail}>
                      {problem.trouble}
                    </p>
                  {/each}
                  <p class="facts">
                    <span data-fact="seats">{seatCountSentence(status)}</span>
                    <span aria-hidden="true">·</span>
                    <span data-fact="clock">{clockSentence(status.clock_error_micros)}</span>
                    {#if status.manage_url}
                      <span aria-hidden="true">·</span>
                      <a
                        class="page-link"
                        data-fact="page"
                        href={status.manage_url}
                        target="_blank"
                        rel="noreferrer"
                        title="Network, wiring and firmware are set on the timer's own page."
                        >Timer page</a
                      >
                    {/if}
                  </p>
                </div>
                <div class="actions">
                  {#if timing}
                    <div
                      class="part"
                      title="Primary: the start/finish, and the default timer of a new heat. Alternate: backs the primary up at the same gate. Split: another gate on the course."
                    >
                      {#key timingTries}
                        <Select
                          value={part}
                          aria-label="Part of {view.timer.name}"
                          disabled={timingSaving}
                          onchange={(e: Event) =>
                            void choosePart(
                              view.timer.id,
                              (e.currentTarget as HTMLSelectElement).value
                            )}
                        >
                          <option value="none">No part</option>
                          <option value="primary">Primary</option>
                          {#if inUse?.primary !== undefined && inUse.primary !== view.timer.id}
                            <option value="alternate">Alternate</option>
                            {#each inUse.splits as gate, index (gate.name)}
                              <option value="split:{index}">{gate.name}</option>
                            {/each}
                            <option value="split:new">New split gate</option>
                          {/if}
                        </Select>
                      {/key}
                    </div>
                  {/if}
                  {#if ontune && view.timer.kind === 'Oft'}
                    <Button
                      variant="secondary"
                      title="Settings of {view.timer.name}"
                      onclick={() => ontune(view.timer.id)}>Settings</Button
                    >
                  {/if}
                  <Button
                    variant="secondary"
                    title="Rename {view.timer.name}"
                    onclick={() => openRename(view)}>Rename</Button
                  >
                  <ConfirmButton
                    variant="danger"
                    disabled={removing === view.timer.id}
                    title="Remove {view.timer.name}"
                    onconfirm={() => remove(view)}>Remove</ConfirmButton
                  >
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </Card>

    <Card elevation="sm" title="Found on the network">
      <div class="wrap found">
        {#if foundError}
          <Banner tone="danger" title="The network could not be searched for timers.">
            {foundError}
          </Banner>
        {/if}
        {#if addFoundError}
          <div data-testid="found-problem">
            <Banner
              tone="danger"
              title="The timer was not added."
              ondismiss={() => (addFoundError = undefined)}>{addFoundError}</Banner
            >
          </div>
        {/if}
        {#if toAdd === undefined}
          {#if !foundError}<p class="muted" role="status">Looking for timers…</p>{/if}
        {:else if toAdd.length === 0}
          <p class="muted" data-testid="found-none">
            Timers that announce themselves on the network show up here, and a timer can always be
            added by its address.
          </p>
        {:else}
          <ul class="timers" aria-label="Found on the network">
            {#each toAdd as timer (timer.address)}
              <li class="timer" aria-label={timer.name}>
                <div class="main">
                  <span class="name">{timer.name}</span>
                  <span class="address">{timer.address}</span>
                  {#if timer.seats !== undefined}
                    <p class="facts"><span data-fact="seats">{seatCount(timer.seats)}</span></p>
                  {/if}
                </div>
                <div class="actions">
                  <Button
                    variant="secondary"
                    title="Add {timer.name}"
                    disabled={addingFound !== undefined}
                    onclick={() => void addFound(timer)}
                  >
                    {addingFound === timer.address ? 'Adding…' : 'Add'}
                  </Button>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </Card>
  </div>
</Page>

{#if addOpen}
  <Dialog open={true} title="Add timer" onclose={() => (addOpen = false)}>
    <form class="form" aria-label="Add timer" onsubmit={submit}>
      <Field label="Name" required hint="What people will call it, like Gate.">
        <Input bind:value={name} placeholder="e.g. Gate" aria-label="Name" autocomplete="off" />
      </Field>
      <Field label="Kind of timer" hint={kindInfo.hint}>
        <Select bind:value={kind} aria-label="Kind of timer">
          {#each TIMER_KINDS as choice (choice.kind)}
            <option value={choice.kind}>{choice.label}</option>
          {/each}
        </Select>
      </Field>
      <Field
        label="Address"
        required
        hint="The timer's address and port. The port is {kindInfo.port} unless it was changed."
      >
        <Input
          bind:value={address}
          placeholder="192.168.1.50:{kindInfo.port}"
          aria-label="Address"
          autocomplete="off"
          spellcheck="false"
        />
      </Field>
      {#if formError}
        <Banner tone="danger">{formError}</Banner>
      {/if}
    </form>
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (addOpen = false)} disabled={saving}>Cancel</Button>
      <Button variant="primary" onclick={() => submit()} disabled={saving}>
        {saving ? 'Adding…' : 'Add timer'}
      </Button>
    {/snippet}
  </Dialog>
{/if}

{#if renaming}
  <Dialog open={true} title="Rename timer" onclose={() => (renaming = undefined)}>
    <form class="form" aria-label="Rename timer" onsubmit={submitRename}>
      <Field
        label="Name"
        required
        hint={renaming.timer.own_id
          ? `What people will call it. The timer still calls itself ${renaming.timer.own_id}.`
          : 'What people will call it, like Gate.'}
      >
        <Input bind:value={newName} aria-label="Name" autocomplete="off" />
      </Field>
      {#if renameError}
        <Banner tone="danger">{renameError}</Banner>
      {/if}
    </form>
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (renaming = undefined)} disabled={renameSaving}>
        Cancel
      </Button>
      <Button variant="primary" onclick={() => submitRename()} disabled={renameSaving}>
        {renameSaving ? 'Saving…' : 'Save name'}
      </Button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .page-inner {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-4);
  }
  .wrap {
    padding: var(--gf-space-2);
  }
  .found {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-3);
  }
  .muted {
    margin: 0;
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .timers {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-2);
  }
  .timer {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--gf-space-4);
    padding: var(--gf-space-3);
    border: 1px solid var(--gf-border);
    border-radius: var(--gf-radius-sm);
    background: var(--gf-surface-sunken);
  }
  .main {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-1);
    min-width: 0;
  }
  .headline {
    display: flex;
    align-items: center;
    gap: var(--gf-space-3);
    flex-wrap: wrap;
  }
  .name {
    font-weight: var(--gf-font-weight-semibold);
    font-size: var(--gf-font-size-md);
    overflow-wrap: anywhere;
  }
  .own-name {
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .address {
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .problem {
    margin: 0;
    color: var(--gf-danger);
    font-size: var(--gf-font-size-sm);
    overflow-wrap: anywhere;
  }
  .problem a,
  .page-link {
    color: var(--gf-accent);
  }
  .facts {
    margin: 0;
    display: flex;
    gap: var(--gf-space-2);
    flex-wrap: wrap;
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .actions {
    display: flex;
    align-items: center;
    gap: var(--gf-space-2);
    flex-shrink: 0;
  }
  .part {
    width: 10.5rem;
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-4);
  }
</style>
