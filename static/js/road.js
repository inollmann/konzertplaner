// ══════════════════════════════════════════════════════════════════════
// road.js — 3D-Zeitstrahl als gerade Straße (Three.js)
//
// Ersetzt den alten horizontalen 2D-Zeitstrahl (timeline.js). Eine gerade
// 3D-Straße verläuft vom Betrachter weg in Richtung Horizont. Die Tiefe
// (Z) ist die Zeit: Heute ist beim Startpunkt, die Zukunft reicht bis zum
// Horizont. Man "fährt" per Scrollen, Wischen oder Ziehen entlang der Straße — das bewegt die
// Kamera entlang Z, ein Scroll-Schritt entspricht ≈ 1 Tag.
//
// Kern-Idee (aus dem OpenDesign-Referenz-Konzept):
//   - Eine Kamera sitzt AUF der Fahrbahn (Höhe CAM_HEIGHT) und blickt
//     entlang +Z in die Ferne → klassische 1-Punkt-Perspektive.
//   - Fahren = Kamerabewegung entlang Z (nicht Objekte verschieben).
//   - Distanz-Nebel (scene.fog) lässt Linien/Schilder am fernen Ende
//     ausblenden, statt sie im Fluchtpunkt kollidieren zu lassen.
//   - Der gestrichelte Mittelstreifen IST der Datums-Indikator: Jeder
//     Strich = 1 Tag, jede Lücke = 1 Tag. In jeden Strich / jede Lücke
//     wird die Tageszahl direkt auf die Fahrbahn geschrieben (Font in der
//     jeweils kontrastierenden Farbe). Am Monatsanfang steht der Monats-
//     name auf der Fahrbahn. (Straßenrand-Tages-Ticks entfallen.)
//   - Event-Schilder an beiden Straßenseiten, alternierend; Farbe nach
//     Kategorie: Tour = Cyan (--tour), Festival = Pink (--festival).
//   - Wichtig: Der sichtbare Tages-Abstand wird durch die Kameraposition
//     bestimmt, nicht durch Welt-Skalierung. Die Kamera steht so dicht
//     auf der Straße, dass im Vordergrund nur wenige Tage gleichzeitig
//     sichtbar sind.
//
// Exportierte Oberfläche (alles andere ist modul-privat):
//   openRoad / renderRoad            — aus main.js
//   roadToday / roadNavEvent         — aus index.html (inline onclick)
//   sowie pure Helfer für road.test.js (dayOffsetDays, worldZ,
//   visibleDayWindow, formatRoadDate, signKey).
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc } from './utils.js';
import { eventVisible } from './filters.js';
import { loadThree, showNotice } from './vendor.js';

// ── Konstanten ─────────────────────────────────────────────────────────
export const DAY_MS = 86400000;
/** Wischweg (px) für einen Tag. */
export const DRAG_PX_PER_DAY = 22;
const GLIDE_MS = 350;                  // Abklingzeit des Nachrollens
const MAX_GLIDE = 0.15;                // Tage pro ms
export const ROAD_VISIBLE_DAYS = 90;   // sichtbare Tage vor der Kamera
const DAY_SCALE = 1.0;                 // Welt-Einheiten (Z) pro Tag
const CAM_HEIGHT = 1.6;                // Kamera-Höhe über der Fahrbahn (näher am Konzept CAMH=1.55)
const CAM_LOOK_Y = -10;                // Blickziel-Y: Kamera neigt sich nach unten → Horizont steigt, Straße füllt mehr Bild
const ROAD_WIDTH = 6.4;
const ROAD_HALF = ROAD_WIDTH / 2;
const SIGN_X = ROAD_HALF + 2.0;        // Schilder seitlich der Straße
const FOG_NEAR = 40;                   // Nebel beginnt (Z ab Kamera)
const FOG_FAR = ROAD_VISIBLE_DAYS + 4; // Nebel voll (Z ab Kamera)
// Fester Welt-Anker: Z-Werte werden relativ zu diesem Datum berechnet,
// damit die Welt beim Scrollen stabil bleibt (Kamera fährt, Objekte stehen).
const EPOCH = Date.UTC(2020, 0, 1);
const MONTHS = ['Jan','Feb','Mär','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez'];

// ── Stadtbild (Kulisse aus einfacher Geometrie) ─────────────────────────
// Graue Gebäude säumen die Straße beidseitig, mit erleuchteten Fenstern.
// Die Kulisse ist NICHT an Events gebunden, sondern als festes Welt-Raster
// entlang Z aufgebaut: pro Rasterplatz k werden Größe/Fensterbild
// deterministisch aus k abgeleitet, sodass die Stadt beim Scrollen stabil
// stehen bleibt (nur die Kamera fährt).
const BUILD_SPACING = 9;        // Z-Abstand zwischen Gebäude-Rasterplätzen
const BUILD_INNER_X = 9.5;      // Innenkante (straßenzugewandt) der Gebäude
const BUILD_PRESETS = [
  { w: 6, h: 10, d: 6 },
  { w: 7, h: 15, d: 6 },
  { w: 5, h: 19, d: 5 },
  { w: 8, h: 8,  d: 7 },
  { w: 6, h: 13, d: 6 },
  { w: 9, h: 23, d: 8 },
];
const BUILD_VARIANTS = 4;       // Anzahl Fenster-Texturvarianten je Größe

// ── Pure Logik (für Tests) ──────────────────────────────────────────────
/** Differenz in Tagen zwischen einem ms-Timestamp und dem Straßen-Mittelpunkt. */
export function dayOffsetDays(ms, centerMs) { return (ms - centerMs) / DAY_MS; }

/**
 * Welt-Z eines Tages-Offsets relativ zum aktuellen Straßen-Mittelpunkt.
 * Zukunft (offset > 0) = größeres Z (Richtung Horizont), Vergangenheit
 * (offset < 0) = kleineres Z (hinter der Kamera). Linear, 1 Einheit pro Tag.
 */
export function worldZ(offsetDays) { return offsetDays * DAY_SCALE; }

