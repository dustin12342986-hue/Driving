/* Arriving server (Cloudflare Worker + KV)

   1. Police reports, shared between everyone using your Arriving, kept 1 hour.
   2. Routing and address search through openrouteservice, using YOUR key,
      which is stored as a hidden Cloudflare secret (ORS_KEY).
   3. Speechify voices, using YOUR key, stored as a hidden secret (SPEECHIFY_KEY).

   Only pages from ALLOWED_ORIGINS may use it, so other websites can't spend
   your quotas. Nothing personal is stored: reports keep a rounded spot and time.

   Endpoints
     POST /report                 { lat, lng, type:"police" }
     GET  /reports?lat=&lng=&r=   reports from the last hour within r meters
     POST /ors/directions         openrouteservice driving directions (geojson)
     GET  /geo/search?text=...    openrouteservice address search
     POST /tt/route/<a>:<b>       TomTom live traffic for a route (secret TOMTOM_KEY)
     POST /tts/speech             Speechify text to speech
     GET  /tts/voices             Speechify voice list
*/
const ALLOWED_ORIGINS = ['https://dustin12342986-hue.github.io'];
const TTL_SECONDS = 3600;
const TYPES = ['police'];
const ORS = 'https://api.heigit.org/openrouteservice';
const GEO = 'https://api.heigit.org/pelias/v1';
const SPEECHIFY = 'https://api.speechify.ai/v1';

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
function allowed(origin) {
  return ALLOWED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || '');
}
function meters(a, b) {
  const r = Math.PI / 180, dl = (b[0] - a[0]) * r, dg = (b[1] - a[1]) * r;
  const x = Math.sin(dl / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dg / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(x));
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = corsHeaders(allowed(origin) ? origin : ALLOWED_ORIGINS[0]);
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors } });
    const relay = async (res) => {
      const h = new Headers(cors);
      h.set('Content-Type', res.headers.get('Content-Type') || 'application/json');
      return new Response(res.body, { status: res.status, headers: h });
    };

    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === '/' || path === '') return json({ ok: true, app: 'Arriving server' });
    if (!allowed(origin)) return json({ error: 'not allowed' }, 403);

    /* ---------- police reports ---------- */
    if (path === '/report' && req.method === 'POST') {
      let b;
      try { b = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const lat = Number(b.lat), lng = Number(b.lng), type = String(b.type || 'police');
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || !TYPES.includes(type))
        return json({ error: 'bad report' }, 400);
      const t = Date.now();
      const meta = { lat: Math.round(lat * 1e4) / 1e4, lng: Math.round(lng * 1e4) / 1e4, type, t };
      await env.REPORTS.put(`r:${t}:${Math.random().toString(36).slice(2, 8)}`, '', { expirationTtl: TTL_SECONDS, metadata: meta });
      return json({ ok: true });
    }
    if (path === '/reports' && req.method === 'GET') {
      const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'));
      const radius = Math.min(80000, Number(url.searchParams.get('r')) || 40000);
      const now = Date.now(), out = [];
      let cursor;
      do {
        const page = await env.REPORTS.list({ prefix: 'r:', cursor, limit: 1000 });
        for (const k of page.keys) {
          const m = k.metadata;
          if (!m || now - m.t > TTL_SECONDS * 1000) continue;
          if (Number.isFinite(lat) && Number.isFinite(lng) && meters([lat, lng], [m.lat, m.lng]) > radius) continue;
          out.push(m);
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return json({ reports: out });
    }

    /* ---------- routing (openrouteservice) ---------- */
    if (path === '/ors/directions' && req.method === 'POST') {
      if (!env.ORS_KEY) return json({ error: 'routing key not set on server' }, 503);
      const body = await req.text();
      if (body.length > 20000) return json({ error: 'too big' }, 413);
      const res = await fetch(`${ORS}/v2/directions/driving-car/geojson`, {
        method: 'POST',
        headers: { 'Authorization': env.ORS_KEY, 'Content-Type': 'application/json', 'Accept': 'application/geo+json, application/json' },
        body,
      });
      return relay(res);
    }
    if (path === '/geo/search' && req.method === 'GET') {
      if (!env.ORS_KEY) return json({ error: 'routing key not set on server' }, 503);
      const q = new URLSearchParams(url.search);
      q.delete('api_key');
      q.set('api_key', env.ORS_KEY);
      return relay(await fetch(`${GEO}/search?${q.toString()}`));
    }

    /* ---------- TomTom search ---------- */
    if (path.startsWith('/tt/search/') && req.method === 'GET') {
      if (!env.TOMTOM_KEY) return json({ error: 'traffic key not set on server' }, 503);
      const term = path.slice('/tt/search/'.length);
      if (term.length > 300) return json({ error: 'too long' }, 413);
      const q = new URLSearchParams(url.search); q.delete('key'); q.set('key', env.TOMTOM_KEY);
      return relay(await fetch(`https://api.tomtom.com/search/2/search/${term}.json?${q.toString()}`));
    }

    /* ---------- TomTom live traffic ---------- */
    if (path.startsWith('/tt/route/') && req.method === 'POST') {
      if (!env.TOMTOM_KEY) return json({ error: 'traffic key not set on server' }, 503);
      const loc = path.slice('/tt/route/'.length);
      if (!/^[-0-9.,:]+$/.test(loc)) return json({ error: 'bad locations' }, 400);
      const body = await req.text();
      if (body.length > 20000) return json({ error: 'too long' }, 413);
      const q = new URLSearchParams(url.search); q.delete('key'); q.set('key', env.TOMTOM_KEY);
      return relay(await fetch(`https://api.tomtom.com/routing/1/calculateRoute/${loc}/json?${q.toString()}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body }));
    }

    /* ---------- Speechify voices ---------- */
    if (path === '/tts/speech' && req.method === 'POST') {
      if (!env.SPEECHIFY_KEY) return json({ error: 'Speechify key not set on server' }, 503);
      const body = await req.text();
      if (body.length > 4000) return json({ error: 'too long' }, 413);
      const res = await fetch(`${SPEECHIFY}/audio/speech`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${env.SPEECHIFY_KEY}`, 'Content-Type': 'application/json' },
        body,
      });
      return relay(res);
    }
    if (path === '/tts/voices' && req.method === 'GET') {
      if (!env.SPEECHIFY_KEY) return json({ error: 'Speechify key not set on server' }, 503);
      const q = new URLSearchParams(url.search);
      return relay(await fetch(`${SPEECHIFY}/voices?${q.toString()}`, { headers: { 'Authorization': `Bearer ${env.SPEECHIFY_KEY}` } }));
    }

    return json({ error: 'not found' }, 404);
  },
};
