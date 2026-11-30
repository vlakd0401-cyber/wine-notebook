// 와인 수첩 API: 기록은 Cloudflare KV(WINE)에 저장하고, 나머지 요청은 정적 파일로 넘깁니다.
// 읽기는 누구나(구입가·구입처·구입일·보관 위치는 숨김), 쓰기는 사이트에서 정한 편집 비밀번호가 있어야 합니다.
const PRIVATE = ["price", "shop", "buyDate", "location"];
const KINDS = ["cellar", "notes", "wish"];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function same(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function bearer(request) {
  const x = request.headers.get("x-wine-token");
  if (x) return x;
  const h = request.headers.get("authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7) : "";
}
// 비밀번호: 사이트에서 처음 정한 값(KV에 해시로 저장)을 씁니다. 바꾸려면 편집 모드에서 /api/password로 변경합니다.
const AUTH_KEY = "auth2";
async function authed(request, env) {
  const tok = bearer(request);
  if (!tok) return false;
  const rec = await env.WINE.get(AUTH_KEY, { type: "json" });
  if (!rec || !rec.hash) return false;
  return same(await sha256(rec.salt + tok), rec.hash);
}
async function configured(env) {
  const rec = await env.WINE.get(AUTH_KEY, { type: "json" });
  return !!(rec && rec.hash);
}
async function load(env) {
  const raw = await env.WINE.get("data");
  const d = raw ? JSON.parse(raw) : {};
  KINDS.forEach(k => { if (!Array.isArray(d[k])) d[k] = []; });
  d.version = d.version || 0;
  return d;
}
const save = (env, d) => env.WINE.put("data", JSON.stringify(d));
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function clean(item) {
  const out = {};
  for (const [k, v] of Object.entries(item || {})) {
    if (k === "_id" || k.length > 40) continue;
    if (typeof v === "string") out[k] = v.slice(0, 4000);
    else if (typeof v === "number" && isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (!p.startsWith("/api/") && !p.startsWith("/photo/")) return env.ASSETS.fetch(request);
    if (!env.WINE) return json({ error: "저장소(KV)가 연결되지 않았습니다." }, 503);
    const isAuth = await authed(request, env);

    if (p === "/api/data" && request.method === "GET") {
      const d = await load(env);
      if (!isAuth) KINDS.forEach(k => { d[k] = d[k].map(x => { const y = { ...x }; PRIVATE.forEach(f => delete y[f]); return y; }); });
      return json({ ...d, editor: isAuth });
    }
    if (p === "/api/whoami") { const t = bearer(request); return json({ hasBearer: !!t, length: t.length }); }
    if (p === "/api/auth") return isAuth ? json({ ok: true }) : json({ ok: false, configured: await configured(env) }, 401);
    if (p === "/api/setup" && request.method === "POST") {
      if (await configured(env)) return json({ error: "이미 비밀번호가 정해져 있습니다." }, 409);
      const body = await request.json().catch(() => null);
      const pw = body && typeof body.password === "string" ? body.password : "";
      if (pw.length < 6) return json({ error: "비밀번호는 6자 이상으로 정해 주세요." }, 400);
      const salt = crypto.randomUUID();
      await env.WINE.put(AUTH_KEY, JSON.stringify({ salt, hash: await sha256(salt + pw), at: new Date().toISOString() }));
      return json({ ok: true });
    }

    if (p.startsWith("/photo/") && request.method === "GET") {
      const id = p.slice(7);
      if (!/^[a-z0-9]{6,40}$/.test(id)) return new Response("not found", { status: 404 });
      const { value, metadata } = await env.WINE.getWithMetadata("photo:" + id, { type: "arrayBuffer" });
      if (!value) return new Response("not found", { status: 404 });
      return new Response(value, { headers: { "content-type": (metadata && metadata.type) || "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
    }

    if (!isAuth) return json({ error: "비밀번호가 필요합니다." }, 401);

    if (p === "/api/password" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const pw = body && typeof body.password === "string" ? body.password : "";
      if (pw.length < 8) return json({ error: "새 비밀번호는 8자 이상으로 정해 주세요." }, 400);
      const salt = crypto.randomUUID();
      await env.WINE.put(AUTH_KEY, JSON.stringify({ salt, hash: await sha256(salt + pw), at: new Date().toISOString() }));
      return json({ ok: true });
    }
    if (p === "/api/photo" && request.method === "POST") {
      const type = request.headers.get("content-type") || "";
      if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(type)) return json({ error: "이미지 파일만 올릴 수 있습니다." }, 415);
      const buf = await request.arrayBuffer();
      if (buf.byteLength > 5 * 1024 * 1024) return json({ error: "사진은 5MB 이하만 올릴 수 있습니다." }, 413);
      const id = newId();
      await env.WINE.put("photo:" + id, buf, { metadata: { type } });
      return json({ id });
    }

    if (p === "/api/item" && (request.method === "POST" || request.method === "DELETE")) {
      const body = await request.json().catch(() => null);
      if (!body || !KINDS.includes(body.kind)) return json({ error: "잘못된 요청입니다." }, 400);
      const d = await load(env);
      const list = d[body.kind];
      if (request.method === "DELETE") {
        d[body.kind] = list.filter(x => x._id !== body.id);
      } else {
        const item = clean(body.item);
        if (!item.name) return json({ error: "와인 이름이 필요합니다." }, 400);
        const id = typeof body.id === "string" && /^[a-z0-9-]{3,60}$/.test(body.id) ? body.id : newId();
        const i = list.findIndex(x => x._id === id);
        const now = new Date().toISOString();
        if (i >= 0) list[i] = { ...item, _id: id, createdAt: list[i].createdAt || now, updatedAt: now };
        else list.push({ ...item, _id: id, createdAt: item.createdAt || now });
        body.id = id;
      }
      // "마셨어요"·"샀어요"처럼 두 기록을 함께 바꾸는 요청
      if (body.also && KINDS.includes(body.also.kind)) {
        const l2 = d[body.also.kind];
        if (body.also.delete) d[body.also.kind] = l2.filter(x => x._id !== body.also.id);
        else { const j = l2.findIndex(x => x._id === body.also.id); if (j >= 0 && body.also.patch) l2[j] = { ...l2[j], ...clean(body.also.patch) }; }
      }
      d.version += 1; d.updatedAt = new Date().toISOString();
      await save(env, d);
      return json({ ok: true, id: body.id, version: d.version });
    }
    return json({ error: "없는 요청입니다." }, 404);
  }
};
