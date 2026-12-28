// ---- Compose | Posts ----
// Posts is the Postiz schedule, read-only: Past | Upcoming, ten entries
// at a time. Both lists come from one loaded range around today (an
// entry before now is Past); Show more reveals ten more, fetching
// further back or ahead first when the loaded range runs out.
let socialPane = 'compose';
let socialPosts = [];         // loaded posts, ascending, unique by id|date
let socialPostsFrom = null;   // local midnight the loaded range starts at
let socialPostsUntil = null;  // local midnight it ends at (exclusive)
let socialPostsList = 'upcoming'; // upcoming | past
let socialPostsShown = { past: 0, upcoming: 0 };  // entries revealed per list
let socialPostsState = 'idle'; // idle | loading | ready | error | offline
let socialPostsError = '';    // why the first load failed, shown in the list
let socialPostOpen = '';      // key (id|date) of the expanded entry, kept across re-renders
let socialPostsBusy = false;  // a range is being fetched; Show more waits
let socialPostsToken = 0;     // bumps to drop answers from a stale request
let socialPostizUrl = '';
const SOCIAL_STATE_LABELS = { QUEUE: 'Scheduled', PUBLISHED: 'Published', ERROR: 'Failed', DRAFT: 'Draft' };
// The first range loaded, like the channel cache: it paints at once and
// stays readable offline while the live copy loads.
const SOCIAL_POSTS_CACHE_KEY = 'posts';
const SOCIAL_POSTS_PAGE = 10;
// One request's span. Postiz answers up to 62 days; 56 keeps a range of
// local midnights under that across a DST change.
const SOCIAL_POSTS_WINDOW = 56;
// How far back or ahead Show more (and a deep link) will look.
const SOCIAL_POSTS_HORIZON = 364;

function socialShowPane(pane, list) {
    socialSetPane(pane);
    if (list) socialSetList(list);
    syncRoute('social');
    return socialPane === 'posts' ? socialLoadPosts() : Promise.resolve();
}

function socialSetPane(pane) {
    socialPane = pane === 'posts' ? 'posts' : 'compose';
    for (const p of ['compose', 'posts']) {
        document.getElementById(`social-pane-${p}-btn`).setAttribute('aria-checked', String(p === socialPane));
        document.getElementById(`social-pane-${p}`).hidden = p !== socialPane;
    }
}

function socialSetList(list) {
    socialPostsList = list === 'past' ? 'past' : 'upcoming';
    for (const l of ['past', 'upcoming']) document.getElementById(`social-list-${l}`).setAttribute('aria-checked', String(l === socialPostsList));
    document.getElementById('social-posts').setAttribute('aria-label', socialPostsList === 'past' ? 'Past posts' : 'Upcoming posts');
}

// Past | Upcoming share the loaded posts, so switching needs no request.
function socialShowList(list) {
    socialSetList(list);
    socialPostOpen = '';  // the lists never share an entry
    if (!socialPostsBusy) socialPostsStatus('');
    socialRenderPosts();
    syncRoute('social');
}

function socialPostsStatus(text, opts = {}) {
    socialStatus(text, { ...opts, target: 'social-posts-status' });
}

