// Knox View Media Library on Cloudflare R2 (plan: claude/media-library-hosting-plan.md in the HQ project).
// The Media Library is the source of truth for what the client sees; Dropbox is the full archive.
// Only orders with bookings.media_store = 'r2' use it (the test order until Chris approves).
//
// Called by HQ (owner / super admins, with their sign-in) or internally (header x-hq-hook = app_secrets.library_hook).
//   list { bookingId }                 -> items with preview links, jobs, zips, Dropbox folder
//   import_dropbox { bookingId }       -> job: finals (+ floor plans) from Dropbox in three sizes. Re-import adds only new photos,
//                                         updates a photo whose Dropbox file was replaced under the same name, never brings back
//                                         photos removed in HQ and never touches photos added in HQ.
//   spiro_import { bookingId, spiroOrderId? } -> job: mirror what the client sees in Spiro (web quality only) + match report
//   upload_urls { bookingId, files: [{ name, type, size }] } -> new items + presigned PUT links (full, web, thumb; HQ makes the sizes)
//   upload_done { bookingId, ids }     -> checks the files arrived, then a job archives them to Dropbox (<order>/Added in HQ)
//   remove / restore { bookingId, ids } -> hide from the client (Dropbox is never touched) / show again
//   reorder { bookingId, ids }         -> Media Library order (= download names 123-Main-St-01.jpg ...)
//   build_zips { bookingId }           -> job: prebuilt Download All zips (Full Resolution + Web Size) in R2
//   job { jobId }                      -> progress / result
//   delivery_preview { bookingId, locked? } -> exactly what the client download page would get (for checking)
//   enable { bookingId, on }           -> switch an order to the R2 Media Library (owner only)
//   queue_add { spiroOrderIds, hold? } -> server-side Spiro import queue (table spiro_import_queue): one order at a time, creates the HQ
//                                         order if it's missing (an order already in HQ is never rewritten) and mirrors its media. Nothing is
//                                         written to Dropbox. hold = new orders stay out of the client portal until queue_release.
//   queue_status / queue_tick / queue_pause { on } / queue_release { spiroOrderIds } -> progress / start or un-stick / pause / show held orders
//   selftest / cors                    -> R2 connection check / set the bucket's browser access rules (owner or hook)
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';
import { dbxApi, dropboxPathStream, dropboxUpload, dropboxConfigured } from './lib.ts';
import * as R2 from './r2.ts';
import { r2Delivery, visible, photoName, fullExt, zipSig } from './delivery.ts';

