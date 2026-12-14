/**
 * Unit tests for Acquacotta utility functions.
 * Browser-based test runner - no npm/node required.
 */

// Simple test framework
var testResults = [];
var currentSuite = '';

function describe(suiteName, fn) {
    currentSuite = suiteName;
    fn();
}

function it(testName, fn) {
    var result = {
        suite: currentSuite,
        name: testName,
        pass: false,
        error: null
    };

    try {
        fn();
        result.pass = true;
    } catch (e) {
        result.error = e.message || String(e);
    }

    testResults.push(result);
}

function expect(actual) {
    return {
        toBe: function(expected) {
            if (actual !== expected) {
                throw new Error('Expected ' + JSON.stringify(expected) + ' but got ' + JSON.stringify(actual));
            }
        },
        toEqual: function(expected) {
            var actualStr = JSON.stringify(actual);
            var expectedStr = JSON.stringify(expected);
            if (actualStr !== expectedStr) {
                throw new Error('Expected ' + expectedStr + ' but got ' + actualStr);
            }
        },
        toBeTruthy: function() {
            if (!actual) {
                throw new Error('Expected truthy value but got ' + JSON.stringify(actual));
            }
        },
        toBeFalsy: function() {
            if (actual) {
                throw new Error('Expected falsy value but got ' + JSON.stringify(actual));
            }
        },
        toContain: function(expected) {
            if (actual.indexOf(expected) === -1) {
                throw new Error('Expected ' + JSON.stringify(actual) + ' to contain ' + JSON.stringify(expected));
            }
        },
        toBeGreaterThan: function(expected) {
            if (actual <= expected) {
                throw new Error('Expected ' + actual + ' to be greater than ' + expected);
            }
        },
        toBeLessThan: function(expected) {
            if (actual >= expected) {
                throw new Error('Expected ' + actual + ' to be less than ' + expected);
            }
        }
    };
}

// Get utility functions
var utils = window.AcquacottaUtils;

// Test suites (describe/it blocks) below exercise each utility function.

describe('detectDateChange', function() {
    it('should return changed=false for initial state (null lastKnownDate)', function() {
        var now = new Date('2024-01-15T10:00:00Z');
        var result = utils.detectDateChange(null, now, 'UTC');

        expect(result.changed).toBe(false);
        expect(result.newDate).toBe('2024-01-15');
    });

    it('should return changed=false when date is the same', function() {
        var now = new Date('2024-01-15T23:59:59Z');
        var result = utils.detectDateChange('2024-01-15', now, 'UTC');

        expect(result.changed).toBe(false);
        expect(result.newDate).toBe('2024-01-15');
    });

    it('should return changed=true when date has changed (midnight crossing)', function() {
        var now = new Date('2024-01-16T00:01:00Z');
        var result = utils.detectDateChange('2024-01-15', now, 'UTC');

        expect(result.changed).toBe(true);
        expect(result.newDate).toBe('2024-01-16');
    });

    it('should respect timezone when detecting date change', function() {
        // At midnight UTC, it's still 7pm EST the previous day
        var now = new Date('2024-01-16T00:00:00Z');

        // In UTC, date has changed
        var utcResult = utils.detectDateChange('2024-01-15', now, 'UTC');
        expect(utcResult.changed).toBe(true);

        // In America/New_York (EST = UTC-5), still Jan 15
        var estResult = utils.detectDateChange('2024-01-15', now, 'America/New_York');
        expect(estResult.changed).toBe(false);
        expect(estResult.newDate).toBe('2024-01-15');
    });

    it('should detect date change when returning from background after midnight', function() {
        // Simulating user leaving app at 11pm, returning at 2am next day
        var lastKnownDate = '2024-01-15';
        var returnTime = new Date('2024-01-16T02:00:00Z');

        var result = utils.detectDateChange(lastKnownDate, returnTime, 'UTC');

        expect(result.changed).toBe(true);
        expect(result.newDate).toBe('2024-01-16');
    });
});

describe('formatDate', function() {
    it('should format date in US format (MM/DD/YYYY)', function() {
        var date = new Date('2024-01-15T12:00:00Z');
        var result = utils.formatDate(date, 'us');
        expect(result).toBe('1/15/2024');
    });

    it('should format date in EU format (DD/MM/YYYY)', function() {
        var date = new Date('2024-01-15T12:00:00Z');
        var result = utils.formatDate(date, 'eu');
        expect(result).toBe('15/1/2024');
    });

    it('should format date in ISO format (YYYY-MM-DD)', function() {
        var date = new Date('2024-01-15T12:00:00Z');
        var result = utils.formatDate(date, 'iso');
        expect(result).toBe('2024-01-15');
    });

    it('should default to US format when no format specified', function() {
        var date = new Date('2024-03-25T12:00:00Z');
        // Note: This will use local timezone, so we test format pattern
        var result = utils.formatDate(date);
        // US format pattern: M/D/YYYY (may vary by local timezone)
        expect(result).toContain('/');
    });

    it('should handle string date input', function() {
        // Use midday UTC to avoid timezone issues (midnight UTC becomes previous day in western timezones)
        var result = utils.formatDate('2024-07-04T12:00:00Z', 'iso');
        expect(result).toBe('2024-07-04');
    });
});

