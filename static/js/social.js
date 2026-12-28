// ===== Social Share =====
// One composer for quick posts: text, an optional link card, channel
// chips, Post now | Schedule, one primary button that sends on one tap.
// A link shared from Android (manifest share_target -> /share ->
// /?view=social&share=...) becomes the card; its URL stays out of the
// text and is appended on send, and each platform builds its own card.
// Schedule offers Postiz's open slots: the next one by default, the rest
// in a bottom sheet grouped by day (a week at a time), plus an exact
// time as the rare escape hatch. Channels render from a per-device
// cache and refresh in the background.
// Names, page metadata and drafts are untrusted: escapeHtml or .textContent.

let socialPendingShare = '';
let socialOpenedFromURL = false;
const SOCIAL_SHARE_KEY = 'acquacotta_pending_share';

let socialChannels = [];      // active Postiz channels, with max_length
let socialIncluded = new Set();
let socialHasGemini = false;
let socialChannelsLoaded = false;
let socialSavedConfig = null;
let socialLink = null;        // { url, title, site, image } for the card, or null
let socialScheduling = false; // Schedule segment selected
let socialSending = false;
let socialSlots = [];         // open slots loaded so far (Dates, ascending)
let socialSlotsFrom = null;   // local midnight the sheet starts at
let socialSlotsUntil = null;  // end of the loaded range
let socialSlotsChannel = '';  // channel the slots were looked up for
let socialSlotsState = 'idle'; // idle | loading | ready | error
let socialSlotsError = '';    // why the last lookup failed, shown in the sheet
let socialSlotsToken = 0;     // bumps to drop answers from a stale request
let socialChosen = null;      // the time the button will schedule at (Date)
let socialChosenExact = false; // chosen from the exact-time input, not a slot
const SOCIAL_SECRET_SAVED = '••••••••';
const SOCIAL_URL_RE = /https?:\/\/\S+/i;
// Records in the social_cache IndexedDB store
const SOCIAL_CACHE_KEY = 'channels';
const SOCIAL_PICK_KEY = 'selection';
const SOCIAL_URL_WEIGHT = { x: 23, mastodon: 23 };  // these count any link as 23 chars
const SOCIAL_SLOT_DAYS = 7;
const SOCIAL_PLATFORMS = {
    x: ['X', 'X'], linkedin: ['in', 'LinkedIn'], 'linkedin-page': ['in', 'LinkedIn Page'],
    mastodon: ['M', 'Mastodon'], threads: ['@', 'Threads'], bluesky: ['B', 'Bluesky'],
    facebook: ['f', 'Facebook'], instagram: ['IG', 'Instagram'],
};

// The one status line under the composer (or, with `target`, the one
// over Posts): text, optional nodes (a button or link), and an error tint.
function socialStatus(text, { error = false, nodes = [], target = 'social-status' } = {}) {
    const el = document.getElementById(target);
    el.textContent = text;
    el.classList.toggle('error', error);
    for (const n of nodes) el.appendChild(n);
}

function socialStatusButton(label, onClick, className = 'primary') {
    return Object.assign(document.createElement('button'), { type: 'button', className, textContent: label, onclick: onClick });
}

function socialRememberShare(url) {
    socialPendingShare = url || '';
    try {
        if (url) sessionStorage.setItem(SOCIAL_SHARE_KEY, url);
        else sessionStorage.removeItem(SOCIAL_SHARE_KEY);
    } catch (e) { /* storage blocked: the OAuth state still carries it */ }
}

function socialStoredShare() {
    if (socialPendingShare) return socialPendingShare;
    try { return sessionStorage.getItem(SOCIAL_SHARE_KEY) || ''; } catch (e) { return ''; }
}

// Social's device copy of Postiz data, in IndexedDB. A read or write that
// fails only costs the cached paint, so it never throws.
async function socialLocal(key, value) {
    try {
        if (value === undefined) return await Storage.getCached('social_cache', key);
        await Storage.putCached('social_cache', key, value);
    } catch (e) {
        console.warn(`Social cache ${key}:`, e);
        return null;
    }
}

