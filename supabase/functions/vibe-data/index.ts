// Rotation vibe data: how songs sound (ReccoBeats), tempo and 30-second previews (Deezer, then Apple iTunes),
// genres Spotify lacks (MusicBrainz, then Deezer, then iTunes), and optional Last.fm tags.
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

  // Deezer: find each song, then read its tempo (bpm), loudness (gain) and 30-second preview link
  if (body.src === 'deezer') {
    const items = (body.items ?? []).slice(0, 10);
    const norm = (x: string) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const results = [];
    for (const it of items) {
      try {
        const artist = String(it?.artist ?? '').slice(0, 200), track = String(it?.track ?? '').slice(0, 200);
        const q = `artist:"${artist.replace(/"/g, '')}" track:"${track.replace(/"/g, '')}"`;
        let r = await fetch('https://api.deezer.com/search?limit=5&q=' + encodeURIComponent(q));
        let j = await r.json().catch(() => ({}));
        let hits = j?.data ?? [];
        if (!hits.length) { r = await fetch('https://api.deezer.com/search?limit=5&q=' + encodeURIComponent(artist + ' ' + track)); j = await r.json().catch(() => ({})); hits = j?.data ?? []; }
        const hit = hits.find((h: any) => norm(h?.artist?.name).includes(norm(artist).split(' ')[0]) && norm(h?.title).startsWith(norm(track).slice(0, 6))) ?? null;
        if (!hit) { results.push(null); continue; }
        const d = await (await fetch('https://api.deezer.com/track/' + hit.id)).json().catch(() => ({}));
        results.push({ id: hit.id, bpm: Number(d?.bpm) || 0, gain: Number(d?.gain) || null, preview: d?.preview || hit.preview || '' });
      } catch { results.push(null); }
    }
    return json({ results });
  }

  // Genres for artists Spotify has none for: MusicBrainz first, then Deezer's album genres
  if (body.src === 'genres') {
    const names = (body.artists ?? []).slice(0, 8).map((x: unknown) => String(x ?? '').slice(0, 200));
    const n = (x: string) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const results = [];
    for (const name of names) {
      let out: { genres: string[]; src: string } | null = null;
      try {
        const r = await fetch('https://musicbrainz.org/ws/2/artist/?fmt=json&limit=3&query=' + encodeURIComponent(`artist:"${name.replace(/"/g, '')}"`),
          { headers: { 'User-Agent': 'Rotation/1.0 (personal music app)', Accept: 'application/json' } });
        const j = await r.json().catch(() => ({}));
        const a = (j?.artists ?? []).find((x: any) => n(x?.name) === n(name) && (x?.tags ?? []).length);
        if (a) {
          const g = (a.tags as any[]).filter((t) => t?.name && (t.count ?? 0) >= 1).sort((p, q) => (q.count ?? 0) - (p.count ?? 0)).slice(0, 6).map((t) => String(t.name).toLowerCase());
          if (g.length) out = { genres: g, src: 'musicbrainz' };
        }
      } catch { /* try Deezer */ }
      if (!out) {
        try {
          const s = await (await fetch('https://api.deezer.com/search/artist?limit=3&q=' + encodeURIComponent(name))).json();
          const art = (s?.data ?? []).find((x: any) => n(x?.name) === n(name));
          if (art) {
            const top = await (await fetch(`https://api.deezer.com/artist/${art.id}/top?limit=3`)).json();
            const genres = new Set<string>();
            for (const t of (top?.data ?? []).slice(0, 2)) {
              const al = await (await fetch('https://api.deezer.com/album/' + t?.album?.id)).json().catch(() => ({}));
              (al?.genres?.data ?? []).forEach((g: any) => String(g?.name || '').split('/').forEach((p) => { const v = p.trim().toLowerCase(); if (v) genres.add(v); }));
            }
            if (genres.size) out = { genres: [...genres].slice(0, 6), src: 'deezer' };
          }
        } catch { /* nothing found */ }
      }
      if (!out) {
        try {
          const it = await (await fetch('https://itunes.apple.com/search?entity=musicArtist&limit=5&term=' + encodeURIComponent(name))).json();
          const a = (it?.results ?? []).find((x: any) => n(x?.artistName) === n(name));
          if (a?.primaryGenreName) out = { genres: String(a.primaryGenreName).split('/').map((p) => p.trim().toLowerCase()).filter(Boolean), src: 'itunes' };
        } catch { /* nothing found */ }
      }
      results.push(out);
      await sleep(1100); // MusicBrainz allows about one request per second
    }
    return json({ results });
  }

  // Apple's iTunes catalog: genre and a 30-second preview for each song
  if (body.src === 'itunes') {
    const items = (body.items ?? []).slice(0, 10);
    const n = (x: string) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const results = [];
    for (const it of items) {
      try {
        const artist = String(it?.artist ?? '').slice(0, 200), track = String(it?.track ?? '').slice(0, 200);
        const r = await fetch('https://itunes.apple.com/search?media=music&entity=song&limit=10&term=' + encodeURIComponent(artist + ' ' + track));
        const j = await r.json().catch(() => ({}));
        const hit = (j?.results ?? []).find((h: any) => n(h?.artistName).includes(n(artist).split(' ')[0]) && n(h?.trackName).startsWith(n(track).slice(0, 6))) ?? null;
        results.push(hit ? { genre: hit.primaryGenreName || null, preview: hit.previewUrl || '' } : null);
      } catch { results.push(null); }
    }
    return json({ results });
  }

  // Pass a Deezer preview through, so the app can listen to it
  if (body.src === 'preview') {
    let u: URL;
    try { u = new URL(String(body.url)); } catch { return json({ error: 'Bad link' }, 400); }
    if (u.protocol !== 'https:' || !/(^|\.)(dzcdn\.net|mzstatic\.com|itunes\.apple\.com)$/.test(u.hostname)) return json({ error: 'Only Deezer or Apple previews' }, 400);
    const r = await fetch(u);
    if (!r.ok) return json({ error: 'Preview returned ' + r.status }, 502);
    return new Response(await r.arrayBuffer(), { headers: { ...cors, 'Content-Type': 'application/octet-stream' } });
  }

  return json({ error: 'Unknown request' }, 400);
});
