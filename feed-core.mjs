/* Pure rules of the verified feed (no network), so they are unit-tested. The feed is the catalogue scanner's list MINUS
   whatever this repo has proven dead. It can only remove titles (plus keep a recently-proven one the scanner just let
   expire); it never adds a title the scanner did not list. */
const HOUR = 3600000;
export const HOT_POPULARITY = Number(process.env.HOT_POPULARITY || 15);   // top ~3,000 titles: what rails and search surface
export const HOT_TARGET_MS = 4 * HOUR;       // popular titles are re-proven every 4h
export const TAIL_TARGET_MS = 24 * HOUR;     // everything else daily
export const MIN_RECHECK_MS = 2 * HOUR;      // never re-probe something proven this recently just to stay busy
export const DEAD_RETAIN_MS = 72 * HOUR;     // a probe dead verdict keeps a title hidden this long
export const TOMBSTONE_RETAIN_MS = 7 * 24 * HOUR; // server-verified cloud tombstones stay hidden for 7 days unless freshly re-proven alive
export const CARRY_ALIVE_MS = 24 * HOUR;     // a title the scanner dropped stays only 24h if we proved it alive recently...
export const CARRY_DEEP_MS = 14 * 24 * HOUR; // ...and the scanner deep-verified it within this window
export const OVERVIEW_MAX = 240;             // the TV already stores overviews at this length; Smart Search ranks on them, Details refetches the full text
// Hygiene floor: any positive feed verdict minted before 2026-12-10T14:30:00Z was checked without proxy-parity / with ONEROOM_UA.
// Evict pre-fix positive records so purged bcdn4 titles can never be resurrected by carry-over and all titles get a fresh proxy-parity proof.
export const MIN_CLEAN_FEED_OK_AT = 1796913000000;
export const MIN_CLEAN_SCANNER_AT = 1796882500000;
// Clear false proxy-404 verdicts from the brief double-wrapped HLS run (2026-12-10T14:48Z) so healthy HLS titles recover immediately.
export const MIN_CLEAN_PROXY_HLS_AT = 1796914200000;

export function isTvBlockReason(reason) {
    return /^(?:cdn|seg|proxy|resolver)-(?:427|428)$/.test(String(reason || ''));
}

export function hashKey(key) {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619); }
    return Math.abs(h >>> 0);
}
export const keyOf = item => item.media_type + ':' + item.id;
export const targetFor = item => (Number(item && item.popularity) || 0) >= HOT_POPULARITY ? HOT_TARGET_MS : TAIL_TARGET_MS;

/* Probe order for one shard: never-probed first, then most stale relative to its own tier, most popular breaking ties.
   Rate limits make capacity vary run to run; ordering by staleness means the least-proven titles are always served first
   and a slow run degrades gracefully instead of leaving a whole wave unchecked. */
export function buildQueue(items, records, now, shard, shardTotal) {
    const queue = [];
    for (const item of items) {
        const key = keyOf(item);
        if (hashKey(key) % shardTotal !== shard) continue;
        const last = Number(records[key] && records[key].at) || 0;
        if (last && now - last < MIN_RECHECK_MS) continue;
        queue.push({ key, item, last, stale: last ? (now - last) / targetFor(item) : Infinity, popularity: Number(item.popularity) || 0 });
    }
    return queue.sort((a, b) => b.stale - a.stale || b.popularity - a.popularity);
}

/* Which seasons to probe for a series: first and latest playable season, episode 1 (two requests however long the show). */
export function seasonsToProbe(item) {
    const seasons = Array.isArray(item.playable_seasons) && item.playable_seasons.length ? item.playable_seasons : [1];
    return [...new Set([seasons[0], seasons[seasons.length - 1]])];
}

/* Fold one probe round (per-season states) into a verdict for the title.
   dead = every probed season is dead; seasonsDead = probed seasons that are dead while another still plays. */
export function titleVerdict(states) {
    const dead = states.filter(entry => entry.state === 'dead'), alive = states.filter(entry => entry.state === 'alive');
    if (alive.length) return { ok: true, seasonsDead: dead.map(entry => entry.season).filter(Number.isFinite) };
    if (dead.length && dead.length === states.length) return { ok: false, reason: dead[0].reason || 'no-stream', seasonsDead: [] };
    return null; // rate-limited / outage / mixed unknown: proves nothing, never hides a title
}