describe('formatDateWithDay', function() {
    it('should include day name in US format', function() {
        var date = new Date('2024-01-15T12:00:00Z');
        var result = utils.formatDateWithDay(date, 'us');
        expect(result).toContain('Mon');
        expect(result).toContain('Jan');
        expect(result).toContain('15');
    });

    it('should include day name in EU format', function() {
        var date = new Date('2024-01-15T12:00:00Z');
        var result = utils.formatDateWithDay(date, 'eu');
        expect(result).toContain('Mon');
        expect(result).toContain('15 Jan');
    });

    it('should include day name in ISO format', function() {
        var date = new Date('2024-01-15T12:00:00Z');
        var result = utils.formatDateWithDay(date, 'iso');
        expect(result).toContain('Mon');
        expect(result).toContain('2024-01-15');
    });
});

describe('getDateRange', function() {
    it('should return day range correctly', function() {
        var result = utils.getDateRange('day', '2024-01-15');

        var start = new Date(result.start);
        var end = new Date(result.end);

        expect(start.getDate()).toBe(15);
        expect(end.getDate()).toBe(16);
    });

    it('should return week range correctly', function() {
        var result = utils.getDateRange('week', '2024-01-15'); // Monday

        var start = new Date(result.start);
        var end = new Date(result.end);

        // Week should span 7 days
        var diffDays = (end - start) / (1000 * 60 * 60 * 24);
        expect(diffDays).toBe(7);
    });

    it('should return month range correctly', function() {
        var result = utils.getDateRange('month', '2024-01-15');

        var start = new Date(result.start);
        var end = new Date(result.end);

        expect(start.getDate()).toBe(1);
        expect(start.getMonth()).toBe(0); // January
        expect(end.getMonth()).toBe(1); // February
    });

    it('should handle month boundary correctly', function() {
        // December should go to January next year
        var result = utils.getDateRange('month', '2024-12-15');

        var start = new Date(result.start);
        var end = new Date(result.end);

        expect(start.getMonth()).toBe(11); // December
        expect(end.getMonth()).toBe(0); // January
        expect(end.getFullYear()).toBe(2025);
    });
});

describe('getDateFormatForTimezone', function() {
    it('should return us format for America timezones', function() {
        expect(utils.getDateFormatForTimezone('America/New_York')).toBe('us');
        expect(utils.getDateFormatForTimezone('America/Los_Angeles')).toBe('us');
        expect(utils.getDateFormatForTimezone('US/Eastern')).toBe('us');
    });

    it('should return eu format for Europe timezones', function() {
        expect(utils.getDateFormatForTimezone('Europe/London')).toBe('eu');
        expect(utils.getDateFormatForTimezone('Europe/Paris')).toBe('eu');
    });

    it('should return iso format for Asia timezones', function() {
        expect(utils.getDateFormatForTimezone('Asia/Tokyo')).toBe('iso');
        expect(utils.getDateFormatForTimezone('Asia/Shanghai')).toBe('iso');
    });

    it('should return us format for null/undefined', function() {
        expect(utils.getDateFormatForTimezone(null)).toBe('us');
        expect(utils.getDateFormatForTimezone(undefined)).toBe('us');
    });
});

describe('snapTo30Minutes', function() {
    it('should snap 0-14 to 0', function() {
        expect(utils.snapTo30Minutes(0)).toBe(0);
        expect(utils.snapTo30Minutes(14)).toBe(0);
    });

    it('should snap 15-44 to 30', function() {
        expect(utils.snapTo30Minutes(15)).toBe(30);
        expect(utils.snapTo30Minutes(30)).toBe(30);
        expect(utils.snapTo30Minutes(44)).toBe(30);
    });

    it('should snap 45-59 to 60', function() {
        expect(utils.snapTo30Minutes(45)).toBe(60);
        expect(utils.snapTo30Minutes(59)).toBe(60);
    });
});

