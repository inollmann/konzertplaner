import { initNav } from './nav.js';
import { switchTab } from './ui.js';

const $ = id => document.getElementById(id);
const parents = () => [$('burger').parentElement.id, $('notif-btn').parentElement.id];
let onRail, view;

/** Seite aufbauen und die Navigation in der gewünschten Breite starten. */
function start(rail) {
  vi.stubGlobal('matchMedia', () => ({ matches: rail, addEventListener: (_, fn) => { onRail = fn; } }));
  view = Object.assign(new EventTarget(), { height: 800, scale: 1 });
  vi.stubGlobal('visualViewport', view);
  vi.stubGlobal('innerHeight', 800);
  initNav();
}

beforeEach(() => {
  document.body.innerHTML = `<header><div id="header-left"><button id="burger"></button><div class="logo"></div></div>
      <input id="search"><div id="header-right"><button id="notif-btn"></button><button class="btn-new"></button></div></header>
    <nav id="tabs">${['list', 'calendar', 'map', 'shows', 'favourites', 'friends'].map(t => `<button class="tab" data-t="${t}"></button>`).join('')}<button id="nav-me"></button></nav>
    ${['list', 'calendar', 'map', 'shows', 'favourites', 'friends'].map(t => `<main id="tab-${t}"></main>`).join('')}
    <div id="list-filters"><div id="filter-bar"><div id="date-filter-group" hidden></div></div></div><div id="map-filters"></div>
    <div class="modal-backdrop"><input id="field"></div>`;
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('menu and bell', () => {
  it('move between header and rail with the width', () => {
    start(false);
    expect(parents()).toEqual(['header-left', 'header-right']);
    onRail({ matches: true });
    expect(parents()).toEqual(['tabs', 'tabs']);
    expect($('tabs').firstElementChild.id).toBe('burger');
    expect($('notif-btn').nextElementSibling.id).toBe('nav-me');
    onRail({ matches: false });
    expect(parents()).toEqual(['header-left', 'header-right']);
    expect($('header-left').firstElementChild.id).toBe('burger');
    expect($('header-right').firstElementChild.id).toBe('notif-btn');
  });
  it('start in the rail on wide screens', () => {
    start(true);
    expect(parents()).toEqual(['tabs', 'tabs']);
  });
});

describe('on-screen keyboard', () => {
  const resize = height => { view.height = height; view.dispatchEvent(new Event('resize')); };
  const hidden = () => $('tabs').classList.contains('is-typing');

  it('hides the bar while typing on the page', () => {
    start(false);
    $('search').focus();
    expect(hidden()).toBe(false); // noch keine Tastatur
    resize(450);
    expect(hidden()).toBe(true);
    $('search').blur();
    expect(hidden()).toBe(false);
  });
  it('ignores fields in dialogs', () => {
    start(false);
    $('field').focus();
    resize(450);
    expect(hidden()).toBe(false);
  });
});

describe('switchTab', () => {
  const tab = t => document.querySelector(`[data-t="${t}"]`);

  it('marks only the active tab and shows its page', () => {
    switchTab('list', tab('list'));
    switchTab('shows', tab('shows'));
    expect([...document.querySelectorAll('[aria-current="page"], .tab.active')]).toEqual([tab('shows')]);
    expect($('tab-shows').style.display).toBe('block');
    expect($('tab-list').style.display).toBe('none');
  });
  it('takes the filters along; past and upcoming only on the map', () => {
    switchTab('map', tab('map'));
    expect($('filter-bar').parentElement.id).toBe('map-filters');
    expect($('date-filter-group').hidden).toBe(false);
    switchTab('list', tab('list'));
    expect($('filter-bar').parentElement.id).toBe('list-filters');
    expect($('date-filter-group').hidden).toBe(true);
  });
});
