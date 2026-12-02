// Rotation vibe data: looks up how songs sound (ReccoBeats) and how listeners tag them (Last.fm).
// Deploy in Supabase → Edge Functions → Deploy a new function → name it "vibe-data", paste this file.
// Leave "Enforce JWT verification" ON, so only people signed in to Rotation can use it.
// Sound data needs no key. Last.fm tags are optional and need the secret LASTFM_API_KEY (a paid Last.fm Pro plan).
const LASTFM = Deno.env.get('LASTFM_API_KEY') ?? '';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

async function lastfm(method: string, params: Record<string, string>) {
  const q = new URLSearchParams({ method, api_key: LASTFM, format: 'json', autocorrect: '1', ...params });
  const r = await fetch('https://ws.audioscrobbler.com/2.0/?' + q);
  if (!r.ok) return [];
  const j = await r.json().catch(() => ({}));
  const tags = j?.toptags?.tag ?? [];
  return (Array.isArray(tags) ? tags : [tags]).filter((t: any) => t?.name).map((t: any) => [String(t.name), Number(t.count) || 0]);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const body = await req.json().catch(() => ({}));

  if (body.src === 'recco') {
    const ids = (body.ids ?? []).filter((x: unknown) => typeof x === 'string' && /^[A-Za-z0-9]{22}$/.test(x)).slice(0, 40);
    if (!ids.length) return json({ content: [] });
    const r = await fetch('https://api.reccobeats.com/v1/audio-features?ids=' + ids.join(','));
    const j = await r.json().catch(() => ({}));
    return r.ok ? json(j) : json({ error: 'ReccoBeats returned ' + r.status }, 502);
  }

  if (body.src === 'lastfm') {
    if (!LASTFM) return json({ error: 'Add the LASTFM_API_KEY secret in Supabase.' }, 500);
    const items = (body.items ?? []).slice(0, 20);
    const artistCache = new Map<string, unknown[]>();
    const tags = [];
    for (const it of items) {
      const artist = String(it?.artist ?? '').slice(0, 200), track = String(it?.track ?? '').slice(0, 200);
      let t = artist && track ? await lastfm('track.gettoptags', { artist, track }) : [];
      if (t.filter((x: any) => x[1] >= 5).length < 3 && artist) {
        if (!artistCache.has(artist)) artistCache.set(artist, await lastfm('artist.gettoptags', { artist }));
        t = [...t, ...(artistCache.get(artist) as any[])];
      }
      tags.push(t.filter((x: any) => x[1] >= 5).slice(0, 12));
    }
    return json({ tags });
  }

  return json({ error: 'Unknown request' }, 400);
});