describe('formatTimeSnapped', function() {
    it('should format time with snapped minutes', function() {
        var date = new Date('2024-01-15T10:14:00');
        expect(utils.formatTimeSnapped(date)).toBe('10:00');
    });

    it('should handle hour rollover when snapping to 60', function() {
        var date = new Date('2024-01-15T10:45:00');
        expect(utils.formatTimeSnapped(date)).toBe('11:00');
    });

    it('should handle midnight rollover', function() {
        var date = new Date('2024-01-15T23:45:00');
        expect(utils.formatTimeSnapped(date)).toBe('00:00');
    });
});

describe('calculateDuration', function() {
    it('should calculate duration in minutes', function() {
        var start = '2024-01-15T10:00:00Z';
        var end = '2024-01-15T10:25:00Z';
        expect(utils.calculateDuration(start, end)).toBe(25);
    });

    it('should handle date objects', function() {
        var start = new Date('2024-01-15T10:00:00Z');
        var end = new Date('2024-01-15T11:30:00Z');
        expect(utils.calculateDuration(start, end)).toBe(90);
    });
});

describe('formatMinutesAsDuration', function() {
    it('should format minutes only when under an hour', function() {
        expect(utils.formatMinutesAsDuration(25)).toBe('25m');
        expect(utils.formatMinutesAsDuration(45)).toBe('45m');
    });

    it('should format hours only when even hours', function() {
        expect(utils.formatMinutesAsDuration(60)).toBe('1h');
        expect(utils.formatMinutesAsDuration(120)).toBe('2h');
    });

    it('should format hours and minutes', function() {
        expect(utils.formatMinutesAsDuration(90)).toBe('1h 30m');
        expect(utils.formatMinutesAsDuration(150)).toBe('2h 30m');
    });
});

describe('isToday', function() {
    it('should return true for today', function() {
        var today = utils.getTodayString('UTC');
        expect(utils.isToday(today, 'UTC')).toBe(true);
    });

    it('should return false for yesterday', function() {
        var yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        var yesterdayStr = yesterday.toISOString().split('T')[0];
        expect(utils.isToday(yesterdayStr, 'UTC')).toBe(false);
    });
});

describe('syncRetryDelay', function() {
    it('should start at 30 seconds with no jitter at the midpoint', function() {
        expect(utils.syncRetryDelay(1, 0.5)).toBe(30000);
    });

    it('should double per consecutive failure', function() {
        expect(utils.syncRetryDelay(2, 0.5)).toBe(60000);
        expect(utils.syncRetryDelay(3, 0.5)).toBe(120000);
    });

    it('should cap at 10 minutes', function() {
        expect(utils.syncRetryDelay(6, 0.5)).toBe(600000);
        expect(utils.syncRetryDelay(50, 0.5)).toBe(600000);
    });

    it('should apply jitter of plus or minus 20 percent', function() {
        expect(utils.syncRetryDelay(1, 0)).toBe(24000);
        expect(utils.syncRetryDelay(1, 0.999)).toBe(35988);
    });

    it('should treat a zero or negative count as the first failure', function() {
        expect(utils.syncRetryDelay(0, 0.5)).toBe(30000);
    });
});

describe('weekSwipeTarget', function() {
    it('should move to the next day on a left swipe', function() {
        expect(JSON.stringify(utils.weekSwipeTarget(2, -80, 5))).toBe('{"index":3,"weekDelta":0}');
    });

    it('should move to the previous day on a right swipe', function() {
        expect(JSON.stringify(utils.weekSwipeTarget(2, 80, 5))).toBe('{"index":1,"weekDelta":0}');
    });

    it('should roll forward into next week from the last day', function() {
        expect(JSON.stringify(utils.weekSwipeTarget(6, -80, 0))).toBe('{"index":0,"weekDelta":1}');
    });

    it('should roll back into last week from the first day', function() {
        expect(JSON.stringify(utils.weekSwipeTarget(0, 80, 0))).toBe('{"index":6,"weekDelta":-1}');
    });

    it('should ignore short swipes', function() {
        expect(utils.weekSwipeTarget(3, -40, 0)).toBe(null);
    });

    it('should ignore mostly vertical swipes so scrolling still works', function() {
        expect(utils.weekSwipeTarget(3, -80, 70)).toBe(null);
    });
});

