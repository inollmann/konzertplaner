// ══════════════════════════════════════════════════════════════════════
// ticket-scan-worker.js — Ticket suchen und gerade ziehen, ohne dass die
// Oberfläche stockt. Hält das Foto, bis der Worker beendet wird.
// Jede Nachricht { id, type, … } bekommt eine Antwort { id, result | error }.
// ══════════════════════════════════════════════════════════════════════

import { analyse, detectTicket, followSides } from './ticket-detect.js';
import { flatSize, flatten } from './ticket-warp.js';

/** @type {import('./ticket-detect.js').Maps} */ let maps;
/** @type {import('./ticket-detect.js').Pixels} */ let photo;

const tasks = {
  detect({ small, large }) {
    photo = large;
    maps = analyse(small);
    return detectTicket(maps);
  },
  follow: ({ corners }) => followSides(maps, corners),
  flatten({ corners, sides, max }) {
    const size = flatSize(corners, photo.width, photo.height, max);
    return { ...size, data: flatten(photo, corners, sides, size) };
  },
};

self.onmessage = ({ data }) => {
  try {
    const result = tasks[data.type](data);
    /** @type {any} */ (self).postMessage({ id: data.id, result }, result?.data ? [result.data.buffer] : []);
  } catch (err) {
    self.postMessage({ id: data.id, error: String(err) });
  }
};
