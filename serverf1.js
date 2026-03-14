const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const https = require('https');
const http  = require('http');

const PORT       = process.env.PORT || 7000;
const YT_API_KEY = process.env.YT_API_KEY || '';

// ─── Constants ────────────────────────────────────────────────────────────────
const DLHD_BASE     = 'https://dlhd.sx';
const DLHD_SCHEDULE = `${DLHD_BASE}/schedule/schedule-generated.json`;
const DLHD_REFERER  = 'https://dlhd.sx/';
const DLHD_ORIGIN   = 'https://dlhd.sx';
const UA            = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36';

// Official F1 YouTube channel ID
const F1_YT_CHANNEL = 'UCB_qr75-ydFVKSF9Dmo6izg';

const CACHE_TTL     = 20 * 60 * 1000; // 20 min
const YT_CACHE_TTL  = 30 * 60 * 1000; // 30 min
const STREAM_TTL    =  5 * 60 * 1000; // 5 min

// ─── Caches ───────────────────────────────────────────────────────────────────
let scheduleCache = null, scheduleTime = 0;
let calendarCache = null, calendarTime = 0;
let ytCache = new Map();   // catalogId → { items, time }
const streamCache = new Map();

// ─── HTTP helper ──────────────────────────────────────────────────────────────
function fetchJSON(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    let data = '';
    const req = client.get(url, {
      timeout: 15000,
      headers: { 'User-Agent': UA, 'Accept': '*/*', 'Referer': DLHD_REFERER, ...extraHeaders },
    }, res => {
      if ([301,302,307,308].includes(res.statusCode) && res.headers.location) {
        const next = res.headers.location.startsWith('http')
          ? res.headers.location : new URL(res.headers.location, url).href;
        resolve(fetchJSON(next, extraHeaders)); return;
      }
      res.on('data', c => data += c);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch(e) { resolve(null); } });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function fetchText(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    let data = '';
    const req = client.get(url, {
      timeout: 15000,
      headers: { 'User-Agent': UA, ...extraHeaders },
    }, res => {
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

// ─── F1 Calendar from OpenF1 API (free, official data) ───────────────────────
async function getCalendar() {
  if (calendarCache && Date.now() - calendarTime < CACHE_TTL) return calendarCache;
  try {
    // OpenF1 gives us all sessions for the current year
    const year = new Date().getFullYear();
    const data = await fetchJSON(`https://api.openf1.org/v1/meetings?year=${year}`);
    if (!Array.isArray(data)) throw new Error('bad response');

    calendarCache = data.map(meeting => ({
      id:          `f1:race:${meeting.meeting_key}`,
      type:        'tv',
      name:        `🏎️ ${meeting.meeting_name}`,
      poster:      `https://placehold.co/300x450/cc0000/ffffff/png?text=${encodeURIComponent(meeting.meeting_name?.slice(0,20) || 'F1')}`,
      posterShape: 'poster',
      background:  null,
      genres:      ['🏎️ F1 Race Weekend'],
      description: `📍 ${meeting.location}, ${meeting.country_name}\n🗓 ${meeting.date_start?.slice(0,10) || ''}\n\n${meeting.meeting_name} — ${year} Formula 1 Season`,
      releaseInfo: meeting.date_start?.slice(0,4) || String(year),
      _meetingKey: meeting.meeting_key,
      _name:       meeting.meeting_name,
      _location:   meeting.location,
      _country:    meeting.country_name,
      _date:       meeting.date_start,
    }));

    // Sort by date
    calendarCache.sort((a, b) => (a._date || '').localeCompare(b._date || ''));
    calendarTime = Date.now();
    console.log(`[calendar] ${calendarCache.length} F1 meetings loaded`);
  } catch(e) {
    console.warn('[calendar] OpenF1 failed:', e.message);
    if (!calendarCache) calendarCache = [];
  }
  return calendarCache;
}

// ─── DLHD schedule — extract F1 live channels ────────────────────────────────
async function getLiveF1() {
  if (scheduleCache && Date.now() - scheduleTime < CACHE_TTL) return scheduleCache;
  try {
    const json = await fetchJSON(DLHD_SCHEDULE);
    const f1Events = [];
    const seen = new Set();

    for (const [day, events] of Object.entries(json || {})) {
      if (!Array.isArray(events)) continue;
      for (const ev of events) {
        const title = (ev.event || ev.title || '').toLowerCase();
        if (!title.includes('formula') && !title.includes(' f1') && !title.includes('grand prix') && !title.includes('qualifying') && !title.includes('practice')) continue;

        const allChs = [...(ev.channels || []), ...(ev.channels2 || [])];
        for (const ch of allChs) {
          const channelId = String(ch.channel_id || ch.id || '');
          if (!channelId) continue;
          const id = `f1:live:${channelId}`;
          if (seen.has(id)) continue;
          seen.add(id);

          f1Events.push({
            id,
            type:        'tv',
            name:        `🔴 LIVE: ${ev.event || ev.title}`,
            poster:      `https://placehold.co/300x450/cc0000/ffffff/png?text=F1+LIVE`,
            posterShape: 'poster',
            genres:      ['🔴 Live Now'],
            description: `📺 ${ch.channel_name || ''}\n🗓 ${day}${ev.time ? '  ⏰ ' + ev.time : ''}`,
            _channelId:  channelId,
            _channelName: ch.channel_name || '',
          });
        }
      }
    }

    scheduleCache = f1Events;
    scheduleTime  = Date.now();
    console.log(`[live] ${f1Events.length} live F1 events found`);
  } catch(e) {
    console.warn('[live] DLHD failed:', e.message);
    if (!scheduleCache) scheduleCache = [];
  }
  return scheduleCache;
}

// ─── YouTube search for F1 content ───────────────────────────────────────────
async function searchYT(query, maxResults = 20, publishedAfterDays = 30) {
  if (!YT_API_KEY) return [];
  const after = new Date(Date.now() - publishedAfterDays * 24 * 60 * 60 * 1000).toISOString();
  const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&q=${encodeURIComponent(query)}&maxResults=${maxResults}&order=date&publishedAfter=${after}&key=${YT_API_KEY}`;
  try {
    const data = await fetchJSON(url);
    return data?.items?.filter(i => i.id?.videoId) || [];
  } catch(e) {
    console.warn(`[yt] "${query}" failed:`, e.message);
    return [];
  }
}

async function getYTCatalog(catalogId, queries, days = 30) {
  const cached = ytCache.get(catalogId);
  if (cached && Date.now() - cached.time < YT_CACHE_TTL) return cached.items;

  const results = await Promise.allSettled(queries.map(q => searchYT(q, 15, days)));
  const seen = new Set();
  const items = [];

  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const item of r.value) {
      const vid = item.id?.videoId;
      if (!vid || seen.has(vid)) continue;
      seen.add(vid);
      const snippet = item.snippet;
      const title   = snippet.title || '';
      const lower   = title.toLowerCase();

      // Quality filter
      if (lower.includes('reaction') || lower.includes('podcast') || lower.includes('fantasy')) continue;

      items.push({
        id:          `f1:yt:${vid}`,
        type:        'tv',
        name:        title,
        poster:      snippet.thumbnails?.high?.url || `https://img.youtube.com/vi/${vid}/hqdefault.jpg`,
        posterShape: 'landscape',
        background:  `https://img.youtube.com/vi/${vid}/maxresdefault.jpg`,
        genres:      ['Formula 1'],
        description: `📺 ${snippet.channelTitle || ''}\n🗓 ${snippet.publishedAt?.slice(0,10) || ''}\n\n${snippet.description?.slice(0,200) || ''}`,
        releaseInfo: snippet.publishedAt?.slice(0,4) || '',
        _videoId:    vid,
      });
    }
  }

  // Sort newest first
  items.sort((a,b) => (b.releaseInfo || '').localeCompare(a.releaseInfo || ''));
  ytCache.set(catalogId, { items, time: Date.now() });
  console.log(`[yt] ${catalogId}: ${items.length} videos`);
  return items;
}