function socialMergePosts(more) {
    const seen = new Map(socialPosts.map(p => [`${p.id}|${p.date}`, p]));
    for (const p of more) seen.set(`${p.id}|${p.date}`, p);
    socialPosts = [...seen.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
}

// Past newest first, Upcoming soonest first.
function socialListEntries(list) {
    const now = Date.now();
    const entries = socialPostEntries();
    return list === 'past'
        ? entries.filter(e => Date.parse(e.date) < now).reverse()
        : entries.filter(e => Date.parse(e.date) >= now);
}

function socialPostsExhausted(list) {
    const today = socialDayStart(new Date());
    return list === 'past'
        ? socialPostsFrom <= socialAddDays(today, -SOCIAL_POSTS_HORIZON)
        : socialPostsUntil >= socialAddDays(today, SOCIAL_POSTS_HORIZON);
}

// Load one more window before the loaded range (past) or after it.
// Resolves false when Postiz turned out disconnected or the answer is stale.
async function socialPostsWiden(list, token) {
    const today = socialDayStart(new Date());
    let start, end;
    if (list === 'past') {
        end = socialPostsFrom;
        start = socialAddDays(end, -SOCIAL_POSTS_WINDOW);
        const limit = socialAddDays(today, -SOCIAL_POSTS_HORIZON);
        if (start < limit) start = limit;
    } else {
        start = socialPostsUntil;
        end = socialAddDays(start, SOCIAL_POSTS_WINDOW);
        const limit = socialAddDays(today, SOCIAL_POSTS_HORIZON);
        if (end > limit) end = limit;
    }
    const r = await Storage.socialPosts(start.toISOString(), end.toISOString());
    if (token !== socialPostsToken) return false;
    if (!r.configured) {
        // Disconnected since the first load: show that, not an empty list.
        socialPostsBusy = false;
        socialLoadPosts();
        return false;
    }
    socialMergePosts(r.posts || []);
    if (list === 'past') socialPostsFrom = start; else socialPostsUntil = end;
    return true;
}

// The first range: a window either side of today. Cached copy first, then the live one.
// The latest load: a load overtaken during its cache read hands this back,
// so whoever awaits the older call (a #social/post link) still waits for posts.
let socialPostsLoad = Promise.resolve();
function socialLoadPosts() {
    socialPostsLoad = socialLoadPostsOnce();
    return socialPostsLoad;
}

async function socialLoadPostsOnce() {
    const token = ++socialPostsToken;
    socialPostsBusy = false;
    socialPostsStatus('');
    socialPostsShown = { past: SOCIAL_POSTS_PAGE, upcoming: SOCIAL_POSTS_PAGE };
    if (!authStatus || !authStatus.logged_in) {
        socialPostsState = 'idle';
        socialPosts = [];
        socialPostsStatus('Sign in with Google to see your posts.',
            { nodes: [socialStatusButton('Sign in with Google', () => loginWithGoogle())] });
        socialRenderPosts();
        return;
    }
    const today = socialDayStart(new Date());
    const from = socialAddDays(today, -SOCIAL_POSTS_WINDOW);
    socialPostsFrom = from;
    socialPostsUntil = socialAddDays(today, SOCIAL_POSTS_WINDOW);
    // Only this account's copy: a shared browser must not show another
    // account's posts (sign-out also clears it).
    const cached = await socialLocal(SOCIAL_POSTS_CACHE_KEY);
    if (token !== socialPostsToken) return socialPostsLoad;
    const fromCache = AcquacottaUtils.socialPostsCacheUsable(cached, authStatus.email, from.toISOString());
    if (fromCache) {
        socialPosts = cached.posts || [];
        socialPostizUrl = cached.postiz_url || '';
        socialPostsState = 'ready';
    } else {
        socialPosts = [];
        socialPostsState = 'loading';
    }
    if (!navigator.onLine) {
        if (fromCache) socialPostsStatus('Offline · showing the last copy');
        else socialPostsState = 'offline';
        socialRenderPosts();
        return;
    }
    socialPostsBusy = true;
    socialRenderPosts();
    try {
        const [past, ahead] = await Promise.all([
            Storage.socialPosts(from.toISOString(), today.toISOString()),
            Storage.socialPosts(today.toISOString(), socialPostsUntil.toISOString()),
        ]);
        if (token !== socialPostsToken) return;
        socialPostsBusy = false;
        if (!past.configured || !ahead.configured) {
            socialPosts = [];
            socialPostsState = 'idle';
            socialPostsStatus('Postiz isn’t connected yet.',
                { nodes: [socialStatusButton('Connect Postiz', () => openPluginSettings('social'))] });
            socialRenderPosts();
            return;
        }
        socialPosts = [];
        socialMergePosts([...(past.posts || []), ...(ahead.posts || [])]);
        socialPostizUrl = ahead.postiz_url || past.postiz_url || '';
        socialPostsState = 'ready';
        socialLocal(SOCIAL_POSTS_CACHE_KEY, { email: authStatus.email || '', from: from.toISOString(), posts: socialPosts, postiz_url: socialPostizUrl });
    } catch (e) {
        if (token !== socialPostsToken) return;
        socialPostsBusy = false;
        if (fromCache) {
            socialPostsStatus('Couldn’t reach Postiz · showing the last copy', {
                error: true, nodes: [socialStatusButton('Retry', () => socialLoadPosts(), 'social-ghost')],
            });
        } else {
            socialPostsState = 'error';
            socialPostsError = e.message || 'error';
        }
    }
    socialRenderPosts();
}

// Ten more of the list on screen. Fetches further out until there are
// enough to fill the page and tell whether a next one exists.
async function socialPostsMore() {
    if (socialPostsBusy || socialPostsState !== 'ready') return;
    const list = socialPostsList;
    const want = socialPostsShown[list] + SOCIAL_POSTS_PAGE;
    const token = socialPostsToken;
    const before = socialListEntries(list).length;
    socialPostsBusy = true;
    socialPostsStatus('');
    socialRenderPosts();
    try {
        while (socialListEntries(list).length <= want && !socialPostsExhausted(list)) {
            if (!await socialPostsWiden(list, token)) return;
        }
        socialPostsShown[list] = want;
        const added = Math.min(want, socialListEntries(list).length) - Math.min(want - SOCIAL_POSTS_PAGE, before);
        if (added > 0) socialPostsStatus(added === 1 ? '1 more shown' : `${added} more shown`);
    } catch (e) {
        if (token !== socialPostsToken) return;
        socialPostsStatus(`Couldn’t load more: ${e.message || 'error'}`, {
            error: true, nodes: [socialStatusButton('Retry', () => socialPostsMore(), 'social-ghost')],
        });
    }
    socialPostsBusy = false;
    socialRenderPosts();
}

// ---- Posts: one entry per post, not per channel ----
// Postiz keeps one record per channel. Records at the same minute that
// share a group (made together in Compose) or say the same thing (made
// separately in Postiz) are one entry. Inside an entry, channels with the
// same text are one version; an entry shows every version only when the
// channels differ.

// What counts as "the same text": whitespace and links don't matter
// (Postiz may shorten or tag a link per channel); case and punctuation do.
function socialTextKey(text) {
    return (text || '').normalize('NFC').replace(/https?:\/\/\S+/gi, '<link>').replace(/\s+/g, ' ').trim();
}

function socialPostEntries() {
    const byMinute = new Map();
    for (const p of socialPosts) {
        const minute = p.date.slice(0, 16);
        if (!byMinute.has(minute)) byMinute.set(minute, []);
        byMinute.get(minute).push(p);
    }
    const entries = [];
    for (const posts of byMinute.values()) {
        // Join records sharing a group or a text key, transitively.
        const buckets = [];
        for (const p of posts) {
            const key = socialTextKey(p.text);
            const group = p.group || p.id;  // a record without a group is its own
            const hits = buckets.filter(b => b.groups.has(group) || b.keys.has(key));
            const bucket = hits[0] || { groups: new Set(), keys: new Set(), posts: [] };
            if (!hits.length) buckets.push(bucket);
            for (const other of hits.slice(1)) {
                other.groups.forEach(g => bucket.groups.add(g));
                other.keys.forEach(k => bucket.keys.add(k));
                bucket.posts.push(...other.posts);
                buckets.splice(buckets.indexOf(other), 1);
            }
            bucket.groups.add(group);
            bucket.keys.add(key);
            bucket.posts.push(p);
        }
        for (const b of buckets) entries.push(socialEntry(b.posts));
    }
    return entries.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
}

// The version most channels carry comes first (ties: the longer text).
function socialEntry(posts) {
    posts = [...posts].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1
        : a.group < b.group ? -1 : a.group > b.group ? 1 : (a.channel.name || '').localeCompare(b.channel.name || ''));
    const byKey = new Map();
    for (const p of posts) {
        const k = socialTextKey(p.text);
        if (!byKey.has(k)) byKey.set(k, { text: p.text || '', posts: [] });
        byKey.get(k).posts.push(p);
    }
    const versions = [...byKey.values()].sort((a, b) => b.posts.length - a.posts.length || b.text.length - a.text.length);
    return { id: posts[0].id, date: posts[0].date, key: `${posts[0].id}|${posts[0].date}`, posts, versions };
}

