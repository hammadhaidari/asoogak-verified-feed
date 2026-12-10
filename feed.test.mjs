import test from 'node:test';
import assert from 'node:assert/strict';
import { feedSummary, buildQueue, buildFeed, applyOutageValve, isTvBlockReason, MIN_CLEAN_FEED_OK_AT, seasonsToProbe, titleVerdict, targetFor, proofAge, slimItem, hashKey, OVERVIEW_MAX, HOT_TARGET_MS, TAIL_TARGET_MS, MIN_RECHECK_MS, DEAD_RETAIN_MS, encodeCompactItem, decodeCompactItem, buildHotItems, buildCompactPayload } from './feed-core.mjs';
import { classifyResolver, lightProbe, verifyStreamSource } from './light-check.mjs';
import { resolverUrl, DEFAULT_STREAM_PROXY } from './probe-shard.mjs';

const H = 3600000, NOW = 1_000_000 * H;
const movie = (id, popularity = 1, availabilityH = 5) => ({ id, media_type: 'movie', title: 'M' + id, popularity, overview: 'long text', availability_at: NOW - availabilityH * H, verified_v: 2 });
const show = (id, seasons = [1, 2, 3], popularity = 1) => ({ id, media_type: 'tv', name: 'S' + id, popularity, playable_seasons: seasons, availability_at: NOW - 5 * H, verified_v: 2 });

test('resolver answers: only a definitive "no stream" is dead; throttling and outages prove nothing', () => {
    const live = { stream: { qualities: { 1080: { url: 'https://cdn/x.mp4' } } } };
    assert.equal(classifyResolver(200, live).state, 'alive');
    assert.equal(classifyResolver(200, { stream: { playlist: 'https://cdn/x.m3u8' } }).state, 'alive');
    assert.deepEqual(classifyResolver(200, {}), { state: 'dead', reason: 'no-stream' });
    assert.deepEqual(classifyResolver(200, { stream: { qualities: { 720: {} } } }), { state: 'dead', reason: 'no-stream' });
    assert.equal(classifyResolver(200, { stream: { playlist: 'http://cdn/x.m3u8' } }).reason, 'insecure');
    for (const status of [400, 403, 404, 410, 422, 428]) assert.equal(classifyResolver(status).state, 'dead');
    assert.equal(classifyResolver(429).state, 'limited');
    for (const status of [0, 500, 502, 503, 401, 418]) assert.equal(classifyResolver(status).state, 'unknown');
});

test('light probe is one request; a throttled answer retries once through a proxy egress, never more', async () => {
    const calls = [];
    const fetchImpl = async url => { calls.push(url); return { status: calls.length === 1 ? 429 : 200, json: async () => ({ stream: { playlist: 'https://cdn/a.m3u8' } }), body: { cancel: async () => {} } }; };
    const options = { secret: 'ab'.repeat(32), resolverUrl: key => 'https://r/' + key, fetchImpl, proxies: ['https://proxy/?url='] };
    assert.equal((await lightProbe('movie:1', options)).state, 'alive');
    assert.equal(calls.length, 2);
    assert.match(calls[1], /^https:\/\/proxy\/\?url=https%3A%2F%2Fr%2Fmovie%3A1&base=/);
    calls.length = 0;
    const direct = await lightProbe('movie:2', { ...options, proxies: [], fetchImpl: async url => { calls.push(url); return { status: 200, json: async () => ({}), body: { cancel: async () => {} } }; } });
    assert.equal(direct.state, 'dead'); assert.equal(calls.length, 1);
});

test('token URL matches the scanner exactly (same secret, same id => same request shape)', () => {
    const url = resolverUrl('tv:1396:s2:e1', 'cd'.repeat(32), 1_700_000_000_000);
    assert.match(url, /^https:\/\/vidlink\.pro\/api\/b\/tv\/[A-Za-z0-9_-]+\/2\/1\?multiLang=1$/);
    assert.match(resolverUrl('movie:603', 'cd'.repeat(32), 1_700_000_000_000), /^https:\/\/vidlink\.pro\/api\/b\/movie\/[A-Za-z0-9_-]+\?multiLang=1$/);
});