/**
 * Liste der im Fenster zu rendernden Tage (offsetDays), inkl. Puffer.
 * Rein (für Tests): nimmt `centerMs` als Parameter statt Modul-Zustand.
 * @param {number} centerMs Straßen-Mittelpunkt (ms)
 * @param {number} bufferDays
 * @returns {{offset:number, isMonthStart:boolean}[]}
 */
export function visibleDayWindow(centerMs, bufferDays) {
  const out = [];
  for (let i = -bufferDays; i <= ROAD_VISIBLE_DAYS + bufferDays; i++) {
    const d = new Date(centerMs + i * DAY_MS);
    out.push({ offset: i, isMonthStart: d.getDate() === 1 });
  }
  return out;
}

/**
 * Kopf-Datum formatieren: Tag/Monat (weiß) + Jahr (Akzentfarbe).
 * @param {number} ms
 * @returns {{dmy:string, year:number}}
 */
export function formatRoadDate(ms) {
  const d = new Date(ms);
  return { dmy: `${d.getDate()}. ${MONTHS[d.getMonth()]}`, year: d.getFullYear() };
}

// ── Three.js-Szene ─────────────────────────────────────────────────────
let scene, camera, renderer, raycaster;
let ro = null;            // ResizeObserver für den Canvas
let dayCellPool = [];     // gepoolte Tages-Zellen (Mittelstreifen-Striche + Tageszahl)
let monthLabelPool = [];  // gepoolte Monatsnamen auf der Fahrbahn
let yearLabelPool = [];   // gepoolte Jahreszahlen auf der Fahrbahn (rechte Seite)
let signPool = [];        // gepoolte Event-Schilder (Groups)
let buildPool = [];       // gepoolte Gebäude-Platzhalter (Stadtbild)
let cityGeos = null;      // geteilte Geometrien (Einheitsbox)
let cityMats = [];        // geteilte Fenster-Materialien (Preset × Variante)
let roadMesh = null;
let roadGroup = null;     // Gruppiert Fahrbahn + Linien, wandert mit der Kamera
let edgeMat = null;       // gemeinsames Material der beiden Seitenlinien
let posLine = null;       // Akzent-Querlinie an der aktuellen Fahrtposition
let todayMarker = null;   // "Heute"-Pfosten am heutigen Datum
let canvasEl = null;
let running = false;
let dirty = true;
let disposed = false;

let roadCenterMs = 0;     // Zeit an der aktuellen Fahrtposition (Kamera)
let roadTargetMs = 0;     // Ziel beim Scrollen (glatt)
let reducedMotion = false;
let fontsReady = false;   // true, sobald Bebas Neue/DM Sans geladen sind
let roadColHex = '#27272a'; // Fahrbahnfarbe (als Hex, für Kontrast-Font)
/** Laufende Geste mit Finger, Stift oder Maus. `speed` in Tagen pro ms. */
const pointer = { id: -1, downX: 0, downY: 0, y: 0, time: 0, speed: 0, moved: false };
let glide = 0;            // Nachrollen nach dem Loslassen (Tage pro ms)
let lastFrame = 0;
let navMs = null;         // zuletzt angesprungenes Event, solange dort gehalten wird

// Theme-Farben (aus CSS-Variablen gelesen)
function cssColor(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!v) return fallback;
  const m = v.match(/^#([0-9a-f]{6})$/i);
  if (m) return new THREE.Color('#' + m[1]);
  const rgb = v.match(/^rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) return new THREE.Color(parseInt(rgb[1], 10) / 255, parseInt(rgb[2], 10) / 255, parseInt(rgb[3], 10) / 255);
  return fallback;
}

/**
 * Hintergrund, Nebel, Fahrbahn und Akzentlinien nach dem aktuellen Farbschema
 * färben. Läuft bei jedem Zeichnen, weil sich das Schema jederzeit ändern kann.
 * @param {any} accentCol
 */
function applySceneColors(accentCol) {
  const bgCol = cssColor('--surface2', new THREE.Color(0x14161a));
  scene.background.copy(bgCol);
  scene.fog.color.copy(bgCol);
  const roadCol = cssColor('--surface3', new THREE.Color(0x27272a));
  roadMesh.material.color.copy(roadCol);
  roadColHex = '#' + roadCol.getHexString(); // für kontrastierende Tageszahlen
  for (const mat of [edgeMat, todayMarker.material, posLine.material]) mat.color.copy(accentCol);
}

/** Welt-Z eines ms-Datums (absolut, relativ zu EPOCH). */
function dateZ(ms) { return (ms - EPOCH) / DAY_MS * DAY_SCALE; }

/** 12:00-Ortszeit-Date aus ms (offset-agnostisch, verhindert Datums-Shift). */
function noonDate(ms) { return new Date(new Date(ms).setHours(12, 0, 0, 0)); }

/**
 * Alles, was auf einem Schild zu sehen ist. Die Schilder wandern beim Fahren von
 * Event zu Event und werden nur neu gezeichnet, wenn sich dieser Schlüssel ändert.
 * @param {{label: string, iso: string}} entry
 * @param {string} colorHex
 */
export function signKey(entry, colorHex) { return `${entry.iso}|${colorHex}|${entry.label}`; }

/** Sammelt sichtbare Event-Einträge (Festival = ein Datum, Tour = je Konzert). */
function collectEntries() {
  const entries = [];
  state.allEvents.filter(ev => eventVisible(ev)).forEach(ev => {
    if (ev.event_type === 'festival') {
      entries.push({ iso: ev.date, type: 'festival', label: ev.name, id: ev.id, poster: ev.poster || null });
    } else {
      const label = Array.isArray(ev.artist) ? ev.artist.join(' + ') : ev.artist;
      (ev.concerts || []).forEach(c => {
        entries.push({ iso: c.date, type: 'tour', label, id: ev.id, poster: ev.poster || null, data: c });
      });
    }
  });
  entries.sort((a, b) => new Date(a.iso).getTime() - new Date(b.iso).getTime());
  return entries;
}