// The Compose chip, read-only: filled when the channel goes (or went),
// outline when it doesn't, ringed when it needs a look.
function socialPostChipLook(p) {
    const late = p.state === 'QUEUE' && Date.parse(p.date) < Date.now();
    if (p.state === 'ERROR' || late) return 'flag';
    return p.state === 'PUBLISHED' || p.state === 'QUEUE' ? 'on' : '';
}

function socialPostStateLabel(p) {
    return p.state === 'QUEUE' && Date.parse(p.date) < Date.now() ? 'Not sent yet' : (SOCIAL_STATE_LABELS[p.state] || p.state);
}

function socialPostChip(p, { hidden = false } = {}) {
    const [glyph, label] = socialPlatform(p.channel);
    const a11y = hidden ? 'aria-hidden="true"' : `role="img" aria-label="${escapeHtml(`${p.channel.name || label}: ${socialPostStateLabel(p)}`)}"`;
    return `<span class="social-chip ${socialPostChipLook(p)}" ${a11y}>${escapeHtml(glyph)}</span>`;
}

// The entry's word, shown only when it's an exception (failed, draft,
// overdue). Returns { label, cls } (cls picks the colour), or null.
function socialEntryState(posts, past) {
    const failed = posts.filter(p => p.state === 'ERROR').length;
    if (failed === posts.length) return { label: 'Failed', cls: 'error' };
    if (failed) return { label: `${failed} of ${posts.length} failed`, cls: 'error' };
    if (posts.every(p => p.state === 'DRAFT')) return { label: 'Draft', cls: 'draft' };
    if (past && posts.some(p => p.state === 'QUEUE')) return { label: 'Not sent yet', cls: 'late' };
    return null;
}

