/**
 * Browser-level tests for templates/index.html: tab order and plugin settings panels.
 * See index_harness/harness.js for how the page is served and stubbed.
 *
 * Run: node tests/js/test_index.js
 */
const assert = require('assert/strict');
const {
    run, navOrder, listOrder, savedTabOrders, focusedTab, activeView, labels, panelHome, panelHidden,
} = require('./index_harness/harness');

// Extension plugins as /api/plugins lists them, the named ones turned off.
const PLUGINS_WITH = (...off) => ['todos', 'discussions', 'travel', 'rt'].map(id => ({
    id, name: id, plugin_type: 'extension', has_tab: true, tab_id: id, active: !off.includes(id),
}));

const DEFAULT_ORDER = ['timer', 'reports', 'history', 'todos', 'discussions', 'travel', 'rt', 'social', 'settings'];

const tests = [];
const test = (name, cfg, fn) => tests.push({ name, cfg, fn });

test('saved tab_order is applied to the nav, missing tabs slotted in', {
    settings: { tab_order: ['settings', 'todos', 'timer'] },
}, async ({ page }) => {
    // Each missing tab lands after its nearest earlier default neighbour.
    const expected = ['settings', 'todos', 'discussions', 'travel', 'rt', 'social', 'timer', 'reports', 'history'];
    assert.deepEqual(await navOrder(page), expected);
    const names = await labels(page);
    assert.deepEqual(await listOrder(page), expected.map(v => names[v]));
    // The buttons were moved, not rebuilt: their click handlers still switch views.
    await page.click('#tab-reports');
    assert.equal(await activeView(page), 'reports-view');
});

test('moveTab swaps neighbours, re-renders and saves; out-of-range is a no-op', {}, async ({ page }) => {
    await page.evaluate(() => moveTab(0, 1));
    const expected = ['reports', 'timer', ...DEFAULT_ORDER.slice(2)];
    assert.deepEqual(await navOrder(page), expected);
    const names = await labels(page);
    assert.deepEqual(await listOrder(page), expected.map(v => names[v]));
    assert.deepEqual(await savedTabOrders(page), [expected]);

    await page.evaluate(() => { moveTab(0, -1); moveTab(8, 1); });
    assert.deepEqual(await savedTabOrders(page), [expected], 'no extra save');
    assert.equal(await page.$eval('#tab-order-list .tab-order-item:first-child button', b => b.disabled), true);
});

test('the up/down buttons in the tab order list call moveTab', {}, async ({ page }) => {
    await page.click('#tab-settings');
    await page.click('#tab-order-list .tab-order-item:nth-child(3) button[title="Move earlier"]');
    const expected = ['timer', 'history', 'reports', ...DEFAULT_ORDER.slice(3)];
    assert.deepEqual(await navOrder(page), expected);
    assert.deepEqual(await savedTabOrders(page), [expected]);
});

test('drag-and-drop puts the dragged tab at the drop target index', {}, async ({ page }) => {
    await page.evaluate(() => {
        const rows = () => document.querySelectorAll('#tab-order-list .tab-order-item');
        const dt = new DataTransfer();
        const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        fire(rows()[0], 'dragstart');
        fire(rows()[3], 'dragover');
        fire(rows()[3], 'drop');
        fire(rows()[0], 'dragend');
    });
    const expected = ['reports', 'history', 'todos', 'timer', 'discussions', 'travel', 'rt', 'social', 'settings'];
    assert.deepEqual(await navOrder(page), expected);
    assert.deepEqual(await savedTabOrders(page), [expected]);
    assert.equal(await page.$$eval('#tab-order-list .dragging, #tab-order-list .drag-over', els => els.length), 0);
});

test('dropping a row on itself changes nothing', {}, async ({ page }) => {
    await page.evaluate(() => {
        const row = document.querySelectorAll('#tab-order-list .tab-order-item')[2];
        const dt = new DataTransfer();
        for (const type of ['dragstart', 'dragover', 'drop', 'dragend']) {
            row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
    });
    assert.deepEqual(await navOrder(page), DEFAULT_ORDER);
    assert.deepEqual(await savedTabOrders(page), []);
});

test('resetTabOrder restores the default order and saves it', {
    settings: { tab_order: ['rt', 'settings', 'timer', 'todos', 'history', 'reports', 'discussions'] },
}, async ({ page }) => {
    await page.evaluate(() => resetTabOrder());
    assert.deepEqual(await navOrder(page), DEFAULT_ORDER);
    assert.deepEqual(await savedTabOrders(page), [DEFAULT_ORDER]);
});

test('hidden tabs are marked in the tab order list', {
    settings: { plugin_state_discussions: false },
}, async ({ page }) => {
    const hidden = await page.$$eval('#tab-order-list .tab-order-item', rows =>
        rows.filter(r => r.textContent.includes('(hidden)')).map(r => r.querySelector('span:nth-child(2)').textContent));
    assert.deepEqual(hidden, ['Discussions']);
});

test('arrow keys follow the custom order and skip hidden tabs', {
    settings: {
        tab_order: ['history', 'timer', 'discussions', 'todos', 'settings', 'reports', 'social', 'travel', 'rt'],
        plugin_state_discussions: false,
    },
}, async ({ page }) => {
    assert.equal(await page.$eval('#tab-discussions', t => t.style.display), 'none');
    await page.focus('#tab-timer');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedTab(page), 'todos', 'skips hidden discussions');
    assert.equal(await activeView(page), 'todos-view');

    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedTab(page), 'timer', 'skips hidden discussions going back');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedTab(page), 'history');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedTab(page), 'rt', 'wraps to the last tab in custom order');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedTab(page), 'history', 'wraps to the first tab');

    await page.keyboard.press('End');
    assert.equal(await focusedTab(page), 'rt');
    await page.keyboard.press('Home');
    assert.equal(await focusedTab(page), 'history');
});

test('arrow keys pick up a reorder made after load', {}, async ({ page }) => {
    await page.evaluate(() => moveTab(8, -1)); // settings before social
    await page.focus('#tab-social');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedTab(page), 'settings');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedTab(page), 'social');
});

test('an open plugin panel survives loadPlugins() with its form values', {}, async ({ page }) => {
    assert.equal(await panelHome(page, 'rt'), 'rt');
    assert.equal(await panelHidden(page, 'rt'), true);

    await page.click('#tab-settings');
    await page.click('#plugin-settings-btn-rt');
    assert.equal(await panelHidden(page, 'rt'), false);
    await page.type('#rt-cfg-base-url', 'https://rt.example.com');
    await page.evaluate(() => { window.__rtInput = document.getElementById('rt-cfg-base-url'); });

    await page.evaluate(() => loadPlugins());

    assert.equal(await panelHome(page, 'rt'), 'rt');
    assert.equal(await panelHidden(page, 'rt'), false);
    assert.equal(await page.$eval('#rt-cfg-base-url', el => el.value), 'https://rt.example.com');
    assert.equal(await page.evaluate(() => window.__rtInput === document.getElementById('rt-cfg-base-url')), true,
        'same element, not a rebuilt one');
    assert.equal(await page.$eval('#plugin-settings-btn-rt', b => b.getAttribute('aria-expanded')), 'true');
    assert.equal(await panelHidden(page, 'todos'), true, 'closed panels stay closed');
    assert.equal(await page.$$eval('[id="rt-settings-panel"]', els => els.length), 1);
});

test('a panel parks while its plugin is off and comes back open', {}, async ({ page }) => {
    await page.evaluate(() => togglePluginSettings('rt', true));
    await page.$eval('#rt-cfg-query', el => { el.value = 'Owner = "__CurrentUser__"'; });

    await page.evaluate(() => { settings.plugin_state_rt = false; return loadPlugins(); });
    assert.equal(await panelHome(page, 'rt'), 'parked');
    assert.equal(await page.$('#plugin-settings-btn-rt'), null);

    await page.evaluate(() => { settings.plugin_state_rt = true; return loadPlugins(); });
    assert.equal(await panelHome(page, 'rt'), 'rt');
    assert.equal(await panelHidden(page, 'rt'), false);
    assert.equal(await page.$eval('#rt-cfg-query', el => el.value), 'Owner = "__CurrentUser__"');
});

test("openPluginSettings('rt') before the plugin rows render", {
    holdPlugins: true,
    auth: { logged_in: true, email: 'test@example.com' },
    rtConfig: { base_url: 'https://rt.example.com', basic_user: 'scott', has_basic_pass: true },
}, async ({ page }) => {
    assert.equal(await panelHome(page, 'rt'), 'parked');
    await page.evaluate(() => { window.__opened = openPluginSettings('rt'); });
    await page.evaluate(() => window.__releasePlugins());
    await page.evaluate(() => window.__opened);

    assert.equal(await activeView(page), 'settings-view');
    assert.equal(await panelHome(page, 'rt'), 'rt');
    assert.equal(await panelHidden(page, 'rt'), false);
    assert.equal(await page.$eval('#plugin-settings-btn-rt', b => b.getAttribute('aria-expanded')), 'true');
    assert.equal(await page.$eval('#rt-cfg-base-url', el => el.value), 'https://rt.example.com');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'rt-cfg-base-url');
});

const SHARED = 'https://example.com/a?b=1';
const SHARE_PATH = '/?view=social&share=' + encodeURIComponent(SHARED);

test('a share while signed out lands on Social, keeps the link, asks to sign in', {
    path: SHARE_PATH,
}, async ({ page }) => {
    assert.equal(await activeView(page), 'social-view');
    await page.waitForFunction(() => document.getElementById('social-status').textContent.includes('Sign in'));
    assert.equal(await page.$eval('#social-text', el => el.value), '', 'the link is a card, not text');
    assert.match(await page.$eval('#social-card', el => el.textContent), /example\.com\/a/);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('acquacotta_pending_share')), SHARED);
    assert.equal(await page.evaluate(() => location.search), '', 'share param cleared from the address bar');
});