// ── Initialisierung ────────────────────────────────────────────────────
/** Läuft gerade der erste Aufbau, gehört er allen Aufrufern. @type {Promise<void> | null} */
let opening = null;

/**
 * Straße beim Öffnen des Kalenders auf heute zeigen. Three.js wird dafür erst
 * beim ersten Mal geladen. Schlägt das fehl, steht dort eine Meldung, und das
 * nächste Öffnen versucht es erneut.
 */
export async function openRoad() {
  if (renderer) {
    renderRoad();
    roadToday();
    return;
  }
  opening ??= firstOpen().finally(() => { opening = null; });
  await opening;
}

async function firstOpen() {
  const canvas = document.getElementById('road-canvas');
  if (!canvas) return;
  showNotice(canvas, 'Lade Zeitstrahl…');
  try {
    await loadThree();
  } catch (e) {
    console.error('Three.js:', e);
    showNotice(canvas, 'Der Zeitstrahl konnte nicht geladen werden. Prüfe die Verbindung und öffne den Kalender erneut.');
    return;
  }
  if (state.currentTab !== 'calendar') return; // inzwischen verlassen
  try {
    initRoad(canvas);
  } catch (e) {
    console.error('Zeitstrahl:', e);
    renderer?.dispose();
    renderer = scene = null;
    showNotice(canvas, 'Der 3D-Zeitstrahl kann in diesem Browser nicht angezeigt werden.');
  }
}

/** @param {HTMLElement} canvas */
function initRoad(canvas) {
  canvasEl = canvas;
  // Zuerst: ohne WebGL scheitert es hier, bevor etwas anderes angelegt ist.
  renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  scene = new THREE.Scene();
  scene.background = new THREE.Color();
  // Distanz-Nebel: ferne Linien/Schilder verlaufen sich sanft im Horizont.
  // Nebelfarbe = Hintergrundfarbe, damit der ferne Straßenverlauf sauber mit
  // dem Horizont verschmilzt (Fog färbt nur Geometrie, nicht den Hintergrund).
  scene.fog = new THREE.Fog(0x000000, FOG_NEAR, FOG_FAR);

  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  const fov = 70;
  camera = new THREE.PerspectiveCamera(fov, aspect, 0.1, 400);
  // Kamera AUF der Fahrbahn, leicht hinter "Heute", blickt entlang +Z
  camera.position.set(0, CAM_HEIGHT, -6);
  camera.lookAt(0, CAM_LOOK_Y, 60);

  canvas.replaceChildren(renderer.domElement);
  resizeRenderer();

  raycaster = new THREE.Raycaster();

  buildRoad();
  initCityscape();
  buildTodayMarker();
  buildPosLine();

  // initialer Zustand = heute
  roadCenterMs = new Date().setHours(0, 0, 0, 0);
  roadTargetMs = roadCenterMs;

  reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Schriftarten für die Schild-Texturen vorladen. Ohne das werden die
  // Texturen beim ersten Render mit einer breiteren Fallback-Schrift
  // gezeichnet → Text zu groß / läuft über. Sobald die echten Webfonts
  // geladen sind, alle Schilder neu zeichnen lassen.
  if (document.fonts && document.fonts.ready) {
    Promise.all([
      document.fonts.load('bold 74px "Bebas Neue"', 'Aō'), // ō: auch die erweiterten Zeichen für Bandnamen
      document.fonts.load('38px "DM Sans"'),
    ]).catch(() => {}).then(() => {
      fontsReady = true;
      for (const g of signPool) { g.userData.key = ''; }
      // Tages-/Monatstexture mit der echten Webfont neu zeichnen
      for (const c of dayCellPool) c.userData.key = '';
      for (const l of monthLabelPool) l.userData.key = '';
      for (const y of yearLabelPool) y.userData.key = '';
      dirty = true;
    });
  } else {
    fontsReady = true;
  }

  wireInput(canvas);
  window.addEventListener('resize', onResize);
  // Größenänderungen beobachten: Wenn der Kalender-Tab sichtbar wird, wächst
  // das Panel von 0 auf seine echte Breite → Renderer muss angepasst werden.
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => { resizeRenderer(); dirty = true; });
    ro.observe(canvas);
  }

  // theme.js setzt alle Farben als Inline-Stil am Wurzelelement: Schemawechsel
  // und eigene Farben erscheinen so sofort, auch ohne dass jemand fährt.
  new MutationObserver(() => { dirty = true; })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });

  running = true;
  dirty = true;
  requestAnimationFrame(tick);
}

function buildRoad() {
  roadGroup = new THREE.Group();
  // Fahrbahnfläche: langes, flaches Plane, verläuft hinter die Kamera.
  // Lokale Koordinaten: Z von -40 (hinter Kamera) bis FOG_FAR (Horizont);
  // die Group wird pro Frame auf die Kameraposition (camZ) gesetzt, sodass
  // die Straße immer unter der Kamera verläuft.
  const roadLen = FOG_FAR + 40;
  const roadGeo = new THREE.PlaneGeometry(ROAD_WIDTH, roadLen);
  roadMesh = new THREE.Mesh(roadGeo, new THREE.MeshBasicMaterial());
  roadMesh.rotation.x = -Math.PI / 2;
  roadMesh.position.set(0, -0.01, roadLen / 2 - 40);
  roadGroup.add(roadMesh);

  // Seitenlinien: Akzentlinien an beiden Rändern (durch Nebel auslaufend)
  edgeMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.6 });
  for (const side of [-1, 1]) {
    const line = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.02, roadLen), edgeMat);
    line.position.set(side * (ROAD_HALF - 0.42), 0.0, roadLen / 2 - 40);
    roadGroup.add(line);
  }

  // Der gestrichelte Mittelstreifen ist der Datums-Indikator und wird pro
  // Frame als Tages-Zellen-Pool neu aufgebaut (siehe makeDayCell/renderRoad),
  // damit jeder Strich/jede Lücke genau einem Tag entspricht.

  scene.add(roadGroup);
}