// "Today · 10:20 AM", "Mon, Nov 2 · 9:20 AM", with the year when it isn't this one.
function socialWhenLabel(d) {
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const day = socialDayStart(d);
    const today = socialDayStart(new Date());
    const near = { 0: 'Today', 1: 'Tomorrow', '-1': 'Yesterday' }[Math.round((day - today) / 86400e3)];
    const date = near || d.toLocaleDateString([], {
        weekday: 'short', month: 'short', day: 'numeric',
        ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
    });
    return `${date} · ${time}`;
}

function socialPostChannelLine(p) {
    const [, label] = socialPlatform(p.channel);
    const link = discussionSafeUrl(p.release_url);
    const look = socialPostChipLook(p);
    const cls = p.state === 'ERROR' ? 'state-error' : look === 'flag' ? 'state-late' : '';
    return `<div class="social-post-ch">${socialPostChip(p)}
        <span class="social-post-ch-name">${escapeHtml(p.channel.name || label)}</span>
        <span class="social-post-state ${cls}">${escapeHtml(socialPostStateLabel(p))}</span>
        ${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener">View post ›</a>` : ''}</div>`;
}

// One entry, the same in both lists: when · versions · exception, then
// the channels, then the text. Opening it shows each version's full
// text once, then the channels that carry it.
function socialPostRow(entry) {
    const when = new Date(entry.date);
    const past = when.getTime() < Date.now();
    const state = socialEntryState(entry.posts, past);
    const many = entry.versions.length > 1;
    const whenText = socialWhenLabel(when);
    const isToday = socialDayStart(when).getTime() === socialDayStart(new Date()).getTime();
    const n = entry.posts.length;
    const summaryLabel = [whenText, n === 1 ? '1 channel' : `${n} channels`, many ? `${entry.versions.length} versions` : '', state ? state.label : ''].filter(Boolean).join(', ');
    const versions = entry.versions.map(v => {
        const cap = many ? `<div class="social-post-version-cap">On ${escapeHtml([...new Set(v.posts.map(p => socialPlatform(p.channel)[1]))].join(', '))}</div>` : '';
        return `<div class="social-post-version">${cap}
            <div class="social-post-full">${escapeHtml(v.text.trim() || '(no text)')}</div>
            ${v.posts.map(p => socialPostChannelLine(p)).join('')}</div>`;
    }).join('');
    // Postiz can't open one post by URL; its calendar can open the post's day.
    const base = discussionSafeUrl(socialPostizUrl);
    const day = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`;
    const postiz = base && `${base.replace(/\/+$/, '')}/launches?startDate=${day}&endDate=${day}&display=day`;
    return `<details class="social-post" role="listitem" name="social-post" data-key="${escapeHtml(entry.key)}" data-id="${escapeHtml(entry.id)}"${entry.key === socialPostOpen ? ' open' : ''} ontoggle="socialPostToggled(this)">
        <summary aria-label="${escapeHtml(summaryLabel)}">
            <span class="social-post-meta">
                <span class="social-post-time${isToday ? ' today' : ''}">${escapeHtml(whenText)}</span>
                ${many ? `<span class="social-post-versions">· ${entry.versions.length} versions</span>` : ''}
                ${state ? `<span class="social-post-state state-${state.cls}">${state.label}</span>` : ''}
                <span class="social-post-caret" aria-hidden="true">⌄</span>
            </span>
            <span class="social-chips">${entry.posts.map(p => socialPostChip(p, { hidden: true })).join('')}</span>
            <span class="social-post-text">${escapeHtml(entry.versions[0].text.trim() || '(no text)')}</span>
        </summary>
        <div class="social-post-body">${versions}
            <div class="social-post-foot">
                <button type="button" class="social-ghost" onclick="copyCurrentLink(this)">Copy link</button>
                ${postiz ? `<a class="social-ghost social-postiz-link" href="${escapeHtml(postiz)}" target="_blank" rel="noopener">Open in Postiz</a>` : ''}
            </div>
        </div>
    </details>`;
}