const SOCIAL_SIGNED_IN = {
    path: SHARE_PATH,
    auth: { logged_in: true, email: 'test@example.com' },
    socialIntegrations: {
        configured: true,
        has_gemini_api_key: true,
        default_channels: ['x1'],
        integrations: [
            { id: 'x1', name: 'Scott on X', identifier: 'x', picture: '', max_length: 40 },
            { id: 'li1', name: '<b>LinkedIn</b>', identifier: 'linkedin', picture: '', max_length: 3000 },
        ],
    },
    socialPreview: { url: SHARED, title: '"><img id=pwned src=x>', site: 'example.com', image: 'javascript:alert(1)' },
    socialDraft: {
        page: { url: SHARED, title: 'T' },
        drafts: [{ integration_id: 'all', text: 'A sharp take ' + SHARED, max_length: 15, over_limit: false }],
    },
};

const socialCalls = (page, name) => page.evaluate(n => window.__storageCalls.filter(c => c[0] === n), name);
const setSocialText = (page, text) => page.$eval('#social-text', (el, t) => { el.value = t; el.dispatchEvent(new Event('input')); }, text);
const composerReady = page => page.waitForFunction(() => !document.getElementById('social-compose').hidden);

test('a shared link becomes a card; untrusted fields render as text', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await page.waitForFunction(() => window.__storageCalls.some(c => c[0] === 'socialPreview'));
    await page.waitForFunction(() => !document.querySelector('.social-card.loading'));
    assert.equal(await page.$eval('#social-text', el => el.value), '');
    assert.equal(await page.$('#pwned'), null, 'page title is rendered as text');
    assert.equal(await page.$$eval('.social-card-thumb', els => els.length), 0, 'a non-data: image is dropped');
    assert.deepEqual(await page.$$eval('.social-chip', els => els.map(e => [e.getAttribute('aria-label'), e.getAttribute('aria-pressed')])),
        [['X (Scott on X)', 'true'], ['LinkedIn (<b>LinkedIn</b>)', 'false']]);
    assert.equal(await page.$('.social-chip b'), null, 'channel names never render as HTML');
    assert.equal((await socialCalls(page, 'socialDraft')).length, 0, 'no auto-draft');
    // X counts the link as 23: 40 - 23 = 17 left, which is under the 20 warning line.
    assert.equal(await page.$eval('#social-count', el => el.textContent), '17 left · X');
    assert.equal(await page.$eval('#social-count', el => el.classList.contains('warn')), true);
    assert.equal(await page.$eval('#social-go', el => el.textContent), 'Post to 1 channel');
});

const XDA = 'https://www.xda-developers.com/linus-torvalds-is-using-ai-to-add-to-the-linux-kernel-and-his-approach-to-the-tech-is-the-healthiest/';
test('Bluesky counts a link as its short form', {
    ...SOCIAL_SIGNED_IN,
    path: '/?view=social&share=' + encodeURIComponent(XDA),
    socialIntegrations: {
        ...SOCIAL_SIGNED_IN.socialIntegrations,
        default_channels: ['bs1'],
        integrations: [{ id: 'bs1', name: 'Me', identifier: 'bluesky', picture: '', max_length: 300 }],
    },
    socialPreview: { url: XDA, title: 'T', site: 'xda-developers.com', image: '' },
}, async ({ page }) => {
    await composerReady(page);
    await page.waitForFunction(() => !document.querySelector('.social-card.loading'));
    // Shown as www.xda-developers.com/linus-torval... (38): 300 - 38 = 262 left.
    assert.equal(await page.$eval('#social-count', el => el.textContent), '262 left · Bluesky');
    // Two newlines join the text and the link; the family emoji is one grapheme.
    await setSocialText(page, 'Read 👨‍👩‍👧');
    assert.equal(await page.$eval('#social-count', el => el.textContent), '254 left · Bluesky');
});

const visible = (page, sel) => page.$eval(sel, el => el.offsetParent !== null);
const sent = async page => {
    await page.waitForFunction(() => window.__storageCalls.some(c => c[0] === 'socialSchedule'));
    return (await socialCalls(page, 'socialSchedule'))[0][1];
};
const scheduleReady = async page => {
    await page.click('#social-mode-schedule');
    await page.waitForFunction(() => /^Schedule · /.test(document.getElementById('social-go').textContent)
        && !document.getElementById('social-go').textContent.includes('next open slot'));
};

test('one tap posts now, with the card URL appended', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await setSocialText(page, 'Worth a read');
    await page.click('#social-go');
    assert.deepEqual(await sent(page), { mode: 'now', posts: [{ integration_id: 'x1', identifier: 'x', text: 'Worth a read\n\n' + SHARED }] });
    await page.waitForFunction(() => document.getElementById('social-go').textContent === 'Posted ✓');
    assert.match(await page.$eval('#social-status', el => el.textContent), /^Posted /);
    assert.equal(await page.$eval('#social-text', el => el.value), '', 'composer clears');
    assert.equal(await page.$eval('#social-card', el => el.innerHTML), '', 'card clears');
});

test("a shared link's image is sent so every channel posts it as a photo", {
    ...SOCIAL_SIGNED_IN,
    socialPreview: { url: SHARED, title: 'T', site: 'example.com', image: '', image_url: 'https://cdn.example.com/i.png' },
}, async ({ page }) => {
    await composerReady(page);
    await page.waitForFunction(() => !document.querySelector('.social-card.loading'));
    await setSocialText(page, 'Worth a read');
    await page.click('#social-go');
    assert.equal((await sent(page)).image_url, 'https://cdn.example.com/i.png', 'the og image rides along on post');
});

test('removing the card drops the image from the post', {
    ...SOCIAL_SIGNED_IN,
    socialPreview: { url: SHARED, title: 'T', site: 'example.com', image: '', image_url: 'https://cdn.example.com/i.png' },
}, async ({ page }) => {
    await composerReady(page);
    await page.waitForFunction(() => !document.querySelector('.social-card.loading'));
    await page.click('.social-card-remove');
    await setSocialText(page, 'Just text');
    await page.click('#social-go');
    const req = await sent(page);
    assert.equal(req.image_url, undefined, 'no image once the card is removed');
    assert.equal(req.posts[0].text, 'Just text', 'and no URL appended either');
});

test('Post now shows no scheduling UI', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    assert.equal(await page.$eval('#social-mode-now', el => el.getAttribute('aria-checked')), 'true');
    assert.equal(await visible(page, '#social-when'), false, 'no slot row in Post now');
    assert.equal((await socialCalls(page, 'socialSlots')).length, 0, 'no slot lookup until Schedule');
});

test('over the limit names the channel and blocks posting', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await page.click('.social-card-remove');
    await setSocialText(page, 'x'.repeat(45));
    assert.equal(await page.$eval('#social-count', el => el.textContent), '−5 · too long for X');
    assert.equal(await page.$eval('#social-chip-0', el => el.classList.contains('flag')), true);
    assert.equal(await page.$eval('#social-go', el => el.disabled), true);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('acquacotta_pending_share')), null, 'removing the card drops the share');
});

test('Schedule defaults to the next open slot and one tap schedules it', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await setSocialText(page, 'Later');
    await scheduleReady(page);
    assert.equal(await visible(page, '#social-when'), true);
    assert.equal(await page.$eval('#social-when-caption', el => el.textContent), 'Next open slot');
    const [[, channel, start, end]] = await socialCalls(page, 'socialSlots');
    assert.equal(channel, 'x1');
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const weekOn = new Date(midnight); weekOn.setDate(weekOn.getDate() + 7);
    assert.equal(start, midnight.toISOString(), 'the week starts at local midnight');
    assert.equal(end, weekOn.toISOString(), 'and ends at the local midnight a week on');
    const first = await page.evaluate(() => socialSlots[0].toISOString());
    await page.click('#social-go');
    const req = await sent(page);
    assert.equal(req.mode, 'schedule');
    assert.equal(req.date, first, 'what the row shows is what gets scheduled');
    await page.waitForFunction(() => document.getElementById('social-go').textContent === 'Scheduled ✓');
    assert.match(await page.$eval('#social-status', el => el.textContent), /^Scheduled for /);
    assert.equal(await page.$eval('#social-mode-now', el => el.getAttribute('aria-checked')), 'true', 'back to Post now');
});

test('the slot sheet lists the week by day; picking a slot schedules it', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await setSocialText(page, 'Later');
    await scheduleReady(page);
    await page.click('#social-when');
    assert.equal(await page.$eval('#social-sheet', el => el.open), true);
    assert.equal(await page.$$eval('.social-day', els => els.length), 7, 'one row per day');
    assert.equal(await page.$eval('.social-day-label', el => el.textContent), 'Today');
    const chips = await page.$$('.social-slot:not(.skeleton)');
    assert.ok(chips.length >= 18, 'three windows a day');
    assert.equal(await page.$$eval('.social-slot[aria-pressed="true"]', els => els.length), 1, 'the chosen slot is marked');
    const target = await page.evaluate(() => socialSlots[socialSlots.length - 1].getTime());
    await page.click(`.social-slot[onclick="socialPickSlot(${target})"]`);
    assert.equal(await page.$eval('#social-sheet', el => el.open), false, 'picking closes the sheet');
    assert.equal(await page.$eval('#social-when-caption', el => el.textContent), 'Open slot');
    await page.click('#social-go');
    assert.equal((await sent(page)).date, new Date(target).toISOString());
});

test('Next week appends seven more days', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await setSocialText(page, 'Much later');
    await scheduleReady(page);
    await page.click('#social-when');
    await page.click('#social-more');
    await page.waitForFunction(() => document.querySelectorAll('.social-day').length === 14 && !document.querySelector('.social-slot.skeleton'));
    const calls = await socialCalls(page, 'socialSlots');
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const next = new Date(midnight); next.setDate(next.getDate() + 7);
    assert.equal(calls[1][2], next.toISOString(), 'the second week starts where the first ended');
    const target = await page.evaluate(() => socialSlots[socialSlots.length - 1].getTime());
    await page.click(`.social-slot[onclick="socialPickSlot(${target})"]`);
    assert.match(await page.$eval('#social-go', el => el.textContent), /^Schedule · \w{3} \d+, /, 'beyond a week the button shows the date');
});

test('an exact time is the escape hatch', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await setSocialText(page, 'At four');
    await scheduleReady(page);
    await page.click('#social-when');
    await page.click('#social-exact-toggle');
    await page.$eval('#social-time', el => { el.value = '2000-01-01T09:00'; });
    await page.click('#social-exact button.primary');
    assert.equal(await page.$eval('#social-status', el => el.textContent), 'That time has passed');
    await page.$eval('#social-time', el => { el.value = '2999-01-01T16:45'; });
    await page.click('#social-exact button.primary');
    assert.equal(await page.$eval('#social-when-caption', el => el.textContent), 'Exact time');
    await page.click('#social-go');
    assert.equal((await sent(page)).date, new Date('2999-01-01T16:45').toISOString());
});

