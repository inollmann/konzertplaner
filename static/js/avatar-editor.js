// ══════════════════════════════════════════════════════════════════════
// avatar-editor.js — Profilbild wählen, quadratisch zuschneiden, hochladen
//
// Das Bild verlässt den Browser nur zugeschnitten und verkleinert. Durch das
// Neuzeichnen fallen auch Metadaten wie der Aufnahmeort weg.
// ══════════════════════════════════════════════════════════════════════

import { openModal, closeModal, showAlert, showConfirm } from './ui.js';
import { apiCall, ApiError } from './api.js';

const OUT_SIZE = 512;
const MAX_FILE = 30 * 1024 * 1024;
const MAX_UPLOAD = 2 * 1024 * 1024;
export const MAX_ZOOM = 4;

/** @type {{img: any, w: number, h: number, cx: number, cy: number, zoom: number}|null} */
let _crop = null;
let _wired = false;

const $ = id => document.getElementById(id);

/**
 * Quadratischer Ausschnitt in Bildpixeln; bleibt immer innerhalb des Bildes.
 * @param {{w:number, h:number, cx:number, cy:number, zoom:number}} c
 * @returns {{x:number, y:number, side:number}}
 */
export function cropRect({ w, h, cx, cy, zoom }) {
  const side = Math.min(w, h) / Math.min(MAX_ZOOM, Math.max(1, zoom));
  const clamp = (v, max) => Math.min(Math.max(v - side / 2, 0), max - side);
  return { x: clamp(cx, w), y: clamp(cy, h), side };
}

/**
 * Ausschnitt um Bildschirmpixel verschieben.
 * @param {{w:number, h:number, cx:number, cy:number, zoom:number}} c
 * @param {number} dx @param {number} dy @param {number} view Kantenlänge der Vorschau
 */
export function panCrop(c, dx, dy, view) {
  const { x, y, side } = cropRect(c);
  const moved = cropRect({ ...c, cx: x + side / 2 - dx * side / view, cy: y + side / 2 - dy * side / view });
  return { ...c, cx: moved.x + side / 2, cy: moved.y + side / 2 };
}

/** Bilddatei mit korrekter EXIF-Drehung dekodieren. @param {Blob} file */
async function decode(file) {
  try {
    const img = await createImageBitmap(file, { imageOrientation: 'from-image' });
    return { img, w: img.width, h: img.height };
  } catch { /* ältere Browser: <img> dreht selbst */ }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { img, w: img.naturalWidth, h: img.naturalHeight };
  } finally { URL.revokeObjectURL(url); }
}

function draw(canvas, size) {
  const { x, y, side } = cropRect(_crop);
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.fillStyle = '#fff'; // JPEG kennt keine Transparenz
  g.fillRect(0, 0, size, size);
  g.drawImage(_crop.img, x, y, side, side, 0, 0, size, size);
}

function preview() { if (_crop) draw($('avatar-canvas'), OUT_SIZE); }

function wire() {
  if (_wired) return;
  _wired = true;
  const canvas = $('avatar-canvas');
  const pan = (dx, dy) => { if (_crop) { Object.assign(_crop, panCrop(_crop, dx, dy, canvas.clientWidth || OUT_SIZE)); preview(); } };
  const zoom = v => { if (_crop) { _crop.zoom = Math.min(MAX_ZOOM, Math.max(1, v)); $('avatar-zoom').value = String(_crop.zoom); preview(); } };
  let last = null;
  canvas.addEventListener('pointerdown', e => { last = [e.clientX, e.clientY]; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', e => {
    if (!last) return;
    pan(e.clientX - last[0], e.clientY - last[1]);
    last = [e.clientX, e.clientY];
  });
  ['pointerup', 'pointercancel'].forEach(t => canvas.addEventListener(t, () => { last = null; }));
  canvas.addEventListener('wheel', e => { e.preventDefault(); zoom(_crop.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)); }, { passive: false });
  canvas.addEventListener('keydown', e => {
    const step = { ArrowLeft: [10, 0], ArrowRight: [-10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] }[e.key];
    if (step) { e.preventDefault(); pan(step[0], step[1]); }
  });
  $('avatar-zoom').addEventListener('input', e => zoom(Number(e.target.value)));
}

/** Gewählte Datei prüfen und den Zuschnitt öffnen. @param {HTMLInputElement} input */
export async function pickAvatar(input) {
  const file = input.files[0];
  input.value = ''; // dieselbe Datei darf erneut gewählt werden
  if (!file) return;
  if (file.size > MAX_FILE) { showAlert('Das Bild ist größer als 30 MB. Bitte wähle ein kleineres.', 'Fehler'); return; }
  let img;
  try { img = await decode(file); } catch { /* unten */ }
  if (!img?.w || !img?.h) {
    showAlert('Diese Datei lässt sich nicht als Bild öffnen. Bitte nimm ein JPEG, PNG oder WebP.', 'Fehler');
    return;
  }
  _crop = { ...img, cx: img.w / 2, cy: img.h / 2, zoom: 1 };
  wire();
  $('avatar-zoom').value = '1';
  preview();
  openModal('avatar-modal');
}

/** Zuschnitt schließen und das Bild freigeben. */
export function closeAvatarModal() {
  closeModal('avatar-modal');
  _crop?.img.close?.();
  _crop = null;
}

/** Ausschnitt hochladen. */
export async function saveAvatar() {
  if (!_crop) return;
  const btn = $('avatar-save');
  btn.disabled = true;
  try {
    const canvas = document.createElement('canvas');
    draw(canvas, OUT_SIZE);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob) throw new ApiError('Das Bild konnte nicht verarbeitet werden.', 0);
    if (blob.size > MAX_UPLOAD) throw new ApiError('Das Bild ist zu groß.', 413);
    const fd = new FormData();
    fd.append('avatar', blob, 'avatar.jpg');
    await apiCall('/api/account/avatar', 'POST', fd);
    closeAvatarModal();
    window.dispatchEvent(new CustomEvent('profilechange'));
  } catch (err) {
    showAlert(err.message, 'Fehler');
  } finally { btn.disabled = false; }
}

/** Profilbild entfernen. */
export function removeAvatar() {
  showConfirm('Profilbild entfernen? Stattdessen erscheint der erste Buchstabe deines Vornamens.', async () => {
    try {
      await apiCall('/api/account/avatar', 'DELETE');
      window.dispatchEvent(new CustomEvent('profilechange'));
    } catch (err) { showAlert(err.message, 'Fehler'); }
  }, 'Profilbild entfernen');
}
