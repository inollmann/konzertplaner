import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openHomeAssistantSettings, sensorYaml } from './home-assistant.js';

let access, calls;
const $ = sel => /** @type {any} */ (document.querySelector(sel));
const click = async sel => { $(sel).click(); await vi.waitFor(() => {}); await new Promise(r => setTimeout(r)); };

beforeEach(() => {
  document.body.innerHTML = '<div id="ha-settings"></div>';
  access = { active: false, last_used_at: null };
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'DELETE') access = { active: false, last_used_at: null };
    return new Response(JSON.stringify(method === 'POST' ? { token: 'geheim' } : access), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('sensorYaml', () => {
  it('enthält Adresse, Schlüssel und beide Sensoren', () => {
    const yaml = sensorYaml('http://ha.local:8069', 'abc');
    expect(yaml).toContain('resource: "http://ha.local:8069/api/homeassistant"');
    expect(yaml).toContain('Authorization: "Bearer abc"');
    expect(yaml).toContain('name: "Nächstes Konzert"');
    expect(yaml).toContain('name: "Tage bis zum Konzert"');
  });
  it('fragt auf Wunsch nur Konzerte mit Ticket ab', () => {
    expect(sensorYaml('http://x', 'abc', true)).toContain('/api/homeassistant?tickets=1"');
  });
});

describe('Bereich in „Mein Konto“', () => {
  it('erstellt den Zugang und zeigt die Konfiguration', async () => {
    await openHomeAssistantSettings();
    await click('[data-ha="create"]');
    expect(calls).toContain('POST /api/account/homeassistant');
    expect($('#ha-yaml').value).toContain('Bearer geheim');
    $('[data-ha="tickets"]').click();
    expect($('#ha-yaml').value).toContain('?tickets=1');
  });

  it('zeigt den Schlüssel beim nächsten Öffnen nicht mehr', async () => {
    await openHomeAssistantSettings();
    await click('[data-ha="create"]');
    access = { active: true, last_used_at: null };
    await openHomeAssistantSettings();
    expect($('#ha-yaml')).toBeNull();
    expect($('#ha-settings').textContent).toContain('Zuletzt abgefragt: nie');
  });

  it('beendet den Zugang erst nach der Rückfrage', async () => {
    access = { active: true, last_used_at: null };
    await openHomeAssistantSettings();
    await click('[data-ha="delete"]');
    expect(calls).not.toContain('DELETE /api/account/homeassistant');
    await click('#confirm-dialog-yes');
    expect(calls).toContain('DELETE /api/account/homeassistant');
    expect($('[data-ha="create"]')).not.toBeNull();
  });
});