test('if Postiz is unreachable, Schedule still works and the row retries', { ...SOCIAL_SIGNED_IN, socialSlotsError: 'Postiz down' }, async ({ page }) => {
    await composerReady(page);
    await setSocialText(page, 'Later');
    await page.click('#social-mode-schedule');
    await page.waitForFunction(() => document.getElementById('social-when-caption').textContent === 'Couldn’t reach Postiz');
    assert.equal(await page.$eval('#social-go', el => el.textContent), 'Schedule · next open slot');
    await page.click('#social-when');
    await page.waitForFunction(() => window.__storageCalls.filter(c => c[0] === 'socialSlots').length === 2);
    assert.equal(await page.$eval('#social-sheet', el => el.open), false, 'tapping the row retries');
    await page.click('#social-go');
    const req = await sent(page);
    assert.equal(req.mode, 'schedule');
    assert.equal('date' in req, false, 'the server asks Postiz at send time');
});

test('Draft from link fills the text without repeating the card URL', SOCIAL_SIGNED_IN, async ({ page }) => {
    await composerReady(page);
    await page.waitForFunction(() => !document.getElementById('social-draft-btn').hidden);
    await page.click('#social-draft-btn');
    await page.waitForFunction(() => document.getElementById('social-text').value === 'A sharp take');
    const [call] = await socialCalls(page, 'socialDraft');
    assert.equal(call[1], SHARED);
    assert.deepEqual(call[2].map(c => [c.id, c.max_length]), [['all', 15]], 'room left for the appended link');
});

test('a Postiz failure keeps the text and lets you retry', {
    ...SOCIAL_SIGNED_IN, socialScheduleError: 'Postiz rejected the API key',
}, async ({ page }) => {
    await composerReady(page);
    await setSocialText(page, 'Keep me');
    await page.click('#social-go');
    await page.waitForFunction(() => document.getElementById('social-status').textContent.includes('Failed'));
    assert.match(await page.$eval('#social-status', el => el.textContent), /rejected the API key/);
    assert.equal(await page.$eval('#social-status', el => el.classList.contains('error')), true);
    assert.equal(await page.$eval('#social-text', el => el.value), 'Keep me');
    assert.equal(await page.$eval('#social-go', el => el.disabled), false);
});

test('channels render from the device cache before Postiz answers', {
    ...SOCIAL_SIGNED_IN, path: '/?view=social', socialIntegrationsDelayMs: 3000,
    cache: { social_cache: { channels: { configured: true, default_channels: [], integrations: [{ id: 'm1', name: 'Me', identifier: 'mastodon', max_length: 500 }] } } },
}, async ({ page }) => {
    await page.waitForFunction(() => document.querySelectorAll('.social-chip').length > 0);
    assert.deepEqual(await page.$$eval('.social-chip', els => els.map(e => e.getAttribute('aria-label'))), ['Mastodon (Me)'],
        'cached channels while Postiz is still answering');
    await page.waitForFunction(() => document.querySelectorAll('.social-chip').length === 2, { timeout: 8000 });
    assert.match(await page.evaluate(() => JSON.stringify(window.__cache.social_cache.channels)), /Scott on X/, 'cache refreshed');
});

// ---- Social → Posts ----
const CH = {
    x: { id: 'x1', name: 'Scott on X', identifier: 'x', picture: '' },
    li: { id: 'li1', name: 'Scott McCarty', identifier: 'linkedin', picture: '' },
    m: { id: 'm1', name: '@fatherlinux', identifier: 'mastodon', picture: '' },
};
const POSTS = [
    { id: 'ancient', days: -100, hour: 9, state: 'PUBLISHED', text: 'A hundred days back', channel: CH.x },
    { id: 'old', days: -10, hour: 9, state: 'PUBLISHED', text: 'Ten days back', channel: CH.x },
    { id: 'lw1', group: 'lw', days: -3, hour: 9, state: 'PUBLISHED', text: 'Last week, partly failed', channel: CH.x },
    { id: 'lw2', group: 'lw', days: -3, hour: 9, state: 'ERROR', text: 'Last week, partly failed', channel: CH.li },
    { id: 'late', days: -1, hour: 9, state: 'QUEUE', text: 'Should have gone out', channel: CH.x },
    { id: 'up1', group: 'up', days: 2, hour: 10, minute: 20, state: 'QUEUE', text: 'Upcoming <b>post</b>', channel: CH.x },
    { id: 'up2', group: 'up', days: 2, hour: 10, minute: 20, state: 'QUEUE', text: 'Upcoming <b>post</b>', channel: CH.li },
    { id: 'draft', days: 4, hour: 15, state: 'DRAFT', text: 'A draft', channel: CH.li },
    { id: 'far', days: 9, hour: 9, state: 'QUEUE', text: 'Next week', channel: CH.x },
];
const POSTS_SIGNED_IN = { path: '/#social/posts', auth: { logged_in: true, email: 'test@example.com' }, socialPosts: POSTS };
const postsReady = page => page.waitForFunction(() => document.getElementById('social-posts').getAttribute('aria-busy') === 'false'
    && !document.querySelector('.social-post.skeleton') && !document.getElementById('social-pane-posts').hidden);
const rowStates = page => page.$$eval('#social-posts .social-post', els => els.map(e => [e.querySelector('.social-post-text').textContent, e.querySelector('summary .social-post-state')?.textContent || '']));
const rowChips = page => page.$$eval('#social-posts .social-post > summary', els => els.map(s => [...s.querySelectorAll('.social-chip')].map(c => c.className.replace('social-chip', '').trim())));
const postsStatus = page => page.$eval('#social-posts-status', el => el.textContent);
const localDay = n => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + n); return d.toISOString(); };
const channelLines = page => page.$$eval('.social-post[open] .social-post-ch', els => els.map(e => [e.querySelector('.social-post-ch-name').textContent, e.querySelector('.social-post-state').textContent]));
const checkedList = page => page.$eval('#social-pane-posts .social-segment [aria-checked="true"]', el => el.textContent);
const settled = (page, n) => page.waitForFunction(k => window.__storageCalls.filter(c => c[0] === 'socialPosts').length >= k
    && document.getElementById('social-posts').getAttribute('aria-busy') === 'false', {}, n);

test('Posts opens on Upcoming, soonest first: two 56-day requests, one row layout', POSTS_SIGNED_IN, async ({ page }) => {
    await postsReady(page);
    assert.deepEqual((await socialCalls(page, 'socialPosts')).map(c => c.slice(1)),
        [[localDay(-56), localDay(0)], [localDay(0), localDay(56)]], 'both lists load together');
    assert.equal(await checkedList(page), 'Upcoming');
    assert.equal(await page.evaluate(() => location.hash), '#social/posts');
    assert.deepEqual(await rowStates(page), [['Upcoming <b>post</b>', ''], ['A draft', 'Draft'], ['Next week', '']],
        'one entry per post, not per channel; drafts say so; text renders as text');
    assert.deepEqual(await rowChips(page), [['on', 'on'], [''], ['on']], 'scheduled is filled, a draft is an outline');
    assert.match(await page.$eval('#social-posts .social-post > summary', s => s.getAttribute('aria-label')), /, 2 channels$/);
    assert.equal(await page.$eval('#social-posts summary .social-chip', c => c.getAttribute('aria-hidden')), 'true', 'the summary label speaks for the chips');
    assert.match(await page.$eval('#social-posts .social-post-time', el => el.textContent), / · \d/, 'date and time on the meta line');
    assert.equal(await page.$eval('#social-posts-more', el => el.hidden), false, 'more may exist past the loaded range');
});

test('Past is newest first, flags failures and unsent posts, and is in the URL', POSTS_SIGNED_IN, async ({ page }) => {
    await postsReady(page);
    await page.click('#social-list-past');
    assert.equal(await page.evaluate(() => location.hash), '#social/posts/past');
    assert.equal((await socialCalls(page, 'socialPosts')).length, 2, 'switching lists needs no request');
    assert.deepEqual(await rowStates(page), [['Should have gone out', 'Not sent yet'], ['Last week, partly failed', '1 of 2 failed'], ['Ten days back', '']]);
    assert.deepEqual(await rowChips(page), [['flag'], ['flag', 'on'], ['on']]);
    await page.click('#social-list-upcoming');
    assert.equal(await page.evaluate(() => location.hash), '#social/posts');
});

test('#social/posts/past opens on Past', { ...POSTS_SIGNED_IN, path: '/#social/posts/past' }, async ({ page }) => {
    await postsReady(page);
    assert.equal(await checkedList(page), 'Past');
    assert.equal((await rowStates(page))[0][0], 'Should have gone out');
});

test('Show more looks further back until the page fills, then ends at the horizon', POSTS_SIGNED_IN, async ({ page }) => {
    await postsReady(page);
    await page.click('#social-list-past');
    await page.click('#social-posts-more');
    await settled(page, 8);
    const ranges = (await socialCalls(page, 'socialPosts')).map(c => c.slice(1));
    assert.deepEqual(ranges[2], [localDay(-112), localDay(-56)], 'the window before the loaded range');
    assert.deepEqual(ranges[ranges.length - 1], [localDay(-364), localDay(-336)], 'stops at the horizon');
    assert.equal((await rowStates(page)).at(-1)[0], 'A hundred days back');
    assert.equal(await postsStatus(page), '1 more shown');
    assert.equal(await page.$eval('#social-posts-more', el => el.hidden), true);
    assert.equal(await page.$eval('.social-posts-end', el => el.textContent), 'No older posts in the last year');
});

