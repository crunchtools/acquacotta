/**
 * Acquacotta Utility Functions
 *
 * Pure functions extracted for testability.
 * These functions have no DOM dependencies and can be tested in isolation.
 */

// Make functions available globally for browser use
// and export for testing environments
(function(global) {
    'use strict';

    /**
     * Detect if the date has changed since the last known date.
     * Used to refresh views at midnight or when returning from background.
     *
     * @param {string|null} lastKnownDate - Previous date string (YYYY-MM-DD) or null
     * @param {Date} now - Current date/time
     * @param {string} timezone - IANA timezone string (e.g., 'America/New_York')
     * @returns {object} - { changed: boolean, newDate: string }
     */
    function detectDateChange(lastKnownDate, now, timezone) {
        const todayStr = now.toLocaleDateString('en-CA', { timeZone: timezone });
        const changed = lastKnownDate !== null && lastKnownDate !== todayStr;
        return { changed: changed, newDate: todayStr };
    }

    /**
     * Format a date according to the specified format.
     *
     * @param {Date|string} date - Date to format
     * @param {string} format - 'us' (MM/DD/YYYY), 'eu' (DD/MM/YYYY), or 'iso' (YYYY-MM-DD)
     * @returns {string} - Formatted date string
     */
    function formatDate(date, format) {
        const d = new Date(date);
        const day = d.getDate();
        const month = d.getMonth() + 1;
        const year = d.getFullYear();

        if (format === 'eu') {
            return day + '/' + month + '/' + year;
        } else if (format === 'iso') {
            return year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
        } else {
            // US format (default)
            return month + '/' + day + '/' + year;
        }
    }

    /**
     * Format a date with day name.
     *
     * @param {Date|string} date - Date to format
     * @param {string} format - 'us', 'eu', or 'iso'
     * @returns {string} - Formatted date string with day name
     */
    function formatDateWithDay(date, format) {
        const d = new Date(date);
        const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const dayName = dayNames[d.getDay()];
        const day = d.getDate();
        const month = d.getMonth() + 1;
        const monthName = monthNames[d.getMonth()];
        const year = d.getFullYear();

        if (format === 'eu') {
            return dayName + ', ' + day + ' ' + monthName + ' ' + year;
        } else if (format === 'iso') {
            return dayName + ', ' + year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
        } else {
            // US format (default)
            return dayName + ', ' + monthName + ' ' + day + ', ' + year;
        }
    }

    function browserTimezone() {
        return Intl.DateTimeFormat().resolvedOptions().timeZone;
    }

    /**
     * The YYYY-MM-DD date a number of days after another. Pure calendar arithmetic:
     * no timezone is involved, so a 23- or 25-hour day can't shift the result.
     */
    function addDays(dayStr, days) {
        var parts = dayStr.split('-').map(Number);
        return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days)).toISOString().slice(0, 10);
    }

    /**
     * Day of the week of a YYYY-MM-DD date, 0 = Sunday.
     */
    function dayOfWeek(dayStr) {
        var parts = dayStr.split('-').map(Number);
        return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
    }

    /**
     * Wall clock fields of a moment in a timezone.
     * h23 because some browsers read midnight as hour 24 under hour12: false.
     */
    function zonedParts(date, timezone) {
        var parts = {};
        new Intl.DateTimeFormat('en-US', {
            timeZone: timezone, hourCycle: 'h23',
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric'
        }).formatToParts(date).forEach(function(part) {
            parts[part.type] = parseInt(part.value, 10);
        });
        return parts;
    }

    /**
     * The hour, 0-23, of a moment in a timezone.
     */
    function hourInTz(date, timezone) {
        return zonedParts(date, timezone).hour;
    }

    /**
     * How far a timezone's wall clock is ahead of UTC at a moment, in milliseconds.
     */
    function tzOffsetMs(date, timezone) {
        var p = zonedParts(date, timezone);
        var wholeSeconds = Math.floor(date.getTime() / 1000) * 1000;
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wholeSeconds;
    }

    /**
     * The moment a wall clock in a timezone reads a given date and time.
     * Matches native Date at the DST edges: a time skipped in spring moves forward
     * (2:30 means 3:30), and a time repeated in fall means the first one.
     *
     * @param {string} dayStr - Date string (YYYY-MM-DD)
     * @param {string} timeStr - Time string (HH:MM)
     * @param {string} timezone - IANA timezone string
     * @returns {Date}
     */
    function zonedTimeToUtc(dayStr, timeStr, timezone) {
        var d = dayStr.split('-').map(Number);
        var t = timeStr.split(':').map(Number);
        var wall = Date.UTC(d[0], d[1] - 1, d[2], t[0], t[1]);
        var DAY_MS = 86400000;
        var offsetBefore = tzOffsetMs(new Date(wall - DAY_MS), timezone);
        var offsetAfter = tzOffsetMs(new Date(wall + DAY_MS), timezone);
        var matches = [wall - offsetBefore, wall - offsetAfter].filter(function(utc) {
            return tzOffsetMs(new Date(utc), timezone) === wall - utc;
        });
        return new Date(matches.length ? Math.min.apply(null, matches) : wall - offsetBefore);
    }

    /**
     * Get date range for a period (day, week, or month).
     *
     * @param {string} period - 'day', 'week', or 'month'
     * @param {string} dateStr - Reference date in YYYY-MM-DD format
     * @param {string} [timezone] - IANA timezone days are counted in, browser timezone if omitted
     * @returns {object} - { start: ISO string, end: ISO string, dates: YYYY-MM-DD strings }
     */
    function getDateRange(period, dateStr, timezone) {
        var tz = timezone || browserTimezone();
        var parts = dateStr.split('-').map(Number);
        var first, end;

        if (period === 'day') {
            first = dateStr;
            end = addDays(first, 1);
        } else if (period === 'week') {
            first = addDays(dateStr, -dayOfWeek(dateStr));
            end = addDays(first, 7);
        } else {
            // month
            first = new Date(Date.UTC(parts[0], parts[1] - 1, 1)).toISOString().slice(0, 10);
            end = new Date(Date.UTC(parts[0], parts[1], 1)).toISOString().slice(0, 10);
        }

        var dates = [];
        for (var day = first; day < end; day = addDays(day, 1)) {
            dates.push(day);
        }

        return {
            start: zonedTimeToUtc(first, '00:00', tz).toISOString(),
            end: zonedTimeToUtc(end, '00:00', tz).toISOString(),
            dates: dates
        };
    }

    /**
     * Derive date format from timezone region.
     *
     * @param {string} tz - IANA timezone string
     * @returns {string} - 'us', 'eu', or 'iso'
     */
    function getDateFormatForTimezone(tz) {
        if (!tz) return 'us';

        // America/* -> US format (MM/DD/YYYY, 12hr, Sunday first)
        if (tz.startsWith('America/') || tz.startsWith('US/')) {
            return 'us';
        }

        // Asia/* -> ISO format (YYYY-MM-DD, 24hr)
        if (tz.startsWith('Asia/')) {
            return 'iso';
        }

        // Europe/*, Africa/*, etc. -> EU format (DD/MM/YYYY, 24hr, Monday first)
        if (tz.startsWith('Europe/') || tz.startsWith('Africa/') ||
            tz.startsWith('Atlantic/') || tz.startsWith('Indian/')) {
            return 'eu';
        }

        // Default to US format
        return 'us';
    }

    /**
     * Snap minutes to nearest 30-minute interval.
     *
     * @param {number} minutes - Minutes value (0-59)
     * @returns {number} - Snapped minutes (0, 30, or 60)
     */
    function snapTo30Minutes(minutes) {
        return Math.round(minutes / 30) * 30;
    }

    /**
     * Format time as HH:MM with 30-minute snapping.
     *
     * @param {Date} date - Date object
     * @returns {string} - Time string in HH:MM format
     */
    function formatTimeSnapped(date) {
        const snappedMinutes = snapTo30Minutes(date.getMinutes());
        const hours = snappedMinutes >= 60 ? date.getHours() + 1 : date.getHours();
        return String(hours % 24).padStart(2, '0') + ':' + String(snappedMinutes % 60).padStart(2, '0');
    }

    /**
     * Calculate duration between two times in minutes.
     *
     * @param {Date|string} startTime - Start time
     * @param {Date|string} endTime - End time
     * @returns {number} - Duration in minutes
     */
    function calculateDuration(startTime, endTime) {
        const start = new Date(startTime);
        const end = new Date(endTime);
        return Math.round((end - start) / (1000 * 60));
    }

    /**
     * Format minutes as human-readable duration.
     *
     * @param {number} minutes - Duration in minutes
     * @returns {string} - Formatted string (e.g., "2h 30m" or "45m")
     */
    function formatMinutesAsDuration(minutes) {
        if (minutes < 60) {
            return minutes + 'm';
        }
        const hours = Math.floor(minutes / 60);
        const mins = minutes % 60;
        if (mins === 0) {
            return hours + 'h';
        }
        return hours + 'h ' + mins + 'm';
    }

    /**
     * Get today's date string in YYYY-MM-DD format for a timezone.
     *
     * @param {string} timezone - IANA timezone string
     * @returns {string} - Date string in YYYY-MM-DD format
     */
    function getTodayString(timezone) {
        return new Date().toLocaleDateString('en-CA', { timeZone: timezone });
    }

    /**
     * Check if a date string is today.
     *
     * @param {string} dateStr - Date string in YYYY-MM-DD format
     * @param {string} timezone - IANA timezone string
     * @returns {boolean} - True if date is today
     */
    function isToday(dateStr, timezone) {
        return dateStr === getTodayString(timezone);
    }

    /**
     * Delay before retrying a failed cloud sync: doubles per failure from 30s,
     * capped at 10 minutes, scaled by ±20% jitter so clients that failed
     * together don't retry together.
     *
     * @param {number} failures - Consecutive failures so far (1 for the first)
     * @param {number} [rand] - Value in [0, 1) for the jitter; Math.random() if omitted
     * @returns {number} - Delay in milliseconds
     */
    function syncRetryDelay(failures, rand) {
        const base = Math.min(30000 * Math.pow(2, Math.max(failures, 1) - 1), 600000);
        const r = rand === undefined ? Math.random() : rand;
        return Math.round(base * (0.8 + 0.4 * r));
    }

    /**
     * Where a horizontal swipe on the mobile week view should land. Swipes
     * shorter than 50px or not clearly horizontal are ignored; swiping past
     * either end of the week rolls into the adjacent week.
     *
     * @param {number} index - Currently selected day (0-6)
     * @param {number} dx - Horizontal travel in px (negative = swipe left)
     * @param {number} dy - Vertical travel in px
     * @returns {object|null} - { index, weekDelta } or null if not a swipe
     */
    function weekSwipeTarget(index, dx, dy) {
        if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return null;
        const next = index + (dx < 0 ? 1 : -1);
        if (next > 6) return { index: 0, weekDelta: 1 };
        if (next < 0) return { index: 6, weekDelta: -1 };
        return { index: next, weekDelta: 0 };
    }

    /**
     * Resolve the user's saved tab order against the tabs that actually exist.
     * Unknown or repeated ids are dropped; a tab missing from the saved order
     * (e.g. a newly added plugin) is slotted in after its default predecessor.
     *
     * @param {Array|undefined} saved - The user's tab_order setting
     * @param {Array} available - Tab ids in default order
     * @returns {Array} - A complete ordering of the available tabs
     */
    function resolveTabOrder(saved, available) {
        if (!Array.isArray(saved)) return available.slice();
        const order = saved.filter((id, i) => available.indexOf(id) !== -1 && saved.indexOf(id) === i);
        available.forEach((id, i) => {
            if (order.indexOf(id) !== -1) return;
            const before = available.slice(0, i).reverse().find(prev => order.indexOf(prev) !== -1);
            order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, id);
        });
        return order;
    }

    /**
     * Parse a deep-link hash: "#view", "#view/arg" or "#view/kind/id".
     * Segments are URI-decoded; a malformed escape makes the whole route invalid.
     *
     * @param {string} hash - location.hash, with or without the leading "#"
     * @returns {object|null} - { view, kind, id } (missing parts are ''), or null
     */
    function parseRoute(hash) {
        var raw = String(hash || '').replace(/^#?\/?/, '');
        if (!raw) return null;
        var parts = raw.split('/');
        if (parts.length > 3) parts = parts.slice(0, 2).concat([parts.slice(2).join('/')]);
        try {
            parts = parts.map(decodeURIComponent);
        } catch (e) {
            console.warn('Ignoring malformed deep link:', e.message);
            return null;
        }
        if (!/^[a-z][a-z0-9_-]*$/.test(parts[0])) return null;
        return { view: parts[0], kind: parts[1] || '', id: parts[2] || '' };
    }

    /**
     * Build a deep-link hash; the inverse of parseRoute. Empty trailing parts are dropped.
     *
     * @param {string} view - Tab id (e.g. 'todos')
     * @param {string} [kind] - Sub-route (e.g. 'item', 'list', 'week')
     * @param {string} [id] - Item id or name
     * @returns {string} - e.g. "#todos/item/0f3c…"
     */
    function formatRoute(view, kind, id) {
        var parts = [view, kind, id].map(function(p) { return p === undefined || p === null ? '' : String(p); });
        while (parts.length > 1 && !parts[parts.length - 1]) parts.pop();
        return '#' + parts.map(encodeURIComponent).join('/');
    }

    /**
     * Whether an RT status is a closed one (resolved, rejected, deleted).
     * Everything else, custom lifecycle statuses included, counts as active.
     *
     * @param {string} status - RT ticket status
     * @returns {boolean}
     */
    function rtStatusIsClosed(status) {
        return ['resolved', 'rejected', 'deleted'].indexOf(String(status || '').toLowerCase()) !== -1;
    }

    /**
     * The sub-tab a route names, as [kind, id], or null when it names an item or
     * the view keeps no sub-tab memory. Also validates a record read back from
     * IndexedDB, so a stale or hand-edited one is ignored rather than applied.
     *
     * @param {string[]} [tabs] - The view's sub-tab kinds ('' is its default tab)
     * @param {string} [kind] - Route kind (e.g. 'list'); empty for the default tab
     * @param {string} [id] - Route id (e.g. a list id)
     * @returns {string[]|null} - e.g. ['list', 'professional']
     */
    function subTabOf(tabs, kind, id) {
        kind = kind === undefined || kind === null ? '' : kind;
        id = id === undefined || id === null ? '' : id;
        if (!Array.isArray(tabs) || typeof kind !== 'string' || typeof id !== 'string') return null;
        return tabs.indexOf(kind) === -1 ? null : [kind, id];
    }

    /**
     * Whether a cached Social posts window may be shown: it must belong to the
     * signed-in account and be the same window. No account, no cache.
     *
     * @param {object|null} cached - { email, from, posts } from localStorage
     * @param {string} email - The signed-in account's email
     * @param {string} from - The window start, ISO-8601
     * @returns {boolean}
     */
    function socialPostsCacheUsable(cached, email, from) {
        return !!cached && !!email && cached.email === email && cached.from === from;
    }

    /**
     * Build the RT settings save payload from the form, or explain what's missing.
     * A blank secret input keeps the saved one (secrets are never read back).
     * Choosing the token clears basic_user, because a saved username wins over it.
     *
     * @param {object} form - { method: 'basic'|'token', baseUrl, publicUrl, query, user, pass, token }
     * @param {object} saved - Last server config: { has_basic_pass, has_rest_token }
     * @returns {object} - { payload } or { error }
     */
    function buildRTConfigPayload(form, saved) {
        const known = saved || {};
        if (form.method === 'basic' && (!form.user || !(form.pass || known.has_basic_pass))) {
            return { error: 'Enter your RT username and password.' };
        }
        if (form.method === 'token' && !(form.token || known.has_rest_token)) {
            return { error: 'Paste an RT REST token.' };
        }
        const payload = {
            base_url: form.baseUrl,
            public_url: form.publicUrl,
            query: form.query,
            basic_user: form.method === 'basic' ? form.user : '',
        };
        if (form.method === 'basic' && form.pass) payload.basic_pass = form.pass;
        if (form.method === 'token' && form.token) payload.rest_token = form.token;
        return { payload: payload };
    }

    /**
     * Field changes between two versions of a trip, in the shape the server
     * records (travel_plugin._trip_changes): { path, before, after }, with
     * itinerary rows addressed as ['items', id] or ['items', id, field].
     * Bookkeeping fields (created_at, updated_at) are ignored.
     *
     * @param {object} before - The trip as it was
     * @param {object} after - The trip as it is now
     * @returns {Array<object>} - One entry per changed field, added or removed row
     */
    function diffTrip(before, after) {
        var skip = { created_at: 1, updated_at: 1, items: 1, rates: 1 };  // rates refresh on their own
        var same = function(a, b) { return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b); };
        var changes = [];
        var fields = Object.keys(Object.assign({}, before, after)).filter(function(f) { return !skip[f]; }).sort();
        fields.forEach(function(f) {
            if (!same(before[f], after[f])) changes.push({ path: [f], before: before[f] ?? null, after: after[f] ?? null });
        });
        var oldItems = {};
        (before.items || []).forEach(function(i) { oldItems[i.id] = i; });
        var newIds = {};
        (after.items || []).forEach(function(item) {
            newIds[item.id] = 1;
            var old = oldItems[item.id];
            if (!old) { changes.push({ path: ['items', item.id], before: null, after: item }); return; }
            Object.keys(item).forEach(function(f) {
                if (!same(old[f], item[f])) changes.push({ path: ['items', item.id, f], before: old[f] ?? null, after: item[f] });
            });
        });
        (before.items || []).forEach(function(i) {
            if (!newIds[i.id]) changes.push({ path: ['items', i.id], before: i, after: null });
        });
        var oldOrder = (before.items || []).map(function(i) { return i.id; }).filter(function(id) { return newIds[id]; });
        var shared = {};
        oldOrder.forEach(function(id) { shared[id] = 1; });
        var newOrder = (after.items || []).map(function(i) { return i.id; }).filter(function(id) { return shared[id]; });
        if (!same(oldOrder, newOrder)) changes.push({ path: ['item_order'], before: oldOrder, after: newOrder });
        return changes;
    }

    /**
     * Insert an itinerary row after the last row dated on or before it, as
     * travel_plugin.insert_in_date_order does: rows on a day keep plan order.
     *
     * @param {Array<object>} items - The trip's rows, changed in place
     * @param {object} item - The row to insert
     */
    function insertInDateOrder(items, item) {
        var index = items.length;
        if (item.date) {
            for (var n = 0; n < items.length; n++) {
                if ((items[n].date || '') > item.date) { index = n; break; }
            }
        }
        items.splice(index, 0, item);
    }

    /**
     * A trip with one history entry's changes undone, as travel_plugin.revert_entry
     * does for an update. Refuses (error set) when a change no longer matches what
     * the entry recorded, so a later edit is never silently overwritten.
     *
     * @param {object} trip - The trip as it is now (not changed)
     * @param {object} entry - A history entry of action 'update'
     * @returns {object} - { trip } or { error }
     */
    function revertTrip(trip, entry) {
        var t = JSON.parse(JSON.stringify(trip));
        t.items = t.items || [];
        var same = function(a, b) { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); };
        var find = function(id) { return t.items.filter(function(i) { return i.id === id; })[0]; };
        var stale = [];
        (entry.changes || []).slice().reverse().forEach(function(c) {
            var p = c.path, ok = true;
            if (p[0] === 'item_order') {
                var rank = {};
                c.before.forEach(function(id, n) { rank[id] = n; });
                var now = t.items.map(function(i) { return i.id; }).filter(function(id) { return id in rank; });
                ok = same(now, c.after);
                if (ok) t.items.sort(function(a, b) { return (rank[a.id] ?? 1e9) - (rank[b.id] ?? 1e9); });
            } else if (p[0] !== 'items') {
                ok = same(t[p[0]], c.after);
                if (ok) t[p[0]] = c.before;
            } else if (p.length === 2) {
                var row = find(p[1]);
                ok = c.before === null ? !!row : !row;
                if (ok && c.before === null) t.items.splice(t.items.indexOf(row), 1);
                else if (ok) insertInDateOrder(t.items, JSON.parse(JSON.stringify(c.before)));
            } else {
                var item = find(p[1]);
                ok = !!item && same(item[p[2]], c.after);
                if (ok) item[p[2]] = c.before;
            }
            if (!ok) stale.push(p.filter(function(_, n) { return n % 2 === 0; }).join('.'));
        });
        if (stale.length) return { error: 'Changed again since (' + stale.join(', ') + '). Undo the later change first.' };
        return { trip: t };
    }

    // Itinerary vocabulary, as travel_plugin.py has it: schema.org's reservation
    // types, each booking's steps (its start and end rows), and the row chips.
    var TRAVEL_TYPES = ['Flight', 'Train', 'Bus', 'Boat', 'Car', 'Taxi', 'Lodging', 'Food', 'Activity'];
    var TRAVEL_STEPS = {
        Flight: ['Depart', 'Arrive'], Train: ['Depart', 'Arrive'], Bus: ['Depart', 'Arrive'], Boat: ['Depart', 'Arrive'],
        Car: ['Pick Up', 'Drop Off'], Taxi: ['Pick Up', 'Drop Off'], Lodging: ['Check In', 'Check Out'], Food: [], Activity: []
    };
    var TRAVEL_STATUSES = ['Idea', 'Booked', 'Paid', 'Cancelled'];
    var RETIRED_STATUSES = { 'To book': 'Idea' };
    var LEGACY_EVENTS = {
        'Depart': [null, 'Depart'], 'Arrive': [null, 'Arrive'], 'Check In': ['Lodging', 'Check In'],
        'Check Out': ['Lodging', 'Check Out'], 'Rent Car': ['Car', 'Pick Up'], 'Return Car': ['Car', 'Drop Off'],
        'Activity': ['Activity', '']
    };
    var MODE_WORDS = [['flight', 'Flight'], ['train', 'Train'], ['bus', 'Bus'], ['ferry', 'Boat'], ['boat', 'Boat']];

    /**
     * An itinerary row in the current shape, as travel_plugin.clean_item leaves
     * it: a row from the first spreadsheet (an Event, no type) gets its type, step
     * and status, and missing fields their defaults. Not changed in place.
     *
     * @param {object} item
     * @returns {object}
     */
    function normalizeTravelItem(item) {
        var row = Object.assign({}, item);
        if (!row.type && row.event && LEGACY_EVENTS[row.event]) {
            var text = ((row.reservation || '') + ' ' + (row.description || '')).toLowerCase();
            var mapped = LEGACY_EVENTS[row.event];
            row.type = mapped[0] || (MODE_WORDS.filter(function(m) { return text.indexOf(m[0]) >= 0; })[0] || [0, 'Flight'])[1];
            row.step = mapped[1];
            row.status = row.status || (text.indexOf('tbd') >= 0 ? 'Idea' : 'Booked');
        }
        ['event', 'confirmation', 'paid_by', 'who', 'tags'].forEach(function(f) { delete row[f]; });
        if (TRAVEL_TYPES.indexOf(row.type) < 0) row.type = 'Activity';
        var steps = TRAVEL_STEPS[row.type];
        if (steps.indexOf(row.step) < 0) row.step = steps[0] || '';
        row.status = RETIRED_STATUSES[row.status] || row.status;
        if (TRAVEL_STATUSES.indexOf(row.status) < 0) row.status = 'Idea';
        row.currency = /^[A-Z]{3}$/.test(row.currency || '') ? row.currency : 'USD';
        ['country', 'city', 'reservation', 'description', 'notes', 'map', 'time'].forEach(function(f) {
            if (typeof row[f] !== 'string') row[f] = '';
        });
        if (row.cost === undefined) row.cost = null;
        if (row.date === undefined) row.date = null;
        return row;
    }

    /**
     * Text with links: [label](https://...) shows the label, a bare http(s) URL
     * shows itself. Everything else is escaped; only http(s) is ever linked.
     *
     * @param {string} text
     * @returns {string} - HTML
     */
    function linkifyText(text) {
        var esc = function(v) {
            return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        };
        var link = function(url, label) {
            return '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">' + esc(label) + '</a>';
        };
        var out = '', re = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])/g, last = 0, m;
        text = text || '';
        while ((m = re.exec(text))) {
            out += esc(text.slice(last, m.index)) + (m[1] ? link(m[2], m[1]) : link(m[3], m[3]));
            last = re.lastIndex;
        }
        return out + esc(text.slice(last));
    }

    /**
     * A text field as its text and its link, for editing them in two boxes:
     * "[GVA](https://...)" is ['GVA', 'https://...'], a bare URL ['', url], and
     * text with a link inside keeps its other words around the label.
     *
     * @param {string} value
     * @returns {Array<string>} - [text, url]
     */
    function splitTravelLink(value) {
        var v = value || '';
        var md = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/.exec(v);
        if (md) return [v.replace(md[0], md[1]), md[2]];
        var bare = /https?:\/\/[^\s<]+[^\s<.,;:!?)\]]/.exec(v);
        if (bare) return [v.replace(bare[0], '').replace(/\s{2,}/g, ' ').trim(), bare[0]];
        return [v, ''];
    }

    /**
     * The text and link from the two boxes as one stored value: the whole text
     * links to the URL ("[text](url)"), a URL alone stands as itself. A link typed
     * without a scheme gets https://; anything else that isn't http(s) is dropped.
     *
     * @returns {string}
     */
    function joinTravelLink(text, url) {
        var t = (text || '').trim(), u = (url || '').trim();
        if (u && !/^https?:\/\//i.test(u)) u = /^[a-z][a-z0-9+.\-]*:/i.test(u) ? '' : 'https://' + u;
        if (!u) return t;
        return t ? '[' + t.replace(/[\[\]]/g, '') + '](' + u + ')' : u;
    }

    /**
     * Per-currency totals as one amount in `home`, through EUR-based rates (the
     * ECB's: units of each currency per euro). Null when a currency has no rate.
     *
     * @param {object} totals - { USD: 1470, EUR: 580 }
     * @param {object|null} rates - { EUR: 1, USD: 1.08, ... }
     * @param {string} home
     * @returns {number|null}
     */
    function convertTotals(totals, rates, home) {
        if (!rates || !rates[home]) return null;
        var sum = 0;
        for (var code in totals) {
            if (!rates[code]) return null;
            sum += totals[code] / rates[code] * rates[home];
        }
        return Math.round(sum * 100) / 100;
    }

    /**
     * A cost typed as free text: "580", "€580", "1,470.00", "580 EUR", "12,50 €".
     * A symbol or ISO code sets the currency, else it stays `currency`.
     *
     * @param {string} text
     * @param {string} currency - The row's currency now
     * @returns {object|null} - { cost, currency } (cost null when blank), or null if unreadable
     */
    function parseTravelCost(text, currency) {
        var t = (text || '').trim();
        if (!t) return { cost: null, currency: currency };
        var symbols = { '€': 'EUR', '£': 'GBP', '$': 'USD', '¥': 'JPY' };
        var code = /\b([A-Za-z]{3})\b/.exec(t);
        var symbol = /[€£$¥]/.exec(t);
        var digits = t.replace(/[^0-9.,\-]/g, '');
        // "12,50" is a decimal comma; "1,470" and "1,470.00" are thousands.
        digits = /^-?\d+,\d{1,2}$/.test(digits) ? digits.replace(',', '.') : digits.replace(/,/g, '');
        var n = Number(digits);
        if (!digits || isNaN(n)) return null;
        return { cost: Math.round(n * 100) / 100, currency: code ? code[1].toUpperCase() : symbol ? symbols[symbol[0]] : currency };
    }

    /**
     * A date typed as "1/25", "01/25/2027" or "2027-01-25". Without a year it is
     * the one that puts it nearest `near` (YYYY-MM-DD), so a January date on a
     * December trip lands in the new year.
     *
     * @returns {string|null|undefined} - YYYY-MM-DD, null when blank, undefined if unreadable
     */
    function parseTravelDate(text, near) {
        var t = (text || '').trim();
        if (!t) return null;
        if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
        var m = /^(\d{1,2})[\/.\-](\d{1,2})(?:[\/.\-](\d{2}|\d{4}))?$/.exec(t);
        if (!m) return undefined;
        var pad = function(v) { return String(v).padStart(2, '0'); };
        var base = near ? Number(near.slice(0, 4)) : new Date().getFullYear();
        var year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : base;
        var make = function(y) { return y + '-' + pad(m[1]) + '-' + pad(m[2]); };
        if (!m[3] && near) {
            var dist = function(d) { return Math.abs(new Date(d) - new Date(near)); };
            [base - 1, base + 1].forEach(function(y) { if (dist(make(y)) < dist(make(year))) year = y; });
        }
        var d = new Date(make(year) + 'T00:00:00Z');
        return isNaN(d) || d.getUTCDate() !== Number(m[2]) ? undefined : make(year);
    }

    /**
     * A time typed as "15:30", "3:30p", "3pm" or "0930": "HH:MM", '' when blank,
     * undefined if unreadable.
     */
    function parseTravelTime(text) {
        var t = (text || '').trim().toLowerCase().replace(/\s+/g, '');
        if (!t) return '';
        var m = /^(\d{1,2}):?(\d{2})?(a|p|am|pm)?$/.exec(t);
        if (!m) return undefined;
        var h = Number(m[1]), min = Number(m[2] || 0);
        if (m[3]) {
            if (h < 1 || h > 12) return undefined;
            h = h % 12 + (m[3][0] === 'p' ? 12 : 0);
        }
        if (h > 23 || min > 59) return undefined;
        return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
    }

    /**
     * Rows copied out of a spreadsheet (tab-separated, as Google Sheets copies
     * them) as itinerary rows. A header row is recognised by its column names
     * (Country, City, Date, Event, Map, Reservation, Cost, Description, Notes) and
     * sets the column order; without one that order is assumed. Dates may be
     * MM/DD/YYYY or YYYY-MM-DD, costs like $1,470.00. A Total row and rows with
     * neither a date nor a description are skipped.
     *
     * @param {string} text - The pasted text
     * @returns {Array<object>} - Rows without ids
     */
    function parseItineraryPaste(text) {
        var columns = ['country', 'city', 'date', 'event', 'map', 'reservation', 'cost', 'description', 'notes'];
        var events = Object.keys(LEGACY_EVENTS);
        var lines = text.replace(/\r/g, '').split('\n').filter(function(l) { return l.trim(); });
        var rows = [];
        lines.forEach(function(line) {
            var cells = line.split('\t').map(function(c) { return c.trim(); });
            var lower = cells.map(function(c) { return c.toLowerCase(); });
            if ((lower.indexOf('event') >= 0 || lower.indexOf('type') >= 0) && lower.indexOf('date') >= 0) { columns = lower; return; }
            var row = {};
            columns.forEach(function(name, n) { row[name] = cells[n] || ''; });
            if (/^total$/i.test(row.reservation) || /^total$/i.test(row.map)) return;
            var us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(row.date);
            var date = us ? us[3] + '-' + us[1].padStart(2, '0') + '-' + us[2].padStart(2, '0')
                : (/^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : null);
            if (!date && !row.description) return;
            var pick = function(list, v) { return list.filter(function(e) { return e.toLowerCase() === (v || '').toLowerCase(); })[0]; };
            var cost = (row.cost || '').replace(/[^0-9.\-]/g, '');
            var fields = {
                date: date, time: row.time || '', country: row.country || '', city: row.city || '',
                map: row.map || '', reservation: row.reservation || '',
                cost: cost === '' ? null : Number(cost), currency: /€|eur/i.test(row.cost || '') ? 'EUR' : 'USD',
                description: row.description || '', notes: row.notes || ''
            };
            var type = pick(TRAVEL_TYPES, row.type);
            if (type) Object.assign(fields, { type: type, step: pick(TRAVEL_STEPS[type], row.step) || '', status: pick(TRAVEL_STATUSES, row.status) });
            else fields.event = pick(events, row.event) || 'Activity';
            rows.push(normalizeTravelItem(fields));
        });
        return rows;
    }

    /**
     * A trip's dates as one short label. A shared year (and month) is written once,
     * so "Apr 22 – 25" ends with the year once; a trip over New Year names both
     * years. "" with no start date.
     *
     * @param {string|null} start - YYYY-MM-DD
     * @param {string|null} end - YYYY-MM-DD (optional)
     * @returns {string}
     */
    function formatTripDates(start, end) {
        if (!start) return '';
        var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        var parse = function(d) { var p = d.split('-').map(Number); return { y: p[0], m: months[p[1] - 1], d: p[2] }; };
        var a = parse(start);
        if (!end || end === start) return a.m + ' ' + a.d + ', ' + a.y;
        var b = parse(end);
        if (a.y !== b.y) return a.m + ' ' + a.d + ', ' + a.y + ' – ' + b.m + ' ' + b.d + ', ' + b.y;
        if (a.m !== b.m) return a.m + ' ' + a.d + ' – ' + b.m + ' ' + b.d + ', ' + b.y;
        return a.m + ' ' + a.d + ' – ' + b.d + ', ' + b.y;
    }

    /**
     * A trip's itinerary costs summed per currency, rounded to cents. Cancelled
     * rows don't count.
     *
     * @param {object} trip
     * @returns {object} - { USD: 1470, EUR: 580 }; {} with no costs
     */
    function tripTotals(trip) {
        var totals = {};
        (trip.items || []).forEach(function(i) {
            if (i.cost === null || i.cost === undefined || i.cost === '' || i.status === 'Cancelled') return;
            var c = i.currency || 'USD';
            totals[c] = Math.round(((totals[c] || 0) + Number(i.cost)) * 100) / 100;
        });
        return totals;
    }

    // Export functions
    var utils = {
        detectDateChange: detectDateChange,
        formatDate: formatDate,
        formatDateWithDay: formatDateWithDay,
        getDateRange: getDateRange,
        addDays: addDays,
        dayOfWeek: dayOfWeek,
        hourInTz: hourInTz,
        tzOffsetMs: tzOffsetMs,
        zonedTimeToUtc: zonedTimeToUtc,
        getDateFormatForTimezone: getDateFormatForTimezone,
        snapTo30Minutes: snapTo30Minutes,
        formatTimeSnapped: formatTimeSnapped,
        calculateDuration: calculateDuration,
        formatMinutesAsDuration: formatMinutesAsDuration,
        getTodayString: getTodayString,
        isToday: isToday,
        syncRetryDelay: syncRetryDelay,
        weekSwipeTarget: weekSwipeTarget,
        resolveTabOrder: resolveTabOrder,
        parseRoute: parseRoute,
        formatRoute: formatRoute,
        subTabOf: subTabOf,
        rtStatusIsClosed: rtStatusIsClosed,
        socialPostsCacheUsable: socialPostsCacheUsable,
        buildRTConfigPayload: buildRTConfigPayload,
        diffTrip: diffTrip,
        insertInDateOrder: insertInDateOrder,
        revertTrip: revertTrip,
        parseItineraryPaste: parseItineraryPaste,
        formatTripDates: formatTripDates,
        tripTotals: tripTotals,
        parseTravelCost: parseTravelCost,
        convertTotals: convertTotals,
        splitTravelLink: splitTravelLink,
        joinTravelLink: joinTravelLink,
        parseTravelDate: parseTravelDate,
        parseTravelTime: parseTravelTime,
        normalizeTravelItem: normalizeTravelItem,
        linkifyText: linkifyText,
        TRAVEL_TYPES: TRAVEL_TYPES,
        TRAVEL_STEPS: TRAVEL_STEPS,
        TRAVEL_STATUSES: TRAVEL_STATUSES
    };

    // Browser global
    if (typeof window !== 'undefined') {
        window.AcquacottaUtils = utils;
    }

    // CommonJS/Node.js
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = utils;
    }

    // AMD
    if (typeof define === 'function' && define.amd) {
        define(function() { return utils; });
    }

})(this);