describe('resolveTabOrder', function() {
    var tabs = ['timer', 'reports', 'history', 'todos', 'rt', 'settings'];

    it('should use the default order when nothing is saved', function() {
        expect(utils.resolveTabOrder(undefined, tabs).join()).toBe(tabs.join());
    });

    it('should honor a complete saved order', function() {
        var saved = ['rt', 'todos', 'timer', 'reports', 'history', 'settings'];
        expect(utils.resolveTabOrder(saved, tabs).join()).toBe(saved.join());
    });

    it('should drop unknown and repeated ids', function() {
        var saved = ['rt', 'gone', 'rt', 'timer', 'reports', 'history', 'todos', 'settings'];
        expect(utils.resolveTabOrder(saved, tabs).join()).toBe('rt,timer,reports,history,todos,settings');
    });

    it('should slot a new tab in after its default predecessor', function() {
        var saved = ['settings', 'todos', 'timer', 'reports', 'history'];
        expect(utils.resolveTabOrder(saved, tabs).join()).toBe('settings,todos,rt,timer,reports,history');
    });

    it('should put a new first tab at the front', function() {
        expect(utils.resolveTabOrder(['reports', 'history'], ['timer', 'reports', 'history']).join()).toBe('timer,reports,history');
    });
});

describe('parseRoute / formatRoute', function() {
    it('should parse a bare tab', function() {
        expect(utils.parseRoute('#todos')).toEqual({ view: 'todos', kind: '', id: '' });
    });

    it('should parse a tab with a sub-route', function() {
        expect(utils.parseRoute('#reports/month')).toEqual({ view: 'reports', kind: 'month', id: '' });
    });

    it('should parse an item and decode it', function() {
        expect(utils.parseRoute('#discussions/person/Jane%20Doe')).toEqual({ view: 'discussions', kind: 'person', id: 'Jane Doe' });
    });

    it('should keep extra slashes in the id', function() {
        expect(utils.parseRoute('#rt/queue/a/b').id).toBe('a/b');
    });

    it('should accept a leading slash and no hash', function() {
        expect(utils.parseRoute('/rt/ticket/1529')).toEqual({ view: 'rt', kind: 'ticket', id: '1529' });
    });

    it('should reject empty, malformed and odd views', function() {
        expect(utils.parseRoute('')).toBe(null);
        expect(utils.parseRoute('#')).toBe(null);
        expect(utils.parseRoute('#todos/item/%E0%A4%A')).toBe(null);
        expect(utils.parseRoute('#<script>')).toBe(null);
    });

    it('should format and round-trip', function() {
        expect(utils.formatRoute('todos')).toBe('#todos');
        expect(utils.formatRoute('todos', 'list', '')).toBe('#todos/list');
        var hash = utils.formatRoute('discussions', 'person', 'Jane Doe/Ops');
        expect(hash).toBe('#discussions/person/Jane%20Doe%2FOps');
        expect(utils.parseRoute(hash).id).toBe('Jane Doe/Ops');
    });
});

describe('subTabOf', function() {
    var tabs = ['', 'list'];

    it('should return a listed sub-tab, the default one included', function() {
        expect(utils.subTabOf(tabs, 'list', 'pro')).toEqual(['list', 'pro']);
        expect(utils.subTabOf(tabs)).toEqual(['', '']);
        expect(utils.subTabOf(['posts'], 'posts')).toEqual(['posts', '']);
    });

    it('should not remember items or views without sub-tabs', function() {
        expect(utils.subTabOf(tabs, 'item', 'abc')).toBe(null);
        expect(utils.subTabOf(undefined, 'list', 'pro')).toBe(null);
    });

    it('should reject a malformed stored record', function() {
        expect(utils.subTabOf(tabs, 'list', 42)).toBe(null);
        expect(utils.subTabOf(tabs, {}, 'pro')).toBe(null);
    });
});

describe('rtStatusIsClosed', function() {
    it('should treat resolved, rejected and deleted as closed, any case', function() {
        expect(utils.rtStatusIsClosed('resolved')).toBe(true);
        expect(utils.rtStatusIsClosed('Rejected')).toBe(true);
        expect(utils.rtStatusIsClosed('deleted')).toBe(true);
    });

    it('should treat the rest, custom statuses and blanks included, as active', function() {
        expect(utils.rtStatusIsClosed('stalled')).toBe(false);
        expect(utils.rtStatusIsClosed('triage')).toBe(false);
        expect(utils.rtStatusIsClosed(undefined)).toBe(false);
    });
});

describe('socialPostsCacheUsable', function() {
    var from = '2026-10-21T04:00:00.000Z';
    var cached = { email: 'a@example.com', from: from, posts: [] };

    it('should use the cache for the same account and window', function() {
        expect(utils.socialPostsCacheUsable(cached, 'a@example.com', from)).toBe(true);
    });

    it('should never show another account its cache', function() {
        expect(utils.socialPostsCacheUsable(cached, 'b@example.com', from)).toBe(false);
    });

    it('should not use a cache without an account on either side', function() {
        expect(utils.socialPostsCacheUsable(cached, '', from)).toBe(false);
        expect(utils.socialPostsCacheUsable({ from: from, posts: [] }, undefined, from)).toBe(false);
    });

    it('should not use another window or a missing cache', function() {
        expect(utils.socialPostsCacheUsable(cached, 'a@example.com', '2026-11-04T05:00:00.000Z')).toBe(false);
        expect(utils.socialPostsCacheUsable(null, 'a@example.com', from)).toBe(false);
    });
});