test('ten entries at a time', {
    ...POSTS_SIGNED_IN,
    socialPosts: Array.from({ length: 13 }, (_, i) => ({ id: `p${i}`, days: i + 1, hour: 9, state: 'QUEUE', text: `Post ${i}`, channel: CH.x })),
}, async ({ page }) => {
    await postsReady(page);
    assert.equal((await rowStates(page)).length, 10);
    await page.click('#social-posts-more');
    await settled(page, 3);
    await page.waitForFunction(() => document.querySelectorAll('#social-posts .social-post').length === 13);
    assert.equal(await postsStatus(page), '3 more shown');
    const ranges = (await socialCalls(page, 'socialPosts')).map(c => c.slice(1));
    assert.deepEqual(ranges[2], [localDay(56), localDay(112)], 'Upcoming widens after the loaded range');
    assert.deepEqual(ranges[ranges.length - 1], [localDay(336), localDay(364)], 'and stops at the horizon');
    assert.deepEqual((await rowStates(page)).map(r => r[0]).slice(-3), ['Post 10', 'Post 11', 'Post 12'], 'still soonest first');
    assert.equal(await page.$eval('.social-posts-end', el => el.textContent), 'Nothing more scheduled in the next year');
});

test('a failed Show more keeps the rows and retries', POSTS_SIGNED_IN, async ({ page }) => {
    await postsReady(page);
    await page.click('#social-list-past');
    await page.evaluate(() => { window.__TEST__.socialPostsError = 'HTTP 502'; });
    await page.click('#social-posts-more');
    await page.waitForFunction(() => document.getElementById('social-posts-status').textContent.includes('Couldn’t load more'));
    assert.equal(await postsStatus(page), 'Couldn’t load more: HTTP 502Retry');
    assert.equal((await rowStates(page)).length, 3, 'the rows already shown stay');
    await page.evaluate(() => { window.__TEST__.socialPostsError = ''; });
    await page.click('#social-posts-status .social-ghost');
    await page.waitForFunction(() => document.getElementById('social-posts').textContent.includes('A hundred days back'));
});

test('nothing upcoming says how far it looked and offers Compose', { ...POSTS_SIGNED_IN, socialPosts: [] }, async ({ page }) => {
    await postsReady(page);
    assert.match(await page.$eval('.social-posts-end', el => el.textContent), /^Nothing scheduled through \w+ \d+Compose a post$/);
    await page.click('.social-posts-end .social-ghost');
    assert.equal(await page.$eval('#social-pane-compose', el => el.hidden), false);
    assert.equal(await page.evaluate(() => location.hash), '#social');
});

test('an entry opens in place: the text once, then each channel; closing returns to #social/posts', POSTS_SIGNED_IN, async ({ page }) => {
    await postsReady(page);
    await page.click('#social-posts .social-post > summary');
    await page.waitForFunction(() => location.hash === '#social/post/up2', {}, 'the entry id is its first channel by name');
    assert.equal(await page.$$eval('.social-post[open] .social-post-full', els => els.length), 1, 'identical text shows once');
    assert.equal(await page.$$eval('.social-post[open] .social-post-version-cap', els => els.length), 0, 'no version captions when all agree');
    assert.deepEqual(await channelLines(page), [['Scott McCarty', 'Scheduled'], ['Scott on X', 'Scheduled']]);
    assert.equal(await page.$eval('.social-post[open] .social-post-ch .social-chip', c => c.getAttribute('aria-label')), 'Scott McCarty: Scheduled');
    const d = new Date(); d.setDate(d.getDate() + 2);
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    assert.equal(await page.$eval('.social-post[open] .social-postiz-link', el => el.href),
        `https://postiz.example.com/launches?startDate=${ymd}&endDate=${ymd}&display=day`, "Postiz's calendar, on the post's day");
    await page.click('.social-post[open] > summary');
    await page.waitForFunction(() => location.hash === '#social/posts');
    assert.equal(await page.$('.social-post[open]'), null);
});

test('posts made separately in Postiz with the same words at the same minute are one entry', {
    ...POSTS_SIGNED_IN,
    socialPosts: [
        { id: 'n1', group: 'g1', days: 1, hour: 12, state: 'QUEUE', text: 'Same words https://a.example/1', channel: CH.x },
        { id: 'n2', group: 'g2', days: 1, hour: 12, state: 'QUEUE', text: 'Same   words\nhttps://lnkd.in/x', channel: CH.li },
        { id: 'n3', group: 'g3', days: 1, hour: 12, state: 'QUEUE', text: 'Different words', channel: CH.m },
    ],
}, async ({ page }) => {
    await postsReady(page);
    const rows = await page.$$eval('#social-posts .social-post', els => els.map(e => [e.querySelector('.social-post-text').textContent, e.querySelectorAll('summary .social-chip').length, !!e.querySelector('.social-post-versions')]));
    assert.deepEqual(rows.map(r => r[1]).sort(), [1, 2], 'same words merge across groups; different words stay apart');
    assert.ok(rows.every(r => !r[2]), 'a link difference is not a separate version');
});

test('an entry whose X text differs shows two versions, captioned by channel', {
    ...POSTS_SIGNED_IN,
    socialPosts: [
        { id: 'v1', group: 'v', days: 1, hour: 12, state: 'QUEUE', text: 'Short take', channel: CH.x },
        { id: 'v2', group: 'v', days: 1, hour: 12, state: 'QUEUE', text: 'The longer take for LinkedIn and Mastodon', channel: CH.li },
        { id: 'v3', group: 'v', days: 1, hour: 12, state: 'QUEUE', text: 'The longer take for LinkedIn and Mastodon', channel: CH.m },
    ],
}, async ({ page }) => {
    await postsReady(page);
    assert.equal(await page.$eval('.social-post-versions', el => el.textContent), '· 2 versions');
    assert.equal(await page.$eval('.social-post-text', el => el.textContent), 'The longer take for LinkedIn and Mastodon', 'the version most channels carry leads');
    await page.click('#social-posts .social-post > summary');
    await page.waitForFunction(() => document.querySelector('.social-post[open]'));
    assert.deepEqual(await page.$$eval('.social-post[open] .social-post-version-cap', els => els.map(e => e.textContent)), ['On Mastodon, LinkedIn', 'On X']);
    assert.equal(await page.$$eval('.social-post[open] .social-post-full', els => els.length), 2);
});

test('a record that bridges two entries (one by group, one by text) joins them all', {
    ...POSTS_SIGNED_IN,
    socialPosts: [
        { id: 't1', group: 'g1', days: 1, hour: 12, state: 'QUEUE', text: 'Long version', channel: CH.x },
        { id: 't2', group: 'g2', days: 1, hour: 12, state: 'QUEUE', text: 'Short version', channel: CH.li },
        { id: 't3', group: 'g2', days: 1, hour: 12, state: 'QUEUE', text: 'Long version', channel: CH.m },
    ],
}, async ({ page }) => {
    await postsReady(page);
    assert.equal(await page.$$eval('#social-posts .social-post', els => els.length), 1, 't3 shares a group with t2 and the text of t1');
    assert.equal(await page.$$eval('#social-posts summary .social-chip', els => els.length), 3);
    assert.equal(await page.$eval('.social-post-versions', el => el.textContent), '· 2 versions');
});

test('records without a group never merge on that alone', {
    ...POSTS_SIGNED_IN,
    socialPosts: [
        { id: 'a1', group: '', days: 1, hour: 12, state: 'QUEUE', text: 'One thing', channel: CH.x },
        { id: 'a2', group: '', days: 1, hour: 12, state: 'QUEUE', text: 'Another thing', channel: CH.li },
    ],
}, async ({ page }) => {
    await postsReady(page);
    assert.equal(await page.$$eval('#social-posts .social-post', els => els.length), 2);
});

test('a link to any channel of a post opens its entry', { ...POSTS_SIGNED_IN, path: '/#social/post/up1' }, async ({ page }) => {
    await page.waitForFunction(() => document.querySelector('.social-post[open]'));
    assert.equal(await page.$eval('.social-post[open] .social-post-full', el => el.textContent), 'Upcoming <b>post</b>');
    assert.equal(await page.evaluate(() => location.hash), '#social/post/up2', 'the link settles on the entry id');
});

test('a link to a post outside the first range looks further and opens it on Past', { ...POSTS_SIGNED_IN, path: '/#social/post/ancient' }, async ({ page }) => {
    await page.waitForFunction(() => document.querySelector('.social-post[open]'));
    assert.equal(await page.$eval('.social-post[open] .social-post-full', el => el.textContent), 'A hundred days back');
    assert.equal(await checkedList(page), 'Past');
    const ranges = (await socialCalls(page, 'socialPosts')).map(c => c.slice(1));
    assert.deepEqual(ranges.slice(2), [[localDay(-112), localDay(-56)], [localDay(56), localDay(112)]], 'one window more each way');
});

test('a link to a post that is gone says so', { ...POSTS_SIGNED_IN, path: '/#social/post/nope' }, async ({ page }) => {
    await page.waitForFunction(() => !document.getElementById('route-notice').hidden);
    assert.match(await page.$eval('#route-notice', el => el.textContent), /wasn’t found/);
    assert.equal(await page.$('.social-post[open]'), null);
});

test('Posts signed out asks to sign in', { path: '/#social/posts' }, async ({ page }) => {
    await page.waitForFunction(() => document.getElementById('social-posts-status').textContent.includes('Sign in'));
    assert.equal(await page.$eval('#social-posts-status button', el => el.textContent), 'Sign in with Google');
    assert.equal(await page.$eval('#social-posts-more', el => el.hidden), true, 'nothing to show more of');
});

test('Posts without Postiz offers to connect it', { ...POSTS_SIGNED_IN, socialPostsConfigured: false }, async ({ page }) => {
    await page.waitForFunction(() => document.getElementById('social-posts-status').textContent.includes('connected'));
    assert.equal(await postsStatus(page), 'Postiz isn’t connected yet.Connect Postiz');
    assert.equal(await page.$eval('#social-posts', el => el.innerHTML), '');
    assert.equal(await page.$eval('#social-posts-more', el => el.hidden), true);
});

test('Postiz unreachable with no copy: the list says so and retries', { ...POSTS_SIGNED_IN, socialPostsError: 'HTTP 502' }, async ({ page }) => {
    await page.waitForFunction(() => document.getElementById('social-posts').textContent.includes('Couldn’t reach Postiz'));
    assert.match(await page.$eval('#social-posts', el => el.textContent), /Couldn’t reach Postiz: HTTP 502\s*Retry/);
    await page.click('#social-posts .social-ghost');
    await page.waitForFunction(() => window.__storageCalls.filter(c => c[0] === 'socialPosts').length === 4);
});