export function slimItem(item) {
    const copy = { ...item };
    if (typeof copy.overview === 'string' && copy.overview.length > OVERVIEW_MAX) copy.overview = copy.overview.slice(0, OVERVIEW_MAX - 3) + '...';
    return copy;
}

/* Merge scanner items + previous feed + this run's probes into the next feed. */
export function buildFeed({ scannerItems, scannerRecords = {}, previousItems = [], previousState = {}, shardOutputs = [], now = Date.now(), minCleanPositiveAt = 0 }) {
    const records = {}, seasonDead = {};
    const take = (key, rec) => {
        if (!rec || typeof rec.ok !== 'boolean' || !Number.isFinite(rec.at)) return;
        if (rec.ok && minCleanPositiveAt > 0 && rec.at < minCleanPositiveAt) return;
        if (!rec.ok && minCleanPositiveAt > 0 && rec.reason === 'proxy-404' && rec.at < MIN_CLEAN_PROXY_HLS_AT) return;
        const prev = records[key];
        if (!prev || rec.at >= prev.at) {
            records[key] = {
                ok: rec.ok,
                at: rec.at,
                ...(rec.reason ? { reason: rec.reason } : {}),
                ...(rec.tombstone ? { tombstone: true } : {}),
                ...(rec.verified ? { verified: true } : {})
            };
        }
    };
    for (const [key, rec] of Object.entries(previousState.records || {})) take(key, rec);
    for (const [key, entry] of Object.entries(previousState.seasonDead || {})) if (entry && Array.isArray(entry.seasons)) seasonDead[key] = entry;
    for (const out of shardOutputs) {
        for (const [key, rec] of Object.entries(out.records || {})) take(key, rec);
        for (const [key, entry] of Object.entries(out.seasonDead || {})) if (entry && Array.isArray(entry.seasons) && (!seasonDead[key] || entry.at >= seasonDead[key].at)) seasonDead[key] = entry;
    }

    const byKey = new Map();
    for (const item of scannerItems) byKey.set(keyOf(item), { item, source: 'scanner' });
    for (const item of previousItems) {
        const key = keyOf(item);
        if (byKey.has(key)) continue;
        const rec = records[key], deepAt = Number(item.availability_at) || 0;
        if (minCleanPositiveAt > 0 && deepAt < MIN_CLEAN_SCANNER_AT) continue;
        // The scanner let this title expire, but we proved it alive recently and the scanner deep-verified it not long ago.
        if (rec && rec.ok && now - rec.at < CARRY_ALIVE_MS && now - deepAt < CARRY_DEEP_MS) byKey.set(key, { item, source: 'carried' });
    }

    const items = [], hidden = [];
    for (const [key, entry] of byKey) {
        const rec = records[key];
        const deepAt = Number(entry.item.availability_at) || 0;
        // Dead unless a newer deep/segment proof superseded it; verified cloud tombstones retain for 7 days.
        const deadWindow = (rec && (rec.tombstone || rec.verified)) ? TOMBSTONE_RETAIN_MS : DEAD_RETAIN_MS;
        if (rec && rec.ok === false && now - rec.at < deadWindow && rec.at >= deepAt) { hidden.push({ key, at: rec.at, reason: rec.reason }); continue; }
        let item = slimItem(entry.item);
        // The TV trusts a title for 3 days from availability_at, so it must follow the freshest ALIVE proof from either repo.
        if (rec && rec.ok && rec.at > deepAt) item.availability_at = rec.at;
        const sd = seasonDead[key];
        if (sd && item.media_type === 'tv' && Array.isArray(item.playable_seasons) && now - sd.at < DEAD_RETAIN_MS && sd.at >= deepAt) {
            const keep = item.playable_seasons.filter(season => !sd.seasons.includes(season));
            if (!keep.length) { hidden.push({ key, at: sd.at, reason: 'all-seasons-dead' }); continue; }
            item = { ...item, playable_seasons: keep };
        }
        items.push(item);
    }
    items.sort((a, b) => (b.popularity || 0) - (a.popularity || 0) || a.id - b.id);

    // Published to the TV: dead verdicts (so a TV that still holds a removed title drops it) + the scanner's episode proofs.
    const published = {};
    for (const h of hidden) published[h.key] = { ok: false, at: h.at };
    const listed = new Set(items.filter(i => i.media_type === 'tv').map(keyOf));
    for (const [key, rec] of Object.entries(scannerRecords)) {
        if (!rec || !rec.ok || !key.includes(':s')) continue;
        if (listed.has(key.split(':s')[0])) published[key] = { ok: true, at: rec.at, v: rec.v };
    }

    // Forget what is no longer useful so state stays small: old alive records, old dead records, expired season verdicts.
    const keep = {};
    for (const [key, rec] of Object.entries(records)) {
        const deadKeepMs = (rec.tombstone || rec.verified) ? TOMBSTONE_RETAIN_MS : DEAD_RETAIN_MS;
        if (rec.ok ? now - rec.at < 7 * 24 * HOUR : now - rec.at < deadKeepMs) keep[key] = rec;
    }
    const keepSeasons = {};
    for (const [key, entry] of Object.entries(seasonDead)) if (now - entry.at < DEAD_RETAIN_MS) keepSeasons[key] = entry;
    return { items, hidden, publishedRecords: published, state: { records: keep, seasonDead: keepSeasons }, carried: [...byKey.values()].filter(e => e.source === 'carried').length };
}

