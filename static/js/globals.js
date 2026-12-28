// ══════════════════════════════════════════════════════════════════════
// globals.js — window shim for inline onclick handlers
//
// The SPA uses inline `onclick="fn(...)"` attributes in template strings
// and in index.html. These resolve against the global scope, so every
// function reachable from an inline handler must be on `window`. This
// module imports every public export and assigns it to `window`, so the
// rest of the codebase can use clean ES module imports without worrying
// about the global-scope contract.
//
// This file has no logic of its own — it is pure plumbing. Import it once
// from main.js (or directly from index.html) and the handlers work.
// ══════════════════════════════════════════════════════════════════════

import * as access    from './access.js';
import * as accounts  from './accounts.js';
import * as api       from './api.js';
import * as admin     from './admin.js';
import * as artistImages from './artist-images.js';
import * as auth      from './auth.js';
import * as avatar    from './avatar.js';
import * as avatarEditor from './avatar-editor.js';
import * as bandCard  from './band-card.js';
import * as calendar  from './calendar.js';
import * as calendarFeed from './calendar-feed.js';
import * as catalogues from './catalogues.js';
import * as editor    from './event-editor.js';
import * as eventChange from './event-change.js';
import * as eventim   from './eventim.js';
import * as favourites from './favourites.js';
import * as filters   from './filters.js';
import * as friends   from './friends.js';
import * as homeAssistant from './home-assistant.js';
import * as icons     from './icons.js';
import * as list      from './list.js';
import * as logoEditor from './logo-editor.js';
import * as map       from './map.js';
import * as news      from './news.js';
import * as notifs    from './notifications.js';
import * as notifSync from './notif-sync.js';
import * as push      from './push.js';
import * as ratings   from './ratings.js';
import * as recap     from './recap.js';
import * as road      from './road.js';
import * as schedule  from './schedule.js';
import * as scheduleEditor from './schedule-editor.js';
import * as session   from './session.js';
import * as setlistPlayer from './setlist-player.js';
import * as setlists  from './setlists.js';
import * as songs     from './songs.js';
import * as sharing   from './sharing.js';
import * as shows     from './shows.js';
import * as venueMap  from './venue-map.js';
import * as yearStrip from './year-strip.js';
import * as state     from './state.js';
import * as theme     from './theme.js';
import * as tickets   from './tickets.js';
import * as ticketStack from './ticket-stack.js';
import * as tools     from './tools.js';
import * as ui        from './ui.js';

const w = /** @type {any} */ (window);

for (const [name, mod] of Object.entries({
  access, accounts, admin, api, artistImages, auth, avatar, avatarEditor, bandCard, calendar, calendarFeed, catalogues, editor, eventChange, eventim, favourites, filters, friends,
  homeAssistant, icons, list, logoEditor, map, news, notifs, notifSync, push, ratings, recap, road, schedule, scheduleEditor, session, setlistPlayer, setlists, sharing, shows, songs, state, theme, tickets, ticketStack, tools, ui, venueMap, yearStrip,
})) {
  for (const [exportName, value] of Object.entries(mod)) {
    w[exportName] = value;
  }
}