test("Postiz unreachable with this account's copy: the copy shows, the status says why", {
    ...POSTS_SIGNED_IN,
    socialPostsError: 'HTTP 502',
    cache: { social_cache: {
        posts: { email: 'test@example.com', from: localDay(-56), postiz_url: '', posts: [
            { id: 'c1', group: 'c1', date: localDay(1), state: 'QUEUE', text: 'From the cache', release_url: '', channel: CH.x },
        ] },
    } },
}, async ({ page }) => {
    await page.waitForFunction(() => document.getElementById('social-posts-status').textContent.includes('last copy'));
    assert.equal(await postsStatus(page), 'Couldn’t reach Postiz · showing the last copyRetry');
    assert.equal(await page.$eval('#social-posts-status', el => el.classList.contains('error')), true);
    assert.deepEqual((await rowStates(page)).map(r => r[0]), ['From the cache']);
});

test("another account's cached posts never show", {
    ...POSTS_SIGNED_IN,
    socialPostsError: 'HTTP 502',
    cache: { social_cache: {
        posts: { email: 'someone@else.com', from: localDay(-56), postiz_url: '', posts: [
            { id: 'c1', group: 'c1', date: localDay(1), state: 'QUEUE', text: 'Not yours', release_url: '', channel: CH.x },
        ] },
    } },
}, async ({ page }) => {
    await page.waitForFunction(() => document.getElementById('social-posts').textContent.includes('Couldn’t reach Postiz'));
    assert.equal(await page.$eval('#social-posts', el => el.textContent.includes('Not yours')), false);
});

test('Show more after Postiz is disconnected shows the connect prompt, not an empty list', POSTS_SIGNED_IN, async ({ page }) => {
    await postsReady(page);
    await page.evaluate(() => { window.__TEST__.socialPostsConfigured = false; });
    await page.click('#social-posts-more');
    await page.waitForFunction(() => document.getElementById('social-posts-status').textContent.includes('connected'));
    assert.equal(await page.$eval('#social-posts-more', el => el.hidden), true);
});

test('one look at 390px: same segments, same 44px chips, no green in Posts', {
    ...SOCIAL_SIGNED_IN, path: '/#social/compose', socialPosts: POSTS,
}, async ({ page }) => {
    await page.setViewport({ width: 390, height: 844 });
    await composerReady(page);
    const box = sel => page.$eval(sel, el => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
    const panes = await box('#social-view > .social-segment');
    const when = await box('#social-compose .social-segment');
    const chipSizes = sel => page.$$eval(sel, els => [...new Set(els.filter(e => e.offsetParent).map(e => `${e.offsetWidth}x${e.offsetHeight}`))]);
    assert.deepEqual(await chipSizes('#social-chips .social-chip'), ['44x44']);
    await page.click('#social-pane-posts-btn');
    await postsReady(page);
    assert.deepEqual(await box('#social-view > .social-segment'), panes, 'Compose | Posts stays put');
    const lists = await box('#social-pane-posts .social-segment');
    assert.deepEqual([lists[0], lists[2], lists[3]], [when[0], when[2], when[3]], 'Past | Upcoming is the Post now | Schedule control');
    assert.deepEqual(await chipSizes('#social-posts .social-chip'), ['44x44'], 'row chips are Compose chips');
    await page.click('#social-posts .social-post > summary');
    await page.waitForFunction(() => document.querySelector('.social-post[open]'));
    assert.deepEqual(await chipSizes('#social-posts .social-chip'), ['44x44']);
    assert.equal(await page.$eval('.social-post[open] > summary .social-chips', el => el.offsetParent), null, 'an open entry lists its channels once');
    const green = await page.$$eval('#social-pane-posts *', els => els.some(e => {
        const s = getComputedStyle(e);
        return [s.color, s.backgroundColor, s.borderColor].includes('rgb(78, 204, 163)');
    }));
    assert.equal(green, false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'no horizontal scroll');
});

test('arrow keys move between a segment’s options', POSTS_SIGNED_IN, async ({ page }) => {
    await postsReady(page);
    await page.focus('#social-list-upcoming');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await checkedList(page), 'Past');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'social-list-past');
});

const weekDayNums = page => page.$$eval('#week-grid .week-day-num', els => els.map(e => Number(e.textContent)));

test('the week grid numbers each day once across the fall-back Sunday', {}, async ({ page }) => {
    await page.emulateTimezone('America/New_York');
    await page.evaluate(() => renderWeeklyGrid([], new Date(2026, 10, 1), 'America/New_York', true));
    assert.deepEqual(await weekDayNums(page), [1, 2, 3, 4, 5, 6, 7]);
});

test('the week grid follows the app timezone’s DST, not the browser’s', {}, async ({ page }) => {
    await page.emulateTimezone('America/Phoenix');
    await page.evaluate(() => renderWeeklyGrid([], new Date(2026, 10, 1), 'America/Los_Angeles', true));
    assert.deepEqual(await weekDayNums(page), [1, 2, 3, 4, 5, 6, 7]);
});

test('the week label ends on the spring-forward Sunday in a Monday-first week', {}, async ({ page }) => {
    await page.emulateTimezone('America/New_York');
    const label = await page.evaluate(async () => {
        settings.date_format = 'iso';
        const monday = new Date();
        monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
        monday.setHours(0, 0, 0, 0);
        weekOverviewOffset = Math.round((new Date(2026, 2, 2) - monday) / (7 * 86400000));
        await loadWeeklyOverview();
        return document.getElementById('week-overview-label').textContent;
    });
    assert.equal(label, 'Mar 2 - Mar 8');
});

const NY = 'America/New_York';
// Wall clock in a timezone, to compare against what the app computed.
const wallClock = (iso, tz) => new Date(iso).toLocaleString('sv-SE', { timeZone: tz });

for (const browser of ['Asia/Tokyo', 'America/Phoenix', 'UTC', 'Europe/London', NY]) {
    test(`a typed time means the Settings timezone, browser in ${browser}`, {}, async ({ page }) => {
        await page.emulateTimezone(browser);
        const cases = [
            ['2026-11-03', '00:00', NY], ['2026-11-03', '09:00', NY],
            ['2026-11-01', '00:00', NY], ['2026-11-01', '09:00', NY], ['2026-11-01', '23:59', NY],
            ['2026-03-08', '01:30', NY], ['2026-03-08', '09:00', NY],
            ['2026-10-25', '09:00', 'Europe/London'], ['2026-11-01', '09:00', 'Asia/Tokyo'], ['2026-11-01', '12:00', 'UTC'],
        ];
        for (const [day, time, tz] of cases) {
            const iso = await page.evaluate((d, t, z) => createDateInTimezone(d, t, z).toISOString(), day, time, tz);
            assert.equal(wallClock(iso, tz), `${day} ${time}:00`, `${day} ${time} in ${tz}`);
        }
        const typed = (d, t) => page.evaluate((a, b, z) => createDateInTimezone(a, b, z).toISOString(), d, t, NY);
        assert.equal(wallClock(await typed('2026-03-08', '02:30'), NY), '2026-03-08 03:30:00', 'a skipped time moves forward');
        assert.equal(await typed('2026-11-01', '01:30'), '2026-11-01T05:30:00.000Z', 'a repeated time means the first one');
    });
}