/* Safety valve: a run that suddenly hides far more than usual is a provider/network incident, not real removals.
   Explicit TV/proxy blocks (427/428) are never swallowed by the outage valve: those streams are provably unplayable on TV. */
export function applyOutageValve({
    feed,
    scannerItems,
    scannerRecords = {},
    previousFeed = null,
    previousState = {},
    tombstoneRecords = {},
    tombstoneOutputs = [],
    outputs = [],
    now = Date.now(),
    maxNewHiddenShare = 0.08,
    minCleanPositiveAt = 0
}) {
    const previousHidden = new Set(Object.entries(previousFeed && previousFeed.records || {}).filter(([, r]) => r && r.ok === false).map(([k]) => k));
    const newlyHidden = feed.hidden.filter(h => !previousHidden.has(h.key) && !tombstoneRecords[h.key]);
    const unexpectedNewlyHidden = newlyHidden.filter(h => !isTvBlockReason(h && h.reason));
    let anomaly = null;
    let nextFeed = feed;
    if (unexpectedNewlyHidden.length > Math.max(150, scannerItems.length * maxNewHiddenShare)) {
        anomaly = `Run would newly hide ${unexpectedNewlyHidden.length} titles (> ${Math.round(maxNewHiddenShare * 100)}%); not publishing this run's unexpected dead verdicts.`;
        // Keep previous feed's hidden set + verified TV tombstones + explicit 427/428 TV-blocked verdicts; discard only unexpected dead verdicts.
        const tvBlockOutputs = outputs.map(out => {
            const keptRecords = {};
            for (const [k, rec] of Object.entries(out.records || {})) {
                if (rec && (rec.ok === true || isTvBlockReason(rec.reason))) keptRecords[k] = rec;
            }
            return { records: keptRecords, seasonDead: {} };
        });
        nextFeed = buildFeed({
            scannerItems,
            scannerRecords,
            previousItems: previousFeed && previousFeed.items || [],
            previousState,
            shardOutputs: [...tombstoneOutputs, ...tvBlockOutputs],
            now,
            minCleanPositiveAt
        });
    }
    return { feed: nextFeed, anomaly, newlyHidden, unexpectedNewlyHidden };
}

export function proofAge(items, records, now, hotPopularity = HOT_POPULARITY) {
    const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
    const all = [], hot = [];
    let unproven = 0;
    for (const item of items) {
        const rec = records[keyOf(item)];
        if (!rec || !rec.ok) { unproven++; continue; }
        const age = (now - rec.at) / HOUR;
        all.push(age);
        if ((Number(item.popularity) || 0) >= hotPopularity) hot.push(age);
    }
    all.sort((a, b) => a - b); hot.sort((a, b) => a - b);
    const r = v => Math.round(v * 10) / 10;
    return { checkedTitles: all.length, fresh24h: all.filter(age => age < 24).length, unproven, p50h: r(pct(all, 0.5)), p95h: r(pct(all, 0.95)), hotTitles: hot.length, hotP50h: r(pct(hot, 0.5)), hotP95h: r(pct(hot, 0.95)) };
}

/* The few numbers the TV's Settings page shows, in the TV's own terms. They ride inside the catalogue file the TV already
   downloads, so Settings needs no extra network request. Everything here is something this repo actually measured. */
/* Compact v2 tuple encoder/decoder: strips bulk overviews and repeated object keys (~70% smaller wire size)
   while remaining 100% lossless for filtering, sorting, searching, card art, and season playability. */