test('queue: never-probed first, then most stale relative to tier; fresh proofs are left alone; shards partition the library', () => {
    const items = [movie(1, 90), movie(2, 1), movie(3, 90), movie(4, 1), movie(5, 1)];
    const records = {
        'movie:1': { ok: true, at: NOW - 6 * H },    // hot, 6h/4h = 1.5
        'movie:2': { ok: true, at: NOW - 20 * H },   // tail, 20/24 = 0.83
        'movie:3': { ok: true, at: NOW - 1 * H },    // proven an hour ago: skipped
        'movie:4': { ok: true, at: NOW - 30 * H }    // tail, 30/24 = 1.25
    };                                               // movie:5 never probed
    const queue = buildQueue(items, records, NOW, 0, 1);
    assert.deepEqual(queue.map(task => task.item.id), [5, 1, 4, 2]);
    assert.equal(targetFor(movie(9, 90)), HOT_TARGET_MS); assert.equal(targetFor(movie(9, 2)), TAIL_TARGET_MS);
    const all = Array.from({ length: 5000 }, (_, i) => movie(i));
    const parts = Array.from({ length: 12 }, (_, s) => buildQueue(all, {}, NOW, s, 12).length);
    assert.equal(parts.reduce((a, b) => a + b, 0), 5000);
    assert.ok(Math.max(...parts) - Math.min(...parts) < 120, 'balanced shards');
    assert.equal(MIN_RECHECK_MS, 2 * H); assert.ok(hashKey('movie:1') >= 0);
});

test('series probe two seasons (first + latest) however long the show; verdict rules', () => {
    assert.deepEqual(seasonsToProbe(show(1, [1, 2, 3, 4, 5, 6])), [1, 6]);
    assert.deepEqual(seasonsToProbe(show(1, [3])), [3]);
    assert.deepEqual(seasonsToProbe({ id: 1, media_type: 'tv' }), [1]);
    const dead = season => ({ season, state: 'dead', reason: 'no-stream' }), alive = season => ({ season, state: 'alive' }), unknown = season => ({ season, state: 'limited' });
    assert.deepEqual(titleVerdict([alive(1), alive(6)]), { ok: true, seasonsDead: [] });
    assert.deepEqual(titleVerdict([alive(1), dead(6)]), { ok: true, seasonsDead: [6] });
    assert.deepEqual(titleVerdict([dead(1), dead(6)]), { ok: false, reason: 'no-stream', seasonsDead: [] });
    assert.equal(titleVerdict([dead(1), unknown(6)]), null);       // mixed with an unknown: prove nothing
    assert.equal(titleVerdict([unknown(1)]), null);
});

test('feed: removes proven-dead titles, keeps alive and unproven ones, and never adds a title the scanner did not list', () => {
    const scannerItems = [movie(1), movie(2), movie(3), show(10), show(11)];
    const shardOutputs = [{ records: { 'movie:1': { ok: false, at: NOW - H, reason: 'no-stream' }, 'movie:2': { ok: true, at: NOW - H }, 'tv:10': { ok: false, at: NOW - H }, 'movie:999': { ok: false, at: NOW - H } } }];
    const feed = buildFeed({ scannerItems, shardOutputs, now: NOW });
    assert.deepEqual(feed.items.map(i => i.id).sort((a, b) => a - b), [2, 3, 11]);
    assert.deepEqual(feed.hidden.map(h => h.key).sort(), ['movie:1', 'tv:10']);
    assert.deepEqual(Object.keys(feed.publishedRecords).sort(), ['movie:1', 'tv:10']);                      // the TV is told what is dead
    assert.equal(feed.items.some(i => i.id === 999), false);
});

test('feed: the scanner proving a title again after our dead verdict wins; a dead verdict expires after 72h', () => {
    const redeemed = movie(1, 1, 0.5);                                               // scanner deep-verified 30 min ago
    const feed = buildFeed({ scannerItems: [redeemed, movie(2, 1, 100)], shardOutputs: [{ records: { 'movie:1': { ok: false, at: NOW - 3 * H }, 'movie:2': { ok: false, at: NOW - 80 * H } } }], now: NOW });
    assert.deepEqual(feed.items.map(i => i.id).sort(), [1, 2]);                      // 1 redeemed by the scanner; 2's verdict aged out
    assert.equal(DEAD_RETAIN_MS, 72 * H);
});