test('report ranges fall on Settings-timezone midnights across both clock changes', {}, async ({ page }) => {
    await page.emulateTimezone('Asia/Tokyo');
    const range = (period, day) => page.evaluate((p, d, z) => AcquacottaUtils.getDateRange(p, d, z), period, day, NY);
    const fall = await range('week', '2026-11-03');
    assert.equal(wallClock(fall.start, NY), '2026-11-01 00:00:00');
    assert.equal(wallClock(fall.end, NY), '2026-11-08 00:00:00');
    assert.deepEqual(fall.dates, ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07']);
    const longDay = await range('day', '2026-11-01');
    assert.equal(new Date(longDay.end) - new Date(longDay.start), 25 * 3600000, 'the fall-back day is 25 hours');
    const shortDay = await range('day', '2026-03-08');
    assert.equal(new Date(shortDay.end) - new Date(shortDay.start), 23 * 3600000, 'the spring-forward day is 23 hours');
    const month = await range('month', '2026-12-15');
    assert.equal(wallClock(month.end, NY), '2027-01-01 00:00:00');
    assert.equal(month.dates.length, 31);
});

test('midnight is hour 0', {}, async ({ page }) => {
    assert.equal(await page.evaluate(z => AcquacottaUtils.hourInTz(new Date('2026-11-03T05:00:00Z'), z), NY), 0);
});

test('Reports count a late pomodoro on its Settings-timezone day and label it so', {}, async ({ page }) => {
    await page.emulateTimezone('Asia/Tokyo');
    const chart = await page.evaluate(async z => {
        const charts = [];
        const RealChart = window.Chart;
        window.Chart = class extends RealChart { constructor(el, cfg) { super(el, cfg); charts.push(cfg); } };
        // 11pm on the 3rd in New York is already 1pm on the 4th in Tokyo.
        Storage.getPomodoros = async () => [{ type: 'Content', duration_minutes: 25, start_time: '2026-11-04T04:00:00Z' }];
        Storage.getReport = async () => ({ total_minutes: 25, total_pomodoros: 1, by_type: { Content: 25 },
            daily_totals: [{ date: '2026-11-03', minutes: 25, count: 1 }] });
        settings.date_format = 'iso';
        appTimezone = z;
        currentPeriod = 'day';
        currentDate = '2026-11-03';
        await loadReport();
        const daily = charts.find(c => c.type === 'bar');
        return { label: daily.data.labels[0], minutes: daily.data.datasets[0].data };
    }, NY);
    assert.equal(chart.label[0], new Date(2026, 10, 3).toLocaleDateString(undefined, { weekday: 'short' }));
    assert.match(chart.label[1], /11.*3|3.*11/, 'labelled the 3rd');
    assert.deepEqual(chart.minutes, [25]);
});

test('the Timer week follows the Settings timezone, not the browser', {}, async ({ page }) => {
    await page.emulateTimezone('Asia/Tokyo');
    const start = await page.evaluate(async z => {
        let from;
        Storage.getPomodoros = async s => { from = s; return []; };
        settings.date_format = 'us';
        appTimezone = z;
        weekOverviewOffset = 0;
        await loadWeeklyOverview();
        return from;
    }, NY);
    assert.match(wallClock(start, NY), / 00:00:00$/);
    assert.equal(new Date(start).toLocaleDateString('en-US', { weekday: 'short', timeZone: NY }), 'Sun');
    const today = await page.evaluate(() => document.querySelector('#week-grid .week-day-header.today .week-day-num').textContent);
    assert.equal(today, String(Number(new Date().toLocaleString('en-US', { day: 'numeric', timeZone: NY }))));
});

test('the add preview shows the typed time in the Settings timezone', {}, async ({ page }) => {
    await page.emulateTimezone('America/New_York');
    const preview = await page.evaluate(() => {
        appTimezone = 'Asia/Tokyo';
        existingPomodoros = [];
        document.getElementById('add-date').value = '2026-11-03';
        document.getElementById('add-time').value = '08:00';
        document.getElementById('add-duration').value = '25';
        document.getElementById('add-count').value = '1';
        updateAddPreview();
        return document.getElementById('add-preview').textContent;
    });
    assert.match(preview, /08:00 AM - 08:25 AM/);
});

// flatpickr is stubbed, so stand-in pickers write to the inputs as the real ones do.
const editAndSave = (page, startTime) => page.evaluate(async (iso, z) => {
    let saved;
    Storage.getPomodoros = async () => [{ id: 'p1', name: 'x', type: 'Content', duration_minutes: 25, start_time: iso }];
    Storage.updatePomodoro = async (id, data) => { saved = data; };
    const picker = id => ({ setDate(v) { document.getElementById(id).value = v; } });
    editDatePicker = picker('edit-date');
    editTimePicker = picker('edit-time');
    settings.timezone = z;
    appTimezone = z;
    await showEditModal('p1');
    await saveEditedPomodoro();
    return saved.start_time;
}, startTime, NY);

test('opening and saving a pomodoro leaves it where it was', {}, async ({ page }) => {
    await page.emulateTimezone('Asia/Tokyo');
    assert.equal(await editAndSave(page, '2026-11-02T14:30:00.000Z'), '2026-11-02T14:30:00.000Z');
});

test('an edit rounding up to midnight carries the date with it', {}, async ({ page }) => {
    await page.emulateTimezone(NY);
    assert.equal(wallClock(await editAndSave(page, '2026-11-03T04:50:00.000Z'), NY), '2026-11-03 00:00:00');
});

test('saving an unchanged pomodoro from the repeated fall-back hour keeps it', {}, async ({ page }) => {
    await page.emulateTimezone(NY);
    assert.equal(await editAndSave(page, '2026-11-01T06:30:00.000Z'), '2026-11-01T06:30:00.000Z', 'the second 1:30');
    assert.equal(await editAndSave(page, '2026-11-01T05:30:00.000Z'), '2026-11-01T05:30:00.000Z', 'the first 1:30');
});

test('Add saves the typed time in the Settings timezone', {}, async ({ page }) => {
    await page.emulateTimezone('Asia/Tokyo');
    const start = await page.evaluate(async z => {
        let saved;
        Storage.createManualPomodoro = async data => { saved = data; return data; };
        appTimezone = z;
        settings.timezone = z;
        existingPomodoros = [];
        const set = (id, v) => { document.getElementById(id).value = v; };
        set('add-date', '2026-11-01');
        set('add-time', '09:00');
        set('add-duration', '25');
        set('add-count', '1');
        document.getElementById('add-type').add(new Option('Content', 'Content', true, true));
        await addManualPomodoro();
        return saved.start_time;
    }, NY);
    assert.equal(wallClock(start, NY), '2026-11-01 09:00:00');
});

test('half-hour alignment rounds in the Settings timezone', {}, async ({ page }) => {
    await page.emulateTimezone('Asia/Kolkata');  // half an hour off New York's minutes
    const aligned = iso => page.evaluate((i, z) => { appTimezone = z; return alignToHalfHour(new Date(i)).toISOString(); }, iso, NY);
    assert.equal(wallClock(await aligned('2026-11-03T14:14:00Z'), NY), '2026-11-03 09:00:00');
    assert.equal(wallClock(await aligned('2026-11-03T14:15:00Z'), NY), '2026-11-03 09:30:00');
    assert.equal(wallClock(await aligned('2026-11-03T14:44:00Z'), NY), '2026-11-03 09:30:00');
    assert.equal(wallClock(await aligned('2026-11-03T14:45:00Z'), NY), '2026-11-03 10:00:00');
    assert.equal(wallClock(await aligned('2026-11-04T04:50:00Z'), NY), '2026-11-04 00:00:00', 'across midnight');
});

test('half-hour alignment stays right across both clock changes', {}, async ({ page }) => {
    await page.emulateTimezone('Asia/Kolkata');
    const aligned = iso => page.evaluate((i, z) => { appTimezone = z; return alignToHalfHour(new Date(i)).toISOString(); }, iso, NY);
    assert.equal(await aligned('2026-11-01T05:50:00Z'), '2026-11-01T06:00:00.000Z', 'ten minutes on, the clock reads 1:00 again');
    assert.equal(wallClock(await aligned('2026-03-08T06:50:00Z'), NY), '2026-03-08 03:00:00', 'ten minutes on, the clock skips to 3:00');
});

test('changing timezone moves a report on today to the new today, and leaves a past one', {}, async ({ page }) => {
    const change = (day, z) => page.evaluate((d, zone) => {
        appTimezone = 'UTC';
        currentDate = d === 'today' ? AcquacottaUtils.getTodayString('UTC') : d;
        settings.timezone = zone;
        updateAppTimezone();
        return { currentDate, today: AcquacottaUtils.getTodayString(zone) };
    }, day, z);
    const onToday = await change('today', 'Pacific/Kiritimati');
    assert.equal(onToday.currentDate, onToday.today);
    assert.equal((await change('2020-01-15', 'Pacific/Kiritimati')).currentDate, '2020-01-15');
});

// RT leaves Due unset as the epoch or "Not set"; priority 0 is a real value, null is unset.
const TICKETS = [
    { id: '1', subject: 'old', status: 'open', queue: 'Ops', priority: 10, created: '2026-01-01T00:00:00Z', last_updated: '2026-11-01T00:00:00Z', due: '1970-01-01T00:00:00Z' },
    { id: '2', subject: 'urgent', status: 'open', queue: 'Ops', priority: 90, created: '2026-03-01T00:00:00Z', last_updated: '2026-10-01T00:00:00Z', due: '2026-12-01T00:00:00Z' },
    { id: '3', subject: 'new', status: 'new', queue: 'Web', priority: null, created: '2026-11-05T00:00:00Z', last_updated: '2026-09-01T00:00:00Z', due: '2026-11-20T00:00:00Z' },
    { id: '4', subject: 'zero', status: 'open', queue: 'Web', priority: 0, created: '2026-02-01T00:00:00Z', last_updated: '2026-08-01T00:00:00Z', due: 'Not set' },
];
const RT_VIEW = { path: '/#rt', tickets: TICKETS };
const ticketIds = page => page.$$eval('#rt-list-container .discussion-person', els => els.map(e => e.textContent));
const showTickets = page => page.evaluate(() => loadTickets());

test('tickets default to last updated, newest first', RT_VIEW, async ({ page }) => {
    await showTickets(page);
    assert.equal(await page.$eval('#rt-sort', s => s.value), 'updated');
    assert.deepEqual(await ticketIds(page), ['#1', '#2', '#3', '#4']);
});

test('each ticket sort orders the list; unset priority and due go last', RT_VIEW, async ({ page }) => {
    await showTickets(page);
    const sorted = async mode => { await page.select('#rt-sort', mode); return ticketIds(page); };
    assert.deepEqual(await sorted('priority'), ['#2', '#1', '#4', '#3']);
    assert.deepEqual(await sorted('due_date'), ['#3', '#2', '#1', '#4']);
    assert.deepEqual(await sorted('created'), ['#3', '#2', '#4', '#1']);
});

test('the ticket sort is saved per queue, as list sorts are', RT_VIEW, async ({ page }) => {
    await showTickets(page);
    await page.evaluate(() => selectTicketQueue('Web'));
    await page.select('#rt-sort', 'created');
    const saved = await page.evaluate(() => window.__storageCalls.filter(c => c[1] === 'rt_sort_orders').pop());
    assert.deepEqual(saved, ['saveSetting', 'rt_sort_orders', { Web: 'created' }]);
    await page.evaluate(() => selectTicketQueue('all'));
    assert.equal(await page.$eval('#rt-sort', s => s.value), 'updated', 'another queue keeps its own sort');
    await page.evaluate(() => selectTicketQueue('Web'));
    assert.equal(await page.$eval('#rt-sort', s => s.value), 'created');
});

test('a saved ticket sort is restored on load', { ...RT_VIEW, settings: { rt_sort_orders: { all: 'priority' } } }, async ({ page }) => {
    await page.waitForFunction(() => rtSortOrder === 'priority');
    await showTickets(page);
    assert.deepEqual(await ticketIds(page), ['#2', '#1', '#4', '#3']);
});

const THREADS = {
    ...RT_VIEW,
    ticketHistory: {
        1: { cached: [{ content: 'cached post' }], fresh: [{ content: 'cached post' }, { content: 'new reply' }] },
        2: { cached: [{ content: 'other ticket' }], fresh: [{ content: 'other ticket' }] },
    },
};
const thread = page => page.$eval('#rt-detail-history', el => el.textContent);

test("a ticket's cached thread shows at once, then RT's newer copy replaces it", THREADS, async ({ page }) => {
    await showTickets(page);
    await page.evaluate(() => openTicketDetail('1'));
    assert.equal(await thread(page), 'cached post');
    await page.evaluate(() => window.__releaseFresh('1'));
    assert.equal(await thread(page), 'cached postnew reply');
});

test("a late refresh never paints over another ticket's thread", THREADS, async ({ page }) => {
    await showTickets(page);
    await page.evaluate(() => openTicketDetail('1'));
    await page.evaluate(() => openTicketDetail('2'));
    await page.evaluate(() => window.__releaseFresh('1'));
    assert.equal(await thread(page), 'other ticket');
});

test('a reload on #rt/queue/<queue> keeps that queue, before and after the cache loads', {
    ...RT_VIEW, path: '/#rt/queue/Web', rtSync: { ok: true, configured: true },
}, async ({ page }) => {
    await page.waitForFunction(() => document.querySelectorAll('#rt-queue-bar button').length > 1);
    assert.equal(await page.$eval('#rt-queue-bar button.active', b => b.textContent), 'Web');
    assert.equal(await page.evaluate(() => location.hash), '#rt/queue/Web');
    assert.deepEqual(await ticketIds(page), ['#3', '#4']);
});

test('a queue that is gone once tickets load falls back to All', {
    ...RT_VIEW, path: '/#rt/queue/Gone', rtSync: { ok: true, configured: true },
}, async ({ page }) => {
    await page.waitForFunction(() => document.querySelectorAll('#rt-queue-bar button').length > 1);
    assert.equal(await page.$eval('#rt-queue-bar button.active', b => b.textContent), 'All');
});

// The status filter lists RT's own statuses, and is kept per device.
const STATUS_TICKETS = [
    { id: '1', subject: 'a', status: 'open', queue: 'Deploy', last_updated: '2026-11-08T03:00:00Z' },
    { id: '2', subject: 'b', status: 'stalled', queue: 'Deploy', last_updated: '2026-11-08T02:00:00Z' },
    { id: '3', subject: 'c', status: 'resolved', queue: 'Deploy', last_updated: '2026-11-08T01:00:00Z' },
    { id: '4', subject: 'd', status: 'resolved', queue: 'Ops', last_updated: '2026-11-07T00:00:00Z' },
    { id: '5', subject: 'e', status: 'triage', queue: 'Ops', last_updated: '2026-11-06T00:00:00Z' },
];
const STATUS_VIEW = { path: '/#rt', tickets: STATUS_TICKETS, rtSync: { ok: true, configured: true } };
const ticketsShown = page => page.waitForFunction(() => document.querySelectorAll('#rt-list-container .todo-item').length > 0);
const statusOptions = page => page.$$eval('#rt-status-filter option', os => os.map(o => o.value));
const queueBar = page => page.$$eval('#rt-queue-bar button', bs => bs.map(b => b.textContent));

test('the status filter lists RT statuses, custom ones too, and defaults to Active', STATUS_VIEW, async ({ page }) => {
    await ticketsShown(page);
    assert.deepEqual(await statusOptions(page), ['active', 'new', 'open', 'stalled', 'resolved', 'rejected', 'triage', 'all']);
    assert.equal(await page.$eval('#rt-status-filter', s => s.value), 'active');
    assert.deepEqual(await ticketIds(page), ['#1', '#2', '#5']);
});

test('Resolved shows resolved tickets, and the queues that have them', STATUS_VIEW, async ({ page }) => {
    await ticketsShown(page);
    await page.select('#rt-status-filter', 'resolved');
    assert.deepEqual(await ticketIds(page), ['#3', '#4']);
    assert.deepEqual(await queueBar(page), ['All', 'Deploy', 'Ops']);
    await page.select('#rt-status-filter', 'stalled');
    assert.deepEqual(await ticketIds(page), ['#2']);
    assert.deepEqual(await page.evaluate(() => window.__cache.ui_state['rt:status']), 'stalled');
});

test('switching status keeps the chosen queue, even with nothing in it', STATUS_VIEW, async ({ page }) => {
    await ticketsShown(page);
    await page.evaluate(() => selectTicketQueue('Deploy'));
    await page.select('#rt-status-filter', 'rejected');
    assert.equal(await page.$eval('#rt-queue-bar button.active', b => b.textContent), 'Deploy');
    assert.deepEqual(await ticketIds(page), []);
});

test('a reload keeps the chosen status', {
    ...STATUS_VIEW, cache: { ui_state: { 'rt:status': 'resolved' } },
}, async ({ page }) => {
    await ticketsShown(page);
    assert.equal(await page.$eval('#rt-status-filter', s => s.value), 'resolved');
    assert.deepEqual(await ticketIds(page), ['#3', '#4']);
});

test('a ticket shows its due date only when RT has one', RT_VIEW, async ({ page }) => {
    await showTickets(page);
    const dues = await page.$$eval('#rt-list-container > div', items => items.map(i => i.querySelector('[class$="-due"]')?.textContent || ''));
    assert.deepEqual(dues, ['', 'Due: 2026-12-01', 'Due: 2026-11-20', '']);
});

// Sub-tab memory (#237): every tab reopens on the sub-tab it was left on.
const TWO_LISTS = {
    todoLists: [{ id: 'general', name: 'General', sort_order: 0 }, { id: 'pro', name: 'Professional', sort_order: 1 }],
};
const subTabsRestored = page => page.waitForFunction(() => subTabsRestored);
const activeListName = page => page.$eval('#todo-lists-bar button.active', b => b.textContent);
const showTodos = async page => {
    await page.click('#tab-todos');
    await page.waitForFunction(() => document.querySelectorAll('#todo-lists-bar button').length > 1);
};
const rememberedSubTab = (page, view) => page.evaluate(v => (window.__cache.ui_state || {})[`subtab:${v}`], view);

test('a to-do list stays selected across tab switches and is saved for the next load', TWO_LISTS, async ({ page }) => {
    await subTabsRestored(page);
    await showTodos(page);
    await page.click('#todo-lists-bar button:nth-child(3)');
    await page.click('#tab-rt');
    await showTodos(page);
    assert.equal(await activeListName(page), 'Professional');
    assert.deepEqual(await rememberedSubTab(page, 'todos'), ['list', 'pro']);
    // Back to All is remembered too, not left on the last named list.
    await page.click('#todo-lists-bar button:nth-child(1)');
    assert.deepEqual(await rememberedSubTab(page, 'todos'), ['', '']);
});

test('a reload reopens each tab on its remembered sub-tab', {
    ...TWO_LISTS,
    cache: { ui_state: { 'subtab:todos': ['list', 'pro'], 'subtab:reports': ['month'] } },
}, async ({ page }) => {
    await subTabsRestored(page);
    await showTodos(page);
    assert.equal(await activeListName(page), 'Professional');
    assert.equal(await page.evaluate(() => location.hash), '#todos/list/pro');
    await page.click('#tab-reports');
    assert.equal(await page.$eval('.period-selector button.active', b => b.dataset.period), 'month');
    assert.equal(await page.evaluate(() => location.hash), '#reports/month');
});

test('a remembered list that was deleted falls back to All', {
    cache: { ui_state: { 'subtab:todos': ['list', 'gone'] } },
}, async ({ page }) => {
    await subTabsRestored(page);
    await page.click('#tab-todos');
    await page.waitForFunction(() => document.querySelector('#todo-lists-bar button.active'));
    assert.equal(await activeListName(page), 'All');
    assert.equal(await page.evaluate(() => location.hash), '#todos');
});

test('Social reopens on Past posts without fetching before the tab is shown', {
    cache: { ui_state: { 'subtab:social': ['posts', 'past'] } },
}, async ({ page }) => {
    await subTabsRestored(page);
    assert.equal(await page.$eval('#social-pane-posts', el => el.hidden), false);
    assert.equal(await page.$eval('#social-list-past', el => el.getAttribute('aria-checked')), 'true');
    assert.equal(await page.evaluate(() => window.__storageCalls.some(c => c[0] === 'socialPosts')), false);
});

test('opening an item does not replace the remembered sub-tab', {
    ...TWO_LISTS,
    cache: { ui_state: { 'subtab:todos': ['list', 'pro'] } },
}, async ({ page }) => {
    await subTabsRestored(page);
    await showTodos(page);
    await page.evaluate(() => setRoute('todos', 'item', 'abc'));
    assert.deepEqual(await rememberedSubTab(page, 'todos'), ['list', 'pro']);
});

// #300: a reload paints every plugin tab from the on-device cache before any
// network call answers. Here /api/* never answers and /api/plugins is held.
const CACHED = {
    holdPlugins: true,
    stallApi: true,
    todos: [{ id: 't1', title: 'Cached to-do', status: 'pending', list_id: 'general' }],
    discussions: [{ id: 'd1', topic: 'Cached discussion', person: 'Ana', status: 'open' }],
    trips: [{ id: 'trip1', name: 'Cached trip', start_date: '2099-01-10', end_date: '2099-01-12' }],
    tickets: [{ id: '7', subject: 'Cached ticket', queue: 'General', status: 'open' }],
};
const waitFor = async (cond, message) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(cond(), message);
};
const viewShows = (page, view, text) => page.waitForFunction((v, t) =>
    document.getElementById(`${v}-view`).textContent.includes(t), {}, view, text);

