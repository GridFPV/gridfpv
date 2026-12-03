<script lang="ts">
  /**
   * ServerOwners — who owns a server, for an owner of it (docs/primitives.md §13.2).
   *
   * An owner makes another account an owner, or removes one. Nobody changes this for
   * themselves, so there is always an owner left. Each change is asked about first.
   */
  import { Badge, Banner, Button, Card, Dialog, InfoTip, Input, toast } from '@gridfpv/components';
  import type { ServerAccount } from '@gridfpv/types';
  import type { PeopleApi } from '../lib/serverPeople.js';

  let {
    api,
    me
  }: {
    api: Pick<PeopleApi, 'serverAccounts' | 'setOwner'>;
    /** The signed-in owner's own account. */
    me: string;
  } = $props();

  let accounts = $state<ServerAccount[] | undefined>(undefined);
  let loadError = $state<string | undefined>(undefined);
  let error = $state<string | undefined>(undefined);
  let busy = $state(false);
  let find = $state('');
  /** The account about to be changed, and to what. */
  let asking = $state<{ account: ServerAccount; owner: boolean } | undefined>(undefined);

  const say = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  async function load() {
    try {
      accounts = await api.serverAccounts();
      loadError = undefined;
    } catch (err) {
      loadError = say(err);
    }
  }
  $effect(() => {
    void load();
  });

  const owners = $derived((accounts ?? []).filter((account) => account.owner));
  const others = $derived.by(() => {
    const word = find.trim().toLowerCase();
    return (accounts ?? []).filter(
      (account) =>
        !account.owner &&
        (word === '' ||
          account.name.toLowerCase().includes(word) ||
          account.clubs.some((club) => club.toLowerCase().includes(word)))
    );
  });
  const anyOthers = $derived((accounts ?? []).some((account) => !account.owner));

  /** Nobody changes this for themselves, whatever was pressed. */
  function ask(account: ServerAccount, owner: boolean) {
    if (account.id !== me) asking = { account, owner };
  }

  async function change() {
    const ask = asking;
    if (!ask || busy) return;
    busy = true;
    error = undefined;
    try {
      await api.setOwner(ask.account.id, ask.owner);
      toast.success(
        ask.owner ? `${ask.account.name} is an owner.` : `${ask.account.name} is not an owner.`
      );
    } catch (err) {
      error = say(err);
    } finally {
      asking = undefined;
      busy = false;
      await load();
    }
  }
</script>

<Card elevation="sm">
  <div class="block" data-testid="server-owners">
    <div class="row">
      <h2>Owners</h2>
      <InfoTip
        text="An owner can see and change everything on this server, in every club. Another owner has to change this for you."
        label="About owners"
      />
    </div>
    {#if loadError}
      <Banner tone="danger" title="The accounts could not be read.">{loadError}</Banner>
    {/if}
    {#if error}<Banner tone="danger"><span data-testid="owners-error">{error}</span></Banner>{/if}
    {#if accounts === undefined}
      {#if !loadError}<p class="muted" role="status">Loading…</p>{/if}
    {:else}
      <ul aria-label="Owners of this server">
        {#each owners as account (account.id)}
          <li data-testid="owner">
            <span class="who">{account.name}</span>
            {#if account.id === me}<Badge tone="neutral">You</Badge>{/if}
            <span class="muted">{account.clubs.join(', ')}</span>
            <span class="grow"></span>
            <span title={account.id === me ? 'Another owner has to do this.' : undefined}>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || account.id === me}
                aria-label="Remove {account.name} as an owner"
                onclick={() => ask(account, false)}>Remove…</Button
              >
            </span>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</Card>

{#if accounts !== undefined && anyOthers}
  <Card elevation="sm">
    <div class="block" data-testid="server-accounts">
      <div class="row">
        <h2>Accounts</h2>
        <span class="grow"></span>
        <label class="visually-hidden" for="find-account">Find an account</label>
        <Input id="find-account" placeholder="Find by name or club" bind:value={find} />
      </div>
      <ul aria-label="Accounts on this server">
        {#each others as account (account.id)}
          <li data-testid="account">
            <span class="who">{account.name}</span>
            <span class="muted">{account.clubs.join(', ')}</span>
            <span class="grow"></span>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label="Make {account.name} an owner"
              onclick={() => ask(account, true)}>Make owner…</Button
            >
          </li>
        {:else}
          <li class="muted" data-testid="no-accounts">Nobody by that name.</li>
        {/each}
      </ul>
    </div>
  </Card>
{/if}

{#if asking}
  {@const ask = asking}
  <Dialog
    open={true}
    title={ask.owner
      ? `Make ${ask.account.name} an owner?`
      : `Remove ${ask.account.name} as an owner?`}
    onclose={() => (asking = undefined)}
  >
    {#if ask.owner}
      <p>{ask.account.name} will be able to see and change everything on this server.</p>
    {:else}
      <p>{ask.account.name} keeps their account and their clubs.</p>
    {/if}
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (asking = undefined)}>Cancel</Button>
      <Button variant={ask.owner ? 'primary' : 'danger'} disabled={busy} onclick={change}
        >{ask.owner ? 'Make owner' : 'Remove'}</Button
      >
    {/snippet}
  </Dialog>
{/if}

<style>
  .block {
    display: grid;
    gap: var(--gf-space-3);
  }
  h2 {
    margin: 0;
    font-size: var(--gf-font-size-lg);
  }
  p {
    margin: 0;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gf-space-2) var(--gf-space-3);
    padding: var(--gf-space-2) 0;
    border-top: 1px solid var(--gf-border);
  }
  .grow {
    flex: 1;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gf-space-2);
  }
  .who {
    font-weight: var(--gf-font-weight-bold);
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--gf-text-muted);
    font-size: var(--gf-font-size-sm);
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