describe('buildRTConfigPayload', function() {
    var base = { baseUrl: 'https://rt', publicUrl: 'https://rt', query: 'q' };
    function form(extra) {
        var f = {};
        for (var k in base) f[k] = base[k];
        for (var j in extra) f[j] = extra[j];
        return f;
    }

    it('should send user and a newly typed password', function() {
        var r = utils.buildRTConfigPayload(form({ method: 'basic', user: 'scott', pass: 'pw', token: '' }), {});
        expect(r.payload.basic_user).toBe('scott');
        expect(r.payload.basic_pass).toBe('pw');
        expect(r.payload.rest_token).toBe(undefined);
    });

    it('should keep a saved password when the input is blank', function() {
        var r = utils.buildRTConfigPayload(form({ method: 'basic', user: 'scott', pass: '', token: '' }), { has_basic_pass: true });
        expect(r.error).toBe(undefined);
        expect('basic_pass' in r.payload).toBe(false);
    });

    it('should refuse basic auth with no password typed or saved', function() {
        expect(utils.buildRTConfigPayload(form({ method: 'basic', user: 'scott', pass: '' }), {}).error).toBe('Enter your RT username and password.');
    });

    it('should refuse basic auth with no username', function() {
        expect(utils.buildRTConfigPayload(form({ method: 'basic', user: '', pass: 'pw' }), {}).error).toBe('Enter your RT username and password.');
    });

    it('should clear the username and send a typed token for token auth', function() {
        var r = utils.buildRTConfigPayload(form({ method: 'token', user: 'scott', pass: 'pw', token: 'tok' }), { has_basic_pass: true });
        expect(r.payload.basic_user).toBe('');
        expect(r.payload.rest_token).toBe('tok');
        expect('basic_pass' in r.payload).toBe(false);
    });

    it('should keep a saved token when the input is blank', function() {
        var r = utils.buildRTConfigPayload(form({ method: 'token', user: '', token: '' }), { has_rest_token: true });
        expect(r.payload.basic_user).toBe('');
        expect('rest_token' in r.payload).toBe(false);
    });

    it('should refuse token auth with no token typed or saved', function() {
        expect(utils.buildRTConfigPayload(form({ method: 'token', token: '' }), {}).error).toBe('Paste an RT REST token.');
    });
});

describe('diffTrip', function() {
    var item = { id: 'i1', date: '2027-04-22', event: 'Arrive', city: 'Cleveland' };
    var trip = { id: 't1', name: 'Fool\'s Ride', room: '', items: [item], updated_at: 'a' };

    it('should report a changed trip field and ignore updated_at', function() {
        var after = Object.assign({}, trip, { room: '707', updated_at: 'b' });
        expect(utils.diffTrip(trip, after)).toEqual([{ path: ['room'], before: '', after: '707' }]);
    });

    it('should report one change for an edited itinerary field', function() {
        var after = Object.assign({}, trip, { items: [Object.assign({}, item, { city: 'Akron' })] });
        expect(utils.diffTrip(trip, after)).toEqual([{ path: ['items', 'i1', 'city'], before: 'Cleveland', after: 'Akron' }]);
    });

    it('should report added and removed rows whole', function() {
        var added = { id: 'i2', event: 'Depart' };
        var changes = utils.diffTrip(trip, Object.assign({}, trip, { items: [added] }));
        expect(changes).toEqual([
            { path: ['items', 'i2'], before: null, after: added },
            { path: ['items', 'i1'], before: item, after: null, next: null }
        ]);
    });

    it('should find nothing when nothing changed', function() {
        expect(utils.diffTrip(trip, JSON.parse(JSON.stringify(trip)))).toEqual([]);
    });
});

