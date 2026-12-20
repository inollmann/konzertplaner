// Kontowechsel: persönliche Browserdaten dürfen nie bei einem anderen Konto landen.

import { state } from './state.js';
import { adoptAccount, forgetAccount } from './session.js';
import { saveKv, cancelPendingKv, fetchAll } from './api.js';

const ADMIN = { id: 'a', username: 'admin', name: 'Admin', is_admin: true };
const ANNA = { id: 'b', username: 'anna', name: 'Anna', is_admin: false };
const PERSONAL = ['kp-ratings', 'kp-notifs', 'kp-location', 'kp-venue-cache', 'kp-city-cache'];

function seedLocal() {
  localStorage.setItem('kp-ratings', '{"e1":{"Band":7}}');
  localStorage.setItem('kp-notifs', '[{"id":"n","read":false}]');
  localStorage.setItem('kp-location', '{"city":"Berlin","preferred":[]}');
  localStorage.setItem('kp-venue-cache', '{"x|y":{"lat":1,"lon":2}}');
  localStorage.setItem('kp-city-cache', '{"berlin":{"lat":1,"lon":2}}');
  localStorage.setItem('kp-theme', 'light');
  localStorage.setItem('kp-update-notifs', '[]');
  localStorage.setItem('kp-update-check', '{}');
}
const json = (status, body) => new Response(JSON.stringify(body), { status });
const puts = mock => mock.mock.calls.filter(([, init]) => init?.method === 'PUT');

beforeEach(() => { localStorage.clear(); state.user = null; seedLocal(); });
afterEach(() => { cancelPendingKv(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function expectCleared() {
  PERSONAL.forEach(k => expect(localStorage.getItem(k)).toBeNull());
  expect(state.ratings).toEqual({});
  expect(state.notifications).toEqual([]);
  expect(state.locationSettings).toEqual({ city: '', preferred: [] });
  expect(localStorage.getItem('kp-theme')).toBe('light');
}

describe('adoptAccount', () => {
  it('keeps values of the same account', () => {
    localStorage.setItem('kp-user', 'b');
    adoptAccount(ANNA);
    expect(state.ratings).toEqual({ e1: { Band: 7 } });
    expect(state.user).toBe(ANNA);
  });

  it('drops values of another account, also for the admin', () => {
    localStorage.setItem('kp-user', 'b');
    adoptAccount(ADMIN);
    expectCleared();
    expect(localStorage.getItem('kp-user')).toBe('a');
  });

  it('without kp-user only the admin inherits local values', () => {
    adoptAccount(ADMIN);
    expect(state.locationSettings.city).toBe('Berlin');
    localStorage.removeItem('kp-user');
    adoptAccount(ANNA);
    expectCleared();
  });

  it('survives broken local values', () => {
    localStorage.setItem('kp-ratings', '{kaputt');
    adoptAccount(ADMIN);
    expect(state.ratings).toEqual({});
  });
});

it('removes keys of the former update notices', () => {
  adoptAccount(ADMIN);
  expect(localStorage.getItem('kp-update-notifs')).toBeNull();
  expect(localStorage.getItem('kp-update-check')).toBeNull();
});

describe('forgetAccount', () => {
  it('clears everything and leaves nothing for the admin to inherit', () => {
    adoptAccount(ADMIN);
    forgetAccount();
    expectCleared();
    expect(state.user).toBeNull();
    seedLocal(); // z. B. von einem noch offenen Tab geschrieben
    adoptAccount(ADMIN);
    expectCleared();
  });
});

describe('KV sync', () => {
  it('does not upload values of the previous account on first sync', async () => {
    localStorage.setItem('kp-user', 'a');
    const fetchMock = vi.fn(async url => String(url).startsWith('/api/kv/') ? json(404, {}) : json(200, []));
    vi.stubGlobal('fetch', fetchMock);
    adoptAccount(ANNA);
    await fetchAll();
    expect(cancelPendingKv()).toEqual({});
  });

  it('cancels pending writes and ignores writes without an account', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => json(200, {}));
    vi.stubGlobal('fetch', fetchMock);
    adoptAccount(ADMIN);
    saveKv('ratings', { e: 1 });
    expect(cancelPendingKv()).toMatchObject({ ratings: { blob: { e: 1 }, patch: false } });
    forgetAccount();
    saveKv('ratings', { e: 2 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([['same', ADMIN, 1], ['another', ANNA, 0]])('with %s account behind the cookie', async (_n, user, count) => {
    vi.useFakeTimers();
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const fetchMock = vi.fn(async () => json(200, { enabled: true, authenticated: true, user }));
    vi.stubGlobal('fetch', fetchMock);
    adoptAccount(ADMIN);
    saveKv('ratings', { e: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(puts(fetchMock)).toHaveLength(count);
    expect(reload).toHaveBeenCalledTimes(1 - count);
  });
});
