import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

// Property Lines (HQ → Tools → Property Lines). Claude reads the parcel off a LandGlide / MLS Tax Suite screenshot,
// then finds the same parcel in each drone photo. HQ resizes every image in the browser before sending
// (so this function never decodes images) and does the drawing itself.
//   parcel { map }                       -> parcel corners + landmarks, in the screenshot's pixels
//   place  { map, photo, corners, marks } -> the same corners and landmarks in the drone photo's pixels,
//                                           plus which stretches of each edge are hidden by trees
// map / photo = { data: base64 JPEG/PNG, w, h } at the size HQ sent (pixels Claude returns are in that size).
// Secrets: ANTHROPIC_API_KEY (already set for Client Care and Virtual Staging).

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const env = (k: string) => (Deno.env.get(k) ?? '').trim();
const ORIGINS = ['https://hq.knoxview.com', 'http://localhost:8888', 'http://localhost:5173'];
const cors = (req: Request) => {
  const o = req.headers.get('origin') ?? '';
  const ok = ORIGINS.includes(o) || /^https:\/\/[a-z0-9-]+--knoxview-hq\.netlify\.app$/.test(o);
  return { 'Access-Control-Allow-Origin': ok ? o : ORIGINS[0], 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' };
};
const json = (req: Request, body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });
class Bad extends Error { constructor(m: string, public status = 400) { super(m); } }

const MODEL = 'claude-opus-5-5';

async function claude(content: any[], system: string, schema: any) {
  const key = env('ANTHROPIC_API_KEY'); if (!key) throw new Bad('ANTHROPIC_API_KEY is missing.', 409);
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 16000, thinking: { type: 'adaptive' }, fallbacks: 'default',
      output_config: { effort: 'high', format: { type: 'json_schema', schema } },
      system, messages: [{ role: 'user', content }] }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Bad(`Claude said ${r.status}: ${j?.error?.message || ''}`.trim(), 502);
  if (j.stop_reason === 'refusal') throw new Bad('Claude declined this one. Place the corners by hand.', 422);
  const text = (j.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text || '').join('').trim();
  try { return JSON.parse(text); } catch (_) { throw new Bad('Claude’s answer could not be read. Try again.', 502); }
}
const img = (m: any) => {
  const data = String(m?.data || '').replace(/^data:[^,]+,/, '');
  if (!data) throw new Bad('Missing image.');
  const media_type = data.startsWith('iVBOR') ? 'image/png' : data.startsWith('UklGR') ? 'image/webp' : 'image/jpeg';
  return { type: 'image', source: { type: 'base64', media_type, data } };
};
const pt = { type: 'object', additionalProperties: false, required: ['x', 'y'], properties: { x: { type: 'number' }, y: { type: 'number' } } };

const SYSTEM = `You help a real estate media company draw property lines on drone photos. You read parcel maps (LandGlide, MLS Tax Suite, county GIS screenshots) and locate the same ground positions in oblique aerial photos. Give coordinates as absolute pixel positions in the image as you see it, origin top left, x to the right, y down. Be precise: use specific ground features (road edges and centerlines, driveway mouths, house and outbuilding corners, fence lines, tree-line edges, field edges) to anchor every point.`;

async function parcel(body: any) {
  const m = body.map || {};
  const text = `This is a parcel map screenshot (${m.w}×${m.h} px). The subject parcel is the highlighted or selected one (shaded fill, thicker outline or corner dots). If several parcels are highlighted together, treat them as one combined property and trace its outer boundary.
1. List the subject parcel's boundary vertices in order around the shape (clockwise), in pixels on this screenshot. Include every real bend; skip tiny jogs under 2% of the map width.
2. List 6 to 12 landmarks that are also likely visible from a drone: road intersections, sharp road bends, where a driveway meets the road, corners of buildings drawn on the map, the corners of neighboring parcels where they meet the road. Give each a short label and its pixel position on the screenshot. Spread them out around the parcel.
3. Read the street address of the subject parcel if the map shows it (house number on the parcel plus the street name); empty string if not shown.
4. Note whether this is a map/satellite view and which way is north if shown.`;
  const schema = { type: 'object', additionalProperties: false, required: ['corners', 'landmarks', 'address', 'note'], properties: {
    corners: { type: 'array', items: pt },
    landmarks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['label', 'x', 'y'], properties: { label: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } } } },
    address: { type: 'string' }, note: { type: 'string' } } };
  return await claude([img(m), { type: 'text', text }], SYSTEM, schema);
}