test('with the network stalled, a reload paints every plugin tab from the cache', {
    ...CACHED, path: '/#travel',
}, async ({ page, stalled }) => {
    assert.equal(await activeView(page), 'travel-view');
    await viewShows(page, 'travel', 'Cached trip');
    await viewShows(page, 'todos', 'Cached to-do');
    await viewShows(page, 'discussions', 'Cached discussion');
    await viewShows(page, 'rt', 'Cached ticket');
    await waitFor(() => stalled.includes('/api/auth/status'), 'auth was asked and has not answered');
    assert.equal(await page.evaluate(() => authStatus.logged_in), false, 'still waiting on auth');
});

test("last session's plugin list sets the tabs at once; a plugin turned off server-side goes when /api/plugins answers", {
    ...CACHED,
    stallApi: false,
    path: '/#rt',
    // Last session: Discussions off. Now the server has turned RT off too.
    cache: { ui_state: { plugin_list: PLUGINS_WITH('discussions') } },
    plugins: { plugins: PLUGINS_WITH('rt') },
}, async ({ page }) => {
    await viewShows(page, 'rt', 'Cached ticket');
    assert.equal(await page.$eval('#tab-discussions', t => t.style.display), 'none', 'hidden before the network');
    assert.equal(await page.$eval('#tab-rt', t => t.style.display), '');
    assert.equal(await activeView(page), 'rt-view');

    await page.evaluate(() => window.__releasePlugins());
    await page.waitForFunction(() => document.getElementById('tab-rt').style.display === 'none');
    assert.equal(await activeView(page), 'timer-view', 'the cached tab gave way');
    assert.equal(await page.$eval('#tab-discussions', t => t.style.display), '');
    assert.deepEqual(await page.evaluate(() => window.__cache.ui_state.plugin_list), PLUGINS_WITH('rt'),
        'the answer is kept for the next reload');
});