function socialPlatform(c) {
    return SOCIAL_PLATFORMS[c.identifier] || [(c.identifier || '?').slice(0, 2), c.identifier || c.name || 'Channel'];
}

async function socialOnShow() {
    const pending = socialStoredShare();
    if (pending && (!socialLink || socialLink.url !== pending)) socialSetLink(pending);
    if (!authStatus || !authStatus.logged_in) {
        socialStatus('Sign in with Google to post. The link is kept through sign-in.',
            { nodes: [socialStatusButton('Sign in with Google', () => loginWithGoogle())] });
        return;
    }
    if (!socialChannelsLoaded) {
        const cached = await socialLocal(SOCIAL_CACHE_KEY);
        if (cached && !socialChannelsLoaded) await socialApplyChannels(cached);
        socialLoadChannels();  // refresh in the background; never block typing
    }
    if (socialLink && !socialLink.title && !socialLink.loading) socialFetchPreview();
    if (socialPane === 'posts') socialLoadPosts();
    else document.getElementById('social-text').focus();
}

async function socialApplyChannels(data) {
    socialChannels = (data.integrations || []).filter(c => !c.disabled);
    const ids = new Set(socialChannels.map(c => c.id));
    const picked = ((await socialLocal(SOCIAL_PICK_KEY)) || []).filter(id => ids.has(id));
    const defaults = (data.default_channels || []).filter(id => ids.has(id));
    socialIncluded = new Set(picked.length ? picked : defaults.length ? defaults : [...ids]);
    socialHasGemini = !!data.has_gemini_api_key;
    document.getElementById('social-compose').hidden = !socialChannels.length;
    socialStatus(socialChannels.length ? '' : 'No active channels in Postiz.');
    socialRenderChips();
    socialUpdate();
}

async function socialLoadChannels() {
    if (!socialChannels.length) socialStatus('Loading channels from Postiz…');
    try {
        const data = await Storage.getSocialIntegrations();
        if (!data.configured) {
            document.getElementById('social-compose').hidden = true;
            socialStatus('Postiz isn’t connected yet.', { nodes: [socialStatusButton('Connect Postiz', () => openPluginSettings('social'))] });
            return;
        }
        socialLocal(SOCIAL_CACHE_KEY, data);
        socialChannelsLoaded = true;
        await socialApplyChannels(data);
    } catch (e) {
        if (!socialChannels.length) socialStatus('Could not load channels: ' + (e.message || 'error'), { error: true });
    }
}

function socialRenderChips() {
    document.getElementById('social-chips').innerHTML = socialChannels.map((c, i) => {
        const [glyph, label] = socialPlatform(c);
        const title = c.name ? `${label} (${c.name})` : label;
        return `<button type="button" class="social-chip" id="social-chip-${i}" aria-pressed="${socialIncluded.has(c.id)}" aria-label="${escapeHtml(title)}" onclick="socialToggleChannel(${i})">${escapeHtml(glyph)}</button>`;
    }).join('');
}

function socialToggleChannel(i) {
    const c = socialChannels[i];
    if (!c) return;
    if (socialIncluded.has(c.id)) socialIncluded.delete(c.id); else socialIncluded.add(c.id);
    document.getElementById(`social-chip-${i}`).setAttribute('aria-pressed', String(socialIncluded.has(c.id)));
    socialLocal(SOCIAL_PICK_KEY, [...socialIncluded]);
    socialChanged();
}

function socialSelected() {
    return socialChannels.filter(c => socialIncluded.has(c.id));
}

// ---- link card ----
function socialSetLink(url) {
    socialLink = url ? { url, title: '', site: '', image: '', image_url: '' } : null;
    socialRenderCard();
    if (url && authStatus && authStatus.logged_in) socialFetchPreview();
    socialChanged();
}

