import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { state } from './state.js';
import { pushSupport, syncPush, dropSubscription, takePushTarget, openPushSettings } from './push.js';
import { adoptAccount, forgetAccount } from './session.js';

const KEY = 'AQID'; // base64url von 1, 2, 3
const bytes = (...b) => new Uint8Array(b).buffer;
const KINDS = { dates: true, changes: true, tickets: true, shares: false, friends: true, songs: true, reminders: true, ratings: true };

let browser, server, calls, permission, asked;

/** Abo im Browser; `key` ist der Schlüssel, mit dem es angelegt wurde. */
function makeSub(endpoint, key = bytes(1, 2, 3)) {
  return { endpoint, options: { applicationServerKey: key }, toJSON: () => ({ endpoint, keys: {} }),
    unsubscribe: vi.fn(async () => { browser.sub = null; return true; }) };
}

function stubNavigator(extra = {}) {
  const pushManager = {
    getSubscription: async () => browser.sub,
    subscribe: vi.fn(async options => {
      if (browser.error) throw browser.error;
      browser.options = options;
      return (browser.sub = makeSub('https://push/new'));
    }),
  };
  const registration = { pushManager };
  vi.stubGlobal('navigator', { userAgent: 'Chrome', serviceWorker: { ready: Promise.resolve(registration), getRegistration: async () => registration }, ...extra });
}

beforeEach(() => {
  localStorage.clear();
  browser = { sub: null, options: null, error: null };
  server = { public_key: KEY, endpoint: null, kinds: { ...KINDS } };
  calls = []; permission = 'default'; asked = 'granted';
  state.features = { push: true }; state.user = /** @type {any} */ ({ id: 'a' });
  window.isSecureContext = true;
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', class {
    static get permission() { return permission; }
    static async requestPermission() { calls.push('ask'); permission = asked; return asked; }
  });
  stubNavigator();
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const body = init.body && JSON.parse(init.body);
    if (init.method !== 'GET') calls.push([init.method, url.replace('/api/account/push', ''), body]);
    if (server.fail) return new Response(JSON.stringify({ error: server.fail }), { status: 502 });
    if (init.method === 'PUT') server.endpoint = body.endpoint;
    if (init.method === 'DELETE') server.endpoint = null;
    if (init.method === 'PATCH') { Object.assign(server.kinds, body); return new Response(JSON.stringify(server.kinds)); }
    return new Response(JSON.stringify(init.method === 'GET' ? server : { ok: true }));
  }));
  document.body.innerHTML = '<div id="push-settings"></div>';
});
afterEach(() => { vi.unstubAllGlobals(); delete window.isSecureContext; history.replaceState(null, '', '/'); });

const el = () => document.getElementById('push-settings');
const box = name => el().querySelector(`input[data-push="${name}"]`);
const flush = () => new Promise(r => setTimeout(r, 5));
async function toggle(name) { box(name).click(); await flush(); }

describe('pushSupport', () => {
  it('names what is missing', () => {
    expect(pushSupport()).toBe('ready');
    permission = 'denied';
    expect(pushSupport()).toBe('blocked');
    window.isSecureContext = false;
    expect(pushSupport()).toBe('insecure');
  });

  it.each([
    ['iPhone in a tab', { userAgent: 'iPhone Safari' }, 'ios-tab'],
    ['iPad in a tab', { userAgent: 'Macintosh Safari', maxTouchPoints: 5 }, 'ios-tab'],
    ['old iOS, installed', { userAgent: 'iPhone', standalone: true }, 'unsupported'],
    ['old Mac', { userAgent: 'Macintosh Safari', maxTouchPoints: 0 }, 'unsupported'],
  ])('%s', (_, nav, expected) => {
    delete /** @type {any} */ (window).PushManager;
    stubNavigator(nav);
    expect(pushSupport()).toBe(expected);
  });
});