function buildTodayMarker() {
  // "Heute"-Pfosten: Akzent-Stab am Straßenrand mit Beschriftung
  todayMarker = new THREE.Mesh(new THREE.BoxGeometry(0.2, 3.0, 0.2), new THREE.MeshBasicMaterial());
  todayMarker.position.set(-ROAD_HALF - 0.8, 1.5, 0);
  scene.add(todayMarker);
}

function buildPosLine() {
  // Akzent-Querlinie über die Fahrbahn an der aktuellen Fahrtposition
  posLine = new THREE.Mesh(new THREE.BoxGeometry(ROAD_WIDTH + 0.3, 0.05, 0.15), new THREE.MeshBasicMaterial());
  scene.add(posLine);
}

/** Deterministischer Pseudo-Zufall (0..1) aus zwei ganzen Zahlen.
 *  Ohne Seed-Objekt, damit die Stadt bei jedem Frame identisch aufgebaut
 *  wird (nur die Kamera fährt, das Welt-Raster bleibt stehen). */
function rnd(a, b) {
  let x = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263);
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

/** Fenster-Textur für ein Gebäude: graue Fassade mit Raster aus erleuchteten
 *  (warm-gelben) und dunklen Fenstern. Lit/dunkel deterministisch aus `seed`. */
function makeBuildingTexture(seed, preset) {
  const S = 256;
  const cv = document.createElement('canvas');
  cv.width = S; cv.height = S;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#3a3a41';
  ctx.fillRect(0, 0, S, S);
  const cols = Math.max(2, Math.round(preset.w * 1.1));
  const rows = Math.max(3, Math.round(preset.h * 1.1));
  const pad = S * 0.06;
  const cellW = (S - pad * 2) / cols;
  const cellH = (S - pad * 2) / rows;
  const winW = cellW * 0.6, winH = cellH * 0.55;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cell = r * 31 + c * 7 + 1;
      const lit = rnd(seed, cell) > 0.5;
      ctx.fillStyle = lit ? (rnd(seed, cell * 3) > 0.6 ? '#fff2c0' : '#ffd36b') : '#22232a';
      const x = pad + c * cellW + (cellW - winW) / 2;
      const y = pad + r * cellH + (cellH - winH) / 2;
      ctx.fillRect(x, y, winW, winH);
    }
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Baut die Stadtbild-Kulisse auf: graue Gebäude (Boxen mit Fenster-Textur)
 *  beidseitig der Straße, dazwischen Straßenlaternen. Anders als Fahrbahn und
 *  Schilder ist die Stadt an ein FESTES Welt-Raster entlang Z gebunden: pro
 *  Rasterplatz `worldK` werden Größe/Fensterbild deterministisch aus `worldK`
 *  abgeleitet. Pro Frame werden nur die Rasterplätze im Sichtfenster in einen
 *  Pool aus Platzhalter-Meshes gelegt (Recycling), sodass die Stadt beim
 *  Scrollen korrekt an der Kamera vorbeizieht und stabil stehen bleibt.
 *  Der Distanz-Nebel (scene.fog) blendet ferne Gebäude automatisch aus. */
function initCityscape() {
  cityGeos = { box: new THREE.BoxGeometry(1, 1, 1) };
  cityMats = [];
  for (let pi = 0; pi < BUILD_PRESETS.length; pi++) {
    for (let v = 0; v < BUILD_VARIANTS; v++) {
      const seed = pi * 1000 + v * 137 + 7;
      cityMats.push(new THREE.MeshBasicMaterial({ map: makeBuildingTexture(seed, BUILD_PRESETS[pi]) }));
    }
  }
}

/** Ein gepoolter Gebäude-Platzhalter: Einheitsbox (per scale auf die
 *  Preset-Maße gebracht), damit kein Geometrie-Austausch nötig ist. */
function makeBuilding() {
  const mesh = new THREE.Mesh(cityGeos.box, cityMats[0]);
  mesh.visible = false;
  scene.add(mesh);
  mesh.userData = { worldK: null, side: 0, preset: BUILD_PRESETS[0] };
  return mesh;
}

/** Recycelt den Pool: ordnet die Rasterplätze im Sichtfenster zu und setzt
 *  Positionen in Weltkoordinaten (die Meshes hängen direkt an der Szene). */
function renderCityscape(camZ) {
  const slots = Math.ceil((FOG_FAR + 40) / BUILD_SPACING) + 2;
  ensurePool(buildPool, slots * 2, makeBuilding);
  const kStart = Math.floor((camZ - 40) / BUILD_SPACING);
  let s = 0;
  for (let i = 0; i < slots; i++) {
    for (const side of [-1, 1]) {
      const mesh = buildPool[s++];
      const worldK = kStart + i;
      if (mesh.userData.worldK !== worldK || mesh.userData.side !== side) {
        const pi = Math.floor(rnd(worldK, side * 3) * BUILD_PRESETS.length) % BUILD_PRESETS.length;
        const preset = BUILD_PRESETS[pi];
        const variant = Math.floor(rnd(worldK * 7 + 1, side * 5 + 2) * BUILD_VARIANTS) % BUILD_VARIANTS;
        mesh.material = cityMats[pi * BUILD_VARIANTS + variant];
        mesh.scale.set(preset.w, preset.h, preset.d);
        mesh.userData.preset = preset;
        mesh.userData.worldK = worldK;
        mesh.userData.side = side;
      }
      const preset = mesh.userData.preset;
      const z = worldK * BUILD_SPACING + (rnd(worldK, side * 13) - 0.5) * 2.0;
      const x = side * (BUILD_INNER_X + preset.w / 2 + rnd(worldK, side * 17) * 1.5);
      // Weltkoordinaten: die Meshes hängen direkt an der Szene (kein Group-
      // Offset), daher position.z = absolute Welt-Z (kamera-unabhängig).
      mesh.position.set(x, preset.h / 2, z);
      mesh.visible = true;
    }
  }
  for (let i = s; i < buildPool.length; i++) buildPool[i].visible = false;
}