async function socialFetchPreview() {
    const link = socialLink;
    if (!link) return;
    link.loading = true;
    socialRenderCard();
    try {
        Object.assign(link, await Storage.socialPreview(link.url));
    } catch (e) {
        try { link.site = new URL(link.url).hostname.replace(/^www\./, ''); } catch (_) { link.site = link.url; }
    }
    link.loading = false;
    if (socialLink === link) socialRenderCard();
}

function socialRenderCard() {
    const el = document.getElementById('social-card');
    const link = socialLink;
    document.getElementById('social-text').placeholder = link ? 'Say something about this link' : 'What do you want to post?';
    if (!link) { el.innerHTML = ''; return; }
    const img = /^data:image\/(png|jpeg|gif|webp);base64,/.test(link.image || '') ? link.image : '';
    el.innerHTML = `<div class="social-card${link.loading ? ' loading' : ''}">
        ${img || link.loading ? `<img class="social-card-thumb" alt="" ${img ? `src="${escapeHtml(img)}"` : ''}>` : ''}
        <div class="social-card-body">
            <div class="social-card-title">${escapeHtml(link.title || (link.loading ? '' : link.url))}</div>
            <div class="social-card-site">${escapeHtml(link.site || '')}</div>
        </div>
        <button type="button" class="social-card-remove" aria-label="Remove link" onclick="socialRememberShare(''); socialSetLink(null)">&times;</button>
    </div>`;
}

// ---- counting ----
// What one channel will receive, and its length as that platform counts it.
function socialBody() {
    const text = document.getElementById('social-text').value.trim();
    if (!socialLink) return text;
    return text ? `${text}\n\n${socialLink.url}` : socialLink.url;
}

