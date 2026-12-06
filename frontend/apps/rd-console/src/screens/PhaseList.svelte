<script lang="ts">
  /**
   * PhaseList — every phase of the event as a tree: a phase that holds phases, with its
   * heats indented beneath it. Each row shows the phase's name and where it stands. A heat
   * also shows its lineup, and a button that opens its Run view. Each row names the format
   * in force. A phase that holds phases has "+ Heat", which adds a heat under it, and a
   * phase with nothing raced and nothing beneath it can be removed.
   *
   * The rulings on a heat or a phase are made here too, each one a person's decision sent to
   * the Director as a fact:
   *
   * - **Lock** makes a phase's results official; **Unlock** is offered on the phase that
   *   carries the lock. A locked phase shows its ranking but takes no ruling.
   * - **Reopen heat** undoes the director calling a heat done.
   * - Under "Ranking": **Set position** for a pilot in a heat (and **Clear position**; a
   *   position set by hand carries a marker), and **Disqualify** / **Reinstate** a pilot in
   *   any phase.
   * - A pilot who reached a phase's false start limit is shown in a notice with a Disqualify
   *   button. Grid only proposes it.
   *
   * A refusal is shown in the Director's own words.
   */
  import { Badge, Banner, Button } from '@gridfpv/components';
  import type {
    Command,
    EventView,
    PhaseId,
    PhaseView,
    PilotId,
    ProtocolError
  } from '@gridfpv/types';
  import ErrorBanner from '../lib/ErrorBanner.svelte';
  import ConfirmButton from '../lib/ConfirmButton.svelte';
  import { toProtocolError, type EventLive } from '../lib/eventLive.svelte.js';
  import { lockRefusal } from '../lib/marshal.js';
  import type { Names } from '../lib/names.js';
  import { hasRanking, openProposals, positionChoices, proposalSentence } from '../lib/rulings.js';
  import DisqualifyDialog from './DisqualifyDialog.svelte';
  import SetPositionDialog from './SetPositionDialog.svelte';
  import {
    isHeat,
    PHASE_STATUS_LABELS,
    phaseStatus,
    phaseRemovable,
    phaseTree,
    racesOfHeat,
    type PhaseStatus
  } from '../lib/phases.js';

  let {
    view,
    names,
    live,
    onrun,
    onaddheat,
    onedit = undefined,
    onsignup = undefined,
    root = undefined,
    heatsOf = undefined,
    emptyNote = true,
    topHeats = false,
    subject = undefined
  }: {
    /**
     * Show one phase's own heats and nothing deeper. The phase itself is not a row: its
     * buttons and its ranking sit above the heats, since the page already names it. Phases
     * inside it are not shown; the phase's page lists those apart.
     */
    heatsOf?: PhaseId | undefined;
    /** With `heatsOf`: say so when the phase has no heats. Off for a phase that never will. */
    emptyNote?: boolean;
    /** Show one phase and everything beneath it, in place of the whole event. */
    root?: PhaseId | undefined;
    /** Show only the heats that stand alone at the top of the event, under no phase. */
    topHeats?: boolean;
    /**
     * The phase the page is about. Its Edit, Sign-up, Lock, Unlock and Remove are left out
     * here, because the page shows them at the top.
     */
    subject?: PhaseId | undefined;
    view: EventView;
    names: Names;
    /** The live event, to send rulings through. */
    live: Pick<EventLive, 'send'>;
    /** Open the Run view for a heat. */
    onrun: (heat: PhaseView['def']['id']) => void;
    /** Add a heat under a phase. Left out, the rows offer no "+ Heat". */
    onaddheat?: (under: PhaseId) => void;
    /** Edit a phase or a heat: its name, its format, where it sits. Left out, no "Edit". */
    onedit?: ((phase: PhaseId) => void) | undefined;
    /** Set up pilot sign-up for a phase that holds heats. */
    onsignup?: ((phase: PhaseId) => void) | undefined;
  } = $props();

  const removable = (phase: PhaseView): boolean => phaseRemovable(view, phase);
  /**
   * Whether this row's own buttons (Edit, Sign-up, Lock, Unlock, Remove) are drawn here.
   * Not for the page's subject: its page draws them at the top, outside this box.
   */
  const ownsButtons = (phase: PhaseView): boolean => phase.def.id !== subject;

  const rows = $derived(
    topHeats
      ? phaseTree(view.phases).filter((row) => row.depth === 0 && isHeat(row.phase.def))
      : heatsOf !== undefined
        ? view.phases
            .filter((phase) => phase.def.parent === heatsOf && isHeat(phase.def))
            .map((phase) => ({ phase, depth: 0 }))
        : phaseTree(view.phases, root)
  );
  /** The phase whose heats these are, when the list is one phase's. */
  const own = $derived(
    heatsOf === undefined ? undefined : view.phases.find((phase) => phase.def.id === heatsOf)
  );

  /** The proposals about the phases shown here. Another page shows the rest. */
  const proposals = $derived(
    openProposals(view).filter(
      (proposal) =>
        proposal.phase === heatsOf || rows.some((row) => row.phase.def.id === proposal.phase)
    )
  );

  let busy = $state(false);
  let error = $state<ProtocolError | undefined>(undefined);
  /** The pilot and phase the disqualify dialog is open for. */
  let disqualifying = $state<{ phase: PhaseId; pilot: PilotId } | undefined>(undefined);
  /** The pilot and heat the set-position dialog is open for. */
  let positioning = $state<{ heat: PhaseView; pilot: PilotId; current: number } | undefined>(
    undefined
  );

  /** Send one ruling. A refusal lands in the banner in the Director's words. */
  async function act(command: Command) {
    if (busy) return;
    busy = true;
    error = undefined;
    try {
      await live.send(command);
    } catch (e) {
      error = toProtocolError(e);
    } finally {
      busy = false;
    }
  }

  /** Lock a phase, unless a race beneath it holds the lock up: then say which, by name. */
  function lock(phase: PhaseId) {
    const held = view ? lockRefusal(view, names, phase) : undefined;
    if (held) {
      error = { code: 'Refused', message: held };
      return;
    }
    void act({ Record: { PhaseLocked: { phase } } });
  }

  // The dialogs show a failure themselves, so these are not caught here.
  async function disqualify(reason: string | undefined, keepPlaceEmpty: boolean) {
    if (!disqualifying) return;
    const done = await live.send({
      Record: {
        Disqualified: {
          phase: disqualifying.phase,
          pilot: disqualifying.pilot,
          ...(reason === undefined ? {} : { reason }),
          keep_place_empty: keepPlaceEmpty
        }
      }
    });
    if (done) disqualifying = undefined;
  }

  async function setPosition(position: number, note: string | undefined) {
    if (!positioning) return;
    const done = await live.send({
      Record: {
        PositionSet: {
          heat: positioning.heat.def.id,
          pilot: positioning.pilot,
          position,
          ...(note === undefined ? {} : { note })
        }
      }
    });
    if (done) positioning = undefined;
  }

  const TONES: Record<PhaseStatus, 'neutral' | 'accent' | 'success' | 'warn' | 'info'> = {
    waiting: 'neutral',
    ready: 'accent',
    racing: 'warn',
    complete: 'success',
    locked: 'info'
  };