// One entry open at a time, and it's in the URL (#social/post/<id>).
function socialPostToggled(el) {
    if (el.open) {
        socialPostOpen = el.dataset.key;  // set first: the others' toggle events fire after
        for (const other of document.querySelectorAll('.social-post[open]')) if (other !== el) other.open = false;
        setRoute('social', 'post', el.dataset.id);
    } else if (socialPostOpen === el.dataset.key) {
        socialPostOpen = '';
        syncRoute('social');
    }
}

function socialPostsEndLine(text, compose = false) {
    return `<div class="social-posts-end"><span>${escapeHtml(text)}</span>${compose ? '<button type="button" class="social-ghost" onclick="socialShowPane(\'compose\')">Compose a post</button>' : ''}</div>`;
}

function socialRenderPosts() {
    const box = document.getElementById('social-posts');
    const more = document.getElementById('social-posts-more');
    const list = socialPostsList;
    box.setAttribute('aria-busy', String(socialPostsBusy));
    more.hidden = true;
    if (socialPostsState === 'error' || socialPostsState === 'offline') {
        const msg = socialPostsState === 'offline'
            ? 'Offline. Posts will load when you’re back.'
            : `Couldn’t reach Postiz: ${socialPostsError}`;
        box.innerHTML = `<div class="social-posts-end"><span>${escapeHtml(msg)}</span><button type="button" class="social-ghost" onclick="socialLoadPosts()">Retry</button></div>`;
        return;
    }
    if (socialPostsState === 'loading') {
        box.innerHTML = '<div class="social-post skeleton" aria-hidden="true"></div>'.repeat(3);
        return;
    }
    if (socialPostsState !== 'ready') { box.innerHTML = ''; return; }

    const entries = socialListEntries(list);
    const shown = entries.slice(0, socialPostsShown[list]);
    const exhausted = socialPostsExhausted(list);
    let end = '';
    if (!shown.length) {
        const horizon = exhausted && (list === 'past' ? 'No posts in the last year' : 'Nothing scheduled in the next year');
        const dated = list === 'past'
            ? `No posts since ${socialPostsFrom.toLocaleDateString([], { month: 'short', day: 'numeric' })}`
            : `Nothing scheduled through ${socialAddDays(socialPostsUntil, -1).toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
        end = socialPostsEndLine(horizon || dated, list === 'upcoming' && !exhausted);
    } else if (exhausted && entries.length <= shown.length) {
        end = socialPostsEndLine(list === 'past' ? 'No older posts in the last year' : 'Nothing more scheduled in the next year');
    }
    box.innerHTML = shown.map(socialPostRow).join('') + end;
    more.hidden = exhausted && entries.length <= shown.length;
    more.disabled = socialPostsBusy;
    more.textContent = socialPostsBusy ? 'Loading…' : 'Show more';
    more.setAttribute('aria-busy', String(socialPostsBusy));
}

// Reload when the connection comes back, if Posts is what's on screen.
window.addEventListener('online', () => {
    if (socialPane === 'posts' && activeView() === 'social') socialLoadPosts();
});

// Open the entry holding a post (any of its channels' ids works; a
// repeating post shares its id across occurrences, so `date` picks one).
function socialShowPost(id, date) {
    const post = socialPosts.find(p => p.id === id && (!date || p.date === date));
    if (!post) return false;
    const list = Date.parse(post.date) < Date.now() ? 'past' : 'upcoming';
    const entries = socialListEntries(list);
    const index = entries.findIndex(e => e.posts.includes(post));
    if (index < 0) return false;
    socialSetList(list);
    socialPostsShown[list] = Math.max(socialPostsShown[list], Math.ceil((index + 1) / SOCIAL_POSTS_PAGE) * SOCIAL_POSTS_PAGE);
    socialPostOpen = entries[index].key;
    socialRenderPosts();
    const el = document.querySelector(`.social-post[data-key="${CSS.escape(socialPostOpen)}"]`);
    if (el) el.scrollIntoView({ block: 'center' });
    setRoute('social', 'post', entries[index].id);
    return true;
}

// #social/compose, #social/posts (Upcoming), #social/posts/past,
// #social/post/<postizId>. A linked post outside the first range is
// looked for out to the horizon, both ways at once.
ROUTES.social = {
    current: () => socialPane !== 'posts' ? []
        : socialPostOpen ? ['post', socialPostOpen.split('|')[0]]
        : socialPostsList === 'past' ? ['posts', 'past'] : ['posts'],
    tabs: ['', 'posts'],
    restore: (kind, list) => { socialSetPane(kind || 'compose'); socialSetList(list); },
    compose: () => socialShowPane('compose'),
    posts: (id) => socialShowPane('posts', id === 'past' ? 'past' : 'upcoming'),
    post: async (id) => {
        await socialShowPane('posts');
        if (socialShowPost(id)) return;
        const token = socialPostsToken;
        try {
            while (socialPostsState === 'ready' && !(socialPostsExhausted('past') && socialPostsExhausted('upcoming'))) {
                const ok = await Promise.all(['past', 'upcoming'].filter(l => !socialPostsExhausted(l)).map(l => socialPostsWiden(l, token)));
                if (ok.includes(false)) return false;
                if (socialShowPost(id)) return;
            }
        } catch (e) {
            console.warn('Post lookup failed:', e);
        }
        return false;
    },
};

// Arrow keys move between a segment's options, like native radios.
document.addEventListener('keydown', (e) => {
    const btn = e.target.closest?.('.social-segment[role="radiogroup"] > [role="radio"]');
    if (!btn || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const opts = [...btn.parentElement.querySelectorAll('[role="radio"]')];
    const i = opts.indexOf(btn);
    const next = e.key === 'Home' ? opts[0] : e.key === 'End' ? opts[opts.length - 1]
        : opts[(i + (e.key === 'ArrowRight' ? 1 : -1) + opts.length) % opts.length];
    e.preventDefault();
    next.focus();
    next.click();
});