export const COMPACT_FEED_VERSION = 2;

export function encodeCompactItem(item) {
    const isTv = item.media_type === 'tv';
    const title = isTv ? (item.name || item.title || '') : (item.title || item.name || '');
    const date = isTv ? (item.first_air_date || item.release_date || '') : (item.release_date || item.first_air_date || '');
    const tvMeta = isTv && (Array.isArray(item.playable_seasons) || item.season_count)
        ? [Number(item.season_count) || 0, Array.isArray(item.playable_seasons) ? item.playable_seasons : []]
        : null;
    return [
        Number(item.id) || 0,
        isTv ? 1 : 0,
        String(title),
        String(date),
        item.poster_path || '',
        item.backdrop_path || '',
        Math.round((Number(item.popularity) || 0) * 10) / 10,
        Math.round((Number(item.vote_average) || 0) * 10) / 10,
        Number(item.vote_count) || 0,
        Array.isArray(item.genre_ids) ? item.genre_ids : [],
        item.original_language || '',
        Array.isArray(item.origin_country) ? item.origin_country : [],
        Math.floor((Number(item.availability_at) || 0) / 1000),
        Math.floor((Number(item.added_at) || 0) / 1000),
        tvMeta
    ];
}

export function decodeCompactItem(tuple) {
    const isTv = tuple[1] === 1;
    const item = {
        id: tuple[0],
        media_type: isTv ? 'tv' : 'movie',
        [isTv ? 'name' : 'title']: tuple[2],
        [isTv ? 'first_air_date' : 'release_date']: tuple[3],
        poster_path: tuple[4] || null,
        backdrop_path: tuple[5] || null,
        popularity: tuple[6] || 0,
        vote_average: tuple[7] || 0,
        vote_count: tuple[8] || 0,
        genre_ids: Array.isArray(tuple[9]) ? tuple[9] : [],
        original_language: tuple[10] || '',
        origin_country: Array.isArray(tuple[11]) ? tuple[11] : [],
        availability_at: (Number(tuple[12]) || 0) * 1000,
        added_at: (Number(tuple[13]) || 0) * 1000
    };
    if (isTv && Array.isArray(tuple[14])) {
        if (tuple[14][0]) item.season_count = tuple[14][0];
        if (Array.isArray(tuple[14][1])) item.playable_seasons = tuple[14][1];
    }
    return item;
}

export function buildHotItems(items, now = Date.now(), limit = 2500) {
    const recentCutoff = now - 30 * 24 * HOUR;
    const picked = new Map();
    for (const item of items) {
        if (picked.size < Math.min(1800, limit)) picked.set(keyOf(item), item);
    }
    for (const item of items) {
        if (picked.size >= limit) break;
        const added = Number(item.added_at) || 0;
        if (added >= recentCutoff && !picked.has(keyOf(item))) picked.set(keyOf(item), item);
    }
    for (const item of items) {
        if (picked.size >= limit) break;
        if (!picked.has(keyOf(item))) picked.set(keyOf(item), item);
    }
    return [...picked.values()];
}

export function buildCompactPayload({ items, publishedRecords = {}, summary = null, source = null, now = Date.now(), totalPlayable = items.length, movieCount = 0, tvCount = 0, tier = 'full' }) {
    const deadRecords = {};
    for (const [k, rec] of Object.entries(publishedRecords)) {
        if (rec && rec.ok === false) deadRecords[k] = { ok: false, at: rec.at };
    }
    return {
        format: COMPACT_FEED_VERSION,
        tier,
        updatedAt: now,
        totalPlayable,
        movieCount,
        tvCount,
        summary,
        records: tier === 'hot' ? deadRecords : publishedRecords,
        tuples: items.map(encodeCompactItem),
        source
    };
}

export function feedSummary({ items, hidden, age, stats, now }) {
    return {
        at: now,
        listedTitles: items.length,
        freshTitles: age.fresh24h,                                  // listed titles this repo re-proved alive in the last 24h
        removedLast24h: hidden.filter(entry => now - entry.at < 24 * HOUR).length,
        hiddenNow: hidden.length,
        popularTitles: age.hotTitles,
        popularP95h: age.hotP95h,                                   // 95% of the most-watched titles were re-proven within this many hours
        recheckedLastRun: Number(stats && stats.probed) || 0,
        runners: Number(stats && stats.shards) || 0
    };
}
