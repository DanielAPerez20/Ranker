// Rotation vibe helper: a chat that tells you which vibe a song belongs in.
// Deploy in Supabase → Edge Functions → Deploy a new function → name it "vibe-chat", paste this file.
// Leave "Enforce JWT verification" ON, so only people signed in to Rotation can use it.
// Needs the secret ANTHROPIC_API_KEY (from console.anthropic.com → API keys).
// Optional secret CHAT_MODEL to switch models, e.g. claude-sonnet-5-5 (default: claude-haiku-5-5).
const KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? '';
const MODEL = Deno.env.get('CHAT_MODEL') || 'claude-haiku-5-5';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const SYSTEM = `You are the vibe helper inside Rotation, a personal music app. The user sorts songs into "vibes" (their own playlists, which can sit inside each other, like "Rap › Chill rap").
Your job: from a song and/or the user's description of its sound, groove and feel, say which of THEIR vibes it fits best.

How to answer:
- Be short and casual, like texting a friend who knows music: 2 to 5 sentences, no headings, no bullet lists.
- Use what you know about the artist and song, plus the sound data you're given (BPM, energy, mood). Name the sub-genre when it helps (e.g. UK garage, tech house, melodic rap).
- Recommend every one of the user's existing vibes the song clearly fits (usually 1 to 3, at most 4), using their names exactly as listed. Say briefly why, pointing to songs already in that vibe when they're similar.
- When it fits more than one vibe, say so plainly, e.g. "This one works in two of your vibes: Hype rap and Pregame." Different vibes can be for different moods or moments, and a song can be in as many as fit.
- Vibes can sit inside each other ("House › Tech house"). A song added to an inner vibe is automatically in the vibes above it, so name the most specific vibe and don't list its parents as extra picks.
- If none fit well, suggest a new vibe and which existing vibe it should sit inside.
- If the description is too vague to choose, ask one quick question instead.
- Don't make up facts about a song you don't know; go by the description then.

At the very end, on its own line, add exactly one machine-readable line (the app turns it into buttons and hides it):
VIBES: <exact vibe name> | <exact vibe name> | ... (every vibe you recommended)
or, for a new vibe:
NEW: <new vibe name> > <exact existing parent vibe name, or none>
Leave the line out only when you asked a question.`;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (!KEY) return json({ error: 'Add the ANTHROPIC_API_KEY secret in Supabase.' }, 500);
  const body = await req.json().catch(() => ({}));
  // Keep each request small so it stays cheap
  const context = String(body.context ?? '').slice(0, 12000);
  const msgs = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m: any) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map((m: any) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length) return json({ error: 'Type a message first.' }, 400);

  const ask = async (extra: Record<string, unknown>) => {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: SYSTEM + '\n\n' + context, messages: msgs, ...extra }),
    });
    const j = await r.json().catch(() => ({}));
    const text = (j.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('').trim();
    return { ok: r.ok, status: r.status, j, text };
  };
  let a = await ask({});
  // Some models think before answering; if that used up the reply, ask again with thinking off
  if (a.ok && !a.text) { const b = await ask({ thinking: { type: 'disabled' } }); if (b.ok && b.text) a = b; }
  if (!a.ok) return json({ error: a.j?.error?.message || 'Claude returned ' + a.status, status: a.status }, 502);
  if (!a.text) return json({ error: `Claude sent an empty reply (stop reason: ${a.j?.stop_reason ?? 'unknown'}, model: ${MODEL}).` }, 502);
  return json({ text: a.text, model: MODEL });
});
