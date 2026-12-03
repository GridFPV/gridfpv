/**
 * Who owns a server (docs/primitives.md §13.2): an owner makes and removes owners on the
 * page, and never changes it for themselves.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { MyAccount, ServerAccount } from '@gridfpv/types';
import { toasts } from '@gridfpv/components';
import ServerOwners from '../src/screens/ServerOwners.svelte';
import { formatServerHash, parseServerHash } from '../src/lib/serverHome.js';
import { fakePeople, fakeServer } from './serverPeopleFake.js';

const OZ: MyAccount = {
  id: 'acct_oz',
  name: 'Oz',
  owner: true,
  sign_ins: [],
  clubs: [],
  pilots: [],
  profile: {},
  join_asks: []
};
const ALL: ServerAccount[] = [
  { id: 'acct_oz', name: 'Oz', owner: true, clubs: [] },
  { id: 'acct_otto', name: 'Otto', owner: true, clubs: ['South FPV'] },
  { id: 'acct_dee', name: 'Dee', owner: false, clubs: ['North FPV'] },
  { id: 'acct_pia', name: 'Pia', owner: false, clubs: ['North FPV', 'South FPV'] }
];

afterEach(() => {
  cleanup();
  toasts.clear();
});

function open(over: Partial<Parameters<typeof fakeServer>[0]> = {}) {
  const server = fakeServer({
    account: OZ,
    accountList: ALL.map((a) => ({ ...a, clubs: [...a.clubs] })),
    ...over
  });
  const api = fakePeople(server);
  render(ServerOwners, { api, me: OZ.id });
  return { server, api };
}

const rows = (id: string) => screen.queryAllByTestId(id).map((row) => row.textContent ?? '');
const row = (id: string, name: string) =>
  screen.getAllByTestId(id).find((found) => found.textContent?.includes(name))!;

describe('the owners page', () => {
  it('has its own address', () => {
    expect(formatServerHash({ kind: 'admin', page: 'owners' })).toBe('#/admin/server/owners');
    expect(parseServerHash('#/admin/server/owners')).toEqual({ kind: 'admin', page: 'owners' });
  });

  it('lists the owners apart from everyone else, by name and never by id', async () => {
    open();
    await waitFor(() => expect(rows('owner')).toHaveLength(2));
    expect(rows('owner')[0]).toContain('Otto');
    expect(rows('owner')[1]).toContain('Oz');
    expect(rows('account').map((text) => text.split('Make')[0].trim())).toEqual([
      'Dee North FPV',
      'Pia North FPV, South FPV'
    ]);
    expect(document.body.textContent).not.toContain('acct_');
  });

  it('does not let an owner remove themselves', async () => {
    const { api } = open();
    await waitFor(() => expect(rows('owner')).toHaveLength(2));
    const mine = within(row('owner', 'Oz')).getByRole('button', {
      name: 'Remove Oz as an owner'
    });
    expect(mine).toBeDisabled();
    expect(mine.closest('[title]')?.getAttribute('title')).toBe('Another owner has to do this.');
    expect(within(row('owner', 'Oz')).getByText('You')).toBeTruthy();
    await fireEvent.click(mine);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.setOwner).not.toHaveBeenCalled();
  });

  it('asks before making an owner, and Cancel changes nothing', async () => {
    const { api, server } = open();
    await waitFor(() => expect(rows('account')).toHaveLength(2));
    await fireEvent.click(screen.getByRole('button', { name: 'Make Dee an owner' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Make Dee an owner?');
    expect(dialog.textContent).toContain('see and change everything on this server');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.setOwner).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Make Dee an owner' }));
    await fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Make owner' })
    );
    await waitFor(() => expect(rows('owner')).toHaveLength(3));
    expect(api.setOwner).toHaveBeenCalledExactlyOnceWith('acct_dee', true);
    expect(server.accountList.find((a) => a.id === 'acct_dee')?.owner).toBe(true);
    expect(rows('account')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toasts.items.map((t) => t.message)).toContain('Dee is an owner.');
  });

  it('asks before removing an owner', async () => {
    const { api } = open();
    await waitFor(() => expect(rows('owner')).toHaveLength(2));
    await fireEvent.click(screen.getByRole('button', { name: 'Remove Otto as an owner' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Remove Otto as an owner?');
    expect(dialog.textContent).toContain('keeps their account and their clubs');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(rows('owner')).toHaveLength(1));
    expect(api.setOwner).toHaveBeenCalledExactlyOnceWith('acct_otto', false);
    expect(rows('account').some((text) => text.includes('Otto'))).toBe(true);
    expect(toasts.items.map((t) => t.message)).toContain('Otto is not an owner.');
  });

  it('finds an account by name or by club', async () => {
    open();
    await waitFor(() => expect(rows('account')).toHaveLength(2));
    const box = screen.getByLabelText('Find an account');
    await fireEvent.input(box, { target: { value: 'pi' } });
    expect(rows('account')).toHaveLength(1);
    expect(rows('account')[0]).toContain('Pia');
    await fireEvent.input(box, { target: { value: 'south' } });
    expect(rows('account')[0]).toContain('Pia');
    await fireEvent.input(box, { target: { value: 'zzz' } });
    expect(rows('account')).toHaveLength(0);
    expect(screen.getByTestId('no-accounts').textContent).toBe('Nobody by that name.');
    // The owners are not filtered.
    expect(rows('owner')).toHaveLength(2);
  });

  it('shows the reason when the server says no, and reads the list again', async () => {
    const { api } = open();
    await waitFor(() => expect(rows('account')).toHaveLength(2));
    api.setOwner.mockRejectedValueOnce(new Error('Only an owner of this server can do that.'));
    await fireEvent.click(screen.getByRole('button', { name: 'Make Pia an owner' }));
    await fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Make owner' })
    );
    await waitFor(() =>
      expect(screen.getByTestId('owners-error').textContent).toBe(
        'Only an owner of this server can do that.'
      )
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rows('owner')).toHaveLength(2);
    expect(api.serverAccounts).toHaveBeenCalledTimes(2);
  });

  it('says so when the accounts cannot be read', async () => {
    open({ account: { ...OZ, owner: false } });
    await waitFor(() =>
      expect(screen.getByText('The accounts could not be read.')).toBeTruthy()
    );
    expect(screen.queryByTestId('owner')).toBeNull();
  });

  it('with only owners on the server, there is no list of accounts', async () => {
    open({ accountList: ALL.filter((a) => a.owner) });
    await waitFor(() => expect(rows('owner')).toHaveLength(2));
    expect(screen.queryByTestId('server-accounts')).toBeNull();
  });
});