describe('travel undo and order', function() {
    var day = function() {
        return [
            { id: 'a', date: '2027-01-27', event: 'Check Out' },
            { id: 'b', date: '2027-01-27', event: 'Depart' },
            { id: 'c', date: '2027-01-28', event: 'Activity' }
        ];
    };

    it('should insert a row after its day and before later days', function() {
        var items = day();
        utils.insertInDateOrder(items, { id: 'x', date: '2027-01-27' });
        expect(items.map(function(i) { return i.id; })).toEqual(['a', 'b', 'x', 'c']);
        utils.insertInDateOrder(items, { id: 'y', date: null });
        expect(items[items.length - 1].id).toBe('y');
    });

    it('should record a reorder and undo it', function() {
        var before = { id: 't', items: day() };
        var after = { id: 't', items: [before.items[1], before.items[0], before.items[2]] };
        var changes = utils.diffTrip(before, after);
        expect(changes).toEqual([{ path: ['item_order'], before: ['a', 'b', 'c'], after: ['b', 'a', 'c'] }]);
        expect(utils.revertTrip(after, { changes: changes }).trip.items.map(function(i) { return i.id; })).toEqual(['a', 'b', 'c']);
    });

    it('should undo field, added and removed rows together', function() {
        var before = { id: 't', room: '', items: day() };
        var after = JSON.parse(JSON.stringify(before));
        after.room = '707';
        after.items[0].event = 'Activity';
        after.items.splice(1, 1);
        after.items.push({ id: 'n', date: '2027-01-29', event: 'Depart' });
        var undone = utils.revertTrip(after, { changes: utils.diffTrip(before, after) }).trip;
        expect(undone).toEqual(before);
    });

    it('should refuse an undo when the field changed again', function() {
        var before = { id: 't', room: '' };
        var changes = utils.diffTrip(before, { id: 't', room: '707' });
        expect(utils.revertTrip({ id: 't', room: '708' }, { changes: changes }).error).toContain('room');
    });
});

describe('normalizeTravelItem', function() {
    var tss = function(r) { return [r.type, r.step, r.status].join('/'); };

    it('should turn the old Event column into a type and step', function() {
        var n = utils.normalizeTravelItem;
        expect(tss(n({ event: 'Depart', reservation: 'Train/flight: TBD' }))).toBe('Flight/Depart/Idea');
        expect(n({ type: 'Food', status: 'To book' }).status).toBe('Idea');
        expect(n({ event: 'Arrive', description: 'Train to Brussels' }).type).toBe('Train');
        expect(tss(n({ event: 'Check Out' }))).toBe('Lodging/Check Out/Booked');
        expect(n({ event: 'Return Car' }).step).toBe('Drop Off');
        expect('event' in n({ event: 'Activity' })).toBe(false);
    });

    it('should fill defaults and keep steps valid for the type', function() {
        var row = utils.normalizeTravelItem({ type: 'Lodging' });
        expect([row.step, row.status, row.currency, row.cost]).toEqual(['Check In', 'Idea', 'USD', null]);
        expect(utils.normalizeTravelItem({ type: 'Food', step: 'Depart' }).step).toBe('');
    });
});

describe('travel done rows', function() {
    var now = { date: '2026-12-14', time: '09:30' };
    var row = function(date, time, done) { return { date: date, time: time || '', done: done === undefined ? null : done }; };

    it('should pass a row once its date and time are behind the clock', function() {
        expect(utils.travelItemPassed(row('2026-12-13'), now)).toBe(true);
        expect(utils.travelItemPassed(row('2026-12-14'), now)).toBe(false);  // a date alone lasts the day
        expect(utils.travelItemPassed(row('2026-12-14', '08:00'), now)).toBe(true);
        expect(utils.travelItemPassed(row('2026-12-14', '12:05'), now)).toBe(false);
        expect(utils.travelItemPassed(row(null), now)).toBe(false);
    });

    it('should let a tick or an untick override the clock', function() {
        expect(utils.travelItemDone(row('2026-12-20', '', true), now)).toBe(true);
        expect(utils.travelItemDone(row('2026-12-01', '', false), now)).toBe(false);
        expect(utils.travelItemDone(row('2026-12-01'), now)).toBe(true);
    });

    it('should store the least that says it', function() {
        expect(utils.travelDoneValue(row('2026-12-20'), now, true)).toBe(true);
        expect(utils.travelDoneValue(row('2026-12-20'), now, false)).toBe(null);
        expect(utils.travelDoneValue(row('2026-12-01'), now, false)).toBe(false);
        expect(utils.travelDoneValue(row('2026-12-01'), now, true)).toBe(null);
        expect(utils.normalizeTravelItem({ type: 'Food', done: 'yes' }).done).toBe(null);
    });
});

describe('linkifyText', function() {
    it('should link bare URLs and [label](url), escaping the rest', function() {
        var html = utils.linkifyText('See [CentOS](https://connect.centos.org/) or https://fosdem.org. <b>');
        expect(html).toContain('href="https://connect.centos.org/"');
        expect(html).toContain('>CentOS</a>');
        expect(html).toContain('href="https://fosdem.org"');
        expect(html).toContain('&lt;b&gt;');
    });

    it('should never link anything but http(s)', function() {
        expect(utils.linkifyText('[x](javascript:alert(1))').indexOf('<a')).toBe(-1);
    });
});