// ── Pool-Helfer ─────────────────────────────────────────────────────────
/** Distanzbasierte Deckkraft (Fernwirkung): Elemente verblassen zum Horizont.
 *  Kurve analog zum OpenDesign-Konzept: fog(dz) = max(0, 1-(dz/FOG_FAR)^2.3) */
function fogOpacity(z, camZ) {
  const dz = (z - camZ) / DAY_SCALE;
  if (dz <= 0) return 1;
  const t = Math.max(0, Math.min(1, dz / (FOG_FAR - 6)));
  return Math.max(0.06, 1 - Math.pow(t, 2.6));
}
/** Tages-Zelle des Mittelstreifens: eine flache Plane (1×1 Welt-Einheiten)
 *  direkt auf der Fahrbahn, deren Textur entweder ein heller Strich
 *  (gerade Tage) oder die dunkle Lücke (ungerade Tage) mit der jeweils
 *  kontrastierenden Tageszahl ist. Ein Tag = 1 Einheit Z. */
function makeDayCell() {
  const cv = document.createElement('canvas');
  cv.width = 160; cv.height = 160;
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
  m.rotation.x = -Math.PI / 2; // flach auf die Fahrbahn legen
  m.visible = false;
  m.userData = { cv, ctx: cv.getContext('2d'), tex, key: '' };
  scene.add(m);
  return m;
}

/** Monatsname als flache Plane, direkt auf die Fahrbahn geschrieben. */
function makeMonthLabel() {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 128;
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(3.4, 1.15), mat);
  m.rotation.x = -Math.PI / 2;
  m.visible = false;
  m.userData = { cv, ctx: cv.getContext('2d'), tex, key: '' };
  scene.add(m);
  return m;
}

/** Jahreszahl als flache Plane, rechts auf die Fahrbahn geschrieben
 *  (Spiegelbild der Monatsnamen, sodass "OKT 1 2026" entsteht). */
function makeYearLabel() {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 128;
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(3.4, 1.15), mat);
  m.rotation.x = -Math.PI / 2;
  m.visible = false;
  m.userData = { cv, ctx: cv.getContext('2d'), tex, key: '' };
  scene.add(m);
  return m;
}

/** Zeichnet eine Tages-Zelle: Hintergrund (heller Strich ODER dunkle Lücke)
 *  plus die Tageszahl in der kontrastierenden Schriftfarbe. Die Textur wird
 *  so gedreht gezeichnet, dass die Zahl auf der flach liegenden Plane in
 *  Fahrtrichtung (+Z, zum Horizont) aufrecht lesbar ist. */
function drawDayCellTexture(cv, ctx, day, isDash, dashHex, roadHex) {
  const s = cv.width, h = cv.height;
  ctx.clearRect(0, 0, s, h);
  ctx.save();
  // PlaneGeometry(-90°): V der Textur zeigt nach -Z (hinten). Damit die Zahl
  // für den entlang +Z blickenden Betrachter aufrecht steht, muss sie in der
  // Textur um 180° gedreht gezeichnet werden.
  ctx.translate(s / 2, h / 2);
  ctx.rotate(Math.PI);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (isDash) {
    // Heller Strich als abgerundetes Rechteck über fast die ganze Zelle
    // (≈ 1 Tag lang), damit Strich : Lücke ≈ 1 : 1 ist.
    ctx.fillStyle = dashHex;
    roundRect(ctx, -s * 0.14, -h * 0.48, s * 0.28, h * 0.96, s * 0.14);
    ctx.fill();
  }
  ctx.fillStyle = isDash ? roadHex : dashHex; // Strich → dunkle Zahl; Lücke → helle Zahl
  const font = '"Bebas Neue", sans-serif';
  // Schriftgröße so wählen, dass die Zahl IN die Zelle passt (Strich ist nur
  // s*0.28 breit) und nicht über die Kanten hinausläuft.
  const maxW = s * 0.24;
  let size = String(day).length > 1 ? 66 : 84;
  ctx.font = `bold ${size}px ${font}`;
  while (ctx.measureText(String(day)).width > maxW && size > 18) {
    size -= 3;
    ctx.font = `bold ${size}px ${font}`;
  }
  ctx.fillText(String(day), 0, 4);
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Zeichnet einen Text (z.B. "OKT" oder "2026") auf eine flache Fahrbahn-
 *  Label-Textur. Ebenfalls 180° gedreht, damit der Text auf der Straße
 *  aufrecht steht. `align` = 'start' richtet linksbündig aus (Monat auf der
 *  linken Spur), 'end' rechtsbündig (Jahr auf der rechten Spur), sodass
 *  zusammen mit der mittigen Tageszahl "OKT 1 2026" entsteht. */
function drawMonthTexture(cv, ctx, label, fontCol, align = 'start') {
  const w = cv.width, h = cv.height;
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.rotate(Math.PI);
  // Nach der 180°-Drehung ist die horizontale Achse gespiegelt: textAlign
  // 'right' wirkt linksbündig, 'left' rechtsbündig.
  ctx.textAlign = align === 'end' ? 'left' : 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = fontCol;
  const font = '"Bebas Neue", sans-serif';
  let size = 92;
  ctx.font = `bold ${size}px ${font}`;
  const maxW = w - 48;
  while (ctx.measureText(label).width > maxW && size > 40) {
    size -= 4;
    ctx.font = `bold ${size}px ${font}`;
  }
  ctx.fillText(label, align === 'end' ? -(w / 2 - 20) : w / 2 - 20, 4);
  ctx.restore();
}

function makeSign() {
  const g = new THREE.Group();
  // Schild-Plane (Text) — doppelseitig, unlit (immer sichtbar)
  const tex = makeSignTexture('', '', '#888');
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(5.6, 2.4),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide })
  );
  plane.userData.sign = true;
  plane.position.set(0, 2.6, 0);
  // Plane zeigt standardmäßig mit der Vorderseite nach +Z (weg von der Kamera,
  // die entlang +Z blickt). Um 180° drehen, damit die Beschriftung zum
  // Betrachter zeigt und nicht gespiegelt von hinten sichtbar ist.
  plane.rotation.y = Math.PI;
  g.add(plane);
  // Schaft (Pfosten) — reicht nur bis zur Unterkante des Schilds (Schild-
  // Mitte y=2.6, Höhe 2.4 → Unterkante y=1.4)
  const poleH = 2.6 - 2.4 / 2;
  const pole = new THREE.Mesh(
    new THREE.BoxGeometry(0.14, poleH, 0.14),
    new THREE.MeshBasicMaterial({ color: 0x555555, transparent: true })
  );
  pole.position.set(0, poleH / 2, 0);
  g.add(pole);
  g.visible = false;
  scene.add(g);
  g.userData = { plane, label: '', type: '' };
  return g;
}