test('loadTodos refreshes the type dropdowns; the cache paint leaves that to the sync', {}, async ({ page }) => {
    // The refresh asks /api/plugins, so the paint must not wait on it.
    const refreshes = await page.evaluate(async () => {
        const real = populateTypeDropdowns;
        let n = 0;
        populateTypeDropdowns = async () => { n++; };
        try {
            await loadTodos();
            const afterLoad = n;
            await PLUGIN_TABS.todos.paint();
            return [afterLoad, n];
        } finally {
            populateTypeDropdowns = real;
        }
    });
    assert.deepEqual(refreshes, [1, 1]);
});

test('a sync landing under an open add dialog keeps the list it chose', TWO_LISTS, async ({ page }) => {
    const chosen = await page.evaluate(async () => {
        await openTodoForCreate();
        document.getElementById('todo-edit-list').value = 'pro';
        await loadTodos();
        return document.getElementById('todo-edit-list').value;
    });
    assert.equal(chosen, 'pro');
});

test('a phone card colours its step chip by start and end, like the table', {}, async ({ page }) => {
    const steps = await page.evaluate(() => {
        const item = (step, type) => ({ id: step, date: '2099-12-06', type, step, status: 'Paid' });
        const html = renderItinerary({ items: [item('Depart', 'Flight'), item('Check Out', 'Lodging')] });
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return [...doc.querySelectorAll('.travel-item-card .ev-step')].map(el => el.className);
    });
    assert.deepEqual(steps, ['ev ev-step st sp-start', 'ev ev-step st sp-end']);
});

test('done rows drop out behind a Show line, and a tick saves the least that says it', {}, async ({ page }) => {
    const seen = await page.evaluate(async () => {
        const row = (id, date, done = null) => ({ id, date, time: '', type: 'Activity', step: '', status: 'Booked', done });
        const trip = { id: 't1', name: 'London', items: [row('past', '2020-01-01'), row('ticked', '2099-01-01', true),
            row('kept', '2020-01-02', false), row('ahead', '2099-01-02')] };
        const ids = html => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('.travel-item-card')].map(el => el.dataset.row);
        travelShowDone = false;
        const hidden = renderItinerary(trip);
        travelShowDone = true;
        const shown = renderItinerary(trip);
        travelShowDone = false;
        const saved = [];
        travelCurrentTripId = 't1';
        Storage.getTrip = async () => trip;
        Storage.saveTrip = async t => { saved.push(t.items.map(i => [i.id, i.done])); };
        window.renderTripDetail = async () => {};
        await toggleTravelDone('ahead', true);
        await toggleTravelDone('past', false);
        return { hidden: ids(hidden), shown: ids(shown), line: hidden.includes('2 done'), saved };
    });
    assert.deepEqual(seen.hidden, ['kept', 'ahead']);
    assert.deepEqual(seen.shown, ['past', 'ticked', 'kept', 'ahead']);
    assert.ok(seen.line);
    assert.deepEqual(seen.saved[0].find(r => r[0] === 'ahead'), ['ahead', true]);
    assert.deepEqual(seen.saved[1].find(r => r[0] === 'past'), ['past', false]);
});

test('a trip history loads older pages on demand, and Undo works on a loaded entry', {
    auth: { logged_in: true },
}, async ({ page }) => {
    const shown = await page.evaluate(async () => {
        const entry = (n, prev) => ({ id: `h${n}`, hash: `x${n}`, prev, trip_id: 't1', trip_name: 'London',
            action: 'update', source: 'web', at: `2026-12-0${n}T10:00:00Z`, changes: [] });
        const held = [entry(3, 'x2')];  // the store's tail; h2 and h1 are only on the server
        const older = { h3: { entries: [entry(2, 'x1')], more: true }, h2: { entries: [entry(1, '')], more: false } };
        const asked = [];
        Storage.getTravelHistory = async () => held;
        Storage.getTrip = async () => ({ id: 't1', name: 'London', items: [] });
        Storage.getOlderTravelHistory = async (tripId, before, q) => { asked.push([tripId, before, q]); return older[before]; };
        Storage.undoTravelEntry = async (id, fallback) => { window.__undone = [id, fallback && fallback.id]; return { error: 'stop here' }; };
        window.alert = () => {};
        authStatus = { logged_in: true };
        travelCurrentTripId = 't1';
        const button = document.getElementById('travel-history-older');
        const state = () => ({ count: document.querySelectorAll('#travel-history-list .travel-history-entry').length, hidden: button.hidden });
        const steps = [];
        await renderTripHistory('t1');
        steps.push(state());
        await loadOlderTripHistory();
        steps.push(state());
        await loadOlderTripHistory();
        steps.push(state());
        await undoTravelChange('h1');
        return { steps, asked, undone: window.__undone };
    });
    assert.deepEqual(shown.steps, [
        { count: 1, hidden: false },
        { count: 2, hidden: false },
        { count: 3, hidden: true },
    ]);
    assert.deepEqual(shown.asked, [['t1', 'h3', ''], ['t1', 'h2', '']], 'each page starts before the oldest one held');
    assert.deepEqual(shown.undone, ['h1', 'h1'], 'an entry only loaded on demand is handed to Undo');
});

test('every tab opens, and every handler named in the markup exists', {}, async ({ page }) => {
    for (const view of DEFAULT_ORDER) {
        await page.evaluate(v => document.getElementById(`tab-${v}`).click(), view);
        assert.equal(await activeView(page), `${view}-view`);
    }
    const missing = await page.evaluate(() => {
        const calls = [...document.querySelectorAll('*')].flatMap(el => [...el.attributes])
            .filter(a => a.name.startsWith('on')).flatMap(a => a.value.match(/(?<![\w.])\w+(?=\()/g) || []);
        return [...new Set(calls)].filter(name => name !== 'if' && typeof window[name] !== 'function');
    });
    assert.deepEqual(missing, []);
});

test('the timer starts, pauses, resumes and is discarded from its buttons', {}, async ({ page }) => {
    const state = () => page.evaluate(() => timerState);
    for (const [button, expected] of [['start', 'running'], ['pause', 'paused'], ['resume', 'running'], ['discard', 'idle']]) {
        await page.evaluate(b => document.getElementById(`btn-${b}`).click(), button);
        assert.equal(await state(), expected, button);
    }
});

test('Escape cancels the add dialog', {}, async ({ page }) => {
    const open = () => page.$eval('#add-modal', m => m.classList.contains('active'));
    await page.evaluate(() => showAddModal());
    assert.equal(await open(), true);
    await page.keyboard.press('Escape');
    assert.equal(await open(), false);
});

// Text that runs if it reaches the page as HTML, or as code in an inline handler.
const HOSTILE = `"'><img src=x onerror="window.__ran=1">&#39;);window.__ran=1;//\\`;

test('a to-do and its list render hostile text as text, and their buttons pass it whole', {
    todos: [{ id: `t${HOSTILE}`, title: HOSTILE, notes: HOSTILE, list_id: `l${HOSTILE}`, status: 'pending', priority: HOSTILE, due_date: `2999${HOSTILE}`, sort_order: 0 }],
    todoLists: [{ id: `l${HOSTILE}`, name: HOSTILE, sort_order: 0 }],
}, async ({ page }) => {
    const seen = await page.evaluate(async () => {
        const calls = {};
        for (const name of ['editTodo', 'toggleTodo', 'deleteTodoConfirm', 'selectTodoList', 'renameList', 'deleteList']) {
            window[name] = (...args) => { calls[name] = args; };
        }
        await loadTodos();
        const item = document.querySelector('#todo-list-container .todo-item');
        item.click();
        item.querySelector('.todo-checkbox').click();
        item.querySelector('.todo-actions button').click();
        document.querySelectorAll('#todo-lists-bar button')[1].click();
        await showListManager();
        document.querySelectorAll('#list-manager-items button').forEach(b => b.click());
        await new Promise(r => setTimeout(r, 50));
        return {
            calls, id: item.dataset.todoId, ran: window.__ran, images: document.querySelectorAll('img[src="x"]').length,
            priority: item.querySelector('.todo-priority').textContent, due: item.querySelector('.todo-due').textContent,
        };
    });
    const [id, list] = [`t${HOSTILE}`, `l${HOSTILE}`];
    assert.deepEqual(seen, {
        calls: { editTodo: [id], toggleTodo: [id], deleteTodoConfirm: [id], selectTodoList: [list], renameList: [list, HOSTILE], deleteList: [list] },
        id, images: 0, priority: HOSTILE, due: `Due: 2999${HOSTILE}`,
    });
});

test('the weekly grid renders hostile pomodoro text as text, and its buttons pass it whole', {}, async ({ page }) => {
    const seen = await page.evaluate(async hostile => {
        const calls = {};
        for (const name of ['navigateToPomodoro', 'incrementPomoBlock', 'decrementPomoBlock']) {
            window[name] = (...args) => { calls[name] = args; };
        }
        renderWeeklyGrid([
            { id: `p${hostile}`, type: `T${hostile}`, name: hostile, start_time: '2026-10-20T08:00:00Z' },
            { id: 'p2', type: `T${hostile}`, name: '', start_time: '2026-10-20T09:00:00Z' },
        ], new Date('2026-10-19T00:00:00Z'), 'UTC', false);
        const [named, unnamed] = document.querySelectorAll('.week-pomo');
        named.click();
        named.querySelector('.remove').click();
        named.querySelector('.add').click();
        await new Promise(r => setTimeout(r, 50));
        return {
            calls, ran: window.__ran, images: document.querySelectorAll('img[src="x"]').length,
            title: named.title, name: named.querySelector('.week-pomo-name').textContent,
            fallback: unnamed.querySelector('.week-pomo-name').textContent,
        };
    }, HOSTILE);
    assert.deepEqual(seen, {
        calls: {
            navigateToPomodoro: [`p${HOSTILE}`], decrementPomoBlock: [[`p${HOSTILE}`]],
            incrementPomoBlock: [`T${HOSTILE}`, HOSTILE, '2026-10-20', true],
        },
        images: 0, title: `T${HOSTILE}: ${HOSTILE}`, name: HOSTILE, fallback: `T${HOSTILE}`,
    });
});

run(tests);