describe('parseTravelDate impossible dates', function() {
    it('should refuse a date that does not exist', function() {
        expect(utils.parseTravelDate('2027-02-30')).toBe(undefined);
        expect(utils.parseTravelDate('13/01/2027')).toBe(undefined);
        expect(utils.parseTravelDate('2/30', '2027-01-01')).toBe(undefined);
        expect(utils.parseTravelDate('2/28', '2027-01-01')).toBe('2027-02-28');
        expect(utils.parseTravelDate('2028-02-29')).toBe('2028-02-29');
    });
});

describe('revertTrip row position', function() {
    it('should put a removed row back where it stood', function() {
        var a = { id: 'a', date: '2027-04-22' }, b = { id: 'b', date: '2027-04-22' }, c = { id: 'c', date: '2027-04-22' };
        var before = { id: 't', name: 'T', items: [a, b, c] }, after = { id: 't', name: 'T', items: [a, c] };
        var undone = utils.revertTrip(after, { changes: utils.diffTrip(before, after) });
        expect(undone.trip.items.map(function(i) { return i.id; }).join('')).toBe('abc');
    });
});

describe('tripCountdown', function() {
    it('should count down, then say traveling, then nothing', function() {
        var trip = { start_date: '2026-12-06', end_date: '2026-12-14' };
        expect(utils.tripCountdown(trip, '2026-12-01')).toBe('in 5 days');
        expect(utils.tripCountdown(trip, '2026-12-05')).toBe('tomorrow');
        expect(utils.tripCountdown(trip, '2026-12-06')).toBe('today');
        expect(utils.tripCountdown(trip, '2026-12-10')).toBe('traveling');
        expect(utils.tripCountdown(trip, '2026-12-15')).toBe('');
        expect(utils.tripCountdown({ start_date: null }, '2026-12-01')).toBe('');
    });
});

describe('formatTripDates', function() {
    it('should collapse the month and year when they are shared', function() {
        expect(utils.formatTripDates('2027-04-22', '2027-04-25')).toBe('Apr 22 – 25, 2027');
        expect(utils.formatTripDates('2027-04-30', '2027-05-02')).toBe('Apr 30 – May 2, 2027');
        expect(utils.formatTripDates('2026-12-30', '2027-01-02')).toBe('Dec 30, 2026 – Jan 2, 2027');
    });

    it('should show a single day, or nothing without a start', function() {
        expect(utils.formatTripDates('2027-04-22', null)).toBe('Apr 22, 2027');
        expect(utils.formatTripDates('2027-04-22', '2027-04-22')).toBe('Apr 22, 2027');
        expect(utils.formatTripDates(null, '2027-04-22')).toBe('');
    });
});

describe('splitTravelLink and joinTravelLink', function() {
    it('should split a field into its text and link, and join them back', function() {
        expect(utils.splitTravelLink('[GVA](https://maps.example/gva)')).toEqual(['GVA', 'https://maps.example/gva']);
        expect(utils.splitTravelLink('https://connect.centos.org/')).toEqual(['', 'https://connect.centos.org/']);
        expect(utils.splitTravelLink('Hotel: TBD')).toEqual(['Hotel: TBD', '']);
        expect(utils.joinTravelLink('GVA', 'https://maps.example/gva')).toBe('[GVA](https://maps.example/gva)');
        expect(utils.joinTravelLink('', 'https://fosdem.org')).toBe('https://fosdem.org');
        expect(utils.joinTravelLink('UA 956', 'united.com')).toBe('[UA 956](https://united.com)');
        expect(utils.joinTravelLink('x', 'javascript:alert(1)')).toBe('x');
    });
});

describe('convertTotals', function() {
    it('should total every currency in the home one through euro rates', function() {
        var rates = { EUR: 1, USD: 1.1, CHF: 0.95 };
        expect(utils.convertTotals({ USD: 1470, EUR: 580 }, rates, 'USD')).toBe(2108);
        expect(utils.convertTotals({ CHF: 95 }, rates, 'USD')).toBe(110);
        expect(utils.convertTotals({ GBP: 10 }, rates, 'USD')).toBe(null);
        expect(utils.convertTotals({ USD: 1 }, null, 'USD')).toBe(null);
    });
});