// Bluesky shows a link as its host and the start of its path (bsky.app's
// toShortUrl, which our Postiz publishes) and counts the shown text.
function socialBlueskyShortUrl(url) {
    try {
        const u = new URL(url);
        const path = (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash;
        return u.host + (path.length > 15 ? path.slice(0, 13) + '...' : path);
    } catch (e) {
        return url;
    }
}

function socialLength(c, body) {
    if (c.identifier === 'bluesky') {
        const shown = body.replace(/(^|\s|\()(https?:\/\/\S+)/gi, (m, lead, link) => {
            let url = link.replace(/[.,;:!?]$/, '');
            if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1);
            return lead + socialBlueskyShortUrl(url) + link.slice(url.length);
        });
        return Intl.Segmenter ? [...new Intl.Segmenter().segment(shown)].length : [...shown].length;
    }
    const weight = SOCIAL_URL_WEIGHT[c.identifier];
    return weight ? body.replace(/https?:\/\/\S+/gi, 'x'.repeat(weight)).length : body.length;
}

function socialChanged() {
    // Slots are looked up for the first selected channel; follow it.
    const first = socialSelected()[0];
    if (socialScheduling && first && first.id !== socialSlotsChannel) socialLoadSlots(false);
    socialUpdate();
}

function socialUpdate() {
    const body = socialBody();
    const sel = socialSelected();
    const count = document.getElementById('social-count');
    const go = document.getElementById('social-go');
    const left = sel.map(c => ({ c, left: c.max_length - socialLength(c, body) }));
    const over = left.filter(x => x.left < 0);
    socialChannels.forEach((c, i) => {
        const chip = document.getElementById(`social-chip-${i}`);
        if (chip) chip.classList.toggle('flag', over.some(x => x.c === c));
    });
    if (!sel.length) {
        count.textContent = 'Pick a channel';
    } else if (over.length) {
        count.textContent = `−${-Math.min(...over.map(x => x.left))} · too long for ${over.map(x => socialPlatform(x.c)[1]).join(', ')}`;
    } else {
        const tight = left.reduce((a, b) => (b.left < a.left ? b : a));
        count.textContent = `${tight.left} left · ${socialPlatform(tight.c)[1]}`;
    }
    count.classList.toggle('over', over.length > 0);
    count.classList.toggle('warn', !over.length && sel.length > 0 && Math.min(...left.map(x => x.left)) <= 20);
    go.disabled = socialSending || !body || !sel.length || over.length > 0;
    if (!socialSending && !go.classList.contains('done')) go.textContent = socialGoLabel(sel.length);
    document.getElementById('social-draft-btn').hidden =
        !(socialHasGemini && sel.length && (socialLink || SOCIAL_URL_RE.test(body)));
    socialRenderWhen();
}

function socialGoLabel(n) {
    if (!socialScheduling) return n === 1 ? 'Post to 1 channel' : `Post to ${n} channels`;
    return socialChosen ? `Schedule · ${socialShortWhen(socialChosen)}` : 'Schedule · next open slot';
}

// "Sun 10:20 AM" within a week, "Nov 2, 10:20 AM" beyond it.
function socialShortWhen(d) {
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const soon = d.getTime() - Date.now() < 6.5 * 86400e3;
    return soon
        ? `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`
        : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

function socialLongWhen(d) {
    return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

function socialDayStart(d) {
    const day = new Date(d);
    day.setHours(0, 0, 0, 0);
    return day;
}

function socialAddDays(d, n) {
    const day = new Date(d);
    day.setDate(day.getDate() + n);
    return day;
}

// ---- Post now | Schedule ----
function socialSetMode(scheduling) {
    socialScheduling = scheduling;
    document.getElementById('social-mode-now').setAttribute('aria-checked', String(!scheduling));
    document.getElementById('social-mode-schedule').setAttribute('aria-checked', String(scheduling));
    document.getElementById('social-when').hidden = !scheduling;
    if (scheduling && (socialSlotsState === 'idle' || socialSlotsState === 'error')) socialLoadSlots(false);
    socialChanged();
}

// The row between the segment and the button: what Schedule will use.
function socialRenderWhen() {
    if (!socialScheduling) return;
    const caption = document.getElementById('social-when-caption');
    const label = document.getElementById('social-when-label');
    let cap = '', text;
    if (socialChosen) {
        cap = socialChosenExact ? 'Exact time' : (socialChosen.getTime() === (socialSlots[0] && socialSlots[0].getTime()) ? 'Next open slot' : 'Open slot');
        text = socialLongWhen(socialChosen);
    } else if (socialSlotsState === 'loading') {
        cap = 'Next open slot';
        text = 'Finding an open slot…';
    } else if (socialSlotsState === 'error') {
        cap = 'Couldn’t reach Postiz';
        text = 'Retry';
    } else {
        cap = 'Next open slot';
        text = 'None in the next week · pick a time';
    }
    caption.textContent = cap;
    caption.hidden = !cap;
    label.textContent = text;
}

function socialWhenTapped() {
    if (socialSlotsState === 'error' && !socialChosen) {
        socialStatus('Couldn’t reach Postiz: ' + socialSlotsError, { error: true });
        socialLoadSlots(false);
        return;
    }
    socialOpenSheet();
}

// ---- open slots ----
// One request returns every open slot for a week of local days; "Next
// week" appends the following week. The first slot is chosen by default.
async function socialLoadSlots(more) {
    const first = socialSelected()[0];
    if (!first) return;
    if (!more) {
        socialSlots = [];
        socialSlotsFrom = socialDayStart(new Date());
        socialSlotsUntil = socialSlotsFrom;
        if (!socialChosenExact) socialChosen = null;
    }
    const token = ++socialSlotsToken;
    const start = socialSlotsUntil;
    socialSlotsChannel = first.id;
    socialSlotsState = 'loading';
    socialRenderDays();
    socialUpdate();
    try {
        const end = socialAddDays(start, SOCIAL_SLOT_DAYS);
        const { slots } = await Storage.socialSlots(first.id, start.toISOString(), end.toISOString());
        if (token !== socialSlotsToken) return;
        const now = Date.now();
        const fresh = (slots || []).map(s => new Date(s)).filter(d => !isNaN(d) && d.getTime() > now);
        const seen = new Set(socialSlots.map(d => d.getTime()));
        socialSlots = socialSlots.concat(fresh.filter(d => !seen.has(d.getTime()))).sort((a, b) => a - b);
        socialSlotsUntil = end;
        socialSlotsState = 'ready';
        if (!socialChosen && socialSlots.length) socialChosen = socialSlots[0];
    } catch (e) {
        if (token !== socialSlotsToken) return;
        socialSlotsState = 'error';
        socialSlotsError = e.message || 'error';
    }
    socialRenderDays();
    socialUpdate();
}

function socialOpenSheet() {
    const sheet = document.getElementById('social-sheet');
    document.getElementById('social-exact').hidden = true;
    socialRenderDays();
    if (!sheet.open) sheet.showModal();
    const picked = sheet.querySelector('.social-slot[aria-pressed="true"]');
    if (picked) picked.scrollIntoView({ block: 'center' });
}

function socialDayLabel(day) {
    const today = socialDayStart(new Date());
    if (day.getTime() === today.getTime()) return 'Today';
    if (day.getTime() === socialAddDays(today, 1).getTime()) return 'Tomorrow';
    if (day.getTime() === socialAddDays(today, -1).getTime()) return 'Yesterday';
    return day.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function socialRenderDays() {
    const box = document.getElementById('social-days');
    const more = document.getElementById('social-more');
    more.disabled = socialSlotsState === 'loading';
    if (!socialSlotsFrom) { box.innerHTML = ''; return; }
    const rows = [];
    const loadingUntil = socialSlotsState === 'loading' ? socialAddDays(socialSlotsUntil, SOCIAL_SLOT_DAYS) : socialSlotsUntil;
    for (let day = socialSlotsFrom; day < loadingUntil; day = socialAddDays(day, 1)) {
        const next = socialAddDays(day, 1);
        let slots;
        if (day >= socialSlotsUntil) {
            slots = '<button type="button" class="social-slot skeleton" tabindex="-1" aria-hidden="true">00:00</button>';
        } else {
            const mine = socialSlots.filter(d => d >= day && d < next);
            slots = mine.length
                ? mine.map(d => {
                    const on = !!socialChosen && !socialChosenExact && socialChosen.getTime() === d.getTime();
                    return `<button type="button" class="social-slot" aria-pressed="${on}" onclick="socialPickSlot(${d.getTime()})">${escapeHtml(d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</button>`;
                }).join('')
                : '<span class="social-day-none">No open slot</span>';
        }
        rows.push(`<div class="social-day"><div class="social-day-label">${escapeHtml(socialDayLabel(day))}</div><div class="social-day-slots">${slots}</div></div>`);
    }
    if (socialSlotsState === 'error') {
        rows.push(`<div class="social-day"><span class="social-day-none">Couldn’t reach Postiz: ${escapeHtml(socialSlotsError)}</span> <button type="button" class="social-ghost" onclick="socialLoadSlots(socialSlots.length > 0)">Retry</button></div>`);
    } else if (socialSlotsState === 'ready' && !socialSlots.some(d => d >= socialAddDays(socialSlotsUntil, -SOCIAL_SLOT_DAYS))) {
        rows.push('<div class="social-day"><span class="social-day-none">No open slots this week</span></div>');
    }
    box.innerHTML = rows.join('');
}

function socialPickSlot(ms) {
    socialChosen = new Date(ms);
    socialChosenExact = false;
    document.getElementById('social-sheet').close();
    socialUpdate();
}

function socialShowExact() {
    const input = document.getElementById('social-time');
    const base = socialChosen || new Date(Date.now() + 3600e3);
    input.value = new Date(base.getTime() - base.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    document.getElementById('social-exact').hidden = false;
    input.focus();
}

function socialUseExact() {
    const local = document.getElementById('social-time').value;
    const d = local ? new Date(local) : null;
    if (!d || isNaN(d) || d.getTime() <= Date.now()) {
        socialStatus('That time has passed', { error: true });
        return;
    }
    socialChosen = d;
    socialChosenExact = true;
    socialStatus('');
    document.getElementById('social-sheet').close();
    socialUpdate();
}

// ---- send: one tap ----
function socialGo() {
    const sel = socialSelected();
    const body = socialBody();
    if (socialSending || !body || !sel.length) return;
    const posts = sel.map(c => ({ integration_id: c.id, identifier: c.identifier, text: body }));
    // Attach the shared link's image so every channel posts it as a photo.
    const img = socialLink && socialLink.image_url ? { image_url: socialLink.image_url } : {};
    if (!socialScheduling) { socialSend({ mode: 'now', posts, ...img }); return; }
    if (socialChosen && socialChosen.getTime() <= Date.now()) {
        socialStatus('That time has passed', { error: true });
        socialChosen = null;
        socialChosenExact = false;
        socialLoadSlots(false);
        return;
    }
    socialSend({ mode: 'schedule', posts, ...img, ...(socialChosen ? { date: socialChosen.toISOString() } : {}) });
}

async function socialSend(request) {
    const go = document.getElementById('social-go');
    socialSending = true;
    go.disabled = true;
    go.textContent = 'Sending…';
    socialStatus('');
    try {
        const r = await Storage.socialSchedule(request);
        socialSending = false;
        go.classList.add('done');
        go.textContent = request.mode === 'now' ? 'Posted ✓' : 'Scheduled ✓';
        const nodes = [];
        for (const w of r.warnings || []) nodes.push(Object.assign(document.createElement('div'), { textContent: w }));
        const link = discussionSafeUrl(r.postiz_url);
        if (link) {
            nodes.push(document.createTextNode(' · '));
            nodes.push(Object.assign(document.createElement('a'), { href: link, target: '_blank', rel: 'noopener', textContent: 'View in Postiz' }));
        }
        socialStatus(request.mode === 'now'
            ? `Posted ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
            : `Scheduled for ${socialLongWhen(new Date(r.date || request.date))}`, { nodes });
        document.getElementById('social-text').value = '';
        socialRememberShare('');
        socialSetLink(null);
        // The slot is taken now; the next Schedule looks them up afresh,
        // and Posts paints from the server rather than the old copy.
        socialSlotsState = 'idle';
        socialLocal(SOCIAL_POSTS_CACHE_KEY, null);
        socialChosen = null;
        socialChosenExact = false;
        socialSetMode(false);
        setTimeout(() => { go.classList.remove('done'); socialUpdate(); }, 2000);
    } catch (e) {
        socialSending = false;
        socialStatus('Failed: ' + (e.message || 'error'), { error: true });
        socialUpdate();
    }
}

// ---- optional AI draft ----
// Rewrites the text as one post about the link, sized for the tightest
// selected channel. The selection goes to the server as one pseudo-channel,
// so Gemini returns exactly one draft. The composer is locked meanwhile so
// a late reply can't overwrite newer text.
async function socialDraft() {
    const textEl = document.getElementById('social-text');
    const sel = socialSelected();
    const inText = textEl.value.match(SOCIAL_URL_RE);
    const url = socialLink ? socialLink.url : inText && inText[0];
    if (!url || !sel.length) {
        socialStatus(sel.length ? 'Add a link to draft from.' : 'Pick at least one channel.', { error: true });
        return;
    }
    const btn = document.getElementById('social-draft-btn');
    const go = document.getElementById('social-go');
    btn.disabled = true;
    btn.textContent = 'Drafting…';
    textEl.readOnly = true;
    go.disabled = true;
    socialStatus('');
    try {
        const max = Math.min(...sel.map(c => c.max_length)) - (socialLink ? 25 : 0);
        const ids = sel.map(c => c.identifier).join(', ');
        const data = await Storage.socialDraft(url, [{ id: 'all', name: 'every selected channel', identifier: ids, max_length: Math.max(1, max) }]);
        const draft = (data.drafts || [])[0];
        if (draft && draft.text) textEl.value = socialLink ? draft.text.split(url).join('').trim() : draft.text;
    } catch (e) {
        socialStatus('Drafting failed: ' + (e.message || 'error'), { error: true });
    } finally {
        btn.disabled = false;
        btn.textContent = 'Draft from link';
        textEl.readOnly = false;
        socialUpdate();
    }
}

function socialRenderDefaultChannels(channels, selected) {
    const box = document.getElementById('social-cfg-channels');
    if (!channels.length) {
        box.innerHTML = '<span style="color: var(--text-secondary); font-size: 0.8rem;">No channels found in Postiz.</span>';
        return;
    }
    box.innerHTML = channels.map(c => `<label><input type="checkbox" class="social-cfg-channel" data-id="${escapeHtml(c.id)}" ${selected.includes(c.id) ? 'checked' : ''}> ${escapeHtml(c.name || c.identifier)} <span style="color: var(--text-secondary); font-size: 0.8rem;">${escapeHtml(c.identifier)}</span></label>`).join('');
}

async function socialLoadDefaultChannels(cfg) {
    if (!cfg || !cfg.postiz_base_url || !cfg.has_postiz_api_key) return;
    try {
        const data = await Storage.getSocialIntegrations();
        socialRenderDefaultChannels((data.integrations || []).filter(c => !c.disabled), cfg.default_channels || []);
    } catch (e) {
        document.getElementById('social-cfg-status').textContent = 'Could not list channels: ' + (e.message || 'error');
    }
}

async function socialLoadConfigForm() {
    if (!authStatus || !authStatus.logged_in) return;
    try {
        const cfg = await Storage.getSocialConfig();
        socialSavedConfig = cfg;
        document.getElementById('social-cfg-postiz-url').value = cfg.postiz_base_url || '';
        document.getElementById('social-cfg-gemini-model').value = cfg.gemini_model || '';
        for (const [field, input, state] of [
            ['has_postiz_api_key', 'social-cfg-postiz-key', 'social-postiz-key-state'],
            ['has_gemini_api_key', 'social-cfg-gemini-key', 'social-gemini-key-state'],
        ]) {
            const el = document.getElementById(input);
            el.value = '';
            el.placeholder = cfg[field] ? `${SOCIAL_SECRET_SAVED}  (type to replace)` : '';
            document.getElementById(state).textContent = cfg[field] ? '— saved' : '— not set';
        }
        await socialLoadDefaultChannels(cfg);
        return cfg;
    } catch (e) {
        document.getElementById('social-cfg-status').textContent = 'Could not load settings: ' + (e.message || 'error');
    }
}

async function socialSaveConfig() {
    const statusEl = document.getElementById('social-cfg-status');
    const payload = {
        postiz_base_url: document.getElementById('social-cfg-postiz-url').value.trim(),
        gemini_model: document.getElementById('social-cfg-gemini-model').value.trim(),
    };
    const postizKey = document.getElementById('social-cfg-postiz-key').value.trim();
    const geminiKey = document.getElementById('social-cfg-gemini-key').value.trim();
    if (postizKey) payload.postiz_api_key = postizKey;
    if (geminiKey) payload.gemini_api_key = geminiKey;
    const boxes = document.querySelectorAll('#social-cfg-channels .social-cfg-channel');
    if (boxes.length) payload.default_channels = [...boxes].filter(b => b.checked).map(b => b.dataset.id);
    statusEl.textContent = 'Saving…';
    try {
        await Storage.saveSocialConfig(payload);
        statusEl.textContent = 'Saved.';
        socialChannelsLoaded = false;  // the compose view reloads channels next time
        await socialLoadConfigForm();
    } catch (e) {
        statusEl.textContent = 'Save failed: ' + (e.message || 'error');
    }
}

async function socialTestConnection() {
    const statusEl = document.getElementById('social-cfg-status');
    statusEl.textContent = 'Testing the saved connection…';
    try {
        const r = await Storage.testSocialConnection();
        statusEl.textContent = `Connected to Postiz: ${r.channels} channel(s).`;
        await socialLoadDefaultChannels(socialSavedConfig);
    } catch (e) {
        statusEl.textContent = 'Failed: ' + (e.message || 'error');
    }
}
