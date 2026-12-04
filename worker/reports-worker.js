/* Arriving shared reports server (Cloudflare Worker + KV).
   Stores police reports for one hour so everyone using your Arriving app
   can see them. Nothing personal is stored: only a rounded location and time.

   Endpoints
     POST /report            body: { "lat": 32.93, "lng": -97.08, "type": "police" }
     GET  /reports?lat=&lng=&r=40000   reports within r meters (max 80 km) from the last hour
*/
const TTL_SECONDS = 3600;
const TYPES = ['police'];

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors } });

function meters(a, b) {
  const r = Math.PI / 180, dl = (b[0] - a[0]) * r, dg = (b[1] - a[1]) * r;
  const x = Math.sin(dl / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dg / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(x));
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url);

    if (url.pathname === '/report' && req.method === 'POST') {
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

    if (url.pathname === '/reports' && req.method === 'GET') {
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

    return json({ ok: true, app: 'Arriving reports' });
  },
};