describe('parseTravelCost', function() {
    it('should read amounts with symbols, codes and either separator', function() {
        expect(utils.parseTravelCost('580', 'USD')).toEqual({ cost: 580, currency: 'USD' });
        expect(utils.parseTravelCost('€580', 'USD')).toEqual({ cost: 580, currency: 'EUR' });
        expect(utils.parseTravelCost('1,470.00', 'USD')).toEqual({ cost: 1470, currency: 'USD' });
        expect(utils.parseTravelCost('12,50 chf', 'USD')).toEqual({ cost: 12.5, currency: 'CHF' });
        expect(utils.parseTravelCost('', 'EUR')).toEqual({ cost: null, currency: 'EUR' });
        expect(utils.parseTravelCost('lots', 'USD')).toBe(null);
    });
});

describe('parseTravelDate and parseTravelTime', function() {
    it('should read short dates in the year nearest the trip', function() {
        expect(utils.parseTravelDate('1/25', '2027-01-24')).toBe('2027-01-25');
        expect(utils.parseTravelDate('1/2', '2026-12-30')).toBe('2027-01-02');
        expect(utils.parseTravelDate('01/25/2028', '2027-01-24')).toBe('2028-01-25');
        expect(utils.parseTravelDate('', '2027-01-24')).toBe(null);
        expect(utils.parseTravelDate('2/30', '2027-01-24')).toBe(undefined);
    });

    it('should read times in 24-hour or am/pm form', function() {
        expect(utils.parseTravelTime('15:30')).toBe('15:30');
        expect(utils.parseTravelTime('3:30p')).toBe('15:30');
        expect(utils.parseTravelTime('12am')).toBe('00:00');
        expect(utils.parseTravelTime('0930')).toBe('09:30');
        expect(utils.parseTravelTime('')).toBe('');
        expect(utils.parseTravelTime('25:00')).toBe(undefined);
    });
});

describe('tripTotals', function() {
    it('should sum costs per currency to the cent, skipping blanks and cancelled rows', function() {
        var items = [{ cost: 100.1 }, { cost: null }, { cost: 20.2, currency: 'USD' }, { cost: 80, currency: 'EUR' },
            { cost: 999, status: 'Cancelled' }];
        expect(utils.tripTotals({ items: items })).toEqual({ USD: 120.3, EUR: 80 });
        expect(utils.tripTotals({})).toEqual({});
    });
});

// Test runner: executes every registered suite and renders pass/fail output.

function runAllTests() {
    // Tests were already run during script load (describe/it calls execute immediately)
    // Just display the results that were collected
    displayResults();
}

function displayResults() {
    var container = document.getElementById('test-results');
    var loading = document.getElementById('loading');
    var summaryDiv = document.getElementById('summary');

    loading.style.display = 'none';
    container.style.display = 'block';
    summaryDiv.style.display = 'block';

    // Group by suite
    var suites = {};
    testResults.forEach(function(result) {
        if (!suites[result.suite]) {
            suites[result.suite] = [];
        }
        suites[result.suite].push(result);
    });

    // Render suites
    var html = '';
    Object.keys(suites).forEach(function(suiteName) {
        html += '<div class="test-suite">';
        html += '<h2>' + escapeHtml(suiteName) + '</h2>';

        suites[suiteName].forEach(function(test) {
            var statusClass = test.pass ? 'pass' : 'fail';
            var statusText = test.pass ? 'PASS' : 'FAIL';

            html += '<div class="test ' + statusClass + '">';
            html += '<span class="test-name">' + escapeHtml(test.name) + '</span>';
            html += '<span class="test-status ' + statusClass + '">' + statusText + '</span>';
            html += '</div>';

            if (test.error) {
                html += '<div class="error-message">' + escapeHtml(test.error) + '</div>';
            }
        });

        html += '</div>';
    });

    container.innerHTML = html;

    // Summary
    var passed = testResults.filter(function(t) { return t.pass; }).length;
    var failed = testResults.filter(function(t) { return !t.pass; }).length;
    var total = testResults.length;

    summaryDiv.className = 'summary ' + (failed === 0 ? 'all-pass' : 'has-failures');
    summaryDiv.innerHTML =
        '<span class="summary-count pass">' + passed + ' passed</span> / ' +
        '<span class="summary-count fail">' + failed + ' failed</span> / ' +
        total + ' total';

    // Set exit code for CI (via data attribute)
    document.body.setAttribute('data-test-exit-code', failed === 0 ? '0' : '1');
    document.body.setAttribute('data-test-passed', passed);
    document.body.setAttribute('data-test-failed', failed);

    // Console output for CI
    console.log('Test Results: ' + passed + ' passed, ' + failed + ' failed');
    if (failed > 0) {
        testResults.filter(function(t) { return !t.pass; }).forEach(function(t) {
            console.error('FAIL: ' + t.suite + ' - ' + t.name + ': ' + t.error);
        });
    }
}

function escapeHtml(str) {
    var div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}