/** Erzeugt eine Canvas-Textur für ein Event-Schild im Stil eines deutschen
 *  Ortsschilds (Ortstafel): abgerundete Platte mit Innenumrandung und
 *  zentrierter Schrift — aber mit der Event-Kategorie-Farbe als Hintergrund
 *  und weißer Schrift/Umrandung (statt gelb/schwarz). */
function makeSignTexture(label, dateText, colorHex) {
  const w = 512, h = 220;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  const col = colorHex || '#888';
  const font = '"Bebas Neue", sans-serif';
  ctx.clearRect(0, 0, w, h);
  // Ortsschild-Form: abgerundete Platte in der Kategorie-Farbe
  const pad = 8;
  const r = 34;
  ctx.fillStyle = col;
  roundRect(ctx, pad, pad, w - pad * 2, h - pad * 2, r);
  ctx.fill();
  // Schwarze Innenumrandung (entspricht dem schwarzen Rahmen der echten Ortstafel)
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 7;
  roundRect(ctx, pad + 13, pad + 13, w - (pad + 13) * 2, h - (pad + 13) * 2, r - 9);
  ctx.stroke();
  // Künstler-Name groß in Schwarz, zentriert. Schriftgröße so weit verkleinern,
  // dass der (ggf. gekürzte) Text in die Schildbreite passt — sonst läuft er
  // über, solange die Webfont noch nicht geladen ist.
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  let name = (label || '').toUpperCase();
  if (name.length > 18) name = name.slice(0, 17) + '…';
  const maxW = w - 130;
  let size = 92;
  do {
    ctx.font = `bold ${size}px ${font}`;
    if (ctx.measureText(name).width <= maxW) break;
    size -= 2;
  } while (size > 30);
  ctx.fillStyle = '#000000';
  ctx.fillText(name, w / 2, dateText ? h / 2 - 20 : h / 2 + 2);
  // Datum klein darunter, ebenfalls in Schwarz
  if (dateText) {
    ctx.font = 'bold 36px "DM Sans", sans-serif';
    ctx.fillStyle = '#000000';
    ctx.fillText(dateText, w / 2, h / 2 + 42);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

// ── Interaktion (Scrollen, Klick) ───────────────────────────────────────
function wireInput(canvas) {
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('click', onClick);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerEnd);
  canvas.addEventListener('pointercancel', onPointerEnd);
}

/** Um `days` weiterfahren; das Datum des letzten Sprungs gilt dann nicht mehr. */
function drive(days) {
  roadTargetMs = Math.max(0, roadTargetMs + days * DAY_MS);
  navMs = null;
  dirty = true;
}

function onPointerDown(e) {
  if (pointer.id !== -1 || (e.pointerType === 'mouse' && e.button !== 0)) return;
  // Wer eine rollende Straße antippt, will sie anhalten und kein Schild öffnen.
  const stops = Math.abs(glide) > 0;
  glide = 0;
  Object.assign(pointer, { id: e.pointerId, downX: e.clientX, downY: e.clientY, y: e.clientY, time: e.timeStamp, speed: 0, moved: stops });
}

/** Nach unten ziehen holt die Straße heran: vorwärts in der Zeit. */
function onPointerMove(e) {
  if (e.pointerId !== pointer.id) return;
  if (!canvasEl.hasPointerCapture(e.pointerId)) {
    if (Math.hypot(e.clientX - pointer.downX, e.clientY - pointer.downY) <= 6) return;
    pointer.moved = true;
    canvasEl.setPointerCapture(e.pointerId);
  }
  const days = (e.clientY - pointer.y) / DRAG_PX_PER_DAY;
  const dt = Math.max(1, e.timeStamp - pointer.time);
  pointer.speed = pointer.speed * 0.6 + (days / dt) * 0.4;
  pointer.y = e.clientY;
  pointer.time = e.timeStamp;
  drive(days);
}

function onPointerEnd(e) {
  if (e.pointerId !== pointer.id) return;
  pointer.id = -1;
  const held = e.timeStamp - pointer.time > 80; // vor dem Loslassen angehalten
  if (e.type === 'pointerup' && !held && !reducedMotion && canvasEl.hasPointerCapture(e.pointerId)) {
    glide = Math.max(-MAX_GLIDE, Math.min(MAX_GLIDE, pointer.speed));
  }
}

function onWheel(e) {
  e.preventDefault();
  // Normalisiere delta (Linien/Seiten = Zeilen) auf Pixel
  let dy = e.deltaY;
  if (e.deltaMode === 1) dy *= 16;      // Zeilen
  else if (e.deltaMode === 2) dy *= 100; // Seiten
  // ≈ 1 Tag pro Scroll-Schritt: 120px-Delta entspricht 1 Tag
  const days = dy / 120;
  glide = 0;
  drive(days);
}

function onClick(e) {
  if (pointer.moved) return; // kein Klick nach Drag
  const rect = canvasEl.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1
  );
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(scene.children, true);
  for (const h of hits) {
    const o = h.object;
    const g = findSignGroup(o);
    if (!g) continue;
    if (o.userData?.sign && g.userData.id) {
      window.openDetail?.(g.userData.id);
      return;
    }
  }
}