const env = (k: string) => (Deno.env.get(k) ?? '').trim();
const SB_URL = env('SUPABASE_URL').replace(/\/$/, '');
const admin = createClient(SB_URL, env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const SELF = `${SB_URL}/functions/v1/library`;
const ORIGINS = ['https://hq.knoxview.com', 'https://knoxview-hq.netlify.app', 'http://localhost:8888', 'http://localhost:5173'];
const cors = (req: Request) => {
  const o = req.headers.get('origin') ?? '';
  const ok = ORIGINS.includes(o) || /^https:\/\/[a-z0-9-]+--knoxview-hq\.netlify\.app$/.test(o);
  return { 'Access-Control-Allow-Origin': ok ? o : ORIGINS[0], 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-hq-hook', 'Access-Control-Allow-Methods': 'POST, OPTIONS', Vary: 'Origin' };
};
const json = (req: Request, body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });
class Bad extends Error { constructor(m: string, public status = 400) { super(m); } }
const now = () => new Date().toISOString();
const lc = (s: any) => String(s ?? '').toLowerCase();
const clean = (s: string) => String(s ?? '').replace(/[\\:*?"<>|]+/g, '').replace(/[\r\n\t]+/g, ' ').trim().replace(/[. ]+$/, '');
const IMG = /\.(jpe?g|png|heic|webp|tiff?)$/i, PLAN = /\.(jpe?g|png|webp|pdf)$/i;
const TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff', pdf: 'application/pdf' };
const typeOf = (n: string) => TYPES[(String(n).match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase()] || 'application/octet-stream';
const keyFor = (bid: string, id: string, size: 'full' | 'web' | 'thumb', ext = 'jpg') => `orders/${bid}/${id}/${size}.${ext}`;
const BUDGET_MS = 90_000; // work per invocation before handing over to the next one

// JPEG / PNG pixel size from the header (no decoding)
function pixelSize(b: Uint8Array): { w: number; h: number } | null {
  if (b[0] === 0x89 && b[1] === 0x50) { const v = new DataView(b.buffer, b.byteOffset); return { w: v.getUint32(16), h: v.getUint32(20) }; }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    i += 2 + len;
  }
  return null;
}
async function fetchBytes(r: Response, what: string) {
  if (!r.ok) throw new Error(`${what}: ${r.status} ${(await r.text().catch(() => '')).slice(0, 160)}`);
  return new Uint8Array(await r.arrayBuffer());
}

/* ---------- auth ---------- */
let HOOK: string | null = null;
async function hookSecret() {
  if (HOOK !== null) return HOOK;
  const { data } = await admin.from('app_secrets').select('value').eq('key', 'library_hook').maybeSingle();
  return (HOOK = data?.value || '');
}
async function caller(req: Request) {
  const hook = req.headers.get('x-hq-hook') || '';
  if (hook && hook === (await hookSecret())) return { internal: true, id: null as string | null, owner: true };
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const { data: u } = jwt.split('.').length === 3 ? await admin.auth.getUser(jwt) : { data: null };
  const { data: me } = u?.user ? await admin.from('team_members').select('id, role, active, permissions').eq('id', u.user.id).maybeSingle() : { data: null };
  if (!me?.active || !(me.role === 'owner' || me.permissions?.super_admin === true)) throw new Bad('Only HQ super admins can change the Media Library.', 403);
  return { internal: false, id: me.id as string, owner: me.role === 'owner' };
}

/* ---------- data ---------- */
const BCOLS = 'id, number, status, source, imported_at, spiro_links, extra_tours, address, unit, city, state, paid, require_payment, invoice, dropbox_path, dropbox_photos_dir, dropbox_plans_dir, spiro_order_id, media_store, videos, tour_url, public_token, agent_id';
async function booking(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw new Bad('Which order?');
  const { data } = await admin.from('bookings').select(BCOLS).eq('id', id).maybeSingle();
  if (!data) throw new Bad('Order not found.', 404);
  return data;
}
async function itemsOf(bid: string) {
  const { data, error } = await admin.from('media_items').select('*').eq('booking_id', bid).order('kind').order('position').order('created_at');
  if (error) throw new Error(error.message);
  return data ?? [];
}
const needR2 = (b: any) => { if (b.media_store !== 'r2') throw new Bad('This order is not on the new Media Library yet.', 409); };
const imported = (b: any) => !!b.spiro_order_id || b.source === 'spiro';
const locked = (b: any) => !b.paid && b.require_payment !== false;

/* ---------- jobs (run in the background, one slice per invocation, handing over to the next) ---------- */
// Started by the database (pg_net), not by this function calling itself: Supabase rate-limits long chains of self-calls.
async function start(body: any) {
  const { error } = await admin.rpc('library_kick', { body });
  if (error) console.error('kick', error.message);
}
function kick(jobId: string) {
  const p = start({ action: 'run', jobId });
  // @ts-ignore EdgeRuntime is provided by Supabase
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(p);
  return p;
}
async function newJob(bid: string, kind: string, state: any, total: number, by: string | null) {
  const { data, error } = await admin.from('media_jobs').insert({ booking_id: bid, kind, state, total, created_by: by }).select('id').single();
  if (error) throw new Error(error.message);
  kick(data.id);
  return data.id as string;
}
// What the client can see, kept on the order so HQ's lists and the portal don't have to read every file
async function syncCounts(bid: string) {
  const c: Record<string, number> = { photo: 0, floorplan: 0, file: 0 };
  for (const i of await itemsOf(bid)) if (!i.hidden && (i.key_web || i.key_full)) c[i.kind] = (c[i.kind] || 0) + 1;
  await admin.from('bookings').update({ media_counts: c }).eq('id', bid);
}
async function saveJob(id: string, patch: any) { await admin.from('media_jobs').update({ ...patch, updated_at: now() }).eq('id', id); }
// zips: one queued/running job per order is enough (it re-checks the fingerprint when it finishes)
async function queueZips(bid: string, by: string | null = null, keepCover = false) {
  const { data: open } = await admin.from('media_jobs').select('id, status, state').eq('booking_id', bid).eq('kind', 'zip').in('status', ['queued', 'running']).limit(1);
  if (open?.length) { await saveJob(open[0].id, { state: { ...open[0].state, again: true, keepCover: !!open[0].state?.keepCover && keepCover } }); return open[0].id; }
  return newJob(bid, 'zip', keepCover ? { keepCover } : {}, 0, by);
}

// How long a job can be silent before it counts as cut off: Spiro copies report every few files, the others only between slices
const staleAfter = (kind: string) => kind === 'spiro_import' ? 30_000 : 120_000;
async function runJob(jobId: string) {
  const { data: job } = await admin.from('media_jobs').select('*').eq('id', jobId).maybeSingle();
  if (!job || job.status === 'done' || job.status === 'failed') return;
  // a slice already running (two kicks) — let it be
  if (job.status === 'running' && Date.now() - new Date(job.updated_at).getTime() < staleAfter(job.kind) && !job.state?.handover) return;
  await saveJob(jobId, { status: 'running', state: { ...job.state, handover: false } });
  const t0 = Date.now(), more = () => Date.now() - t0 < BUDGET_MS;
  try {
    const b = await booking(job.booking_id);
    let finished = false;
    if (job.kind === 'dropbox_import') finished = await stepDropbox(job, b, more);
    else if (job.kind === 'spiro_import') finished = await stepSpiro(job, b, more);
    else if (job.kind === 'archive') finished = await stepArchive(job, b, more);
    else if (job.kind === 'zip') finished = await stepZip(job, b, more);
    if (finished) {
      await saveJob(jobId, { status: 'done', done: job.total || job.done, state: job.state, report: job.report ?? null });
      await syncCounts(b.id);
      const keep = !!job.state?.keepCover;
      if (job.kind !== 'zip') await queueZips(b.id, null, keep);
      else if (job.state?.again) await queueZips(b.id, null, keep);
      if (!keep) await setCover(b).catch(e => console.error('cover', String(e)));
    } else { await saveJob(jobId, { done: job.done, state: { ...job.state, handover: true }, report: job.report ?? null }); await kick(jobId); } // kick returns as soon as the next slice has started
  } catch (e) {
    console.error('job', job.kind, jobId, String((e as Error)?.stack || e));
    await saveJob(jobId, { status: 'failed', error: String((e as Error)?.message || e).slice(0, 500), state: job.state, done: job.done });
    if (job.kind === 'spiro_import' && job.state?.sync) await syncFailed(job.state.sid, String((e as Error)?.message || e));
  }
  // the import queue moves on when an order's photos (then its zip) are finished
  const { data: end } = await admin.from('media_jobs').select('status').eq('id', jobId).maybeSingle();
  if (end && (end.status === 'failed' || (end.status === 'done' && job.kind === 'zip')) && ['spiro_import', 'zip'].includes(job.kind)) await queueKick();
}

/* ---------- Dropbox import ---------- */
async function dbxList(path: string) {
  let r = await dbxApi('files/list_folder', { path, limit: 2000 });
  if (r.status === 409) { await r.body?.cancel(); return null; }
  const out: { name: string; path: string; size: number; hash: string }[] = [];
  for (let g = 0; g < 20; g++) {
    if (!r.ok) throw new Error('Dropbox list failed: ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const j = await r.json();
    for (const e of j.entries) if (e['.tag'] === 'file') out.push({ name: e.name, path: e.path_display, size: e.size, hash: e.content_hash });
    if (!j.has_more) break;
    r = await dbxApi('files/list_folder/continue', { cursor: j.cursor });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}
async function planDropbox(b: any) {
  if (!dropboxConfigured()) throw new Bad("Dropbox isn't connected.", 409);
  if (!b.dropbox_path) throw new Bad("This order doesn't have a Dropbox folder yet.");
  const { data: set } = await admin.from('booking_settings').select('dropbox_final_photos, dropbox_final_floorplans').eq('id', 1).single();
  const photoDir = `${b.dropbox_path}/${b.dropbox_photos_dir || clean(set?.dropbox_final_photos || '04-Final-Photos')}`;
  const planDir = `${b.dropbox_path}/${b.dropbox_plans_dir || clean(set?.dropbox_final_floorplans || '06-Final-FloorPlan')}`;
  const finals = await dbxList(photoDir);
  if (finals === null) throw new Bad(`There's no final photo folder (${photoDir.split('/').pop()}) in this order's Dropbox folder yet.`, 404);
  const plans = (await dbxList(planDir)) ?? [];
  const have = await itemsOf(b.id);
  const mine = new Map(have.filter(i => i.source === 'dropbox').map(i => [`${i.kind}:${lc(i.name)}`, i]));
  const work: any[] = [], counts = { new: 0, replaced: 0, unchanged: 0, removedInHq: 0, goneFromDropbox: 0 };
  const consider = (f: any, kind: string) => {
    const it = mine.get(`${kind}:${lc(f.name)}`);
    if (!it) { counts.new++; work.push({ kind, name: f.name, path: f.path, size: f.size, hash: f.hash }); return; }
    if (it.hidden) { counts.removedInHq++; return; }               // removed in HQ: never comes back
    if (it.dropbox_rev && it.dropbox_rev !== f.hash) { counts.replaced++; work.push({ kind, name: f.name, path: f.path, size: f.size, hash: f.hash, id: it.id }); return; }
    counts.unchanged++;
  };
  finals.filter(f => IMG.test(f.name)).forEach(f => consider(f, 'photo'));
  plans.filter(f => PLAN.test(f.name)).forEach(f => consider(f, /\.pdf$/i.test(f.name) ? 'file' : 'floorplan'));
  const inDbx = new Set([...finals, ...plans].map(f => lc(f.name)));
  counts.goneFromDropbox = have.filter(i => i.source === 'dropbox' && !i.hidden && !inDbx.has(lc(i.name))).length; // kept in HQ
  return { work, counts, photoDir, planDir };
}
async function stepDropbox(job: any, b: any, more: () => boolean) {
  const st = job.state; st.i ??= 0;
  const have = await itemsOf(b.id);
  const maxPos: Record<string, number> = {};
  for (const i of have) maxPos[i.kind] = Math.max(maxPos[i.kind] ?? -1, i.position);
  const one = async (w: any, pos: number | null) => {
    const id = w.id || crypto.randomUUID(), ext = fullExt(w);
    const full = await fetchBytes(await dropboxPathStream(w.path, 'high'), 'Dropbox download ' + w.name);
    const row: any = { id, booking_id: b.id, kind: w.kind, name: w.name, source: 'dropbox', dropbox_path: w.path, dropbox_rev: w.hash,
      key_full: keyFor(b.id, id, 'full', ext), size_full: full.length, crc_full: R2.crc32(full), type_full: typeOf(w.name), updated_at: now() };
    // Dropbox makes the web size and the preview (free, no resizing here); fetched while the original uploads
    const webP = w.kind === 'photo' ? dropboxPathStream(w.path, 'web').then(r => fetchBytes(r, 'Dropbox web size ' + w.name)) : null;
    const thP = w.kind !== 'file' ? dropboxPathStream(w.path, 'thumb').then(r => fetchBytes(r, 'Dropbox preview ' + w.name)) : null;
    const px = w.kind !== 'file' ? pixelSize(full) : null; if (px) { row.width = px.w; row.height = px.h; }
    await R2.put(row.key_full, full, row.type_full);
    if (webP) { const web = await webP; row.key_web = keyFor(b.id, id, 'web'); row.size_web = web.length; row.crc_web = R2.crc32(web); await R2.put(row.key_web, web, 'image/jpeg'); }
    if (thP) { const th = await thP; row.key_thumb = keyFor(b.id, id, 'thumb'); row.size_thumb = th.length; await R2.put(row.key_thumb, th, 'image/jpeg'); }
    if (pos !== null) row.position = pos;
    const { error } = await admin.from('media_items').upsert(row);
    if (error) throw new Error(error.message);
  };
  const PAR = 4; // photos at a time
  while (st.i < st.work.length && more()) {
    const batch = st.work.slice(st.i, st.i + PAR);
    await Promise.all(batch.map((w: any) => one(w, w.id ? null : (maxPos[w.kind] = (maxPos[w.kind] ?? -1) + 1))));
    st.i += batch.length; job.done = st.i;
    await saveJob(job.id, { done: st.i }); // progress for HQ
  }
  return st.i >= st.work.length;
}

/* ---------- HQ uploads: archive to Dropbox (<order>/Added in HQ), record checksums for the zips ---------- */
async function stepArchive(job: any, b: any, more: () => boolean) {
  const st = job.state; st.i ??= 0;
  while (st.i < st.ids.length && more()) {
    const { data: it } = await admin.from('media_items').select('*').eq('id', st.ids[st.i]).maybeSingle();
    st.i++; job.done = st.i;
    if (!it) continue;
    const patch: any = { updated_at: now() };
    try {
      const full = await fetchBytes(await R2.get(it.key_full), 'R2 read');
      patch.size_full = full.length; patch.crc_full = R2.crc32(full);
      const px = pixelSize(full); if (px) { patch.width = px.w; patch.height = px.h; }
      if (it.key_web) { const web = await fetchBytes(await R2.get(it.key_web), 'R2 read web'); patch.size_web = web.length; patch.crc_web = R2.crc32(web); }
      if (imported(b)) { patch.archive_status = 'n/a'; patch.archive_error = null; } // imported Spiro orders: R2 only, never written to Dropbox
      else if (!b.dropbox_path) { patch.archive_status = 'failed'; patch.archive_error = "The order has no Dropbox folder yet."; }
      else {
        const sub = it.edit_type === 'Virtual Staging' ? 'Virtual Staging' : it.edit_type === 'Virtual Twilight' ? 'Virtual Twilight' : it.edit_type ? 'Other Edits' : 'Added in HQ';
        const path = `${b.dropbox_path}/${sub}/${clean(it.name)}`;
        const up = await dropboxUpload(path, full);
        if (up.ok) { const j = await up.json(); patch.archive_status = 'archived'; patch.archive_error = null; patch.dropbox_path = j.path_display || path; }
        else { patch.archive_status = 'failed'; patch.archive_error = `Dropbox ${up.status}: ${(await up.text()).slice(0, 160)}`; }
      }
    } catch (e) { patch.archive_status = 'failed'; patch.archive_error = String((e as Error)?.message || e).slice(0, 300); }
    await admin.from('media_items').update(patch).eq('id', it.id);
  }
  return st.i >= st.ids.length;
}

/* ---------- Spiro mirror (web quality only) ---------- */
const SPIRO_API = 'https://api.spiro.media/api/v1';
async function spiro(path: string): Promise<any> {
  const key = env('SPIRO_API_KEY'); if (!key) throw new Bad("Spiro isn't connected (SPIRO_API_KEY is missing).", 409);
  for (let t = 0; t < 3; t++) {
    const r = await fetch(SPIRO_API + path, { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' } });
    if (r.status === 429) { await r.body?.cancel(); await admin.rpc('spiro_import_slow'); await new Promise(res => setTimeout(res, 15000 * (t + 1) + Math.random() * 8000)); continue; }
    if (r.status === 404) { await r.body?.cancel(); return null; }
    const txt = await r.text();
    if (!r.ok) throw new Error(`Spiro said ${r.status} for ${path.split('?')[0]}: ${txt.split(key).join('[key]').slice(0, 160)}`);
    return txt ? JSON.parse(txt) : null;
  }
  throw new Error('Spiro is rate-limiting us. Try again in a minute.');
}
async function spiroAll(path: string) {
  const out: any[] = [];
  for (let page = 1; page < 50; page++) {
    const j = await spiro(`${path}${path.includes('?') ? '&' : '?'}page=${page}&pageSize=100`);
    out.push(...(j?.data ?? []));
    if (!j?.meta?.hasNextPage) break;
  }
  return out;
}
// same shape as the first Spiro import: a Branded and an Unbranded link per video
const vim = (u: string) => u.split('?')[0].replace('player.vimeo.com/video/', 'vimeo.com/');
const vidLinks = (vids: any[]) => vids.flatMap((v: any) => [v.brandedUrl && { url: vim(v.brandedUrl), label: 'Branded' }, v.unbrandedUrl && { url: vim(v.unbrandedUrl), label: 'Unbranded' }]).filter(Boolean) as { url: string; label: string }[];
const srcOf = (u: string | null | undefined) => u ? u.split('?')[0] : null; // which file it is: Spiro gives a replaced file a new address
async function planSpiro(b: any, spiroId: string) {
  const base = `/orders/${spiroId}`;
  const o = (await spiro(base))?.data; if (!o) throw new Bad('That order is not in Spiro.', 404);
  const photos = (await spiroAll(base + '/media/photos')).sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
  const plans = ((await spiro(base + '/media/floor-plans'))?.data ?? []).sort((x: any, y: any) => (x.position ?? 0) - (y.position ?? 0));
  const files = ((await spiro(base + '/media/downloadable-files'))?.data ?? []).sort((x: any, y: any) => (x.position ?? 0) - (y.position ?? 0));
  const videos = (await spiro(base + '/media/videos'))?.data ?? [];
  const tours = (await spiro(base + '/media/virtual-tours'))?.data ?? [];
  const have = new Set((await itemsOf(b.id)).filter(i => i.spiro_media_id).map(i => `${i.kind}:${i.spiro_media_id}`));
  const work: any[] = [];
  photos.forEach((p: any, i: number) => { const web = p.image?.webUrl || p.image?.defaultUrl; if (web && !have.has(`photo:${p.mediaId}`)) work.push({ kind: 'photo', sid: String(p.mediaId), name: p.name, pos: i, hidden: p.displayPageActive === false, web, thumb: p.image?.thumbnailUrl || null }); });
  plans.forEach((p: any, i: number) => { if (p.downloadUrl && !have.has(`floorplan:${p.mediaId}`)) work.push({ kind: 'floorplan', sid: String(p.mediaId), name: p.name, pos: i, hidden: p.displayPageActive === false, full: p.downloadUrl }); });
  files.forEach((p: any, i: number) => { if (p.downloadUrl && !have.has(`file:${p.mediaId}`)) work.push({ kind: 'file', sid: String(p.mediaId), name: p.name, pos: i, hidden: p.displayPageActive === false, full: p.downloadUrl }); });
  const vids = videos.filter((v: any) => v.displayPageActive !== false);
  const tourUrls = tours.filter((t: any) => t.displayPageActive !== false).map((t: any) => t.url || t.brandedUrl || t.tourUrl || t.unbrandedUrl).filter(Boolean);
  const spiroCounts = {
    photos: photos.length, photosShown: photos.filter((p: any) => p.displayPageActive !== false).length, photosHidden: photos.filter((p: any) => p.displayPageActive === false).length,
    floorplans: plans.filter((p: any) => p.displayPageActive !== false).length, files: files.filter((p: any) => p.displayPageActive !== false).length,
    videos: vids.length, tours: new Set(tourUrls).size, fullResolutionLinks: photos.filter((p: any) => p.image?.highResolutionUrl).length,
  };
  // links back to the original: Spiro's property page (branded / unbranded) and the original Dropbox folder (found, never created)
  const folder = b.dropbox_path || b.spiro_links?.dropboxFolder || await findSpiroFolder(o).catch(e => { console.error('spiro folder', String(e)); return null; });
  const links = { spiroOrderId: spiroId, spiroOrderNo: o.identity?.trackingCode || null,
    spiroPage: o.website?.brandedAssetUrl || null, spiroPageUnbranded: o.website?.unbrandedAssetUrl || null,
    dropboxFolder: folder, dropboxUrl: folder ? 'https://www.dropbox.com/home' + folder.split('/').map(encodeURIComponent).join('/') : null };
  return { work, spiroCounts, vids, tourUrls, code: o.identity?.trackingCode || null, links, raw: { photo: photos, floorplan: plans, file: files } };
}
// The Spiro-era Dropbox folder: "<MM.DD.YYYY> <nn> <address-slug>  (<client>)" somewhere under the Spiro uploads root. Search only.
const SPIRO_ROOT = '/Chris Pilone/CCREP (Spiro Uploads)';
const slugify = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
async function findSpiroFolder(o: any) {
  const street = o.property?.address?.streetAddress || '';
  const sl = slugify(street); if (!sl) return null;
  const find = () => dbxApi('files/search_v2', { query: street, options: { path: SPIRO_ROOT, file_status: 'active', filename_only: true, max_results: 50, file_categories: ['folder'] } });
  let r = await find();
  for (let t = 0; t < 3 && (r.status === 429 || r.status >= 500); t++) { await r.body?.cancel(); await new Promise(res => setTimeout(res, 3000 * (t + 1) + Math.random() * 2000)); r = await find(); }
  if (!r.ok) { await r.body?.cancel(); return null; }
  const j = await r.json();
  const hits = (j.matches ?? []).map((m: any) => m.metadata?.metadata).filter((e: any) => e?.['.tag'] === 'folder' && `-${slugify(e.name)}-`.includes(`-${sl}-`));
  if (!hits.length) return null;
  const day = (n: string) => { const m = n.match(/^(\d\d)\.(\d\d)\.(\d{4})/); return m ? Date.parse(`${m[3]}-${m[1]}-${m[2]}T12:00:00Z`) : 0; };
  const want = Date.parse(o.identity?.dateSubmitted || '') || Date.now();
  hits.sort((a: any, b2: any) => Math.abs(day(a.name) - want) - Math.abs(day(b2.name) - want));
  return hits[0].path_display as string;
}
async function dropboxFiles(dir: string) {
  const out: { name: string; path: string; at: string }[] = [];
  let r = await dbxApi('files/list_folder', { path: dir, recursive: true, limit: 2000 });
  for (;;) {
    if (!r.ok) throw new Error('Dropbox list failed: ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const j = await r.json();
    for (const e of j.entries) if (e['.tag'] === 'file') out.push({ name: e.name, path: e.path_display, at: e.client_modified });
    if (!j.has_more) return out;
    r = await dbxApi('files/list_folder/continue', { cursor: j.cursor });
  }
}
async function stepSpiro(job: any, b: any, more: () => boolean) {
  const st = job.state; st.i ??= 0; st.px ??= [];
  // a slice that was cut off may have saved more files than its counter says: never copy the same one twice
  const got = new Set((await itemsOf(b.id)).filter(i => i.spiro_media_id).map(i => `${i.kind}:${i.spiro_media_id}`));
  // A file Spiro itself can't serve anymore (deleted there): note it and carry on. The counts then differ, so the order waits for a look.
  const gone = (u: string) => fetch(u).then(async r => { if ([403, 404, 410].includes(r.status)) { await r.body?.cancel(); return null; } return r; });
  // …unless the order's old Dropbox folder still has it under the same name (read only; the newest copy, which is what a replaced photo was)
  let old: Promise<any[]> | null = null;
  const fromDropbox = async (w: any) => {
    const dir = b.spiro_links?.dropboxFolder; if (!dir) return null;
    old ??= dropboxFiles(dir).catch(e => { console.error('old folder', String(e)); return []; });
    return (await old).filter(f => lc(f.name) === lc(w.name)).sort((x, y) => String(y.at).localeCompare(String(x.at)))[0] || null;
  };
  const missing = async (w: any) => {
    const f = await fromDropbox(w); if (!f) { (st.gone ??= []).push({ kind: w.kind, name: w.name, sid: w.sid }); return null; }
    (st.fromDropbox ??= []).push({ kind: w.kind, name: w.name, sid: w.sid, path: f.path }); return f.path as string;
  };
  const one = async (w: any) => {
    if (!w.id && got.has(`${w.kind}:${w.sid}`)) return;
    const id = w.id || crypto.randomUUID();
    const row: any = { id, booking_id: b.id, kind: w.kind, name: w.name, source: 'spiro', spiro_media_id: w.sid, position: w.pos, hidden: !!w.hidden, spiro_hidden: w.sh ?? !!w.hidden, spiro_pos: w.sp ?? w.pos, spiro_src: srcOf(w.web || w.full), updated_at: now() };
    if (w.kind === 'photo') {
      let src = await gone(w.web), dbx: string | null = null; if (!src) { dbx = await missing(w); if (!dbx) return; src = await dropboxPathStream(dbx, 'web'); row.dropbox_path = dbx; }
      const web = await fetchBytes(src, 'Spiro web photo ' + w.name);
      row.key_web = keyFor(b.id, id, 'web'); row.size_web = web.length; row.crc_web = R2.crc32(web);
      const px = pixelSize(web); if (px) { row.width = px.w; row.height = px.h; st.px.push([px.w, px.h, web.length]); }
      await R2.put(row.key_web, web, 'image/jpeg');
      const ths = dbx ? await dropboxPathStream(dbx, 'thumb') : w.thumb ? await gone(w.thumb) : null;
      if (ths) { const th = await fetchBytes(ths, 'Spiro thumbnail ' + w.name); row.key_thumb = keyFor(b.id, id, 'thumb'); row.size_thumb = th.length; await R2.put(row.key_thumb, th, 'image/jpeg'); }
    } else {
      const ext = fullExt(w), first = await gone(w.full); let src = first; if (!src) { const dbx = await missing(w); if (!dbx) return; src = await dropboxPathStream(dbx, 'high'); row.dropbox_path = dbx; }
      const full = await fetchBytes(src, 'Spiro file ' + w.name);
      row.key_full = keyFor(b.id, id, 'full', ext); row.size_full = full.length; row.crc_full = R2.crc32(full); row.type_full = typeOf(w.name);
      const px = pixelSize(full); if (px) { row.width = px.w; row.height = px.h; }
      await R2.put(row.key_full, full, row.type_full);
    }
    if (w.id) { // the file was replaced in Spiro: same place in HQ, new picture (hidden / order stay as they are in HQ)
      const { id: _i, booking_id: _b, position: _p, hidden: _h, spiro_hidden: _s, spiro_pos: _q, ...fresh } = row;
      const { error } = await admin.from('media_items').update(fresh).eq('id', w.id); if (error) throw new Error(error.message);
      return;
    }
    const { error } = await admin.from('media_items').insert(row);
    if (error?.code === '23505') { for (const k of [row.key_web, row.key_thumb, row.key_full].filter(Boolean)) await R2.del(k); return; } // another slice saved it first
    if (error) throw new Error(error.message);
  };
  let copied = 0; // about 25 files per slice: a worker has a CPU limit, and going over it cuts off every job it's running
  while (st.i < st.work.length && more() && copied < 25) {
    const batch = st.work.slice(st.i, st.i + 4); copied += batch.length;
    const res = await Promise.allSettled(batch.map(one)); // let the whole batch settle, so a retry sees what was saved
    const bad = res.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined; if (bad) throw bad.reason;
    st.i += batch.length; job.done = st.i;
    await saveJob(job.id, { done: st.i });
  }
  if (st.i < st.work.length) return false;
  if (st.sync) { if (st.gone?.length) await saveQ(b.spiro_order_id, { sync_error: `Spiro lists ${st.gone.length} file${st.gone.length === 1 ? '' : 's'} it can't open: ${st.gone.map((g: any) => g.name).join(', ').slice(0, 300)}` }); return true; }
  // videos and tour: links only (videos stay on Vimeo, tours where they're hosted). Filled in only if the order has none yet.
  const patch: any = {};
  const spiroVids = vidLinks(st.vids ?? []);
  if (!((b.videos as any[]) ?? []).length && spiroVids.length) patch.videos = spiroVids;
  if (!b.tour_url && st.tourUrls?.length) patch.tour_url = st.tourUrls[0];
  const extra = [...new Set(st.tourUrls ?? [])].filter(u => u !== (patch.tour_url || b.tour_url));
  if (extra.length && !((b.extra_tours as any[]) ?? []).length) patch.extra_tours = extra;
  if (Object.keys(patch).length) { await admin.from('bookings').update({ ...patch, updated_at: now() }).eq('id', b.id); Object.assign(b, patch); }
  // match report: Spiro vs HQ
  const items = (await itemsOf(b.id)).filter(i => i.source === 'spiro');
  const hq = {
    photos: items.filter(i => i.kind === 'photo').length, photosShown: items.filter(i => i.kind === 'photo' && !i.hidden).length, photosHidden: items.filter(i => i.kind === 'photo' && i.hidden).length,
    floorplans: items.filter(i => i.kind === 'floorplan' && !i.hidden).length, files: items.filter(i => i.kind === 'file' && !i.hidden).length,
    // videos: each Spiro video whose link is on the order (branded, or unbranded when that's all it has)
    videos: (st.vids ?? []).filter((v: any) => ((b.videos as any[]) ?? []).some((x: any) => x?.url && [v.brandedUrl, v.unbrandedUrl].filter(Boolean).map(vim).includes(x.url))).length,
    tours: new Set([b.tour_url, ...((b.extra_tours as any[]) ?? [])].filter(Boolean)).size,
  };
  const sp = st.spiroCounts, keys = ['photos', 'photosShown', 'photosHidden', 'floorplans', 'files', 'videos', 'tours'];
  const px = st.px as number[][], avg = (a: number[]) => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null;
  job.report = { ...(st.gone?.length ? { gone: st.gone } : {}), ...(st.fromDropbox?.length ? { fromDropbox: st.fromDropbox } : {}), spiroOrder: st.code, rows: keys.map(k => ({ what: k, spiro: sp[k], hq: (hq as any)[k], match: sp[k] === (hq as any)[k] })),
    exact: keys.every(k => sp[k] === (hq as any)[k]), spiroFullResolutionLinks: sp.fullResolutionLinks,
    webPhotos: px.length ? { longSideMin: Math.min(...px.map(p => Math.max(p[0], p[1]))), longSideMax: Math.max(...px.map(p => Math.max(p[0], p[1]))),
      avgKB: Math.round((avg(px.map(p => p[2])) ?? 0) / 1024), maxKB: Math.round(Math.max(...px.map(p => p[2])) / 1024) } : null };
  st.px = px.length > 200 ? px.slice(0, 200) : px;
  return true;
}

/* ---------- Download All zips (prebuilt in R2; stored, not compressed: photos don't shrink) ---------- */
function zipEntries(b: any, items: any[], v: 'full' | 'web') {
  const ph = visible(items, 'photo');
  return ph.map((it, i) => { const full = v === 'full' && it.key_full;
    return { name: photoName(b, i, ph.length, full ? fullExt(it) : 'jpg'), key: full ? it.key_full : it.key_web, size: full ? it.size_full : it.size_web, crc: full ? it.crc_full : it.crc_web }; });
}
const PART = 8 * 1024 * 1024;
async function stepZip(job: any, b: any, more: () => boolean) {
  const st = job.state;
  const items = await itemsOf(b.id);
  if (!st.v) { // pick the next variant that's out of date
    const { data: zs } = await admin.from('media_zips').select('*').eq('booking_id', b.id);
    st.todo = [];
    for (const v of ['full', 'web'] as const) {
      const sig = await zipSig(b, items, v); const row = (zs ?? []).find(z => z.variant === v);
      if (!sig) { if (row) { await R2.del(row.key); await admin.from('media_zips').delete().eq('booking_id', b.id).eq('variant', v); } continue; }
      if (row?.sig !== sig) st.todo.push({ v, sig });
    }
    if (!st.todo.length) return true;
    const t = st.todo.shift(); st.v = t.v; st.sig = t.sig;
    st.entries = zipEntries(b, items, st.v);
    if (st.entries.some((e: any) => e.size == null || e.crc == null || !e.key)) { st.v = null; st.wait = (st.wait || 0) + 1; return st.wait > 20; } // uploads still being checked
    st.key = `orders/${b.id}/zips/${st.v}-${st.sig}.zip`; st.uploadId = await R2.mpStart(st.key); st.etags = []; st.i = 0; st.offset = 0; st.central = [];
    job.total = st.entries.length * 2; job.done = 0;
  }
  const enc = new TextEncoder(), d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let buf: Uint8Array[] = [], bufLen = 0;
  const push = (x: Uint8Array) => { buf.push(x); bufLen += x.length; st.offset += x.length; };
  const flush = async (force = false) => {
    while (bufLen >= PART || (force && bufLen > 0)) {
      const all = new Uint8Array(bufLen); let o = 0; for (const x of buf) { all.set(x, o); o += x.length; }
      const n = force ? all.length : PART, part = all.subarray(0, n);
      st.etags.push(await R2.mpPart(st.key, st.uploadId, st.etags.length + 1, part));
      buf = n < all.length ? [all.slice(n)] : []; bufLen = all.length - n;
    }
  };
  try {
    // keep going until the time is up AND the buffer has been flushed (parts must be >= 5 MB, except the last)
    while (st.i < st.entries.length && (more() || bufLen > 0)) {
      const e = st.entries[st.i], name = enc.encode(e.name), start = st.offset;
      if (start + 30 + name.length + e.size > 0xfffffff0) throw new Error('This order is over 4 GB, too big for one zip.');
      const lh = new Uint8Array(30 + name.length), lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint16(8, 0, true);
      lv.setUint16(10, time, true); lv.setUint16(12, date, true); lv.setUint32(14, e.crc, true); lv.setUint32(18, e.size, true); lv.setUint32(22, e.size, true);
      lv.setUint16(26, name.length, true); lh.set(name, 30);
      push(lh);
      const data = await fetchBytes(await R2.get(e.key), 'R2 read ' + e.name);
      if (data.length !== e.size) throw new Error(`Size changed for ${e.name}; run the zip again.`);
      push(data);
      st.central.push({ n: e.name, crc: e.crc, size: e.size, off: start });
      st.i++; job.done = st.i;
      await flush();
      if (!more() && bufLen >= 5 * 1024 * 1024) await flush(true);
    }
    if (st.i < st.entries.length) { if (bufLen) await flush(true); return false; }
    // central directory + end record, then the last part
    const cdStart = st.offset;
    for (const c of st.central) {
      const name = enc.encode(c.n), h = new Uint8Array(46 + name.length), v = new DataView(h.buffer);
      v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, 20, true); v.setUint16(8, 0x0800, true); v.setUint16(10, 0, true);
      v.setUint16(12, time, true); v.setUint16(14, date, true); v.setUint32(16, c.crc, true); v.setUint32(20, c.size, true); v.setUint32(24, c.size, true);
      v.setUint16(28, name.length, true); v.setUint32(42, c.off, true); h.set(name, 46); push(h);
    }
    const end = new Uint8Array(22), ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, st.central.length, true); ev.setUint16(10, st.central.length, true);
    ev.setUint32(12, st.offset - cdStart, true); ev.setUint32(16, cdStart, true); push(end);
    await flush(true);
    await R2.mpDone(st.key, st.uploadId, st.etags);
  } catch (e) { if (st.uploadId) await R2.mpAbort(st.key, st.uploadId).catch(() => {}); st.v = null; throw e; }
  const { data: old } = await admin.from('media_zips').select('key').eq('booking_id', b.id).eq('variant', st.v).maybeSingle();
  await admin.from('media_zips').upsert({ booking_id: b.id, variant: st.v, sig: st.sig, key: st.key, size: st.offset, count: st.central.length, built_at: now() });
  if (old?.key && old.key !== st.key) await R2.del(old.key);
  st.v = null; st.entries = null; st.central = null; st.etags = null; st.uploadId = null;
  return false; // next variant (or done) on the next slice
}

/* ---------- order cover (portal lists, link previews): the first photo's preview, in the public covers bucket ---------- */
async function setCover(b: any) {
  const first = visible(await itemsOf(b.id), 'photo')[0];
  const src = first ? `r2:${first.id}:${first.crc_web ?? first.size_thumb}` : null;
  const { data: cur } = await admin.from('bookings').select('cover_src, cover_url').eq('id', b.id).single();
  if (src === (cur?.cover_src ?? null) && (!src || cur?.cover_url)) return;
  if (!first) { await admin.from('bookings').update({ cover_url: null, cover_src: null }).eq('id', b.id); return; }
  const bytes = await fetchBytes(await R2.get(first.key_thumb || first.key_web), 'cover');
  const path = `${b.id}/${Date.now()}.jpg`;
  const up = await admin.storage.from('covers').upload(path, bytes, { contentType: 'image/jpeg', upsert: true });
  if (up.error) throw new Error('cover upload: ' + up.error.message);
  const { data: old } = await admin.storage.from('covers').list(b.id);
  const stale = (old ?? []).map(o => `${b.id}/${o.name}`).filter(p => p !== path);
  if (stale.length) await admin.storage.from('covers').remove(stale);
  await admin.from('bookings').update({ cover_url: admin.storage.from('covers').getPublicUrl(path).data.publicUrl, cover_src: src }).eq('id', b.id);
}

/* ---------- HQ view ---------- */
async function listFor(b: any) {
  const items = await itemsOf(b.id);
  const s = 3 * 3600;
  const out = await Promise.all(items.map(async it => ({
    id: it.id, kind: it.kind, position: it.position, name: it.name, source: it.source, hidden: it.hidden, edit_type: it.edit_type,
    width: it.width, height: it.height, size_full: it.size_full, size_web: it.size_web, archive: it.archive_status, archive_error: it.archive_error, dropbox_path: it.dropbox_path,
    thumb: it.key_thumb || it.key_web ? await R2.presign('GET', it.key_thumb || it.key_web, s) : null,
    web: it.key_web ? await R2.presign('GET', it.key_web, s) : null,
    full: it.key_full ? await R2.presign('GET', it.key_full, s) : null,
  })));
  const { data: jobs } = await admin.from('media_jobs').select('id, kind, status, total, done, error, report, created_at, updated_at').eq('booking_id', b.id).order('created_at', { ascending: false }).limit(10);
  const { data: zips } = await admin.from('media_zips').select('variant, size, count, built_at, sig').eq('booking_id', b.id);
  const cur = { full: await zipSig(b, items, 'full'), web: await zipSig(b, items, 'web') };
  return { links: b.spiro_links ?? null, imported: imported(b), items: out, jobs, zips: (zips ?? []).map(z => ({ ...z, current: z.sig === (cur as any)[z.variant] })), media_store: b.media_store, dropbox_path: b.dropbox_path, locked: locked(b) };
}

/* ---------- Spiro import queue (server-side; no HQ tab needed) ---------- */
const fmtPhone = (p: string) => { const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : (p || null); };
const queueKick = () => start({ action: 'queue_tick' });
// The client (matched on Spiro id, then email). An existing client's details are never changed here, only linked to Spiro.
class Unsure extends Error {}
async function spiroClient(a: any) {
  // skip_clients: Spiro clients that couldn't be matched. With an `hq` id, Chris has said which HQ client gets their orders.
  const { data: st } = await admin.from('spiro_import_state').select('skip_clients').eq('id', 1).single();
  const said = ((st?.skip_clients as any[]) ?? []).find(x => x.id === a.agentId);
  if (said?.hq) return said.hq as string;
  if (said) throw new Unsure(`Not sure which HQ client ${a.firstName} ${a.lastName} is.`);
  let { data: ag } = await admin.from('agents').select('id, spiro_agent_id').eq('spiro_agent_id', a.agentId).maybeSingle();
  if (!ag && a.emailAddress) {
    const { data: m } = await admin.from('agents').select('id, spiro_agent_id, last_name').ilike('email', lc(a.emailAddress).trim().replace(/[%_\\]/g, '\\$&')).is('spiro_agent_id', null).limit(3);
    if ((m?.length || 0) > 1 || (m?.length && lc(m[0].last_name).trim() !== lc(a.lastName).trim())) throw new Unsure(`Not sure which HQ client ${a.firstName} ${a.lastName} (${a.emailAddress}) is.`);
    if (m?.length) { ag = m[0]; await admin.from('agents').update({ spiro_agent_id: a.agentId }).eq('id', ag.id); }
  }
  if (ag) return ag.id as string;
  const { data: same } = await admin.from('agents').select('id').ilike('full_name', `${a.firstName ?? ''} ${a.lastName ?? ''}`.trim()).limit(1);
  if (same?.length) throw new Unsure(`HQ has a different ${a.firstName} ${a.lastName} (other email).`);
  let companyId: string | null = null;
  if (a.companyId) {
    const { data: co } = await admin.from('companies').select('id').eq('spiro_company_id', a.companyId).maybeSingle();
    companyId = co?.id ?? null;
    if (!companyId) {
      const { data: byName } = await admin.from('companies').select('id').eq('name', a.companyName).limit(1);
      if (byName?.length) { companyId = byName[0].id; await admin.from('companies').update({ spiro_company_id: a.companyId }).eq('id', companyId); }
      else {
        const c = (await spiro(`/companies/${a.companyId}`))?.data;
        const { data: n, error } = await admin.from('companies').insert({ name: a.companyName, spiro_company_id: a.companyId, admin_email: c?.contact?.emailAddress || c?.adminEmail || null, admin_phone: c?.contact?.phoneNumber || c?.adminPhone || null }).select('id').single();
        if (error) throw new Error('company: ' + error.message); companyId = n.id;
      }
    }
  }
  const { data: n, error } = await admin.from('agents').insert({ spiro_agent_id: a.agentId, full_name: `${a.firstName ?? ''} ${a.lastName ?? ''}`.trim(), first_name: a.firstName, last_name: a.lastName,
    email: lc(a.emailAddress) || null, phone: fmtPhone(a.phoneNumber), company_id: companyId, brokerage: a.companyName || null, preferences: 'Imported from Spiro' }).select('id').single();
  if (error?.code === '23505') { const { data: w } = await admin.from('agents').select('id').eq('spiro_agent_id', a.agentId).single(); return w!.id as string; } // added by another order a moment ago
  if (error) throw new Error('client: ' + error.message);
  const pic = (await spiro(`/agents/${a.agentId}`))?.data?.media?.profilePictureUrl;
  if (pic) try {
    const r = await fetch(pic), path = `spiro/${a.agentId}.jpg`;
    if (r.ok) {
      const up = await admin.storage.from('agent-photos').upload(path, new Uint8Array(await r.arrayBuffer()), { contentType: r.headers.get('content-type') || 'image/jpeg', upsert: true, cacheControl: '31536000' });
      if (!up.error) await admin.from('agents').update({ photo_url: admin.storage.from('agent-photos').getPublicUrl(path).data.publicUrl, photo_path: path }).eq('id', n.id);
    }
  } catch (e) { console.error('client photo', String(e)); }
  return n.id as string;
}
// Paid status, as Spiro has it: an order is paid when a real (non-zero) invoice covering it is paid, whoever paid it (the agent or
// their company), and nothing is still due. $0 invoices only mean "someone else is billed", so they don't count.
const invRows = (invoices: any[]) => invoices.map((i: any) => ({ id: i.invoiceId, ref: i.referenceNumber, status: i.status, payee: i.payee?.payeeType, payee_name: i.payee?.companyName || i.payee?.agentName,
  total: i.amount?.total ?? null, due: i.amount?.amountDue ?? null, created: i.dateCreated, paid_at: i.dateFullyPaid, orders: i.orderCount }));
function paidFrom(inv: any[], total: number) {
  const open = inv.some(i => i.status !== 'Paid' && +(i.due ?? i.total ?? 0) > 0);
  const settled = open ? null : inv.filter(i => i.status === 'Paid' && i.paid_at && +(i.total || 0) > 0).sort((a, b) => String(a.paid_at).localeCompare(String(b.paid_at)))[0] || null;
  return { paid: !!settled || total === 0, paid_at: settled?.paid_at || null, paid_method: settled ? 'spiro' : null, paid_note: settled ? `Paid in Spiro · invoice ${settled.ref}` : null };
}
// An order already in HQ: only its paid status follows Spiro (never back to unpaid, never the price)
async function refreshPaid(b: any) {
  if (b.paid || !b.spiro_order_id) return false;
  const inv = invRows((await spiro(`/orders/${b.spiro_order_id}/invoices`))?.data ?? []), p = paidFrom(inv, +b.total || 0);
  await admin.from('bookings').update({ spiro_invoices: inv, ...(p.paid ? { ...p, payment_status: 'paid' } : {}), updated_at: now() }).eq('id', b.id).eq('paid', false);
  return p.paid;
}
// A new HQ order from a delivered Spiro order: same fields as the first Spiro import (dropbox function), without the Dropbox writes
async function createFromSpiro(sid: string, hold: boolean, allowDupe = false) {
  const base = `/orders/${sid}`, o = (await spiro(base))?.data;
  if (!o) throw new Error('That order is not in Spiro.');
  if (o.lifecycle?.isCancelled || !o.website?.deliveredAt) throw new Error('Only delivered Spiro orders are imported.');
  const services = (await spiro(base + '/services'))?.data ?? [];
  const appts = ((await spiro(base + '/appointments'))?.data ?? []).filter((x: any) => !x.events?.cancelledAt && x.status !== 'Cancelled')
    .sort((x: any, y: any) => String(x.events?.arrivalWindowStart).localeCompare(String(y.events?.arrivalWindowStart)));
  const invoices = (await spiro(base + '/invoices'))?.data ?? [];
  const a = o.agent, addr = o.property.address, pr = o.pricing, agentId = await spiroClient(a);
  const { data: own } = await admin.from('agents').select('full_name, email, phone, spiro_agent_id').eq('id', agentId).maybeSingle();
  const hq = own && own.spiro_agent_id !== a.agentId ? own : null; // moved to another HQ client: show that client's details
  const companyPays = !!pr.companyPaysAllInvoices;
  const total = +pr.totalSalePrice || 0, inv = invRows(invoices), pay = paidFrom(inv, total), paid = pay.paid;
  if (!allowDupe) {
    const street = slugify(addr.streetAddress), from = new Date(new Date(o.identity.dateSubmitted).getTime() - 60 * 864e5).toISOString();
    const { data: near } = await admin.from('bookings').select('number, address').eq('agent_id', agentId).is('spiro_order_id', null).neq('status', 'cancelled').gte('created_at', from).limit(200);
    const same = (near ?? []).find(x => slugify(x.address) === street);
    if (same) throw new Unsure(`HQ already has order #${same.number} for this client at the same address.`);
  }
  const row: any = {
    spiro_order_id: sid, order_no: o.identity.trackingCode, source: 'spiro', agent_id: agentId,
    // held: the portal leaves out 'requested' + 'unpaid', and no property website is made until it's completed
    status: hold ? 'requested' : 'completed', payment_status: hold ? 'unpaid' : paid ? 'paid' : 'unpaid',
    client_name: hq?.full_name || `${a.firstName ?? ''} ${a.lastName ?? ''}`.trim(), client_email: lc(hq?.email || a.emailAddress) || null, client_phone: hq?.phone || fmtPhone(a.phoneNumber),
    address: addr.streetAddress, unit: addr.unitNumber || null, city: addr.city, state: addr.stateOrProvince, zip: addr.postalCode,
    sqft: o.property.specs?.squareFeet || null, shoot_start: appts[0]?.events?.arrivalWindowStart || null,
    items: [{ kind: 'package', name: o.bundle?.name || 'Spiro order', price: total, includes: services.map((s: any) => String(s.name).trim()) },
      ...(o.addOns ?? []).map((x: any) => ({ kind: 'service', name: String(x.name || '').trim(), price: 0 }))],
    subtotal: total, total, created_at: o.identity.dateSubmitted, delivered_at: o.website.deliveredAt,
    invoice: true, require_payment: false, bill_to: companyPays ? 'company' : 'agent', spiro_invoices: inv,
    ...pay, media_store: 'r2', imported_at: now(), updated_at: now(),
  };
  const who = appts[0]?.photographer?.name;
  if (who) { const { data: tm } = await admin.from('team_members').select('id').eq('full_name', who).limit(1); if (tm?.length) row.photographer_id = tm[0].id; }
  const { data: b, error } = await admin.from('bookings').insert(row).select('id').single();
  if (error) throw new Error(error.message);
  // new orders pick up the client's "require payment" setting; these were already delivered in Spiro
  await admin.from('bookings').update({ require_payment: false }).eq('id', b.id);
  return b.id as string;
}
async function saveQ(sid: string, patch: any) { const { error } = await admin.from('spiro_import_queue').update({ ...patch, updated_at: now() }).eq('spiro_order_id', sid); if (error) throw new Error(error.message); }
// Show a new order to its client: completed (gives it its property website), with its real paid status
async function publish(bid: string) {
  const { data: bk } = await admin.from('bookings').select('paid, status').eq('id', bid).single();
  if (bk!.status !== 'requested') return;
  const { error } = await admin.from('bookings').update({ status: 'completed', payment_status: bk!.paid ? 'paid' : 'unpaid', updated_at: now() }).eq('id', bid).eq('status', 'requested');
  if (error) throw new Error(error.message);
  await admin.from('tours_3d').delete().eq('booking_id', bid).eq('status', 'waiting'); // old orders aren't new tour work
}
const WAIT_PAY = 'Waiting for payment in Spiro';
async function waitsForPayment(bid: string) { const { data: k } = await admin.from('bookings').select('paid, bill_to').eq('id', bid).single(); return !k!.paid && k!.bill_to !== 'company'; }
const outcome = (ok: boolean, msg?: string) => admin.rpc('spiro_import_outcome', { p_ok: ok, p_msg: msg ?? null });
async function giveBack(q: any, msg: string) { // try again later, up to 3 times (being asked to slow down doesn't count as a try)
  const slow = /rate-limiting/i.test(msg), last = !slow && q.attempts >= 3;
  await saveQ(q.spiro_order_id, { status: last ? 'failed' : 'queued', job_id: null, error: msg.slice(0, 500), ...(slow ? { attempts: Math.max(0, q.attempts - 1) } : {}) });
  if (!slow) await outcome(false, msg);
}
// Where a running order stands. Finished: compare with Spiro, and only an exact match reaches the client.
async function advance(cur: any) {
  const age = Date.now() - new Date(cur.updated_at).getTime();
  if (!cur.job_id) { if (age > 300_000) await giveBack(cur, 'Timed out while reading the order.'); return; }
  const { data: jobs } = await admin.from('media_jobs').select('id, kind, status, error, report, updated_at').eq('booking_id', cur.booking_id).gte('created_at', cur.started_at).order('created_at');
  const job = (jobs ?? []).find(j => j.id === cur.job_id), open = (jobs ?? []).find(j => ['queued', 'running'].includes(j.status)), bad = (jobs ?? []).find(j => j.status === 'failed');
  if (bad) return await giveBack(cur, bad.error || 'Copy failed');
  if (open) { if (Date.now() - new Date(open.updated_at).getTime() > staleAfter(open.kind)) await kick(open.id); return; } // cut off: start its next slice
  if (!job || job.status !== 'done') return;
  if (!(jobs ?? []).some(j => j.kind === 'zip') && Date.now() - new Date(job.updated_at).getTime() < 60_000) return; // the zip is about to be queued
  const exact = job.report?.exact === true;
  const { data: mine } = await admin.from('spiro_import_queue').update({ status: exact ? 'done' : 'review', error: exact ? null : job.report?.gone?.length ? `Spiro can't serve ${job.report.gone.length} file${job.report.gone.length === 1 ? '' : 's'}: ${job.report.gone.map((g: any) => g.name).join(', ').slice(0, 300)}` : 'Counts differ from Spiro', report: job.report ?? null, finished_at: now(), updated_at: now() })
    .eq('spiro_order_id', cur.spiro_order_id).eq('status', 'running').select('spiro_order_id'); // two ticks can't both finish it
  if (!mine?.length) return;
  if (exact && cur.publish) {
    try { await admin.from('bookings').update({ media_store: 'r2' }).eq('id', cur.booking_id); if (cur.created_order && await waitsForPayment(cur.booking_id)) await saveQ(cur.spiro_order_id, { error: WAIT_PAY }); else { if (cur.created_order) await publish(cur.booking_id); await saveQ(cur.spiro_order_id, { hold: false }); } }
    catch (e) { await saveQ(cur.spiro_order_id, { status: 'review', error: 'Copied, but could not be shown: ' + String((e as Error)?.message || e).slice(0, 300) }); return void await outcome(false, 'publish failed'); }
  }
  await outcome(exact || !!job.report?.gone?.length, 'Counts differ from Spiro');
}
async function startOne(q: any) {
  const sid = q.spiro_order_id;
  try {
    const { data: ex } = await admin.from('bookings').select('id, cover_url, spiro_order_id, paid, total, media_store').eq('spiro_order_id', sid).maybeSingle();
    let bid = ex?.id as string | undefined, created = q.created_order;
    if (!bid) { bid = await createFromSpiro(sid, true, !!q.allow_dupe); created = true; }
    else if (!created) await refreshPaid(ex); // already in HQ: it stays on its current storage until everything is copied and matches
    await saveQ(sid, { booking_id: bid, created_order: created });
    const b = await booking(bid), p = await planSpiro(b, sid);
    await admin.from('bookings').update({ spiro_links: { ...(b.spiro_links ?? {}), ...p.links } }).eq('id', bid);
    const jobId = await newJob(bid, 'spiro_import', { work: p.work, spiroCounts: p.spiroCounts, vids: p.vids, tourUrls: p.tourUrls, code: p.code, keepCover: !created && !!ex?.cover_url }, p.work.length, null);
    await saveQ(sid, { job_id: jobId, spiro_counts: p.spiroCounts });
  } catch (e) {
    const msg = String((e as Error)?.message || e); console.error('queue', sid, msg);
    if (e instanceof Unsure) await saveQ(sid, { status: 'review', error: msg.slice(0, 500) });
    else await giveBack(q, msg);
  }
}
// One step of the queue. Safe to call any time (a timer calls it every minute): finishes what's done, un-sticks what stalled, starts the next ones.
/* ---------- automatic: new Spiro orders + media sync (a one-minute timer calls queue_auto only when there's something to do) ---------- */
const COUNTS = (m: any) => ({ p: m?.photoCount ?? 0, v: m?.videoCount ?? 0, f: m?.floorPlanCount ?? 0, t: m?.virtualTourCount ?? 0, n: m?.totalCount ?? 0 });
const sameCounts = (a: any, b: any) => ['p', 'v', 'f', 't', 'n'].every(k => (a?.[k] ?? 0) === (b?.[k] ?? 0));
// Read Spiro's order list: queue newly delivered orders, mark orders whose media counts changed. Every 10 minutes for the last
// 90 days of orders; once a night for all of them, when every order delivered in the last 60 days is also compared file by file.
async function autoCheck(full: boolean) {
  const since = full ? '2015-01-01' : new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  const rows = await spiroAll(`/orders?filter[status][eq]=delivered&filter[dateSubmitted][gte]=${since}`);
  const known = new Map<string, any>();
  for (let i = 0; i < rows.length; i += 200) {
    const { data, error } = await admin.from('spiro_import_queue').select('spiro_order_id, status, list_counts, delivered_at').in('spiro_order_id', rows.slice(i, i + 200).map(r => r.orderId));
    if (error) throw new Error(error.message); (data ?? []).forEach(k => known.set(k.spiro_order_id, k));
  }
  const fresh = rows.filter(r => !known.has(r.orderId)), changed: string[] = [], night: string[] = [];
  if (fresh.length) {
    const { data: last } = await admin.from('spiro_import_queue').select('position').order('position', { ascending: false }).limit(1);
    const at = (last?.[0]?.position ?? 0) + 1;
    const { error } = await admin.from('spiro_import_queue').upsert(fresh.map((r, k) => ({ spiro_order_id: r.orderId, position: at + k, hold: true, publish: true, client: r.client?.agentName, spiro_agent_id: r.client?.agentId,
      address: r.property?.address?.streetAddress || r.mediaTitle, list_counts: COUNTS(r.media), delivered_at: r.website?.deliveredAt || null })), { onConflict: 'spiro_order_id', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }
  const base: any[] = [];
  for (const r of rows) {
    const k = known.get(r.orderId); if (!k) continue;
    const c = COUNTS(r.media), moved = k.list_counts && !sameCounts(k.list_counts, c);
    if (k.status === 'done' && moved) changed.push(r.orderId);
    else if (full && k.status === 'done' && Date.now() - new Date(r.website?.deliveredAt || 0).getTime() < 60 * 864e5) night.push(r.orderId);
    if (!k.list_counts || moved || (!k.delivered_at && r.website?.deliveredAt)) base.push({ id: r.orderId, c, d: r.website?.deliveredAt || null });
  }
  for (let i = 0; i < base.length; i += 20) await Promise.all(base.slice(i, i + 20).map(x => saveQ(x.id, { list_counts: x.c, delivered_at: x.d, ...(changed.includes(x.id) ? { sync_due: true, sync_tries: 0 } : {}) })));
  if (night.length) await admin.from('spiro_import_queue').update({ sync_due: true, sync_tries: 0 }).in('spiro_order_id', night);
  return { full, orders: rows.length, new: fresh.length, changed: changed.length, compared: night.length };
}
// One order: make HQ follow what CHANGED in Spiro since the last look. Whatever was hidden, reordered or uploaded in HQ stays.
async function syncOne(sid: string, force = false) {
  const { data: q } = await admin.from('spiro_import_queue').select('*').eq('spiro_order_id', sid).maybeSingle();
  if (!q?.booking_id || q.status !== 'done') throw new Bad("This order isn't imported yet.", 409);
  const { data: open } = await admin.from('media_jobs').select('id').eq('booking_id', q.booking_id).eq('kind', 'spiro_import').in('status', ['queued', 'running']).limit(1);
  if (open?.length) return { busy: true };
  const b = await booking(q.booking_id), p = await planSpiro(b, sid), items = await itemsOf(b.id), t = now();
  const log: any = { added: 0, replaced: 0, hidden: 0, shown: 0, moved: 0, videos: 0, tours: 0 }, work: any[] = [], patches: [string, any][] = [];
  const mine = items.filter(i => i.source === 'spiro' && i.spiro_media_id), byId = new Map(mine.map(i => [`${i.kind}:${i.spiro_media_id}`, i]));
  const now_ = new Set((['photo', 'floorplan', 'file'] as const).flatMap(k => p.raw[k].map((x: any) => `${k}:${x.mediaId}`)));
  const live = mine.filter(i => i.spiro_pos !== -1), gone = live.filter(i => !now_.has(`${i.kind}:${i.spiro_media_id}`));
  if (!force && gone.length > Math.max(3, live.length / 2)) throw new Bad(`Spiro no longer lists ${gone.length} of this order's ${live.length} files. Nothing was changed; check it in Spiro, then press Sync Now on the order.`, 409);
  for (const i of gone) { patches.push([i.id, { spiro_pos: -1, spiro_hidden: true, ...(i.hidden ? {} : { hidden: true }) }]); if (!i.hidden) log.hidden++; }
  for (const kind of ['photo', 'floorplan', 'file'] as const) {
    const of = items.filter(i => i.kind === kind), own = kind === 'photo' && (of.some(i => i.source !== 'spiro') || of.some(i => i.source === 'spiro' && i.spiro_pos != null && i.spiro_pos >= 0 && i.position !== i.spiro_pos)); // the order of the photos was set in HQ
    let end = Math.max(-1, ...of.map(i => i.position));
    p.raw[kind].forEach((x: any, n: number) => {
      const it = byId.get(`${kind}:${x.mediaId}`), sh = x.displayPageActive === false, url = kind === 'photo' ? x.image?.webUrl || x.image?.defaultUrl : x.downloadUrl;
      if (!url) return;
      const file = kind === 'photo' ? { web: url, thumb: x.image?.thumbnailUrl || null } : { full: url };
      if (!it) { // new, or the new version of a file that was removed (same name): it takes that one's place
        const was = gone.find(g => g.kind === kind && lc(g.name) === lc(x.name)), hqHas = of.some(i => i.source !== 'spiro' && !i.hidden && lc(i.name) === lc(x.name));
        work.push({ kind, sid: String(x.mediaId), name: x.name, pos: own ? (was ? was.position : ++end) : n, sp: n, sh, hidden: sh || hqHas || !!(was && was.hidden && !was.spiro_hidden), ...file });
        was ? log.replaced++ : log.added++; if (was && !was.hidden) log.hidden--; return;
      }
      const c: any = {};
      if (it.spiro_src && it.spiro_src !== srcOf(url)) { work.push({ id: it.id, kind, sid: String(x.mediaId), name: x.name, pos: n, ...file }); log.replaced++; }
      else if (!it.spiro_src) c.spiro_src = srcOf(url);
      if (it.spiro_hidden !== sh) { c.spiro_hidden = sh; if (sh && !it.hidden) { c.hidden = true; log.hidden++; } else if (!sh && it.hidden && it.spiro_hidden) { c.hidden = false; log.shown++; } }
      if (!own && it.spiro_pos !== n) { c.spiro_pos = n; c.position = n; log.moved++; }
      if (Object.keys(c).length) patches.push([it.id, c]);
    });
  }
  // video and tour links: add what Spiro added, take out what Spiro took out
  const vids = vidLinks(p.vids), had = (b.videos as any[]) ?? [], tours = [...new Set(p.tourUrls)] as string[], hadT = [b.tour_url, ...((b.extra_tours as any[]) ?? [])].filter(Boolean) as string[];
  const lastV: string[] = q.synced?.videos ?? had.map(v => v.url).filter(u => vids.some(v => v.url === u)), lastT: string[] = q.synced?.tours ?? hadT.filter(u => tours.includes(u));
  const addV = vids.filter(v => !lastV.includes(v.url) && !had.some(h => h.url === v.url)), cutV = had.filter(h => lastV.includes(h.url) && !vids.some(v => v.url === h.url));
  const addT = tours.filter(u => !lastT.includes(u) && !hadT.includes(u)), cutT = hadT.filter(u => lastT.includes(u) && !tours.includes(u));
  const bk: any = {};
  if (addV.length || cutV.length) { bk.videos = [...had.filter(h => !cutV.includes(h)), ...addV]; log.videos = addV.length + cutV.length; }
  if (addT.length || cutT.length) { const all = [...hadT.filter(u => !cutT.includes(u)), ...addT]; bk.tour_url = all[0] ?? null; bk.extra_tours = all.length > 1 ? all.slice(1) : null; log.tours = addT.length + cutT.length; }
  if (Object.keys(bk).length) { const { error } = await admin.from('bookings').update({ ...bk, updated_at: t }).eq('id', b.id); if (error) throw new Error(error.message); }
  for (let i = 0; i < patches.length; i += 20) await Promise.all(patches.slice(i, i + 20).map(async ([id, c]) => {
    const { error } = await admin.from('media_items').update('hidden' in c || 'position' in c ? { ...c, updated_at: t } : c).eq('id', id); if (error) throw new Error(error.message); }));
  const any = Object.values(log).some(n => (n as number) > 0);
  await saveQ(sid, { sync_due: false, sync_tries: 0, sync_error: null, synced_at: t, synced: { videos: vids.map(v => v.url), tours }, ...(any ? { sync_log: [{ at: t, ...log }, ...((q.sync_log as any[]) ?? [])].slice(0, 10) } : {}) });
  const { data: cv } = await admin.from('bookings').select('cover_src, cover_url').eq('id', b.id).single(), keep = !!cv!.cover_url && !String(cv!.cover_src || '').startsWith('r2:'); // a cover picked in HQ stays
  if (work.length) await newJob(b.id, 'spiro_import', { sync: true, sid, work, vids: [], tourUrls: [], code: p.code, keepCover: keep }, work.length, null);
  else if (log.hidden || log.shown || log.moved) { await syncCounts(b.id); await queueZips(b.id, null, keep); if (!keep) await setCover(b).catch(e => console.error('cover', String(e))); }
  return { changed: any, log, copying: work.length };
}
async function syncFailed(sid: string, msg: string) {
  const { data: q } = await admin.from('spiro_import_queue').select('sync_tries').eq('spiro_order_id', sid).maybeSingle(); if (!q) return;
  const slow = /rate-limiting/i.test(msg), n = q.sync_tries + (slow ? 0 : 1), stop = n >= 3 || /no longer lists/.test(msg);
  await saveQ(sid, { sync_due: !stop, sync_tries: n, sync_error: slow ? null : msg.slice(0, 400), synced_at: now() });
}
async function autoTick() {
  const { data: st } = await admin.from('spiro_import_state').select('*').eq('id', 1).single();
  const H = new Date().getUTCHours(), due = Date.now() - new Date(st!.last_check || 0).getTime() > 560_000;
  if (due) {
    const { data: won } = await admin.from('spiro_import_state').update({ last_check: now() }).eq('id', 1).or(`last_check.is.null,last_check.lt.${new Date(Date.now() - 560_000).toISOString()}`).select('id'); // one check at a time
    if (won?.length) try {
      const full = !st!.last_full || (H >= 7 && H < 11 && Date.now() - new Date(st!.last_full).getTime() > 16 * 3600e3);
      const res = await autoCheck(full);
      await admin.from('spiro_import_state').update({ last_result: { ...res, at: now() }, last_error: null, ...(full ? { last_full: now() } : {}) }).eq('id', 1);
    } catch (e) { console.error('auto check', String((e as Error)?.stack || e)); await admin.from('spiro_import_state').update({ last_error: String((e as Error)?.message || e).slice(0, 300) }).eq('id', 1); }
    if (won?.length && Date.now() - new Date(st!.paid_check || 0).getTime() > 55 * 60_000) { // hourly: paid in Spiro since? (and show the ones that waited for it)
      await admin.from('spiro_import_state').update({ paid_check: now() }).eq('id', 1);
      const { data: bs } = await admin.from('bookings').select('id, spiro_order_id, paid, total').eq('source', 'spiro').eq('paid', false).not('spiro_order_id', 'is', null).order('created_at', { ascending: false }).limit(40);
      for (const x of bs ?? []) if (await refreshPaid(x).catch(e => { console.error('paid', String(e)); return false; })) await releaseHeld([x.spiro_order_id]);
    }
  }
  const { data: busy } = await admin.from('spiro_import_queue').select('spiro_order_id').in('status', ['queued', 'running']).limit(1);
  if (busy?.length) await queueTick();
  // up to 4 orders per step; claimed first, so two steps never work on the same one (a retry waits 3 minutes)
  const wait = new Date(Date.now() - 180_000).toISOString(), free = `synced_at.is.null,synced_at.lt.${wait}`;
  const { data: todo } = await admin.from('spiro_import_queue').select('spiro_order_id').eq('sync_due', true).eq('status', 'done').or(free).order('synced_at', { nullsFirst: true }).limit(4);
  for (const x of todo ?? []) {
    const { data: got } = await admin.from('spiro_import_queue').update({ synced_at: now() }).eq('spiro_order_id', x.spiro_order_id).eq('sync_due', true).or(free).select('spiro_order_id'); if (!got?.length) continue;
    await syncOne(x.spiro_order_id).catch(async e => { console.error('sync', x.spiro_order_id, String(e)); await syncFailed(x.spiro_order_id, String((e as Error)?.message || e)); });
  }
  const { data: stuck } = await admin.from('media_jobs').select('id').in('status', ['queued', 'running']).lt('updated_at', new Date(Date.now() - 180_000).toISOString()).gt('created_at', new Date(Date.now() - 864e5).toISOString()).limit(5);
  for (const j of stuck ?? []) await kick(j.id);
}
async function releaseHeld(ids: string[]) {
  const { data: qs } = await admin.from('spiro_import_queue').select('spiro_order_id, booking_id').in('spiro_order_id', ids).eq('hold', true).eq('created_order', true).in('status', ['done', 'review']);
  for (const r of qs ?? []) { await publish(r.booking_id); await saveQ(r.spiro_order_id, { hold: false, error: null }); }
  return qs?.length ?? 0;
}
async function queueTick() {
  const { data: running } = await admin.from('spiro_import_queue').select('*').eq('status', 'running');
  for (const r of running ?? []) await advance(r).catch(e => console.error('advance', r.spiro_order_id, String(e)));
  const { data: next, error } = await admin.rpc('spiro_import_claim');
  if (error) throw new Error(error.message);
  await Promise.all((next ?? []).map(startOne));
}
// Fill the queue from Spiro: every delivered order that isn't on the new storage yet, biggest clients first (`first` = Spiro client ids to put on top)
async function queueFill(first: string[]) {
  const rows: any[] = [];
  for (let page = 1; page < 80; page++) { const j = await spiro(`/orders?filter[status][eq]=delivered&filter[dateSubmitted][gte]=2015-01-01&page=${page}&pageSize=100`); rows.push(...(j?.data ?? [])); if (!j?.meta?.hasNextPage) break; }
  const all = async (t: string, c: string) => { const out: any[] = []; for (let i = 0; ; i += 1000) { const { data, error } = await admin.from(t).select(c).not('spiro_order_id', 'is', null).order('spiro_order_id').range(i, i + 999); if (error) throw new Error(error.message); out.push(...(data ?? [])); if ((data ?? []).length < 1000) return out; } };
  const inQ = new Set((await all('spiro_import_queue', 'spiro_order_id')).map(x => x.spiro_order_id)), done = new Set((await all('bookings', 'spiro_order_id, media_store')).filter(x => x.media_store === 'r2').map(x => x.spiro_order_id));
  const { data: st } = await admin.from('spiro_import_state').select('skip_clients').eq('id', 1).single();
  const skip = new Set((st!.skip_clients as any[]).filter(x => !x.hq).map(x => x.id)), size = new Map<string, number>();
  rows.forEach(r => size.set(r.client?.agentId, (size.get(r.client?.agentId) || 0) + 1));
  const rank = (id: string) => first.includes(id) ? 1e6 - first.indexOf(id) : size.get(id) || 0;
  const todo = rows.filter(r => !inQ.has(r.orderId) && !done.has(r.orderId) && !skip.has(r.client?.agentId))
    .sort((a, b) => rank(b.client?.agentId) - rank(a.client?.agentId) || String(a.client?.agentId).localeCompare(String(b.client?.agentId)) || String(b.dateSubmitted).localeCompare(String(a.dateSubmitted)));
  const { data: last } = await admin.from('spiro_import_queue').select('position').order('position', { ascending: false }).limit(1);
  const at = (last?.[0]?.position ?? 0) + 1;
  for (let i = 0; i < todo.length; i += 300) {
    const { error } = await admin.from('spiro_import_queue').upsert(todo.slice(i, i + 300).map((r, k) => ({ spiro_order_id: r.orderId, position: at + i + k, hold: true, publish: true, client: r.client?.agentName, spiro_agent_id: r.client?.agentId, address: r.property?.address?.streetAddress || r.mediaTitle })), { onConflict: 'spiro_order_id', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }
  return { delivered: rows.length, added: todo.length, skipped: rows.filter(r => skip.has(r.client?.agentId)).length };
}
// Link HQ's clients to their Spiro account: exactly one HQ client with the same email and last name (nothing else about them changes)
async function linkClients(dry: boolean) {
  const sp = await spiroAll('/agents'), { data: hq } = await admin.from('agents').select('id, full_name, last_name, first_name, email, spiro_agent_id').limit(5000);
  const taken = new Set((hq ?? []).map(h => h.spiro_agent_id).filter(Boolean)), out: any = { already: 0, linked: 0, look: [] as any[], none: 0 };
  for (const x of sp) {
    const id = x.identity.agentId, em = lc(x.contact?.emailAddress).trim(); if (taken.has(id)) { out.already++; continue; }
    const m = em ? (hq ?? []).filter(h => lc(h.email).trim() === em) : [];
    if (!m.length) { out.none++; continue; }
    if (m.length > 1 || m[0].spiro_agent_id || lc(m[0].last_name).trim() !== lc(x.identity.lastName).trim()) { out.look.push([id, `${x.identity.firstName} ${x.identity.lastName}`, em, m.map(h => h.full_name)]); continue; }
    if (!dry) { const { error } = await admin.from('agents').update({ spiro_agent_id: id }).eq('id', m[0].id).is('spiro_agent_id', null); if (error) throw new Error(error.message); }
    out.linked++;
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
  try {
    if (!R2.r2Configured()) throw new Bad('R2 is not set up (R2_* secrets are missing).', 503);
    // One file added in HQ: POST ?upload=<order id>&kind=photo|floorplan&name=…  form fields web + thumb (photos) or full (floor plans).
    // It goes through this function, so it doesn't depend on the bucket's browser access rules.
    const q = new URL(req.url).searchParams;
    if (q.get('upload')) {
      const me = await caller(req), b = await booking(q.get('upload')!); needR2(b);
      const fd = await req.formData(), get = async (k: string) => { const f = fd.get(k); return f instanceof File && f.size ? new Uint8Array(await f.arrayBuffer()) : null; };
      const name = clean(String(q.get('name') || '')).slice(0, 140), kind = /\.pdf$/i.test(name) ? 'file' : q.get('kind') === 'floorplan' ? 'floorplan' : 'photo';
      if (!name || !PLAN.test(name)) throw new Bad('That file type can\'t be added. Use JPG, PNG, WEBP or PDF.');
      const web = await get('web'), thumb = await get('thumb'), full = await get('full');
      if (kind === 'photo' ? !web : !full) throw new Bad('The file did not arrive. Please try again.');
      const items = await itemsOf(b.id), same = items.find(i => i.kind === kind && lc(i.name) === lc(name) && !i.hidden); // same name: replaces it in place
      const id = crypto.randomUUID();
      const row: any = { id, booking_id: b.id, kind, name, source: 'hq_upload', archive_status: 'n/a', hidden: false, updated_at: now(), created_at: same?.created_at || now(),
        position: same ? same.position : Math.max(-1, ...items.filter(i => i.kind === kind).map(i => i.position)) + 1 };
      if (web) { const px = pixelSize(web); row.key_web = keyFor(b.id, id, 'web'); row.size_web = web.length; row.crc_web = R2.crc32(web); if (px) { row.width = px.w; row.height = px.h; } await R2.put(row.key_web, web, 'image/jpeg'); }
      if (thumb) { row.key_thumb = keyFor(b.id, id, 'thumb'); row.size_thumb = thumb.length; await R2.put(row.key_thumb, thumb, 'image/jpeg'); }
      if (full && kind !== 'photo') { row.key_full = keyFor(b.id, id, 'full', fullExt(row)); row.size_full = full.length; row.crc_full = R2.crc32(full); row.type_full = typeOf(name); await R2.put(row.key_full, full, row.type_full); }
      const { error } = await admin.from('media_items').insert(row); if (error) throw new Error(error.message);
      if (same) await admin.from('media_items').update({ hidden: true, updated_at: now() }).eq('id', same.id);
      await syncCounts(b.id); await queueZips(b.id, me.id);
      return json(req, { ok: true, id, replaced: !!same });
    }
    const body = await req.json().catch(() => ({}));
    const me = await caller(req);
    const a = String(body.action || '');

    if (a === 'run') { // answer at once and work in the background, so slices never wait on each other
      if (!me.internal) throw new Bad('Internal only.', 403);
      const p = runJob(String(body.jobId));
      // @ts-ignore EdgeRuntime is provided by Supabase
      if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(p); else await p;
      return json(req, { ok: true });
    }
    if (a === 'queue_tick') {
      if (!me.internal) throw new Bad('Internal only.', 403);
      const p = queueTick().catch(e => console.error('queue_tick', String(e?.stack || e)));
      // @ts-ignore EdgeRuntime is provided by Supabase
      if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(p); else await p;
      return json(req, { ok: true });
    }
    if (a === 'queue_auto') {
      if (!me.internal) throw new Bad('Internal only.', 403);
      const p = autoTick().catch(e => console.error('queue_auto', String(e?.stack || e)));
      // @ts-ignore EdgeRuntime is provided by Supabase
      if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(p); else await p;
      return json(req, { ok: true });
    }
    if (a.startsWith('queue_')) {
      if (!me.owner) throw new Bad('Owner only.', 403);
      const ids = ((body.spiroOrderIds as string[]) ?? []).filter(x => /^[0-9a-f-]{36}$/i.test(x));
      if (a === 'queue_add') {
        const { data: last } = await admin.from('spiro_import_queue').select('position').order('position', { ascending: false }).limit(1);
        const at = (last?.[0]?.position ?? 0) + 1;
        const { error } = await admin.from('spiro_import_queue').upsert(ids.map((id, i) => ({ spiro_order_id: id, position: at + i, hold: body.hold !== false, publish: body.hold === false })), { onConflict: 'spiro_order_id', ignoreDuplicates: true });
        if (error) throw new Error(error.message);
        await queueKick(); return json(req, { ok: true, asked: ids.length });
      }
      if (a === 'queue_fill') return json(req, await queueFill(((body.first as string[]) ?? []).map(String)));
      if (a === 'queue_link_clients') return json(req, await linkClients(body.dry !== false));
      if (a === 'queue_paid') { // paid status of the imported orders HQ still has as unpaid
        const { data: bs } = await admin.from('bookings').select('id, number, spiro_order_id, paid, total').eq('source', 'spiro').eq('paid', false).not('spiro_order_id', 'is', null).limit(Number(body.limit) || 60);
        const paid: number[] = [], still: number[] = []; for (const x of bs ?? []) (await refreshPaid(x) ? paid : still).push(x.number);
        return json(req, { paid, still });
      }
      if (a === 'queue_pause') { // finishes the orders in hand, then waits
        await admin.from('spiro_import_state').update({ paused: body.on !== false, reason: body.on !== false ? 'Paused by hand' : null, ...(body.on === false ? { recent: [], wait_until: null } : {}), ...(body.lanes ? { lanes: Math.min(8, Math.max(1, +body.lanes)) } : {}), updated_at: now() }).eq('id', 1);
        if (body.on === false) await queueKick(); return json(req, { ok: true });
      }
      if (a === 'queue_release') {
        return json(req, { released: await releaseHeld(ids) });
      }
      if (a === 'queue_hidden_tours') { // read only: tours Spiro hides on the client's page, for orders whose tours are on HQ
        const { data: bs } = await admin.from('bookings').select('number, spiro_order_id, tour_url, extra_tours').not('spiro_order_id', 'is', null).not('tour_url', 'is', null).order('number').range(+body.from || 0, (+body.from || 0) + 89);
        const out: any[] = [], errors: number[] = [], list = [...(bs ?? [])];
        await Promise.all([0, 1, 2].map(async () => { for (let x; (x = list.shift());) try {
          const ts = (await spiro(`/orders/${x.spiro_order_id}/media/virtual-tours`))?.data ?? [];
          if (ts.some((t: any) => t.displayPageActive === false)) out.push({ number: x.number, hq: [x.tour_url, ...(x.extra_tours ?? [])], spiro: ts.map((t: any) => [t.displayPageActive, t.brandedUrl || t.unbrandedUrl]) });
        } catch { errors.push(x.number); } }));
        return json(req, { checked: bs?.length ?? 0, hidden: out, errors });
      }
      if (a === 'queue_overview') { // Settings > Spiro Sync
        const cols = 'spiro_order_id, booking_id, client, spiro_agent_id, address, status, hold, error, sync_error, sync_log, synced_at, delivered_at, finished_at, bookings(number)';
        const [st, busy, need, recent, news] = await Promise.all([
          admin.from('spiro_import_state').select('auto_on, last_check, last_full, last_result, last_error, paused, reason').eq('id', 1).single(),
          admin.from('spiro_import_queue').select('spiro_order_id', { count: 'exact', head: true }).or('status.in.(queued,running),sync_due.eq.true'),
          admin.from('spiro_import_queue').select(cols).or('status.in.(review,failed),sync_error.not.is.null,and(status.eq.done,hold.eq.true,created_order.eq.true)').neq('status', 'paused').limit(50),
          admin.from('spiro_import_queue').select(cols).neq('sync_log', '[]').order('synced_at', { ascending: false }).limit(10),
          admin.from('spiro_import_queue').select(cols).eq('status', 'done').gt('position', 1168).order('finished_at', { ascending: false }).limit(10)]);
        const bad = [st, busy, need, recent, news].find(x => x.error); if (bad) throw new Error(bad.error!.message);
        return json(req, { state: st.data, working: busy.count ?? 0, needs: need.data, synced: recent.data, imported: news.data });
      }
      if (a === 'queue_auto_set') { await admin.from('spiro_import_state').update({ auto_on: body.on === true, ...(body.on === true ? { last_check: null, paused: false, reason: null, recent: [] } : {}), updated_at: now() }).eq('id', 1); return json(req, { ok: true }); }
      if (a === 'queue_check_now') { await admin.from('spiro_import_state').update({ last_check: null }).eq('id', 1); await start({ action: 'queue_auto' }); return json(req, { ok: true }); }
      if (a === 'queue_retry') { // try again; allowDupe = import it even though HQ has an order at that address
        for (const id of ids) {
          const { data: x } = await admin.from('spiro_import_queue').select('status').eq('spiro_order_id', id).maybeSingle(); if (!x) continue;
          await saveQ(id, x.status === 'done' ? { sync_due: true, sync_tries: 0, sync_error: null } : { status: 'queued', attempts: 0, job_id: null, error: null, ...(body.allowDupe ? { allow_dupe: true } : {}) });
        }
        await start({ action: 'queue_auto' }); return json(req, { ok: true });
      }
      if (a === 'queue_dismiss') { for (const id of ids) { const { data: x } = await admin.from('spiro_import_queue').select('status').eq('spiro_order_id', id).maybeSingle(); if (x) await saveQ(id, x.status === 'done' ? { sync_error: null } : { status: 'paused' }); } return json(req, { ok: true }); }
      if (a === 'queue_client') { // Chris says which HQ client a Spiro client is
        const sa = String(body.spiroAgentId || ''), { data: ag } = await admin.from('agents').select('id, full_name').eq('id', String(body.agentId || '')).maybeSingle();
        if (!ag || !/^[0-9a-f-]{36}$/i.test(sa)) throw new Bad('Pick a client.');
        const { data: st } = await admin.from('spiro_import_state').select('skip_clients').eq('id', 1).single();
        await admin.from('spiro_import_state').update({ skip_clients: [...((st!.skip_clients as any[]) ?? []).filter(x => x.id !== sa), { id: sa, name: ag.full_name, hq: ag.id }] }).eq('id', 1);
        await admin.from('spiro_import_queue').update({ status: 'queued', attempts: 0, job_id: null, error: null, updated_at: now() }).eq('spiro_agent_id', sa).in('status', ['review', 'failed']).is('booking_id', null);
        await start({ action: 'queue_auto' }); return json(req, { ok: true });
      }
      if (a === 'queue_status') { const { data } = await admin.from('spiro_import_queue').select('*').order('position').limit(1000); return json(req, { queue: data }); }
    }
    if (a === 'selftest') {
      const key = `selftest/${crypto.randomUUID()}.txt`, txt = 'knox view r2 ' + now();
      await R2.put(key, new TextEncoder().encode(txt), 'text/plain');
      const back = await (await R2.get(key)).text();
      const signed = await fetch(await R2.presign('GET', key, 60)); const signedText = await signed.text();
      const unsigned = await fetch(`https://${env('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com/${env('R2_BUCKET')}/${key}`); await unsigned.body?.cancel();
      const dl = await fetch(await R2.downloadUrl(key, '123-Main-St-01.txt', 60)); await dl.body?.cancel();
      // multipart round trip with two parts (5 MB + small) to prove zips can be built
      const mk = `selftest/${crypto.randomUUID()}.bin`, up = await R2.mpStart(mk, 'application/octet-stream');
      const e1 = await R2.mpPart(mk, up, 1, new Uint8Array(5 * 1024 * 1024)), e2 = await R2.mpPart(mk, up, 2, new Uint8Array(10));
      await R2.mpDone(mk, up, [e1, e2]); const mh = await R2.head(mk);
      await R2.del(key); await R2.del(mk);
      const gone = await R2.head(key);
      return json(req, { writeRead: back === txt, signedGet: signed.ok && signedText === txt, unsignedBlocked: !unsigned.ok, unsignedStatus: unsigned.status,
        downloadName: dl.headers.get('content-disposition'), multipartSize: mh?.size, deleted: !gone, cors: await R2.getCors() });
    }
    if (a === 'dbx_list' || a === 'dbx_copy') { // internal test helpers: list a Dropbox folder / copy files into a test order's folders
      if (!me.internal) throw new Bad('Internal only.', 403);
      if (a === 'dbx_list') return json(req, { files: await dbxList(String(body.path || '')) });
      const dirs = ((body.dirs as string[]) ?? []).map(String);
      if (dirs.length) { const r = await dbxApi('files/create_folder_batch', { paths: dirs, autorename: false, force_async: false }); await r.body?.cancel(); }
      for (const c of ((body.overwrite as any[]) ?? [])) { // replace a file in place (simulates an editor's fix)
        const bytes = await fetchBytes(await dropboxPathStream(String(c.from), 'high'), 'Dropbox download');
        const up = await dropboxUpload(String(c.to), bytes); await up.body?.cancel();
      }
      const entries = ((body.copies as any[]) ?? []).map(c => ({ from_path: String(c.from), to_path: String(c.to) }));
      if (!entries.length) return json(req, { ok: true });
      const r = await dbxApi('files/copy_batch_v2', { entries, autorename: false });
      return json(req, await r.json());
    }
    if (a === 'spiro_clients') { // every delivered Spiro order, grouped by client, with how many are already in HQ (for planning the import)
      const rows: any[] = [];
      for (let page = 1; page < 80; page++) {
        const j = await spiro(`/orders?filter[status][eq]=delivered&filter[dateSubmitted][gte]=2015-01-01&page=${page}&pageSize=100`);
        rows.push(...(j?.data ?? [])); if (!j?.meta?.hasNextPage) break;
      }
      const ids = rows.map(r => r.orderId), have = new Map<string, any>();
      for (let i = 0; i < ids.length; i += 200) {
        const { data } = await admin.from('bookings').select('spiro_order_id, number, media_store').in('spiro_order_id', ids.slice(i, i + 200));
        (data ?? []).forEach(x => have.set(x.spiro_order_id, x));
      }
      const by = new Map<string, any>();
      for (const r of rows) {
        const k = r.client?.agentId || r.client?.agentName || '?';
        const c = by.get(k) ?? { agentId: r.client?.agentId, agent: r.client?.agentName, company: r.client?.companyName, orders: 0, inHq: 0, onR2: 0, total: 0, first: null, last: null };
        c.orders++; c.total += +(r.totalSalePrice || 0);
        const h = have.get(r.orderId); if (h) { c.inHq++; if (h.media_store === 'r2') c.onR2++; }
        const d = String(r.dateSubmitted || '').slice(0, 10); if (d) { if (!c.first || d < c.first) c.first = d; if (!c.last || d > c.last) c.last = d; }
        by.set(k, c);
      }
      return json(req, { delivered: rows.length, clients: [...by.values()].sort((x, y) => y.orders - x.orders) });
    }
    if (a === 'cors') { if (!me.owner) throw new Bad('Owner only.', 403); return json(req, { set: await R2.setCors(ORIGINS.filter(o => o.startsWith('https'))), now: await R2.getCors() }); }
    if (a === 'job') {
      const { data } = await admin.from('media_jobs').select('id, booking_id, kind, status, total, done, error, report, created_at, updated_at').eq('id', String(body.jobId || '')).maybeSingle();
      if (!data) throw new Bad('Job not found.', 404);
      return json(req, data);
    }

    const b = await booking(body.bookingId);
    if (a === 'enable') {
      if (!me.owner) throw new Bad('Only the owner can switch an order to the new Media Library.', 403);
      await admin.from('bookings').update({ media_store: body.on === false ? null : 'r2', updated_at: now() }).eq('id', b.id);
      return json(req, { ok: true, media_store: body.on === false ? null : 'r2' });
    }
    needR2(b);
    if (a === 'list') return json(req, await listFor(b));
    if (a === 'import_dropbox') {
      const p = await planDropbox(b);
      if (!p.work.length) return json(req, { jobId: null, counts: p.counts, message: 'Nothing new in Dropbox.' });
      const jobId = await newJob(b.id, 'dropbox_import', { work: p.work, counts: p.counts }, p.work.length, me.id);
      return json(req, { jobId, counts: p.counts, folder: p.photoDir });
    }
    if (a === 'spiro_sync') { if (!b.spiro_order_id) throw new Bad('This order did not come from Spiro.'); return json(req, await syncOne(b.spiro_order_id, body.force === true)); }
    if (a === 'spiro_import') {
      const sid = String(body.spiroOrderId || b.spiro_order_id || '');
      if (!/^[0-9a-f-]{36}$/i.test(sid)) throw new Bad('This order did not come from Spiro.');
      const p = await planSpiro(b, sid);
      await admin.from('bookings').update({ spiro_links: { ...(b.spiro_links ?? {}), ...p.links }, updated_at: now() }).eq('id', b.id);
      const jobId = await newJob(b.id, 'spiro_import', { work: p.work, spiroCounts: p.spiroCounts, vids: p.vids, tourUrls: p.tourUrls, code: p.code }, p.work.length, me.id);
      return json(req, { jobId, toCopy: p.work.length, spiro: p.spiroCounts, links: p.links });
    }
    if (a === 'upload_urls') {
      const files = ((body.files as any[]) ?? []).slice(0, 200);
      if (!files.length) throw new Bad('No files.');
      const items = await itemsOf(b.id);
      let pos = Math.max(-1, ...items.filter(i => i.kind === 'photo').map(i => i.position));
      const out: any[] = [];
      for (const f of files) {
        const name = clean(String(f.name || 'photo.jpg')).slice(0, 140) || 'photo.jpg';
        const kind = /\.pdf$/i.test(name) ? 'file' : f.kind === 'floorplan' ? 'floorplan' : 'photo';
        const id = crypto.randomUUID(), ext = fullExt({ name });
        const row: any = { id, booking_id: b.id, kind, name, source: f.edit_type ? 'hq_edit' : 'hq_upload', edit_type: f.edit_type || null, edit_label: f.edit_label || null,
          parent_id: f.parent_id || null, position: kind === 'photo' ? ++pos : 0, key_full: keyFor(b.id, id, 'full', ext), type_full: typeOf(name), hidden: true, archive_status: imported(b) ? 'n/a' : 'pending' };
        if (kind !== 'file') { row.key_web = keyFor(b.id, id, 'web'); row.key_thumb = keyFor(b.id, id, 'thumb'); }
        const { error } = await admin.from('media_items').insert(row); if (error) throw new Error(error.message);
        out.push({ id, name, put: { full: await R2.presign('PUT', row.key_full, 3600), web: row.key_web ? await R2.presign('PUT', row.key_web, 3600) : null, thumb: row.key_thumb ? await R2.presign('PUT', row.key_thumb, 3600) : null }, type: row.type_full });
      }
      return json(req, { files: out, note: 'PUT the original to full, a 2048px JPEG to web and a 640px JPEG to thumb, then call upload_done.' });
    }
    if (a === 'upload_done') {
      const ids = ((body.ids as string[]) ?? []).filter(x => /^[0-9a-f-]{36}$/i.test(x));
      const { data: rows } = await admin.from('media_items').select('*').eq('booking_id', b.id).in('id', ids);
      const ok: string[] = [], missing: string[] = [];
      for (const it of rows ?? []) {
        const hs = await Promise.all([it.key_full, it.key_web, it.key_thumb].filter(Boolean).map(k => R2.head(k)));
        if (hs.every(Boolean)) { ok.push(it.id); await admin.from('media_items').update({ hidden: false, size_full: hs[0]!.size, size_web: hs[1]?.size ?? null, size_thumb: hs[2]?.size ?? null, updated_at: now() }).eq('id', it.id); }
        else missing.push(it.name);
      }
      const jobId = ok.length ? await newJob(b.id, 'archive', { ids: ok }, ok.length, me.id) : null;
      return json(req, { added: ok.length, missing, jobId });
    }
    if (a === 'remove' || a === 'restore') {
      const ids = ((body.ids as string[]) ?? []).filter(x => /^[0-9a-f-]{36}$/i.test(x));
      await admin.from('media_items').update({ hidden: a === 'remove', updated_at: now() }).eq('booking_id', b.id).in('id', ids);
      await syncCounts(b.id); await queueZips(b.id, me.id);
      return json(req, { ok: true });
    }
    if (a === 'reorder') {
      const ids = ((body.ids as string[]) ?? []).filter(x => /^[0-9a-f-]{36}$/i.test(x));
      for (const [i, id] of ids.entries()) await admin.from('media_items').update({ position: i, updated_at: now() }).eq('booking_id', b.id).eq('id', id);
      await queueZips(b.id, me.id);
      return json(req, { ok: true });
    }
    if (a === 'test_upload') { // internal: does exactly what HQ's browser does (presigned PUTs), with a photo from Dropbox
      if (!me.internal) throw new Bad('Internal only.', 403);
      const src = String(body.from || ''), name = String(body.name || src.split('/').pop());
      const r = await (await fetch(SELF, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hq-hook': await hookSecret() }, body: JSON.stringify({ action: 'upload_urls', bookingId: b.id, files: [{ name, edit_type: body.edit_type }] }) })).json();
      const f = r.files[0];
      const full = await fetchBytes(await dropboxPathStream(src, 'high'), 'src'), web = await fetchBytes(await dropboxPathStream(src, 'web'), 'web'), th = await fetchBytes(await dropboxPathStream(src, 'thumb'), 'thumb');
      const puts = await Promise.all([[f.put.full, full, f.type], [f.put.web, web, 'image/jpeg'], [f.put.thumb, th, 'image/jpeg']].map(async ([u, d, t]: any) => { const x = await fetch(u, { method: 'PUT', body: d, headers: { 'Content-Type': t } }); await x.body?.cancel(); return x.status; }));
      const done = await (await fetch(SELF, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hq-hook': await hookSecret() }, body: JSON.stringify({ action: 'upload_done', bookingId: b.id, ids: [f.id] }) })).json();
      return json(req, { id: f.id, puts, done });
    }
    if (a === 'zip_check') { // reads each Download All zip back and checks every file's checksum
      const { data: zs } = await admin.from('media_zips').select('*').eq('booking_id', b.id);
      const out: any[] = [];
      for (const z of zs ?? []) {
        const bytes = await fetchBytes(await R2.get(z.key), 'zip'), v = new DataView(bytes.buffer, bytes.byteOffset);
        const eo = bytes.length - 22; if (v.getUint32(eo, true) !== 0x06054b50) { out.push({ variant: z.variant, ok: false, why: 'no end record' }); continue; }
        const n = v.getUint16(eo + 10, true); let p = v.getUint32(eo + 16, true); const names: string[] = []; let bad = 0;
        for (let k = 0; k < n; k++) {
          const crc = v.getUint32(p + 16, true), size = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), off = v.getUint32(p + 42, true);
          const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nl)); names.push(name);
          const lnl = v.getUint16(off + 26, true), data = bytes.subarray(off + 30 + lnl, off + 30 + lnl + size);
          if (v.getUint32(off, true) !== 0x04034b50 || R2.crc32(data) !== crc) bad++;
          p += 46 + nl;
        }
        out.push({ variant: z.variant, ok: bad === 0, files: n, bad, bytes: bytes.length, first: names[0], last: names[names.length - 1] });
      }
      return json(req, { zips: out });
    }
    if (a === 'build_zips') return json(req, { jobId: await queueZips(b.id, me.id) });
    if (a === 'delivery_preview') {
      const items = await itemsOf(b.id);
      const { data: zips } = await admin.from('media_zips').select('*').eq('booking_id', b.id);
      const lk = body.locked === undefined ? locked(b) : !!body.locked;
      return json(req, { locked: lk, ...(await r2Delivery(b, items, zips ?? [], lk, v => zipSig(b, items, v))) });
    }
    throw new Bad('Unknown action');
  } catch (e) {
    const status = e instanceof Bad ? e.status : 500;
    if (!(e instanceof Bad)) console.error('library error', String((e as Error)?.stack || e));
    return json(req, { error: e instanceof Bad ? e.message : String((e as Error)?.message || 'Something went wrong.') }, status);
  }
});
