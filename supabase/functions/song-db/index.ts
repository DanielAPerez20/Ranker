// Rotation song database: finds genres, sub-genres and sound for songs from many free sources,
// saves everything in your own Supabase tables (song_info, artist_info), and keeps filling them in
// from a to-do list (song_queue) every minute, even when the app is closed.
//
// Deploy in Supabase → Edge Functions → Deploy a new function → name it "song-db", paste this file,
// and turn OFF "Enforce JWT verification" (the minute-by-minute job can't sign in; the function checks
// sign-ins itself for anything that isn't the job).
//
// Works with no keys: MusicBrainz, Wikidata, AcousticBrainz, ReccoBeats, Deezer, Apple iTunes.
// Optional free keys (Edge Functions → Secrets) make it better:
//   DISCOGS_TOKEN       discogs.com → Settings → Developers → Generate token (detailed styles like "UK Garage")
//   FREQBLOG_API_KEY    freqblog.com (free tier) → energy, mood, danceability for newer songs
//   GETSONGBPM_API_KEY  getsongbpm.com/api (free, app must link back to them; Rotation does) → tempo
//   ANTHROPIC_API_KEY   the same key as the vibe helper → last resort for anything still missing
const SB_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const DISCOGS = Deno.env.get('DISCOGS_TOKEN') ?? '';
const FREQ = Deno.env.get('FREQBLOG_API_KEY') ?? '';
const GSB = Deno.env.get('GETSONGBPM_API_KEY') ?? '';
const ANTH = Deno.env.get('ANTHROPIC_API_KEY') ?? '';
const AI_MODEL = Deno.env.get('SONGDB_MODEL') || 'claude-haiku-5-5';
const UA = 'Rotation/1.0 (personal music app; https://danielaperez20.github.io/Ranker/)';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const n = (x: unknown) => String(x ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const clamp = (x: number) => Math.max(0, Math.min(1, x));
// "Song (feat. X) - 2011 Remaster" → "Song"
const cleanTitle = (t: string) => t.replace(/\s*[\(\[][^)\]]*(feat|with|remaster|version|edit|mix|live|mono|stereo)[^)\]]*[\)\]]/gi, '')
  .replace(/\s+-\s+.*(remaster|version|edit|live|mix|mono|stereo).*$/i, '').trim() || t;
const JUNK = /^(seen live|favorites?|favourite|my |albums? i own|\d{2,4}s?$|under \d|male vocalists?|female vocalists?|spotify|beautiful|awesome|love|cool|good|best)/;
const cleanTags = (xs: string[]) => [...new Set(xs.map((x) => String(x).toLowerCase().trim()).filter((x) => x && x.length < 40 && !JUNK.test(x)))];

async function getJSON(url: string, headers: Record<string, string> = {}, ms = 12000) {
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, signal: ctl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(tm); }
}