/** Findet die Schild-Group zu einem getroffenen Mesh (über die Parent-Kette). */
function findSignGroup(obj) {
  let cur = obj;
  while (cur) {
    if (cur.userData && cur.userData.id) return cur;
    cur = cur.parent;
  }
  return null;
}

// ── Rendern (rAF-throttled) ─────────────────────────────────────────────
function tick(now) {
  if (!running || disposed) return;
  requestAnimationFrame(tick);
  const dt = Math.min(50, now - lastFrame);
  lastFrame = now;
  if (glide) {
    drive(glide * dt);
    glide *= Math.exp(-dt / GLIDE_MS);
    if (Math.abs(glide) < 0.0005) glide = 0;
  }
  // glattes Scrollen: Kamera gleicht zum Ziel
  if (!reducedMotion) {
    const diff = roadTargetMs - roadCenterMs;
    if (Math.abs(diff) > 1) {
      roadCenterMs += diff * 0.18;
      dirty = true;
    }
  } else {
    if (roadTargetMs !== roadCenterMs) { roadCenterMs = roadTargetMs; dirty = true; }
  }
  if (dirty) { renderRoad(); dirty = false; }
}

export function renderRoad() {
  if (!scene || !renderer || !canvasEl) return;
  // Sicherstellen, dass der Renderer eine echte Größe hat (z.B. wenn der Tab
  // gerade erst sichtbar wurde und das Panel von 0 gewachsen ist).
  resizeRenderer();
  const camZ = dateZ(roadCenterMs);
  camera.position.z = camZ;
  camera.lookAt(0, CAM_LOOK_Y, camZ + 60);

  // Fahrbahn + Linien folgen der Kamera (lokale Z um 0), damit die Straße
  // immer direkt unter der Kamera in Richtung Horizont verläuft.
  if (roadGroup) roadGroup.position.z = camZ;

  // Stadtbild-Kulisse: festes Welt-Raster, per Pool recycelt (zieht an der
  // Kamera vorbei, bleibt aber an seinen Welt-Z-Positionen stehen).
  renderCityscape(camZ);

  const accentCol = cssColor('--accent', new THREE.Color(0xe8ff47));
  applySceneColors(accentCol);

  const days = visibleDayWindow(roadCenterMs, 4);

  // ── Mittelstreifen als Datums-Indikator ───────────────────────────────
  // Jeder Tag = ein 1 Einheit langes Zellen-Intervall: gerade Offsets sind
  // ein heller Strich (dunkle Tageszahl in Straßenfarbe), ungerade eine
  // dunkle Lücke (helle Tageszahl). So wechselt die Schriftfarbe Tag für Tag
  // und passt sich der jeweils kontrastierenden Fläche an.
  const dashCol = cssColor('--text', new THREE.Color(0xdddddd));
  const dashHex = '#' + dashCol.getHexString();
  const dayCells = days.filter(d => d.offset >= -4);
  ensurePool(dayCellPool, dayCells.length, makeDayCell);
  for (let i = 0; i < dayCells.length; i++) {
    const m = dayCellPool[i];
    const d = dayCells[i];
    const z = camZ + d.offset * DAY_SCALE;
    const isDash = (d.offset % 2 === 0);
    const dt = noonDate(roadCenterMs + d.offset * DAY_MS);
    const day = dt.getDate();
    m.visible = true;
    m.position.set(0, 0.02, z);
    const key = `${day}|${isDash}|${dashHex}|${roadColHex}`;
    if (m.userData.key !== key) {
      drawDayCellTexture(m.userData.cv, m.userData.ctx, day, isDash, dashHex, roadColHex);
      m.userData.tex.needsUpdate = true;
      m.userData.key = key;
    }
    m.material.opacity = fogOpacity(z, camZ);
  }
  for (let i = dayCells.length; i < dayCellPool.length; i++) dayCellPool[i].visible = false;

  // ── Monatsnamen auf der Fahrbahn (Monatsanfang) ───────────────────────
  // Linksbündig auf der linken Fahrbahnhälfte platziert, damit die Namen
  // nicht die mittigen Tageszahlen überlagern. Schrift in der Akzentfarbe.
  const accentHex = '#' + accentCol.getHexString();
  const months = days.filter(d => d.isMonthStart && d.offset >= 0);
  ensurePool(monthLabelPool, months.length, makeMonthLabel);
  for (let i = 0; i < months.length; i++) {
    const m = monthLabelPool[i];
    const d = months[i];
    const z = camZ + d.offset * DAY_SCALE;
    const dt = noonDate(roadCenterMs + d.offset * DAY_MS);
    const label = MONTHS[dt.getMonth()].toUpperCase();
    m.visible = true;
    m.position.set(ROAD_HALF * 0.85, 0.05, z);
    const key = `${label}|${accentHex}`;
    if (m.userData.key !== key) {
      drawMonthTexture(m.userData.cv, m.userData.ctx, label, accentHex);
      m.userData.tex.needsUpdate = true;
      m.userData.key = key;
    }
    m.material.opacity = fogOpacity(z, camZ);
  }
  for (let i = months.length; i < monthLabelPool.length; i++) monthLabelPool[i].visible = false;

  // ── Jahreszahl auf der Fahrbahn (rechte Seite, zu jedem Monatsanfang) ──
  // Spiegelbild des Monatsnamens auf der rechten Spur, sodass zusammen mit
  // der mittigen Tageszahl "OKT 1 2026" entsteht. Schrift in der Akzentfarbe.
  ensurePool(yearLabelPool, months.length, makeYearLabel);
  for (let i = 0; i < months.length; i++) {
    const m = yearLabelPool[i];
    const d = months[i];
    const z = camZ + d.offset * DAY_SCALE;
    const dt = noonDate(roadCenterMs + d.offset * DAY_MS);
    const label = String(dt.getFullYear());
    m.visible = true;
    m.position.set(-ROAD_HALF * 0.85, 0.05, z);
    const key = `${label}|${accentHex}`;
    if (m.userData.key !== key) {
      drawMonthTexture(m.userData.cv, m.userData.ctx, label, accentHex, 'end');
      m.userData.tex.needsUpdate = true;
      m.userData.key = key;
    }
    m.material.opacity = fogOpacity(z, camZ);
  }
  for (let i = months.length; i < yearLabelPool.length; i++) yearLabelPool[i].visible = false;

  // Heute-Marker am heutigen Datum positionieren
  if (todayMarker) todayMarker.position.z = dateZ(new Date().setHours(0, 0, 0, 0));

  // Positions-Querlinie an der aktuellen Fahrtposition (Akzent)
  if (posLine) posLine.position.z = camZ;

  // Event-Schilder (nur im Sichtfenster, alternierend links/rechts)
  const entries = collectEntries();
  // Stabile Seitenzuordnung: Index in der *vollständigen* Liste statt im
  // Sichtfenster, damit Schilder beim Scrollen nicht plötzlich die Seite
  // wechseln (der Sichtfenster-Index verschiebt sich laufend).
  const sideById = new Map();
  for (let idx = 0; idx < entries.length; idx++) sideById.set(entries[idx].id + '|' + entries[idx].iso, idx % 2 === 0 ? 1 : -1);
  const visible = entries.filter(e => {
    const z = dateZ(new Date(e.iso + 'T12:00:00').getTime());
    const off = z - camZ;
    return off > -2 && off < FOG_FAR - 6;
  });
  ensurePool(signPool, visible.length, makeSign);
  for (let i = 0; i < visible.length; i++) {
    const g = signPool[i];
    const e = visible[i];
    const z = dateZ(new Date(e.iso + 'T12:00:00').getTime());
    g.visible = true;
    // alternierend links/rechts (stabil pro Event)
    const side = sideById.get(e.id + '|' + e.iso) || 1;
    g.position.set(side * SIGN_X, 0, z);
    g.userData.id = e.id;
    const color = e.type === 'festival' ? cssColor('--festival', new THREE.Color(0xff4d8d)) : cssColor('--tour', new THREE.Color(0x19c6e6));
    const colorHex = '#' + color.getHexString();
    const key = signKey(e, colorHex);
    if (!fontsReady || g.userData.key !== key) {
      g.userData.key = key;
      const oldMap = g.userData.plane.material.map;
      g.userData.plane.material.map = makeSignTexture(e.label, fmtIso(e.iso), colorHex);
      g.userData.plane.material.needsUpdate = true;
      if (oldMap && oldMap.dispose) oldMap.dispose();
    }
    // Fernwirkung: Schild verblasst zum Horizont
    const op = fogOpacity(z, camZ);
    g.userData.plane.material.opacity = op;
    g.children[1].material.opacity = op;
  }
  for (let i = visible.length; i < signPool.length; i++) signPool[i].visible = false;

  updateDateHeader();

  renderer.render(scene, camera);
}

