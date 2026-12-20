// Tests for the fetch wrapper and logout. auth.js wraps window.fetch at
// import time, so each test stubs fetch first and imports a fresh module.

const res = (status, headers = {}, body = '{}') => new Response(body, { status, headers });
const AUTH = { 'X-KP-Auth': 'required' };

let fetchMock, assign;

async function load() {
  vi.resetModules();
  return import('./auth.js');
}

beforeEach(() => {
  fetchMock = vi.fn();
  assign = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('location', {
    href: 'http://kp.test/design?a=1&b=2#x', origin: 'http://kp.test',
    pathname: '/design', search: '?a=1&b=2', hash: '#x', assign,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('fetch wrapper', () => {
  it('redirects once on marked 401 and never resolves', async () => {
    fetchMock.mockImplementation(async () => res(401, AUTH));
    await load();
    const settled = vi.fn();
    window.fetch('/api/events').then(settled, settled);
    window.fetch(new URL('http://kp.test/api/artists')).then(settled, settled);
    await new Promise(r => setTimeout(r, 10));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/login?next=%2Fdesign%3Fa%3D1%26b%3D2%23x');
    expect(settled).not.toHaveBeenCalled();
  });

  it.each([
    ['401 without marker', '/api/eventim/search', () => res(401)],
    ['cross-origin 401', 'https://other.test/api', () => res(401, AUTH)],
    ['200', '/api/events', () => res(200)],
  ])('passes %s through untouched', async (_name, url, make) => {
    const response = make();
    const init = { method: 'GET' };
    fetchMock.mockResolvedValue(response);
    await load();
    expect(await window.fetch(url, init)).toBe(response);
    expect(fetchMock).toHaveBeenCalledWith(url, init);
    expect(assign).not.toHaveBeenCalled();
  });

  it('propagates network errors', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await load();
    await expect(window.fetch('/api/events')).rejects.toThrow('offline');
  });
});

describe('logout', () => {
  it('posts and navigates to /login', async () => {
    fetchMock.mockResolvedValue(res(200, {}, '{"ok":true}'));
    const { logout } = await load();
    await logout();
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', { method: 'POST' });
    expect(assign).toHaveBeenCalledWith('/login');
  });

  it('stays on the page and reports a failure', async () => {
    const showAlert = vi.fn();
    vi.stubGlobal('showAlert', showAlert);
    fetchMock.mockResolvedValue(res(500));
    const { logout } = await load();
    await logout();
    expect(assign).not.toHaveBeenCalled();
    expect(showAlert).toHaveBeenCalledTimes(1);
  });
});

describe('initAuth', () => {
  it.each([[true, false], [false, true]])('enabled=%s sets hidden=%s', async (enabled, hidden) => {
    document.body.innerHTML = '<div id="auth-logout" hidden></div>';
    fetchMock.mockResolvedValue(res(200, {}, JSON.stringify({ enabled, authenticated: true })));
    const { initAuth } = await load();
    await initAuth();
    expect(document.getElementById('auth-logout').hidden).toBe(hidden);
  });
});