// ---- your own database (Supabase tables) ----
const dbHeaders = () => SB_KEY.startsWith('sb_') ? { apikey: SB_KEY } : { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY };
async function db(path: string, init: RequestInit = {}) {
  if (!SB_URL || !SB_KEY) return null;
  try {
    const r = await fetch(SB_URL + '/rest/v1/' + path, { ...init, headers: { ...dbHeaders(), 'Content-Type': 'application/json', ...(init.headers as Record<string, string> ?? {}) } });
    if (!r.ok) return null;
    const t = await r.text();
    return t ? JSON.parse(t) : true;
  } catch { return null; }
}
const inList = (keys: string[]) => '(' + keys.map((k) => '"' + k.replace(/["\\]/g, '') + '"').join(',') + ')';
async function userFrom(req: Request) {
  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ') || !SB_URL) return null;
  try {
    const r = await fetch(SB_URL + '/auth/v1/user', { headers: { apikey: SB_KEY, Authorization: auth } });
    if (!r.ok) return null;
    return (await r.json())?.id ?? null;
  } catch { return null; }
}

// ---- sources ----
type Feat = { energy?: number | null; valence?: number | null; danceability?: number | null; acousticness?: number | null; speechiness?: number | null; tempo?: number | null };

async function discogs(artist: string, title: string) {
  if (!DISCOGS) return null;
  const h = { Authorization: 'Discogs token=' + DISCOGS };
  for (const type of ['master', 'release']) {
    const q = new URLSearchParams({ type, artist, track: cleanTitle(title), per_page: '5' });
    const j = await getJSON('https://api.discogs.com/database/search?' + q, h);
    const hit = (j?.results ?? []).find((r: any) => (r.style?.length || r.genre?.length));
    if (hit) return { genres: cleanTags([...(hit.style ?? []), ...(hit.genre ?? [])]), src: 'discogs' };
  }
  return null;
}

async function musicbrainz(artist: string, title: string) {
  const q = `recording:"${cleanTitle(title).replace(/"/g, '')}" AND artist:"${artist.replace(/"/g, '')}"`;
  const j = await getJSON('https://musicbrainz.org/ws/2/recording?fmt=json&limit=5&query=' + encodeURIComponent(q));
  const rec = (j?.recordings ?? []).find((r: any) => (r.score ?? 0) >= 85 && (r['artist-credit'] ?? []).some((c: any) => n(c?.name || c?.artist?.name).includes(n(artist).split(' ')[0])));
  if (!rec) return null;
  const tags = (rec.tags ?? []).sort((a: any, b: any) => (b.count ?? 0) - (a.count ?? 0)).map((t: any) => t.name);
  let rg: string[] = [];
  const rgid = rec.releases?.[0]?.['release-group']?.id;
  if (rgid) {
    await sleep(1050); // MusicBrainz allows about one request a second
    const g = await getJSON(`https://musicbrainz.org/ws/2/release-group/${rgid}?fmt=json&inc=genres+tags`);
    rg = [...(g?.genres ?? []), ...(g?.tags ?? [])].sort((a: any, b: any) => (b.count ?? 0) - (a.count ?? 0)).map((t: any) => t.name);
  }
  return { mbid: rec.id as string, genres: cleanTags([...tags, ...rg]).slice(0, 8), src: 'musicbrainz' };
}

async function wikidataArtist(spotifyArtistId: string) {
  if (!/^[A-Za-z0-9]{22}$/.test(spotifyArtistId)) return null;
  const q = `SELECT DISTINCT ?gl WHERE { ?a wdt:P1902 "${spotifyArtistId}". ?a wdt:P136 ?g. ?g rdfs:label ?gl. FILTER(LANG(?gl) = "en") } LIMIT 12`;
  const j = await getJSON('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(q), { Accept: 'application/sparql-results+json' });
  const g = cleanTags((j?.results?.bindings ?? []).map((b: any) => b?.gl?.value).filter(Boolean)).map((x) => x.replace(/ music$/, ''));
  return g.length ? { genres: g, src: 'wikidata' } : null;
}

async function acousticbrainz(mbid: string): Promise<Feat | null> {
  const j = await getJSON('https://acousticbrainz.org/api/v1/high-level?recording_ids=' + mbid);
  const h = j?.[mbid]?.['0']?.highlevel;
  if (!h) return null;
  const p = (k: string, cls: string) => Number(h?.[k]?.all?.[cls]);
  const aggressive = p('mood_aggressive', 'aggressive'), relaxed = p('mood_relaxed', 'relaxed');
  return {
    danceability: isNaN(p('danceability', 'danceable')) ? null : p('danceability', 'danceable'),
    valence: isNaN(p('mood_happy', 'happy')) ? null : p('mood_happy', 'happy'),
    acousticness: isNaN(p('mood_acoustic', 'acoustic')) ? null : p('mood_acoustic', 'acoustic'),
    energy: isNaN(aggressive) || isNaN(relaxed) ? null : clamp(0.25 + 0.45 * aggressive + 0.4 * (1 - relaxed)),
    speechiness: null, tempo: null,
  };
}

async function recco(id: string): Promise<Feat | null> {
  if (!/^[A-Za-z0-9]{22}$/.test(id)) return null;
  const j = await getJSON('https://api.reccobeats.com/v1/audio-features?ids=' + id);
  const x = j?.content?.[0];
  return x ? { energy: x.energy, valence: x.valence, danceability: x.danceability, acousticness: x.acousticness, speechiness: x.speechiness, tempo: x.tempo } : null;
}

async function freqblog(id: string, artist: string, title: string): Promise<{ f: Feat; genres: string[] } | null> {
  if (!FREQ) return null;
  const h = { 'X-Api-Key': FREQ };
  let x = /^[A-Za-z0-9]{22}$/.test(id) ? await getJSON('https://api.freqblog.com/v1/audio-features/' + id, h) : null;
  if (!x || x.energy == null) {
    const q = new URLSearchParams({ track: cleanTitle(title), artist });
    x = await getJSON('https://api.freqblog.com/lookup?' + q, h) ?? await getJSON('https://api.freqblog.com/v1/lookup?' + q, h);
  }
  if (!x || (x.energy == null && x.tempo == null && x.bpm == null)) return null;
  const g = x.genre ? (Array.isArray(x.genre) ? x.genre : [x.genre]) : (x.genres ?? []);
  return { f: { energy: x.energy ?? null, valence: x.valence ?? null, danceability: x.danceability ?? null, acousticness: x.acousticness ?? null, speechiness: x.speechiness ?? null, tempo: x.tempo ?? x.bpm ?? null }, genres: cleanTags(g) };
}

async function deezer(artist: string, title: string) {
  const q = `artist:"${artist.replace(/"/g, '')}" track:"${cleanTitle(title).replace(/"/g, '')}"`;
  let j = await getJSON('https://api.deezer.com/search?limit=5&q=' + encodeURIComponent(q));
  if (!(j?.data ?? []).length) j = await getJSON('https://api.deezer.com/search?limit=5&q=' + encodeURIComponent(artist + ' ' + cleanTitle(title)));
  const hit = (j?.data ?? []).find((h: any) => n(h?.artist?.name).includes(n(artist).split(' ')[0]) && n(h?.title).startsWith(n(cleanTitle(title)).slice(0, 6)));
  if (!hit) return null;
  const [d, al] = await Promise.all([getJSON('https://api.deezer.com/track/' + hit.id), hit.album?.id ? getJSON('https://api.deezer.com/album/' + hit.album.id) : null]);
  const genres: string[] = [];
  (al?.genres?.data ?? []).forEach((g: any) => String(g?.name || '').split('/').forEach((p) => p.trim() && genres.push(p.trim())));
  return { bpm: Number(d?.bpm) || 0, genres: cleanTags(genres), src: 'deezer' };
}

async function itunes(artist: string, title: string) {
  const j = await getJSON('https://itunes.apple.com/search?media=music&entity=song&limit=10&term=' + encodeURIComponent(artist + ' ' + cleanTitle(title)));
  const hit = (j?.results ?? []).find((h: any) => n(h?.artistName).includes(n(artist).split(' ')[0]) && n(h?.trackName).startsWith(n(cleanTitle(title)).slice(0, 6)));
  return hit?.primaryGenreName ? { genres: cleanTags(String(hit.primaryGenreName).split('/')), src: 'itunes' } : null;
}

async function getsongbpm(artist: string, title: string) {
  if (!GSB) return null;
  const j = await getJSON('https://api.getsongbpm.com/search/?' + new URLSearchParams({ api_key: GSB, type: 'both', lookup: `song:${cleanTitle(title)} artist:${artist}` }));
  const s = (Array.isArray(j?.search) ? j.search : []).find((x: any) => n(x?.artist?.name).includes(n(artist).split(' ')[0]));
  return s ? { tempo: Number(s.tempo) || null, genres: cleanTags(s.artist?.genres ?? []), src: 'getsongbpm' } : null;
}

// Last resort: ask Claude (needs ANTHROPIC_API_KEY). Marked as an estimate.
async function aiFill(items: { artist: string; title: string; genres: string[]; needG: boolean; needF: boolean }[]) {
  if (!ANTH || !items.length) return [];
  const list = items.map((x, i) => `${i + 1}. "${x.title}" by ${x.artist}${x.genres.length ? ' (known genres: ' + x.genres.slice(0, 5).join(', ') + ')' : ''}`).join('\n');
  const prompt = `For each song, give your best knowledge of its genres (most specific sub-genre first, e.g. "uk garage", "bassline", "tech house", "melodic rap", "red dirt") and its sound on 0-1 scales.
If you don't know a song, judge from the artist's usual style and say so with "sure": false.
Reply with ONLY a JSON array, one object per song in order:
[{"genres":["..."],"energy":0.0,"valence":0.0,"danceability":0.0,"acousticness":0.0,"speechiness":0.0,"tempo":120,"sure":true}]

${list}`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': ANTH, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL, max_tokens: 1500, messages: [{ role: 'user', content: prompt }] }),
    });
    const j = await r.json();
    const text = (j?.content ?? []).map((c: any) => c.text ?? '').join('');
    const arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

// ---- find everything for a batch of songs ----
type Item = { key: string; id?: string; name: string; artist: string; artistId?: string; needG?: boolean; needF?: boolean };
type Row = { key: string; track_id: string | null; name: string; artist: string; genres: string[]; features: Feat | null; feat_src: string | null; sources: string[]; complete: boolean; updated_at: string };

async function artistGenres(artist: string, artistId?: string) {
  const k = artistId ? 'sp:' + artistId : 'n:' + n(artist);
  const cached = await db(`artist_info?key=eq.${encodeURIComponent(k)}&select=genres,updated_at`);
  if (cached?.[0] && Date.now() - Date.parse(cached[0].updated_at) < 60 * 864e5) return cached[0].genres as string[];
  const w = artistId ? await wikidataArtist(artistId) : null;
  const genres = w?.genres ?? [];
  await db('artist_info', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify([{ key: k, artist, genres, sources: w ? ['wikidata'] : [], updated_at: new Date().toISOString() }]) });
  return genres;
}

async function findSongs(items: Item[]): Promise<Row[]> {
  const rows: Row[] = [];
  const forAI: { i: number; artist: string; title: string; genres: string[]; needG: boolean; needF: boolean }[] = [];
  for (const it of items) {
    const artist = String(it.artist ?? '').slice(0, 200), title = String(it.name ?? '').slice(0, 200), id = String(it.id ?? '');
    const needF = it.needF !== false, sources: string[] = [];
    let genres: string[] = [], f: Feat | null = null, fsrc: string | null = null, tempo: number | null = null;
    const add = (r: { genres: string[]; src: string } | null) => { if (r?.genres?.length) { genres.push(...r.genres); sources.push(r.src); } };
    // Song-level genres, most specific first
    add(await discogs(artist, title));
    const mb = await musicbrainz(artist, title); add(mb);
    if (needF) {
      f = await recco(id); if (f) fsrc = 'reccobeats';
      if (!f) { const fb = await freqblog(id, artist, title); if (fb) { f = fb.f; fsrc = 'freqblog'; if (fb.genres.length) add({ genres: fb.genres, src: 'freqblog' }); } }
      if (!f && mb?.mbid) { f = await acousticbrainz(mb.mbid); if (f) fsrc = 'acousticbrainz'; }
    }
    const dz = await deezer(artist, title); if (dz) { add(dz); if (dz.bpm) tempo = dz.bpm; }
    if (needF && !tempo && !f?.tempo) { const g = await getsongbpm(artist, title); if (g) { tempo = g.tempo; add(g); } }
    if (genres.length < 2) add(await itunes(artist, title));
    const ag = await artistGenres(artist, it.artistId); if (ag.length) { genres.push(...ag); sources.push('wikidata'); }
    if (f && tempo && !f.tempo) f.tempo = tempo;
    if (!f && tempo) { f = { tempo, energy: null, valence: null, danceability: null, acousticness: null, speechiness: null }; fsrc = 'deezer'; }
    genres = cleanTags(genres).slice(0, 12);
    const hasF = !!f && f.energy != null;
    rows.push({ key: it.key, track_id: /^[A-Za-z0-9]{22}$/.test(id) ? id : null, name: title, artist, genres, features: f, feat_src: fsrc, sources: [...new Set(sources)], complete: genres.length > 0 && (hasF || !needF), updated_at: new Date().toISOString() });
    if (!genres.length || (needF && !hasF)) forAI.push({ i: rows.length - 1, artist, title, genres, needG: !genres.length, needF: needF && !hasF });
  }
  // Anything still missing: one cheap Claude call for the whole batch
  const ai = await aiFill(forAI);
  forAI.forEach((x, k) => {
    const a = ai[k]; if (!a) return;
    const row = rows[x.i];
    if (x.needG && Array.isArray(a.genres)) { row.genres = cleanTags(a.genres).slice(0, 8); row.sources.push('ai'); }
    if (x.needF && typeof a.energy === 'number') {
      row.features = { energy: clamp(a.energy), valence: clamp(a.valence ?? 0.5), danceability: clamp(a.danceability ?? 0.5), acousticness: clamp(a.acousticness ?? 0.2), speechiness: clamp(a.speechiness ?? 0.1), tempo: row.features?.tempo || Number(a.tempo) || null };
      row.feat_src = 'ai'; if (!row.sources.includes('ai')) row.sources.push('ai');
    }
    row.complete = row.genres.length > 0 && (!!row.features && row.features.energy != null);
  });
  if (rows.length) await db('song_info', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify(rows) });
  return rows;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const body = await req.json().catch(() => ({}));

  // The minute-by-minute job: work through the to-do list, then re-check old incomplete songs
  if (body.src === 'queue') {
    let q = await db('song_queue?select=*&tries=lt.3&order=added_at.asc&limit=6') ?? [];
    if (!q.length) {
      const old = new Date(Date.now() - 14 * 864e5).toISOString();
      q = (await db(`song_info?select=key,track_id,name,artist&complete=eq.false&updated_at=lt.${old}&limit=4`) ?? []).map((r: any) => ({ key: r.key, track_id: r.track_id, name: r.name, artist: r.artist }));
    }
    if (!q.length) return json({ done: 0, note: 'Nothing to do' });
    await db(`song_queue?key=in.${encodeURIComponent(inList(q.map((x: any) => x.key)))}`, { method: 'PATCH', body: JSON.stringify({ tries: (q[0].tries ?? 0) + 1 }) });
    const rows = await findSongs(q.map((x: any) => ({ key: x.key, id: x.track_id ?? '', name: x.name, artist: x.artist, artistId: x.artist_id ?? '' })));
    await db(`song_queue?key=in.${encodeURIComponent(inList(rows.map((r) => r.key)))}`, { method: 'DELETE' });
    return json({ done: rows.length });
  }

  // Everything else is only for people signed in to Rotation
  const uid = await userFrom(req);
  if (!uid) return json({ error: 'Sign in to Rotation first.' }, 401);

  // Look songs up right now (the app asks for a few at a time)
  if (body.src === 'lookup') {
    const items: Item[] = (body.items ?? []).slice(0, 5).filter((x: any) => x?.key && x?.name && x?.artist);
    if (!items.length) return json({ results: [] });
    const cached = body.force ? [] : await db(`song_info?select=*&key=in.${encodeURIComponent(inList(items.map((x) => x.key)))}`) ?? [];
    const fresh = new Map<string, Row>();
    cached.forEach((r: Row) => { const age = Date.now() - Date.parse(r.updated_at); if (r.complete ? age < 120 * 864e5 : age < 7 * 864e5) fresh.set(r.key, r); });
    const todo = items.filter((x) => !fresh.has(x.key));
    const found = todo.length ? await findSongs(todo) : [];
    found.forEach((r) => fresh.set(r.key, r));
    return json({ results: items.map((x) => fresh.get(x.key) ?? null) });
  }

  // Add songs to the to-do list for the minute-by-minute job
  if (body.src === 'enqueue') {
    const rows = (body.items ?? []).slice(0, 500).filter((x: any) => x?.key && x?.name && x?.artist)
      .map((x: any) => ({ key: String(x.key).slice(0, 300), track_id: /^[A-Za-z0-9]{22}$/.test(x.id ?? '') ? x.id : null, artist_id: /^[A-Za-z0-9]{22}$/.test(x.artistId ?? '') ? x.artistId : null, name: String(x.name).slice(0, 200), artist: String(x.artist).slice(0, 200), added_by: uid }));
    if (!rows.length) return json({ queued: 0 });
    const have = await db(`song_info?select=key,complete&key=in.${encodeURIComponent(inList(rows.map((r: any) => r.key)))}`) ?? [];
    const done = new Set(have.filter((r: any) => r.complete).map((r: any) => r.key));
    const add = rows.filter((r: any) => !done.has(r.key));
    if (add.length) await db('song_queue', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates' }, body: JSON.stringify(add) });
    return json({ queued: add.length });
  }

  // Read what the database already knows (the app syncs this into the phone)
  if (body.src === 'read') {
    const keys: string[] = (body.keys ?? []).slice(0, 300).map((k: unknown) => String(k).slice(0, 300));
    if (!keys.length) return json({ rows: [] });
    const rows = await db(`song_info?select=key,genres,features,feat_src,sources,complete,updated_at&key=in.${encodeURIComponent(inList(keys))}`) ?? [];
    const waiting = await fetch(SB_URL + '/rest/v1/song_queue?select=key&limit=1', { headers: { ...dbHeaders(), Prefer: 'count=exact' } }).then((r) => Number((r.headers.get('content-range') ?? '').split('/')[1]) || 0).catch(() => 0);
    return json({ rows, waiting });
  }

  return json({ error: 'Unknown request' }, 400);
});