function updateDateHeader() {
  const el = document.getElementById('road-date');
  if (!el) return;
  const { dmy, year } = formatRoadDate(Math.round(roadCenterMs / DAY_MS) * DAY_MS);
  el.innerHTML = `<span class="road-date-dmy">${esc(dmy)}</span> <span class="road-date-year">${esc(String(year))}</span>`;
}

function fmtIso(iso) {
  const p = iso.split('-');
  return p.length === 3 ? `${p[2]}.${p[1]}.${p[0]}` : iso;
}

function ensurePool(pool, count, make) {
  while (pool.length < count) pool.push(make());
  return pool;
}

// ── Navigation ──────────────────────────────────────────────────────────
/** Springe zu heute (Startpunkt). Gebunden an den "Heute"-Button. */
export function roadToday() {
  roadCenterMs = new Date().setHours(0, 0, 0, 0);
  roadTargetMs = roadCenterMs;
  glide = 0;
  navMs = null;
  dirty = true;
}

/**
 * Springe zum nächsten (1) / vorherigen (-1) sichtbaren Event relativ zur
 * aktuellen Fahrtposition.
 * @param {number} direction 1 = nächstes, -1 = vorheriges
 */
export function roadNavEvent(direction) {
  if (!state.allEvents.length) return;
  // Nach einem Sprung steht die Kamera vor dem Event: von dort aus weiterzählen.
  const center = navMs ?? roadCenterMs;
  const refs = [];
  state.allEvents.filter(ev => eventVisible(ev)).forEach(ev => {
    if (ev.event_type === 'festival') {
      refs.push(new Date(ev.date + 'T12:00:00').getTime());
    } else {
      (ev.concerts || []).forEach(c => refs.push(new Date(c.date + 'T12:00:00').getTime()));
    }
  });
  refs.sort((a, b) => a - b);
  if (!refs.length) return;
  let target;
  if (direction === 1) {
    target = refs.find(t => t > center) ?? refs[refs.length - 1];
  } else {
    target = [...refs].reverse().find(t => t < center) ?? refs[0];
  }
  // Event soll sichtbar im Fenster liegen → 10 Tage vor dem fernen Rand
  roadTargetMs = new Date(target).setHours(0, 0, 0, 0) - 10 * DAY_MS;
  roadCenterMs = roadTargetMs;
  glide = 0;
  navMs = target;
  dirty = true;
}

// ── Resize ──────────────────────────────────────────────────────────────
/** Passt Renderer und Kamera an die aktuelle Canvas-Größe an. */
function resizeRenderer() {
  if (!canvasEl || !renderer || !camera) return;
  const w = canvasEl.clientWidth, h = canvasEl.clientHeight;
  if (!w || !h) return; // Tab noch versteckt — beim Sichtbarwerden via RO nachholen
  const size = renderer.getSize(new THREE.Vector2()); // ohne Pixeldichte, anders als domElement.width
  if (size.x === w && size.y === h) return;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  dirty = true;
}

function onResize() {
  resizeRenderer();
}