// ─── Resolve DLHD stream ──────────────────────────────────────────────────────
async function resolveDLHDStream(channelId) {
  const cached = streamCache.get(channelId);
  if (cached && Date.now() < cached.exp) return cached.urls;

  const urls = [];
  for (const path of ['/stream/', '/cast/', '/watch/']) {
    try {
      const html = await fetchText(`${DLHD_BASE}${path}stream-${channelId}.php`);
      const matches = html.match(/['"]([^'"]*\.m3u8[^'"]*)['"]/g) || [];
      for (const m of matches) {
        const u = m.replace(/['"]/g, '');
        if (u.startsWith('http') && !urls.includes(u)) urls.push(u);
      }
      if (urls.length) break;
    } catch(e) {}
  }

  if (!urls.length) {
    urls.push(
      `${DLHD_BASE}/hls/stream${channelId}/index.m3u8`,
      `https://top.leblivehdplay.ru/hls/stream${channelId}/index.m3u8`,
    );
  }

  const result = urls.slice(0, 3);
  streamCache.set(channelId, { urls: result, exp: Date.now() + STREAM_TTL });
  return result;
}

// ─── Manifest ─────────────────────────────────────────────────────────────────
const builder = new addonBuilder({
  id:          'com.f1dedicated.stremio',
  version:     '1.0.0',
  name:        '🏎️ F1 Hub',
  description: 'Everything Formula 1 in one addon. Full race calendar, live race streams, race replays, qualifying highlights, onboard clips, team radio & more.',
  logo:        'https://placehold.co/256x256/cc0000/ffffff/png?text=F1',
  resources:   ['catalog', 'meta', 'stream'],
  types:       ['tv'],
  idPrefixes:  ['f1:'],
  catalogs: [
    { type: 'tv', id: 'f1_live',       name: '🔴 F1 Live — On Now',         extra: [] },
    { type: 'tv', id: 'f1_calendar',   name: '📅 F1 2026 Race Calendar',     extra: [] },
    { type: 'tv', id: 'f1_highlights', name: '🎬 Race Highlights',           extra: [{ name: 'search' }] },
    { type: 'tv', id: 'f1_qualifying', name: '⏱️ Qualifying Highlights',     extra: [{ name: 'search' }] },
    { type: 'tv', id: 'f1_onboard',    name: '🎥 Onboard Cameras',           extra: [{ name: 'search' }] },
    { type: 'tv', id: 'f1_teamradio',  name: '📻 Team Radio Moments',        extra: [{ name: 'search' }] },
    { type: 'tv', id: 'f1_crashes',    name: '💥 Incidents & Crashes',       extra: [{ name: 'search' }] },
    { type: 'tv', id: 'f1_classic',    name: '🏆 Classic Races',             extra: [{ name: 'search' }] },
  ],
  behaviorHints: { adult: false, p2p: false },
});

// ─── Catalog handler ──────────────────────────────────────────────────────────
builder.defineCatalogHandler(async ({ type, id, extra }) => {
  if (type !== 'tv') return { metas: [] };

  let items = [];

  if (id === 'f1_live') {
    items = await getLiveF1();
  } else if (id === 'f1_calendar') {
    items = await getCalendar();
  } else if (id === 'f1_highlights') {
    items = await getYTCatalog('highlights', [
      'formula 1 race highlights 2025', 'f1 grand prix highlights',
      'formula 1 race review 2025', 'f1 race recap 2025',
    ], 60);
  } else if (id === 'f1_qualifying') {
    items = await getYTCatalog('qualifying', [
      'f1 qualifying highlights 2025', 'formula 1 qualifying session 2025',
      'f1 pole position lap 2025',
    ], 60);
  } else if (id === 'f1_onboard') {
    items = await getYTCatalog('onboard', [
      'f1 onboard camera 2025', 'formula 1 onboard lap 2025',
      'f1 cockpit camera 2025', 'f1 onboard highlights',
    ], 90);
  } else if (id === 'f1_teamradio') {
    items = await getYTCatalog('teamradio', [
      'f1 team radio 2025', 'formula 1 funny team radio',
      'f1 best team radio moments', 'formula 1 driver radio compilation',
    ], 90);
  } else if (id === 'f1_crashes') {
    items = await getYTCatalog('crashes', [
      'f1 crash 2025', 'formula 1 incident 2025',
      'f1 safety car 2025', 'formula 1 accident highlights 2025',
    ], 90);
  } else if (id === 'f1_classic') {
    items = await getYTCatalog('classic', [
      'formula 1 classic race full', 'f1 legendary race',
      'greatest f1 race ever', 'f1 throwback race',
    ], 365);
  }

  if (extra?.search) {
    const q = extra.search.toLowerCase();
    items = items.filter(i =>
      i.name.toLowerCase().includes(q) || (i.description || '').toLowerCase().includes(q)
    );
  }

  return {
    metas: items.slice(0, 150).map(i => ({
      id: i.id, type: 'tv', name: i.name,
      poster: i.poster, posterShape: i.posterShape || 'poster',
      genres: i.genres, description: i.description,
    })),
  };
});

// ─── Meta handler ─────────────────────────────────────────────────────────────
builder.defineMetaHandler(async ({ type, id }) => {
  if (type !== 'tv' || !id.startsWith('f1:')) return { meta: null };

  // Calendar race
  if (id.startsWith('f1:race:')) {
    const calendar = await getCalendar();
    const ev = calendar.find(e => e.id === id);
    if (!ev) return { meta: null };
    return { meta: ev };
  }

  // YouTube video
  if (id.startsWith('f1:yt:')) {
    const videoId = id.replace('f1:yt:', '');
    // Find in any yt catalog cache
    for (const [, cached] of ytCache) {
      const item = cached.items?.find(i => i._videoId === videoId);
      if (item) return { meta: item };
    }
    return { meta: null };
  }

  // Live event
  if (id.startsWith('f1:live:')) {
    const live = await getLiveF1();
    const ev   = live.find(e => e.id === id);
    if (!ev) return { meta: null };
    return { meta: ev };
  }

  return { meta: null };
});

// ─── Stream handler ───────────────────────────────────────────────────────────
builder.defineStreamHandler(async ({ type, id }) => {
  if (type !== 'tv' || !id.startsWith('f1:')) return { streams: [] };

  // YouTube streams
  if (id.startsWith('f1:yt:')) {
    const videoId = id.replace('f1:yt:', '');
    return {
      streams: [
        { url: `https://www.youtube.com/watch?v=${videoId}`, name: 'YouTube', title: '▶ Watch on YouTube', behaviorHints: { notWebReady: false } },
        { url: `https://invidious.io/watch?v=${videoId}`,   name: 'Invidious', title: '▶ Invidious (backup)', behaviorHints: { notWebReady: false } },
      ],
    };
  }

  // Live DLHD streams
  if (id.startsWith('f1:live:')) {
    const channelId = id.replace('f1:live:', '');
    const hlsUrls   = await resolveDLHDStream(channelId);
    const streams   = hlsUrls.map((url, i) => ({
      url,
      name:  i === 0 ? 'DLHD HD' : `DLHD Alt ${i}`,
      title: '🔴 F1 Live Stream',
      behaviorHints: {
        notWebReady: false,
        headers: { 'Referer': DLHD_REFERER, 'Origin': DLHD_ORIGIN, 'User-Agent': UA },
      },
    }));
    streams.push({
      url:   `${DLHD_BASE}/stream/stream-${channelId}.php`,
      name:  'DLHD Player',
      title: '🌐 Open in player',
      behaviorHints: { notWebReady: true },
    });
    return { streams };
  }

  // Calendar race — search YouTube for full race replay
  if (id.startsWith('f1:race:')) {
    const calendar = await getCalendar();
    const ev = calendar.find(e => e.id === id);
    if (!ev) return { streams: [] };
    const query = `${ev._name} ${ev.releaseInfo} full race formula 1`;
    const vids  = await searchYT(query, 5, 365);
    return {
      streams: vids.map(v => ({
        url:   `https://www.youtube.com/watch?v=${v.id.videoId}`,
        name:  'YouTube',
        title: v.snippet.title?.slice(0, 60) || 'Race Replay',
        behaviorHints: { notWebReady: false },
      })),
    };
  }

  return { streams: [] };
});

// ─── Start ────────────────────────────────────────────────────────────────────
serveHTTP(builder.getInterface(), { port: PORT });
console.log(`\n✅ F1 Hub addon running → port ${PORT}`);
console.log(`📺 Install: http://localhost:${PORT}/manifest.json\n`);
if (!YT_API_KEY) console.warn('⚠️  YT_API_KEY not set — YouTube catalogs will be empty.\n');

// Pre-warm
Promise.allSettled([getCalendar(), getLiveF1()]).then(() => console.log('[boot] pre-warmed'));