async function place(body: any) {
  const m = body.map || {}, p = body.photo || {};
  const corners = (body.corners || []) as any[], marks = (body.marks || []) as any[];
  const text = `Image 1 is the parcel map (${m.w}×${m.h} px). The subject boundary is drawn on it with numbered corners 1 to ${corners.length}; landmarks are marked with letters.
Corners: ${corners.map((c, i) => `${i + 1}`).join(', ')}.
Landmarks: ${marks.map((k, i) => `${String.fromCharCode(65 + i)} = ${k.label}`).join('; ')}.
Image 2 is a drone photo of the same property (${p.w}×${p.h} px), taken at an angle, so the parcel appears in perspective (shapes farther away look shorter).

First work out how the map lines up with the photo: which road in the photo is which road on the map, where the subject house and neighboring houses are, and which direction the camera faces. Then:
1. For every corner number, give where that ground point is in the drone photo, in image 2's pixels. If a corner is outside the photo frame, still estimate where it would be (coordinates may be negative or beyond the edges) and set in_frame false.
2. For every landmark letter you can actually see in the photo, give its position in image 2's pixels. Leave out landmarks you can't find.
3. For each boundary edge (edge k runs from corner k to corner k+1, the last edge closes back to corner 1), list the stretches where the line on the ground would be hidden under tree canopy or a roof in this photo, as fractions from 0 (at corner k) to 1 (at corner k+1). Only list clear cases of thick canopy; open ground and thin bare trees stay visible.
4. confidence 0 to 1 for the overall placement, and one short sentence on what you anchored to or what is uncertain.`;
  const schema = { type: 'object', additionalProperties: false, required: ['corners', 'landmarks', 'hidden', 'confidence', 'note'], properties: {
    corners: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['n', 'x', 'y', 'in_frame'], properties: { n: { type: 'integer' }, x: { type: 'number' }, y: { type: 'number' }, in_frame: { type: 'boolean' } } } },
    landmarks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'x', 'y'], properties: { id: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } } } },
    hidden: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['edge', 'from', 'to'], properties: { edge: { type: 'integer' }, from: { type: 'number' }, to: { type: 'number' } } } },
    confidence: { type: 'number' }, note: { type: 'string' } } };
  return await claude([img(m), img(p), { type: 'text', text }], SYSTEM, schema);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
  try {
    const body = await req.json().catch(() => ({} as any));
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: u } = jwt.split('.').length === 3 ? await admin.auth.getUser(jwt) : { data: null };
    const { data: me } = u?.user ? await admin.from('team_members').select('id, role, active, permissions').eq('id', u.user.id).maybeSingle() : { data: null };
    if (!me?.active) throw new Bad('Only active HQ team members can use Property Lines.', 403);
    const run = body.action === 'parcel' ? parcel : body.action === 'place' ? place : null;
    if (!run) throw new Bad('Unknown action.');
    // Claude can think for a couple of minutes on a hard photo. Start the response right away and send a space every
    // few seconds so the gateway's idle timeout never trips; JSON.parse ignores the leading whitespace.
    const enc = new TextEncoder();
    const stream = new ReadableStream({ async start(ctl) {
      const beat = setInterval(() => { try { ctl.enqueue(enc.encode(' ')); } catch (_) {} }, 5000);
      let out: unknown;
      try { out = { ok: true, ...(await run(body)) }; }
      catch (e) { console.error('property-lines', (e as Error).message); out = { error: (e as Error).message || 'Something went wrong' }; }
      clearInterval(beat); ctl.enqueue(enc.encode(JSON.stringify(out))); ctl.close();
    } });
    return new Response(stream, { headers: { ...cors(req), 'Content-Type': 'application/json' } });
  } catch (e) {
    const err = e as Bad;
    console.error('property-lines', err.message);
    return json(req, { error: err.message || 'Something went wrong' }, err.status || 500);
  }
});
