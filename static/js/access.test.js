import { state } from './state.js';
import { isAdmin, isMe, leaveConsequence, nameList, otherMembers, sharingEnabled } from './access.js';

const ME = { id: 'a', name: 'Ich', avatar: null };
const ANNA = { id: 'b', name: 'Anna', avatar: null };
const TIM = { id: 'c', name: 'Tim', avatar: null };

describe('access helpers', () => {
  beforeEach(() => {
    state.user = { id: 'a', username: 'admin', name: 'Ich', is_admin: true };
    state.authEnabled = true;
  });

  it('admin and sharing depend on the account', () => {
    expect(isAdmin()).toBe(true);
    expect(sharingEnabled()).toBe(true);
    state.authEnabled = false;
    expect(sharingEnabled()).toBe(false);
    state.user = null; state.authEnabled = true;
    expect(isAdmin()).toBe(false);
    expect(sharingEnabled()).toBe(false);
    expect(isMe(undefined)).toBe(false);
  });

  it('names the consequence of leaving', () => {
    expect(otherMembers({ members: [ME, ANNA] })).toEqual([ANNA]);
    expect(leaveConsequence({ members: [ME] })).toContain('endgültig gelöscht');
    const shared = leaveConsequence({ members: [ANNA, ME, TIM] });
    expect(shared).toContain('bleibt bei Anna und Tim');
    expect(shared).not.toContain('endgültig');
  });

  it('joins names', () => {
    expect(nameList([])).toBe('');
    expect(nameList([ANNA])).toBe('Anna');
    expect(nameList([ANNA, TIM, ME])).toBe('Anna, Tim und Ich');
  });
});
