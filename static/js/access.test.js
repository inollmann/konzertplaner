import { state } from './state.js';
import { isOwner, canEdit, isAdmin, sharingEnabled, ownerLabel, shareSummary } from './access.js';

const owner = { id: 'm', name: 'Max' };

describe('access helpers', () => {
  it.each([['owner', true, true], ['edit', false, true], ['view', false, false], [undefined, false, false]])(
    'access=%s', (access, own, edit) => {
      expect(isOwner({ access })).toBe(own);
      expect(canEdit({ access })).toBe(edit);
    });

  it('admin and sharing depend on the account', () => {
    state.user = null; state.authEnabled = true;
    expect(isAdmin()).toBe(false);
    expect(sharingEnabled()).toBe(false);
    state.user = { id: 'a', username: 'admin', name: 'Admin', is_admin: true };
    expect(isAdmin()).toBe(true);
    expect(sharingEnabled()).toBe(true);
    state.authEnabled = false;
    expect(sharingEnabled()).toBe(false);
  });

  it('labels shared events', () => {
    expect(ownerLabel({ access: 'owner', owner })).toBe('');
    expect(ownerLabel({ access: 'view', owner })).toBe('von Max');
    expect(shareSummary({ access: 'view', owner })).toBe('Geteilt von Max · nur ansehen');
    expect(shareSummary({ access: 'owner', owner, shares: [] })).toBe('');
    expect(shareSummary({ access: 'owner', owner, shares: [{ name: 'Anna', can_edit: true }, { name: 'Bo', can_edit: false }] }))
      .toBe('Geteilt mit Anna (bearbeiten), Bo (ansehen)');
  });
});