test('feed: a series with a dead season keeps its other seasons; all seasons dead hides it', () => {
    const feed = buildFeed({ scannerItems: [show(10, [1, 2, 3]), show(11, [2])], shardOutputs: [{ seasonDead: { 'tv:10': { at: NOW - H, seasons: [3] }, 'tv:11': { at: NOW - H, seasons: [2] } } }], now: NOW });
    assert.deepEqual(feed.items.find(i => i.id === 10).playable_seasons, [1, 2]);
    assert.equal(feed.items.some(i => i.id === 11), false);
    assert.equal(feed.hidden[0].reason, 'all-seasons-dead');
});

test('feed: a title the scanner let expire is carried only while we proved it recently and it was deep-verified within 14 days', () => {
    const old = movie(7, 5, 24 * 5);
    const kept = buildFeed({ scannerItems: [], previousItems: [old], previousState: { records: { 'movie:7': { ok: true, at: NOW - 10 * H } } }, now: NOW });
    assert.equal(kept.items.length, 1); assert.equal(kept.carried, 1);
    const stale = buildFeed({ scannerItems: [], previousItems: [old], previousState: { records: { 'movie:7': { ok: true, at: NOW - 100 * H } } }, now: NOW });
    assert.equal(stale.items.length, 0);
    const unproven = buildFeed({ scannerItems: [], previousItems: [old], now: NOW });
    assert.equal(unproven.items.length, 0);
});

test('feed: overviews keep their first 240 characters (Smart Search), and the episode proofs for listed series are republished', () => {
    assert.equal(slimItem(movie(1, 2)).overview, 'long text');
    const long = slimItem({ ...movie(1, 2), overview: 'x'.repeat(500) }).overview;
    assert.equal(long.length, OVERVIEW_MAX); assert.ok(long.endsWith('...'));
    const feed = buildFeed({ scannerItems: [show(10), movie(2)], scannerRecords: { 'tv:10:s1:e1': { ok: true, at: NOW - H, v: 2 }, 'tv:99:s1:e1': { ok: true, at: NOW - H, v: 2 }, 'movie:2': { ok: true, at: NOW - H } }, now: NOW });
    assert.deepEqual(Object.keys(feed.publishedRecords), ['tv:10:s1:e1']);
});

test('proof age counts only titles this repo proved alive', () => {
    const items = [movie(1, 80), movie(2, 1), movie(3, 1)];
    const age = proofAge(items, { 'movie:1': { ok: true, at: NOW - 3 * H }, 'movie:2': { ok: true, at: NOW - 20 * H } }, NOW, 15);
    assert.equal(age.unproven, 1); assert.equal(age.checkedTitles, 2); assert.equal(age.hotP95h, 3); assert.equal(age.p95h, 20);
});

test('feed: availability_at follows the freshest alive proof so the TV keeps trusting a title this repo keeps re-proving', () => {
    const item = movie(1, 1, 60);                                       // scanner deep proof is 60h old
    const feed = buildFeed({ scannerItems: [item], shardOutputs: [{ records: { 'movie:1': { ok: true, at: NOW - 2 * H } } }], now: NOW });
    assert.equal(feed.items[0].availability_at, NOW - 2 * H);
    const unproven = buildFeed({ scannerItems: [item], now: NOW });
    assert.equal(unproven.items[0].availability_at, item.availability_at);   // never invents a proof
});

test('summary for the TV: plain counts of what this repo really measured (fresh re-proofs, removals in 24h, popular-title freshness)', () => {
    const items = [movie(1, 80), movie(2, 1), movie(3, 1)];
    const records = { 'movie:1': { ok: true, at: NOW - 3 * H }, 'movie:2': { ok: true, at: NOW - 30 * H } };
    const age = proofAge(items, records, NOW, 15);
    assert.equal(age.fresh24h, 1); assert.equal(age.checkedTitles, 2);
    const hidden = [{ key: 'movie:8', at: NOW - 2 * H }, { key: 'movie:9', at: NOW - 40 * H }];
    const summary = feedSummary({ items, hidden, age, stats: { probed: 640, shards: 10 }, now: NOW });
    assert.deepEqual(summary, { at: NOW, listedTitles: 3, freshTitles: 1, removedLast24h: 1, hiddenNow: 2, popularTitles: 1, popularP95h: 3, recheckedLastRun: 640, runners: 10 });
    assert.equal(feedSummary({ items: [], hidden: [], age: proofAge([], {}, NOW), stats: null, now: NOW }).recheckedLastRun, 0);
});

