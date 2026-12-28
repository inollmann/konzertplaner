import { state } from './state.js';
import { logout, deviceLabel } from './accounts.js';
import { fmtTimestamp } from './utils.js';
import { saveKv } from './api.js';

const USER = { id: 'a', username: 'admin', name: 'Admin', is_admin: true };
let assign;

beforeEach(() => {
  assign = vi.fn();
  vi.stubGlobal('location', { assign, href: 'http://kp.test/', origin: 'http://kp.test' });
  localStorage.setItem('kp-ratings', '{}');
  state.user = USER;
});
afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

describe('logout', () => {
  it('ends the session, clears personal data and opens the login', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchMock);
    saveKv('ratings', { e: 1 });
    await logout();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', { method: 'POST' });
    expect(state.user).toBeNull();
    expect(localStorage.getItem('kp-ratings')).toBeNull();
    expect(assign).toHaveBeenCalledWith('/login');
  });

  it('stays signed in when the server fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    await logout();
    expect(assign).not.toHaveBeenCalled();
    expect(state.user).toBe(USER);
    expect(document.getElementById('alert-dialog-msg').textContent).toContain('Abmelden fehlgeschlagen');
  });
});

describe('display helpers', () => {
  it('names devices', () => {
    expect(deviceLabel('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36')).toBe('Chrome auf Android');
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1')).toBe('Safari auf iPhone');
    expect(deviceLabel('')).toBe('Unbekanntes Gerät');
  });

  it('treats timestamps without zone as UTC', () => {
    expect(fmtTimestamp('2026-12-20T10:00:00')).toBe(fmtTimestamp('2026-12-20T10:00:00+00:00'));
    expect(fmtTimestamp(null)).toBe('nie');
    expect(fmtTimestamp('quatsch')).toBe('unbekannt');
  });
});