</script>

{#snippet buttons(phase: PhaseView, status: PhaseStatus, heat: boolean)}
  {#if !heat && onaddheat && !phase.locked}
    <Button
      size="sm"
      variant="secondary"
      aria-label="Add a heat under {phase.def.label}"
      onclick={() => onaddheat(phase.def.id)}>+ Heat</Button
    >
  {/if}
  {#if !heat && onsignup && !phase.locked && !phase.signup && ownsButtons(phase)}
    <Button
      size="sm"
      variant="ghost"
      title="Let pilots put themselves into heats of this phase"
      aria-label="Set up pilot sign-up for {phase.def.label}"
      onclick={() => onsignup(phase.def.id)}>Sign-up</Button
    >
  {/if}
  {#if onedit && !phase.locked && ownsButtons(phase)}
    <Button
      size="sm"
      variant="ghost"
      aria-label="Edit {phase.def.label}"
      onclick={() => onedit(phase.def.id)}>Edit</Button
    >
  {/if}
  {#if removable(phase) && ownsButtons(phase)}
    <ConfirmButton
      size="sm"
      variant="danger"
      disabled={busy}
      title="Remove {phase.def.label}"
      onconfirm={() => act({ Record: { PhaseRemoved: { phase: phase.def.id } } })}
      >Remove</ConfirmButton
    >
  {/if}
  {#if !ownsButtons(phase)}
    {#if heat && !phase.locked && phase.director_done}
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        aria-label="Reopen {phase.def.label}"
        onclick={() => act({ Record: { HeatReopened: { heat: phase.def.id } } })}
        >Reopen heat</Button
      >
    {/if}
  {:else if phase.locked_here}
    <Button
      size="sm"
      variant="ghost"
      disabled={busy}
      aria-label="Unlock {phase.def.label}"
      onclick={() => act({ Record: { PhaseUnlocked: { phase: phase.def.id } } })}>Unlock</Button
    >
  {:else if !phase.locked}
    {#if heat && phase.director_done}
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        aria-label="Reopen {phase.def.label}"
        onclick={() => act({ Record: { HeatReopened: { heat: phase.def.id } } })}
        >Reopen heat</Button
      >
    {/if}
    <Button
      size="sm"
      variant="ghost"
      disabled={busy}
      title="Make the results official. Rulings are refused until it is unlocked."
      aria-label="Lock {phase.def.label}"
      onclick={() => lock(phase.def.id)}>Lock</Button
    >
  {/if}
  {#if heat}
    {#if status === 'ready' || status === 'racing'}
      <Button
        size="sm"
        variant="primary"
        aria-label="Run {phase.def.label}"
        onclick={() => onrun(phase.def.id)}>Run</Button
      >
    {:else if racesOfHeat(view, phase.def.id).length > 0 || status === 'complete'}
      <Button
        size="sm"
        variant="ghost"
        aria-label="View {phase.def.label}"
        onclick={() => onrun(phase.def.id)}>View</Button
      >
    {/if}
  {/if}
{/snippet}

{#snippet ranking(phase: PhaseView, heat: boolean)}
  {#if hasRanking(phase)}
    <details class="rulings">
      <summary aria-label="Ranking of {phase.def.label}">Ranking</summary>
      {#if phase.locked}
        <p class="locked-note">
          Locked. The results are official and take no ruling until
          {phase.locked_here ? 'it is' : 'the phase above is'} unlocked.
        </p>
      {/if}
      <ol class="ranking" aria-label="Ranking of {phase.def.label}">
        {#each phase.ranking as placed (placed.pilot)}
          {@const callsign = names.pilot(placed.pilot)}
          <li>
            <span class="place">{placed.position}</span>
            <span class="who">{callsign}</span>
            {#if placed.position_set}
              <span title="The director set this position by hand.">
                <Badge tone="violet">Set by hand</Badge>
              </span>
            {/if}
            {#if placed.disqualified}<Badge tone="danger">Disqualified</Badge>{/if}
            {#if !placed.flew}<Badge tone="neutral">Did not fly</Badge>{/if}
            {#if !phase.locked}
              <span class="rank-actions">
                {#if heat}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label="Set the position of {callsign} in {phase.def.label}"
                    onclick={() =>
                      (positioning = {
                        heat: phase,
                        pilot: placed.pilot,
                        current: placed.position
                      })}>Set position</Button
                  >
                  {#if placed.position_set}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label="Clear the position of {callsign} in {phase.def.label}"
                      onclick={() =>
                        act({
                          Record: {
                            PositionCleared: { heat: phase.def.id, pilot: placed.pilot }
                          }
                        })}>Clear position</Button
                    >
                  {/if}
                {/if}
                {#if placed.disqualified}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label="Reinstate {callsign} in {phase.def.label}"
                    onclick={() =>
                      act({
                        Record: { Reinstated: { phase: phase.def.id, pilot: placed.pilot } }
                      })}>Reinstate</Button
                  >
                {:else}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label="Disqualify {callsign} from {phase.def.label}"
                    onclick={() => (disqualifying = { phase: phase.def.id, pilot: placed.pilot })}
                    >Disqualify</Button
                  >
                {/if}
              </span>
            {/if}
          </li>
        {/each}
      </ol>
    </details>
  {/if}
{/snippet}

<ErrorBanner {error} ondismiss={() => (error = undefined)} />

{#each proposals as proposal (`${proposal.phase}/${proposal.pilot}`)}
  <Banner tone="warn" title={proposalSentence(names, proposal)}>
    Nothing happens unless you decide it.
    {#snippet actions()}
      <Button
        size="sm"
        variant="danger"
        aria-label="Disqualify {names.pilot(proposal.pilot)} from {names.phase(proposal.phase)}"
        onclick={() => (disqualifying = { phase: proposal.phase, pilot: proposal.pilot })}
        >Disqualify</Button
      >
    {/snippet}
  </Banner>
{/each}

{#if own}
  <div class="own">
    {#if ownsButtons(own) || (onaddheat && !own.locked)}
      <span class="action own-actions" role="group" aria-label="{own.def.label}: heats">
        {@render buttons(own, phaseStatus(own, view), false)}
      </span>
    {/if}
    {@render ranking(own, false)}
  </div>
  {#if rows.length === 0 && emptyNote}
    <p class="none" data-testid="no-heats">No heats in this phase yet.</p>
  {/if}
{/if}

<ul class="phases" aria-label={own ? `Heats of ${own.def.label}` : 'Phases'}>
  {#each rows as { phase, depth } (phase.def.id)}
    {@const status = phaseStatus(phase, view)}
    {@const heat = isHeat(phase.def)}
    <li class="phase" class:heat style="--depth: {depth}">
      <div class="head">
        <span class="label">{phase.def.label}</span>
        <Badge tone={TONES[status]} dot={status === 'racing'}>{PHASE_STATUS_LABELS[status]}</Badge>
        {#if phase.format}
          <span class="format" title={phase.def.format ? undefined : 'From the phase above'}>
            {phase.format.name}
          </span>
        {/if}
        <span class="action">
          {@render buttons(phase, status, heat)}
        </span>
      </div>
      {#if heat && phase.lineup.length > 0}
        <ol class="lineup" aria-label="Lineup of {phase.def.label}">
          {#each phase.lineup as seat, index (index)}
            <li class:pending={typeof seat.who === 'string' || 'Waiting' in seat.who}>
              <span class="seat">{names.seat(seat.adapter, seat.seat, index)}</span>
              <span class="who">{names.seatWho(seat.who, seat.adapter, seat.seat, index)}</span>
            </li>
          {/each}
        </ol>
      {/if}
      {@render ranking(phase, heat)}
    </li>
  {/each}
</ul>

{#if disqualifying}
  <DisqualifyDialog
    callsign={names.pilot(disqualifying.pilot)}
    phaseLabel={names.phase(disqualifying.phase)}
    ondisqualify={disqualify}
    onclose={() => (disqualifying = undefined)}
  />
{/if}
{#if positioning}
  <SetPositionDialog
    callsign={names.pilot(positioning.pilot)}
    heatLabel={positioning.heat.def.label}
    positions={positionChoices(positioning.heat)}
    current={positioning.current}
    onset={setPosition}
    onclose={() => (positioning = undefined)}
  />
{/if}

<style>
  .format {
    font-size: var(--gf-font-size-sm);
    color: var(--gf-text-muted);
  }
  .own {
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-2);
    margin-bottom: var(--gf-space-3);
  }
  .own-actions {
    margin-left: 0;
    flex-wrap: wrap;
  }
  .none {
    margin: 0;
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .phases {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-2);
  }
  .phase {
    margin-left: calc(var(--depth) * var(--gf-space-6));
    padding: var(--gf-space-2) var(--gf-space-3);
    border: 1px solid var(--gf-border-subtle);
    border-left: 3px solid var(--gf-border-strong);
    border-radius: var(--gf-radius-sm);
    background: var(--gf-surface-sunken);
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-2);
  }
  .phase.heat {
    border-left-color: var(--gf-accent);
    background: var(--gf-surface);
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--gf-space-3);
    flex-wrap: wrap;
  }
  .label {
    font-weight: var(--gf-font-weight-semibold);
    overflow-wrap: anywhere;
  }
  .action {
    margin-left: auto;
    display: flex;
    gap: var(--gf-space-1);
    align-items: center;
  }
  .rulings summary {
    cursor: pointer;
    font-size: var(--gf-font-size-sm);
    color: var(--gf-text-secondary);
  }
  .locked-note {
    margin: var(--gf-space-2) 0 0;
    font-size: var(--gf-font-size-sm);
    color: var(--gf-text-muted);
  }
  .ranking {
    list-style: none;
    margin: var(--gf-space-2) 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--gf-space-1);
    font-size: var(--gf-font-size-sm);
  }
  .ranking li {
    display: flex;
    align-items: center;
    gap: var(--gf-space-2);
    flex-wrap: wrap;
  }
  .place {
    min-width: 1.5rem;
    font-family: var(--gf-font-mono);
    font-weight: var(--gf-font-weight-bold);
    color: var(--gf-text-muted);
  }
  .who {
    font-weight: var(--gf-font-weight-semibold);
  }
  .rank-actions {
    margin-left: auto;
    display: flex;
    gap: var(--gf-space-1);
    flex-wrap: wrap;
  }
  .lineup {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--gf-space-1) var(--gf-space-4);
    font-size: var(--gf-font-size-sm);
  }
  .lineup li {
    display: flex;
    gap: var(--gf-space-2);
    align-items: baseline;
  }
  .seat {
    font-size: var(--gf-font-size-xs);
    text-transform: uppercase;
    letter-spacing: var(--gf-tracking-caps);
    color: var(--gf-text-muted);
  }
  .pending .who {
    color: var(--gf-text-muted);
    font-style: italic;
  }
  @media (max-width: 36rem) {
    .phase {
      margin-left: calc(var(--depth) * var(--gf-space-3));
    }
  }
</style>
