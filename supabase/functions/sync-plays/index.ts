// Rotation background sync: every run, saves each user's latest Spotify plays to the `plays` table.
// Deploy in Supabase → Edge Functions → Deploy a new function → name it "sync-plays", paste this file,
// and turn OFF "Enforce JWT verification". Needs secrets SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.
import { createClient } from 'npm:@supabase/supabase-js@2';

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const CID = Deno.env.get('SPOTIFY_CLIENT_ID') ?? '';
const SECRET = Deno.env.get('SPOTIFY_CLIENT_SECRET') ?? '';
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async () => {
  if (!CID || !SECRET) return json({ error: 'Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET under Edge Functions → Secrets.' }, 500);
  const { data: users, error } = await sb.from('spotify_tokens').select('*');
  if (error) return json({ error: error.message }, 500);
  const results = [];
  for (const u of users ?? []) {
    // Extra calls are harmless: anyone checked in the last 10 minutes is skipped.
    if (u.last_run && Date.now() - Date.parse(u.last_run) < 10 * 60e3) { results.push({ skipped: true }); continue; }
    try {
      const tr = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + btoa(CID + ':' + SECRET) },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: u.refresh_token }),
      });
      const tj = await tr.json();
      if (!tr.ok) throw new Error('Spotify sign-in expired (' + (tj.error_description || tj.error || tr.status) + '). Sign out of Rotation and back in.');
      const url = 'https://api.spotify.com/v1/me/player/recently-played?limit=50' + (u.last_played ? '&after=' + u.last_played : '');
      const rp = await fetch(url, { headers: { Authorization: 'Bearer ' + tj.access_token } });
      if (!rp.ok) throw new Error('Spotify returned ' + rp.status + ' for recently played.');
      const rj = await rp.json();
      const rows = (rj.items ?? []).filter((x: any) => x.track).map((x: any) => ({
        user_id: u.user_id,
        ts: Date.parse(x.played_at),
        ms: x.track.duration_ms ?? 0,
        track: x.track.name,
        artist: x.track.artists.map((a: any) => a.name).join(', '),
        track_id: x.track.id,
        img: (x.track.album?.images?.[1] ?? x.track.album?.images?.[0])?.url ?? null,
        aid: x.track.artists[0]?.id ?? null,
        src: 'L',
      }));
      if (rows.length) {
        const { error: e2 } = await sb.from('plays').upsert(rows, { onConflict: 'user_id,ts,track', ignoreDuplicates: true });
        if (e2) throw new Error(e2.message);
      }
      const last = rows.length ? Math.max(u.last_played ?? 0, ...rows.map((r: any) => r.ts)) : u.last_played;
      await sb.from('spotify_tokens').update({
        last_played: last, last_run: new Date().toISOString(), last_error: null, last_added: rows.length,
        ...(tj.refresh_token ? { refresh_token: tj.refresh_token } : {}),
      }).eq('user_id', u.user_id);
      results.push({ added: rows.length });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await sb.from('spotify_tokens').update({ last_run: new Date().toISOString(), last_error: msg }).eq('user_id', u.user_id);
      results.push({ error: msg });
    }
  }
  return json({ users: users?.length ?? 0, results });
});