describe('settings', () => {
  it.each([
    ['insecure', () => { window.isSecureContext = false; }, 'https'],
    ['blocked', () => { permission = 'denied'; }, 'blockiert'],
    ['iPhone tab', () => { delete /** @type {any} */ (window).PushManager; stubNavigator({ userAgent: 'iPhone' }); }, 'Zum Home-Bildschirm'],
  ])('explains %s instead of offering a switch', async (_, arrange, text) => {
    arrange();
    await openPushSettings();
    expect(el().textContent).toContain(text);
    expect(el().querySelector('input')).toBeNull();
  });

  it('asks only after a tap, then subscribes with the key of the server', async () => {
    await openPushSettings();
    expect(calls).toEqual([]);
    expect(box('device').checked).toBe(false);
    expect(box('dates')).toBeNull();
    await toggle('device');
    expect(calls).toEqual(['ask', ['PUT', '', { endpoint: 'https://push/new', keys: {} }]]);
    expect(browser.options).toEqual({ userVisibleOnly: true, applicationServerKey: KEY });
    expect(localStorage.getItem('kp-push')).toBe('1');
    expect(box('device').checked).toBe(true);
    expect(box('shares').checked).toBe(false);
    expect(box('dates').checked).toBe(true);
    expect([...el().querySelectorAll('.push-kinds input')].map(i => i.dataset.push))
      .toEqual(['dates', 'changes', 'tickets', 'shares', 'friends', 'songs', 'reminders', 'ratings']);
    expect(box('changes').closest('label').textContent).toContain('Verlegte und abgesagte Konzerte');
  });

  it.each([['denied', 'blockiert'], ['default', 'Ohne deine Erlaubnis']])('stays off when the answer is %s', async (answer, text) => {
    asked = answer;
    await openPushSettings();
    await toggle('device');
    expect(calls).toEqual(['ask']);
    expect(el().textContent).toContain(text);
    expect(localStorage.getItem('kp-push')).toBeNull();
  });

  it('stays off when the browser or the server refuses', async () => {
    browser.error = Object.assign(new Error('push service error'), { name: 'AbortError' });
    await openPushSettings();
    await toggle('device');
    expect(el().textContent).toContain('nicht erreichbar oder abgeschaltet');
    browser.error = null; server.fail = 'Nicht unterstützt.';
    await toggle('device');
    expect(el().textContent).toContain('Nicht unterstützt.');
    expect(box('device').checked).toBe(false);
    expect(localStorage.getItem('kp-push')).toBeNull();
  });

  it('switches kinds, sends a test and turns off', async () => {
    permission = 'granted'; browser.sub = makeSub('https://push/1'); server.endpoint = 'https://push/1';
    localStorage.setItem('kp-push', '1');
    await openPushSettings();
    await toggle('shares');
    expect(box('shares').checked).toBe(true);
    el().querySelector('button').click(); await flush();
    expect(el().textContent).toContain('Gesendet.');
    await toggle('device');
    expect(calls).toEqual([['PATCH', '/kinds', { shares: true }], ['POST', '/test', undefined], ['DELETE', '', undefined]]);
    expect(browser.sub).toBeNull();
    expect(localStorage.getItem('kp-push')).toBeNull();
    expect(box('device').checked).toBe(false);
  });

  it('shows the real state when a kind cannot be saved', async () => {
    permission = 'granted'; browser.sub = makeSub('https://push/1'); server.endpoint = 'https://push/1';
    await openPushSettings();
    server.fail = '<b>Fehler</b>';
    await toggle('dates');
    expect(box('dates').checked).toBe(true);
    expect(el().textContent).toContain('<b>Fehler</b>');
  });
});

describe('syncPush', () => {
  beforeEach(() => { permission = 'granted'; localStorage.setItem('kp-push', '1'); });

  it('changes nothing when both sides agree', async () => {
    browser.sub = makeSub('https://push/1'); server.endpoint = 'https://push/1';
    await syncPush();
    expect(calls).toEqual([]);
    expect(browser.sub.endpoint).toBe('https://push/1');
  });

  it('reports the subscription again after a new login', async () => {
    browser.sub = makeSub('https://push/1');
    await syncPush();
    expect(calls).toEqual([['PUT', '', { endpoint: 'https://push/1', keys: {} }]]);
  });

  it('subscribes again when the key changed or the browser lost it', async () => {
    const old = browser.sub = makeSub('https://push/1', bytes(9)); server.endpoint = 'https://push/1';
    await syncPush();
    expect(old.unsubscribe).toHaveBeenCalled();
    expect(server.endpoint).toBe('https://push/new');
    browser.sub = null; server.endpoint = 'https://push/2';
    await syncPush();
    expect(server.endpoint).toBe('https://push/new');
  });

  it('ends the subscription of another account in the same browser', async () => {
    browser.sub = makeSub('https://push/1');
    localStorage.setItem('kp-user', 'a');
    adoptAccount(/** @type {any} */ ({ id: 'b' }));
    await syncPush();
    expect(browser.sub).toBeNull();
    expect(calls).toEqual([]);
  });

  it('does not ask for the permission and does nothing without the feature', async () => {
    permission = 'default';
    await syncPush();
    state.features = {}; permission = 'granted';
    await syncPush();
    expect(fetch).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

it('drops the subscription on logout, also without support', async () => {
  browser.sub = makeSub('https://push/1');
  localStorage.setItem('kp-push', '1');
  await dropSubscription();
  forgetAccount();
  expect(browser.sub).toBeNull();
  expect(localStorage.getItem('kp-push')).toBeNull();
  stubNavigator({ serviceWorker: undefined });
  await dropSubscription();
});

it('takes the target out of the address once', () => {
  history.replaceState(null, '', '/?x=1&notification=n1');
  expect(takePushTarget()).toBe('n1');
  expect(location.search).toBe('?x=1');
  expect(takePushTarget()).toBe('');
});