test('CDN stream probe catches 403/404/428 dead streams, broken manifests, non-media HTML, and trailers', async () => {
    assert.equal(classifyResolver(200, { stream: { playlist: 'https://cdn/x.mpd', playbackMetadata: { duration: 120 } } }).reason, 'too-short');
    const chunkStream = buf => ({ getReader: () => { let done = false; return { read: async () => done ? { done: true } : (done = true, { done: false, value: buf }), cancel: async () => {} }; } });
    const mpdOk = await verifyStreamSource({ url: 'https://sacdn.hakunaymatata.com/dash/1/index.mpd', type: 'dash', headers: { Cookie: 'CloudFront-Policy=p;CloudFront-Signature=s;CloudFront-Key-Pair-Id=k' } }, {
        fetchImpl: async url => {
            assert.match(url, /Policy=p.*Signature=s.*Key-Pair-Id=k/);
            return { ok: true, status: 206, body: chunkStream(Buffer.from('<?xml version="1.0"?><MPD></MPD>')) };
        }
    });
    assert.equal(mpdOk.state, 'alive');
    const cdn403 = await verifyStreamSource({ url: 'https://sacdn.hakunaymatata.com/dash/1/index.mpd', type: 'dash' }, {
        fetchImpl: async () => ({ ok: false, status: 403 })
    });
    assert.deepEqual(cdn403, { state: 'dead', reason: 'cdn-403' });
    const badFile = await verifyStreamSource({ url: 'https://hcdn3.hakunaymatata.com/resource/a.mp4', type: 'mp4' }, {
        fetchImpl: async url => {
            assert.match(url, /^https:\/\/hcdn5\.hakunaymatata\.com\//);
            return { ok: true, status: 200, headers: { get: () => 'text/html' }, body: chunkStream(Buffer.from('<html>403</html>'.padEnd(300))) };
        }
    });
    assert.deepEqual(badFile, { state: 'dead', reason: 'not-media' });

    // Wrapper-only HLS master playlist whose child variant segment returns 404 is caught as dead
    const deadWrapperHls = await verifyStreamSource({
        url: 'https://cdn.example.com/hls/master.m3u8',
        type: 'hls',
        headers: { Cookie: 'CloudFront-Policy=pol;CloudFront-Signature=sig;CloudFront-Key-Pair-Id=kid' }
    }, {
        fetchImpl: async url => {
            assert.match(url, /Policy=pol.*Signature=sig.*Key-Pair-Id=kid/);
            if (url.includes('master.m3u8')) {
                return { ok: true, status: 200, body: chunkStream(Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n1080p/index.m3u8\n')) };
            }
            if (url.includes('1080p/index.m3u8')) {
                return { ok: true, status: 200, body: chunkStream(Buffer.from('#EXTM3U\n#EXTINF:6.0,\nseg-001.ts\n')) };
            }
            return { ok: false, status: 404 };
        }
    });
    assert.deepEqual(deadWrapperHls, { state: 'dead', reason: 'seg-404' });

    // Valid HLS master -> variant -> MPEG-TS (0x47) segment passes
    const tsBuf = Buffer.alloc(376, 0x11);
    tsBuf[0] = 0x47;
    tsBuf[188] = 0x47;
    const liveHls = await verifyStreamSource({ url: 'https://cdn.example.com/hls/master.m3u8', type: 'hls' }, {
        fetchImpl: async url => {
            if (url.includes('master.m3u8')) return { ok: true, status: 200, body: chunkStream(Buffer.from('#EXTM3U\n1080p/index.m3u8\n')) };
            if (url.includes('1080p/index.m3u8')) return { ok: true, status: 200, body: chunkStream(Buffer.from('#EXTM3U\n#EXTINF:6.0,\nseg-001.ts\n')) };
            return { ok: true, status: 206, headers: { get: () => 'video/mp2t' }, body: chunkStream(tsBuf) };
        }
    });
    assert.deepEqual(liveHls, { state: 'alive' });

    // AES-128 encrypted HLS segment passes binary ciphertext, while 200 OK HTML error body fails
    const encSeg = Buffer.alloc(256, 0x9a);
    const liveEncryptedHls = await verifyStreamSource({ url: 'https://cdn.example.com/hls/enc.m3u8', type: 'hls' }, {
        fetchImpl: async url => {
            if (url.includes('enc.m3u8')) return { ok: true, status: 200, body: chunkStream(Buffer.from('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:6.0,\nseg-enc.ts\n')) };
            return { ok: true, status: 206, headers: { get: () => 'application/octet-stream' }, body: chunkStream(encSeg) };
        }
    });
    assert.deepEqual(liveEncryptedHls, { state: 'alive' });

    const htmlFakeSeg = await verifyStreamSource({ url: 'https://cdn.example.com/hls/fake.m3u8', type: 'hls' }, {
        fetchImpl: async url => {
            if (url.includes('fake.m3u8')) return { ok: true, status: 200, body: chunkStream(Buffer.from('#EXTM3U\n#EXTINF:6.0,\nseg-fake.ts\n')) };
            return { ok: true, status: 200, headers: { get: () => 'text/html; charset=utf-8' }, body: chunkStream(Buffer.from('<!DOCTYPE html><html><body>Not Found</body></html>')) };
        }
    });
    assert.deepEqual(htmlFakeSeg, { state: 'dead', reason: 'bad-seg' });
});

test('compact v2 tuple encoding round-trips movie & TV metadata cleanly while shrinking payload size', () => {
    const now = 1_795_400_000_000;
    const movie = {
        id: 27205, media_type: 'movie', title: 'Inception', release_date: '2010-07-16',
        poster_path: '/p.jpg', backdrop_path: '/b.jpg', overview: 'A very long overview '.repeat(12),
        popularity: 123.456, vote_average: 8.36, vote_count: 35000, genre_ids: [28, 878],
        original_language: 'en', origin_country: ['US'], availability_at: now, added_at: now - 3600000
    };
    const show = {
        id: 1411, media_type: 'tv', name: 'Person of Interest', first_air_date: '2011-09-22',
        poster_path: '/sp.jpg', backdrop_path: '/sb.jpg', overview: 'Long show overview',
        popularity: 5738.88, vote_average: 8.14, vote_count: 2205, genre_ids: [10759, 80],
        original_language: 'en', origin_country: ['US'], availability_at: now, added_at: now - 7200000,
        season_count: 5, playable_seasons: [1, 2, 3, 4, 5]
    };
    const decMovie = decodeCompactItem(encodeCompactItem(movie));
    assert.equal(decMovie.id, 27205);
    assert.equal(decMovie.media_type, 'movie');
    assert.equal(decMovie.title, 'Inception');
    assert.equal(decMovie.release_date, '2010-07-16');
    assert.equal(decMovie.overview, undefined);
    assert.equal(decMovie.vote_average, 8.4);
    assert.deepEqual(decMovie.genre_ids, [28, 878]);

    const decShow = decodeCompactItem(encodeCompactItem(show));
    assert.equal(decShow.name, 'Person of Interest');
    assert.equal(decShow.season_count, 5);
    assert.deepEqual(decShow.playable_seasons, [1, 2, 3, 4, 5]);

    const hot = buildHotItems([movie, show], now, 2);
    assert.equal(hot.length, 2);
    const payload = buildCompactPayload({
        items: hot,
        publishedRecords: { 'movie:99': { ok: false, at: now }, 'tv:1411:s1:e1': { ok: true, at: now } },
        now, totalPlayable: 2, movieCount: 1, tvCount: 1, tier: 'hot'
    });
    assert.equal(payload.format, 2);
    assert.equal(payload.tuples.length, 2);
    assert.ok(payload.records['movie:99']);
    assert.equal(payload.records['tv:1411:s1:e1'], undefined, 'hot tier omits bulk episode records');
});

test('DASH SegmentTemplate verification catches dead m4s chunks and verified tombstones retain for 7 days', async () => {
    const mpd = '<?xml version="1.0"?><MPD><Period><AdaptationSet><Representation id="0" codecs="hev1.1.6.L120.90"><SegmentTemplate initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1"/></Representation></AdaptationSet></Period></MPD>';
    const ftypBytes = Buffer.alloc(200);
    ftypBytes.write('ftyp', 4, 'latin1');
    const seenUrls = [];
    const deadDash = await verifyStreamSource(
        { url: 'https://sacdn.hakunaymatata.com/m/stream.mpd', type: 'dash', headers: { Cookie: 'CloudFront-Policy=abc; CloudFront-Signature=def; CloudFront-Key-Pair-Id=K1' } },
        {
            fetchImpl: async url => {
                seenUrls.push(url);
                if (url.includes('stream.mpd')) return new Response(mpd, { status: 200, headers: { 'Content-Type': 'application/dash+xml' } });
                if (url.includes('init-stream0.m4s')) return new Response(ftypBytes, { status: 206, headers: { 'Content-Type': 'video/mp4' } });
                return new Response('Forbidden', { status: 403 });
            }
        }
    );
    assert.equal(deadDash.state, 'dead');
    assert.equal(deadDash.reason, 'seg-403');
    assert.ok(seenUrls.some(u => u.includes('init-stream0.m4s') && u.includes('Policy=abc')));
    assert.ok(seenUrls.some(u => u.includes('chunk-stream0-00001.m4s') && u.includes('Signature=def')));

    // Verified cloud tombstone stays hidden at 5 days (> 72h probe TTL, < 7d tombstone TTL)
    const now = Date.now();
    const fiveDaysAgo = now - 5 * 24 * 3600000;
    const feed = buildFeed({
        scannerItems: [
            { id: 101, media_type: 'movie', title: 'Dead Tombstoned', popularity: 50, availability_at: fiveDaysAgo - 1000 },
            { id: 102, media_type: 'movie', title: 'Healthy Movie', popularity: 40, availability_at: now }
        ],
        shardOutputs: [{ records: { 'movie:101': { ok: false, at: fiveDaysAgo, reason: 'verified:resolver-404', tombstone: true, verified: true } }, seasonDead: {} }],
        now
    });
    assert.deepEqual(feed.items.map(i => i.id), [102]);
});

test('verifyStreamSource forwards Edge-Cache-Cookie and custom headers across sbcdn DASH and HLS manifests + segments', async () => {
    const edgeCookie = 'Edge-Cache-Cookie=urlprefix=abc:sign=def:t=1796815373';
    const mpd = '<?xml version="1.0"?><MPD><Period><AdaptationSet><Representation id="0"><SegmentTemplate initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1"/></Representation></AdaptationSet></Period></MPD>';
    const ftyp = Buffer.alloc(200); ftyp.write('ftyp', 4, 'latin1');
    const dashHeadersSeen = [];
    const dashRes = await verifyStreamSource({
        url: 'https://sbcdn7.hakunaymatata.com/dash/abc/index_web.mpd',
        type: 'dash',
        headers: { Cookie: edgeCookie }
    }, {
        fetchImpl: async (url, opts) => {
            dashHeadersSeen.push({ url, cookie: opts.headers.Cookie });
            if (opts.headers.Cookie !== edgeCookie) return new Response('ACCESS DENIED', { status: 403 });
            if (url.endsWith('.mpd')) return new Response(mpd, { status: 206, headers: { 'Content-Type': 'application/octet-stream' } });
            return new Response(ftyp, { status: 206, headers: { 'Content-Type': 'video/mp4' } });
        }
    });
    assert.deepEqual(dashRes, { state: 'alive' });
    assert.equal(dashHeadersSeen.length, 3);
    assert.ok(dashHeadersSeen.every(s => s.cookie === edgeCookie));

    const ts = Buffer.alloc(376, 0x22); ts[0] = 0x47; ts[188] = 0x47;
    const hlsSeen = [];
    const hlsRes = await verifyStreamSource({
        url: 'https://sbcdn7.hakunaymatata.com/hls/abc/local.m3u8',
        type: 'hls',
        headers: { Cookie: edgeCookie, Referer: 'https://sbcdn7.hakunaymatata.com/', Origin: 'https://sbcdn7.hakunaymatata.com' }
    }, {
        fetchImpl: async (url, opts) => {
            hlsSeen.push({ url, cookie: opts.headers.Cookie, referer: opts.headers.Referer, origin: opts.headers.Origin });
            if (opts.headers.Cookie !== edgeCookie || opts.headers.Referer !== 'https://sbcdn7.hakunaymatata.com/') return new Response('403', { status: 403 });
            if (url.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXTINF:10.0,\nseg001.ts\n', { status: 206, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
            return new Response(ts, { status: 206, headers: { 'Content-Type': 'video/mp2t' } });
        }
    });
    assert.deepEqual(hlsRes, { state: 'alive' });
    assert.equal(hlsSeen.length, 2);
    assert.ok(hlsSeen.every(s => s.cookie === edgeCookie && s.referer === 'https://sbcdn7.hakunaymatata.com/' && s.origin === 'https://sbcdn7.hakunaymatata.com'));

    // Proxy-parity: when stream proxy returns 427 (bcdn4 Cloudflare block), verifyStreamSource marks dead immediately without direct fallback
    let proxyCalls = 0;
    const bcdnBlocked = await verifyStreamSource({
        url: 'https://bcdn4.hakunaymatata.com/resource/1.mp4?sign=x&t=1',
        type: 'mp4'
    }, {
        proxies: ['https://proxy.example/?url='],
        fetchImpl: async url => {
            proxyCalls++;
            assert.match(url, /^https:\/\/proxy\.example\/\?url=/);
            return new Response('427 Forbidden', { status: 427 });
        }
    });
    assert.deepEqual(bcdnBlocked, { state: 'dead', reason: 'proxy-427' });
    assert.equal(proxyCalls, 1);

    // Proxy-parity on DASH & HLS child segments: scoped &h= on same directory and immediate proxy-427 catch on cross-host segment
    const proxiedUrls = [];
    const proxiedDash = await verifyStreamSource({
        url: 'https://sbcdn7.hakunaymatata.com/dash/abc/index_web.mpd',
        type: 'dash',
        headers: { Cookie: edgeCookie }
    }, {
        proxies: ['https://proxy.example/?url='],
        fetchImpl: async url => {
            proxiedUrls.push(url);
            const u = new URL(url);
            assert.equal(u.origin, 'https://proxy.example');
            const targetUrl = u.searchParams.get('url');
            assert.ok(u.searchParams.get('h'), 'in-scope proxy probe must carry &h=');
            if (targetUrl.endsWith('.mpd')) return new Response(mpd, { status: 206, headers: { 'Content-Type': 'application/octet-stream' } });
            return new Response(ftyp, { status: 206, headers: { 'Content-Type': 'video/mp4' } });
        }
    });
    assert.deepEqual(proxiedDash, { state: 'alive' });
    assert.equal(proxiedUrls.length, 3, 'manifest + init + first chunk all verified via proxy');

    const hlsCrossHost427 = await verifyStreamSource({
        url: 'https://sbcdn7.hakunaymatata.com/hls/abc/master.m3u8',
        type: 'hls',
        headers: { Cookie: edgeCookie }
    }, {
        proxies: ['https://proxy.example/?url='],
        fetchImpl: async url => {
            const u = new URL(url);
            const targetUrl = u.searchParams.get('url');
            if (targetUrl.endsWith('master.m3u8')) {
                assert.ok(u.searchParams.get('h'));
                return new Response('#EXTM3U\n#EXTINF:6.0,\nhttps://bcdn4.hakunaymatata.com/seg001.ts\n', { status: 206 });
            }
            assert.equal(u.searchParams.get('h'), null, 'cross-origin segment must not receive sbcdn cookie &h=');
            return new Response('427 Blocked', { status: 427 });
        }
    });
    assert.deepEqual(hlsCrossHost427, { state: 'dead', reason: 'proxy-427' });

    // Proxy-rewritten HLS playlist (where the proxy rewrites child segment URIs to https://proxy.example/?url=...) must NEVER double-wrap
    const rewrittenUrls = [];
    const proxiedRewrittenHls = await verifyStreamSource({
        url: 'https://sbcdn7.hakunaymatata.com/hls/abc/local.m3u8',
        type: 'hls',
        headers: { Cookie: edgeCookie, Referer: 'https://sbcdn7.hakunaymatata.com/' }
    }, {
        proxies: ['https://proxy.example/?url='],
        fetchImpl: async url => {
            rewrittenUrls.push(url);
            const u = new URL(url);
            const inner = u.searchParams.get('url');
            assert.ok(inner && !inner.startsWith('https://proxy.example/'), 'must never double-wrap proxy URL: ' + url);
            assert.ok(u.searchParams.get('h'), 'in-scope rewritten segment must preserve &h=');
            if (inner.endsWith('.m3u8')) {
                const segProxyLine = 'https://proxy.example/?url=' + encodeURIComponent('https://sbcdn7.hakunaymatata.com/hls/abc/seg001.ts') + '&base=https%3A%2F%2Fvidlink.pro&h=abc';
                return new Response('#EXTM3U\n#EXTINF:10.0,\n' + segProxyLine + '\n', { status: 206 });
            }
            return new Response(ts, { status: 206, headers: { 'Content-Type': 'application/octet-stream' } });
        }
    });
    assert.deepEqual(proxiedRewrittenHls, { state: 'alive' });
    assert.equal(rewrittenUrls.length, 2);
    assert.match(DEFAULT_STREAM_PROXY, /^https:\/\/streamall-alexandria-proxy-v2\..*\/\?url=$/);
});

test('427/428 outage valve never swallows TV-blocked verdicts and hygiene floor prevents carrying over pre-fix poisoned titles', () => {
    const now = MIN_CLEAN_FEED_OK_AT + 60000;
    // 1. Mass 427/428 wave (200 titles out of 1000 = 20% > 8%) must NOT trip the outage valve
    const items = Array.from({ length: 1000 }, (_, i) => ({
        id: i + 1, media_type: 'movie', title: 'M' + (i + 1), popularity: 10, availability_at: now - 3600000, verified_v: 4
    }));
    const blockRecords = {};
    for (let i = 1; i <= 200; i++) blockRecords['movie:' + i] = { ok: false, at: now, reason: i % 2 === 0 ? 'proxy-427' : 'cdn-428' };
    const raw427 = buildFeed({ scannerItems: items, shardOutputs: [{ records: blockRecords, seasonDead: {} }], now, minCleanPositiveAt: MIN_CLEAN_FEED_OK_AT });
    const res427 = applyOutageValve({
        feed: raw427, scannerItems: items, outputs: [{ records: blockRecords, seasonDead: {} }], now, maxNewHiddenShare: 0.08, minCleanPositiveAt: MIN_CLEAN_FEED_OK_AT
    });
    assert.equal(res427.anomaly, null, 'explicit 427/428 TV blocks never trip the outage valve');
    assert.equal(res427.feed.items.length, 800);
    assert.equal(res427.feed.hidden.length, 200);
    assert.equal(isTvBlockReason('proxy-427'), true);
    assert.equal(isTvBlockReason('resolver-428'), true);
    assert.equal(isTvBlockReason('cdn-403'), false);

    // 2. Mixed wave: 180 unexpected cdn-403 + 25 proxy-427 -> trips outage valve for 403s, but STILL hides all 25 proxy-427 titles
    const mixedRecords = {};
    for (let i = 1; i <= 180; i++) mixedRecords['movie:' + i] = { ok: false, at: now, reason: 'cdn-403' };
    for (let i = 181; i <= 205; i++) mixedRecords['movie:' + i] = { ok: false, at: now, reason: 'proxy-427' };
    const rawMixed = buildFeed({ scannerItems: items, shardOutputs: [{ records: mixedRecords, seasonDead: {} }], now, minCleanPositiveAt: MIN_CLEAN_FEED_OK_AT });
    const resMixed = applyOutageValve({
        feed: rawMixed, scannerItems: items, outputs: [{ records: mixedRecords, seasonDead: {} }], now, maxNewHiddenShare: 0.08, minCleanPositiveAt: MIN_CLEAN_FEED_OK_AT
    });
    assert.ok(resMixed.anomaly, 'unexpected 403 wave trips the outage valve');
    assert.equal(resMixed.feed.items.length, 975, 'unexpected 403s restored, while all 25 proxy-427 titles remain hidden');
    assert.equal(resMixed.feed.hidden.length, 25);
    assert.ok(resMixed.feed.hidden.every(h => h.reason === 'proxy-427'));

    // 3. Hygiene floor refuses to resurrect purged titles from previousItems using pre-fix positive feed-state records
    const purgedPrev = { id: 9999, media_type: 'tv', name: 'Purged Show', popularity: 50, availability_at: MIN_CLEAN_FEED_OK_AT - 3600000, verified_v: 3 };
    const cleanScan = { id: 550, media_type: 'movie', title: 'Fight Club', popularity: 80, availability_at: now - 10000, verified_v: 4 };
    const hygieneFeed = buildFeed({
        scannerItems: [cleanScan],
        previousItems: [purgedPrev],
        previousState: {
            records: {
                'tv:9999': { ok: true, at: MIN_CLEAN_FEED_OK_AT - 1000 },
                'movie:550': { ok: false, at: MIN_CLEAN_FEED_OK_AT - 50000, reason: 'cdn-404' }
            }
        },
        now,
        minCleanPositiveAt: MIN_CLEAN_FEED_OK_AT
    });
    assert.deepEqual(hygieneFeed.items.map(i => i.id), [550], 'pre-fix positive record cannot carry over a purged title');
    assert.equal(hygieneFeed.carried, 0);
});
