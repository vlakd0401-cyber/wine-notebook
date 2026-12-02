import Anthropic from "@anthropic-ai/sdk";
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


// ---------- 와인 검색: 평론가 점수·시음 후기 종합 (Claude API + 웹 검색) ----------
const RESEARCH_TTL = 60 * 60 * 24 * 30; // 같은 와인·빈티지는 30일간 저장해 두고 다시 검색하지 않음
const RESEARCH_PROMPT = `너는 와인 정보를 정리하는 리서처다. 사용자가 준 와인(이름·빈티지)에 대해 웹 검색으로 아래를 조사한다.
1) 주요 평론가/평론지 점수: Robert Parker·Wine Advocate(RP/WA), Wine Spectator(WS), James Suckling(JS), Jancis Robinson(JR, 20점 만점), Vinous(VN, Antonio Galloni 등), Jeb Dunnuck(JD), Tim Atkin(TA), Decanter, Burghound, Inside Burgundy, Wine Enthusiast, Falstaff, Gambero Rosso 등. 점수마다 실제 점수를 준 평론가 이름(예: WA는 Lisa Perrotti-Brown, William Kelley 등)을 적는다.
2) 음용 적기(평론가가 제시한 것을 우선, 출처 명시).
3) 평론가·소비자 시음 후기의 공통 표현(향, 맛, 구조, 여운)을 한국어로 요약.
4) 생산자, 국가, 산지, 품종, 종류(red/white/rose/sparkling/sweet/fortified/orange 중 하나).
규칙: 검색 결과에서 확인한 것만 적는다. 확인하지 못한 점수·평론가는 비워 두고 지어내지 않는다. 빈티지가 다른 점수는 쓰지 않는다. 리테일러 페이지(wine.com, 수입사, 판매점)에 인용된 점수도 출처로 쓸 수 있다.
마지막에 아래 형식의 JSON 하나만 \`\`\`json 코드블록으로 출력한다(설명 문장은 코드블록 앞에 짧게 써도 된다).
{"name":"정식 와인명","producer":"","vintage":2019,"style":"red","grape":"","country":"","region":"",
 "critics":[{"pub":"WA","critic":"평론가 이름","score":"97","note":"짧은 요지(한국어)","url":"출처 URL"}],
 "average":95.5,
 "window":{"from":2024,"to":2040,"source":"누가 제시했는지"},
 "tasting":"시음 후기 종합 3~5문장(한국어)",
 "consumer":"소비자 평가 요약(예: Vivino 평균 등, 확인된 경우만)",
 "sources":[{"title":"","url":""}],
 "image":"이 와인 병·라벨 사진이 있는 이미지 URL(판매처·와이너리 페이지에서 확인된 경우만, 없으면 빈 문자열)",
 "caveats":"확인 못 한 것, 빈티지 혼동 가능성 등"}
average는 100점 만점 점수만 평균(JR 20점제는 제외), 소수 첫째 자리.`;

function researchKey(name, vintage){ return "research:" + (name + "|" + (vintage || "nv")).toLowerCase().replace(/\s+/g, " ").trim(); }
function pickJson(text){
  const m = text.match(/```json\s*([\s\S]*?)```/) || text.match(/(\{[\s\S]*\})\s*$/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch(e){ return null; }
}
async function research(env, name, vintage){
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const messages = [{ role: "user", content: `와인: ${name}\n빈티지: ${vintage || "NV(빈티지 없음)"}` }];
  let response;
  for (let i = 0; i < 4; i++){
    response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: RESEARCH_PROMPT,
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 8 }],
      messages,
    });
    if (response.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: response.content });
  }
  if (response.stop_reason === "refusal") throw Object.assign(new Error("이 와인은 검색하지 못했습니다."), { status: 422 });
  const text = response.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  const data = pickJson(text);
  if (!data) throw Object.assign(new Error("결과를 정리하지 못했습니다. 다시 시도해 주세요."), { status: 502 });
  const cites = [];
  response.content.forEach(b => (b.citations || []).forEach(c => { if (c.url && !cites.some(x => x.url === c.url)) cites.push({ title: c.title || c.url, url: c.url }); }));
  data.sources = [...(Array.isArray(data.sources) ? data.sources : []), ...cites].filter((x, i, a) => x && /^https?:\/\//.test(x.url || "") && a.findIndex(y => y.url === x.url) === i).slice(0, 15);
  data.query = { name, vintage: vintage || null };
  data.searchedAt = new Date().toISOString();
  return data;
}

// ---------- 자동 정보 채우기: 이름·빈티지만 넣어도 나머지를 채움 ----------
async function ogImage(url){
  try {
    const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36" }, redirect: "follow" });
    if (!r.ok || !(r.headers.get("content-type") || "").includes("html")) return "";
    const t = (await r.text()).slice(0, 300000);
    const m = t.match(/<meta[^>]+(?:property|name)=["']og:image["'][^>]*content=["']([^"']+)["']/i) || t.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image["']/i);
    return m ? new URL(m[1].replace(/&amp;/g, "&"), url).href : "";
  } catch(e){ return ""; }
}
async function storeImage(env, url){
  try {
    const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
    const type = (r.headers.get("content-type") || "").split(";")[0].trim();
    if (!r.ok || !/^image\/(jpeg|png|webp)$/.test(type)) return "";
    const buf = await r.arrayBuffer();
    if (buf.byteLength < 3000 || buf.byteLength > 5 * 1024 * 1024) return "";
    const id = newId();
    await env.WINE.put("photo:" + id, buf, { metadata: { type, src: url } });
    return id;
  } catch(e){ return ""; }
}
async function findLabel(env, data){
  const cands = [];
  if (data.image && /^https?:\/\//.test(data.image)) cands.push(data.image);
  for (const s of (data.sources || []).slice(0, 6)){ const im = await ogImage(s.url); if (im) cands.push(im); }
  for (const u of cands){ const id = await storeImage(env, u); if (id) return id; }
  return "";
}
function criticsText(r){ return (r.critics || []).filter(c => c && c.score).map(c => `${c.pub} ${c.score}` + (c.critic ? ` (${c.critic})` : "")).join(", "); }
async function patchItem(env, kind, id, fn){
  const d = await load(env); const list = d[kind]; const i = list.findIndex(x => x._id === id);
  if (i < 0) return null;
  list[i] = fn({ ...list[i] }); d.version += 1; d.updatedAt = new Date().toISOString();
  await save(env, d); return list[i];
}
async function enrich(env, kind, id){
  const d = await load(env); const it = d[kind].find(x => x._id === id);
  if (!it) return;
  if (!env.ANTHROPIC_API_KEY){ await patchItem(env, kind, id, x => { delete x.enriching; x.needsInfo = true; return x; }); return; }
  try {
    const key = researchKey(it.name, it.vintage);
    let r = await env.WINE.get(key, { type: "json" });
    if (!r){ r = await research(env, it.name, /^\d{4}$/.test(String(it.vintage || "")) ? Number(it.vintage) : null); await env.WINE.put(key, JSON.stringify(r), { expirationTtl: RESEARCH_TTL }); }
    const photo = it.photo ? "" : await findLabel(env, r);
    await patchItem(env, kind, id, x => {
      const fill = (k, v) => { if ((x[k] === undefined || x[k] === "") && v !== undefined && v !== null && v !== "") x[k] = v; };
      fill("producer", r.producer); fill("country", r.country); fill("region", r.region); fill("grape", r.grape);
      if (["red","white","rose","sparkling","sweet","fortified","orange"].includes(r.style)) fill("style", r.style);
      fill("vintage", r.vintage);
      if (kind === "cellar"){
        fill("wsScore", typeof r.average === "number" ? r.average : undefined); fill("critics", criticsText(r));
        if (r.window){ fill("drinkFrom", r.window.from); fill("drinkTo", r.window.to); fill("windowSrc", r.window.source); }
      }
      fill("tasting", r.tasting); fill("photo", photo);
      x.enrichedAt = new Date().toISOString(); delete x.enriching; delete x.needsInfo; delete x.enrichError;
      return x;
    });
  } catch(e){
    await patchItem(env, kind, id, x => { delete x.enriching; x.needsInfo = true; x.enrichError = String(e.message || e).slice(0, 120); return x; });
  }
}

export default {
  async fetch(request, env, ctx) {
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
    if (p === "/api/research" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const name = body && typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
      const vintage = body && /^\d{4}$/.test(String(body.vintage || "")) ? Number(body.vintage) : null;
      if (name.length < 2) return json({ error: "와인 이름을 넣어 주세요." }, 400);
      const key = researchKey(name, vintage);
      if (!body.fresh){ const hit = await env.WINE.get(key, { type: "json" }); if (hit) return json({ ...hit, cached: true }); }
      if (!env.ANTHROPIC_API_KEY) return json({ error: "이 사이트의 자동 검색은 꺼져 있습니다. 채팅에서 Claude에게 \"와인 이름·빈티지 평점 찾아줘\"라고 하면 찾아서 셀러에 채워 둡니다." }, 503);
      try {
        const data = await research(env, name, vintage);
        await env.WINE.put(key, JSON.stringify(data), { expirationTtl: RESEARCH_TTL });
        return json(data);
      } catch(e){
        if (e instanceof Anthropic.AuthenticationError) return json({ error: "API 키가 올바르지 않습니다. Cloudflare에 넣은 ANTHROPIC_API_KEY를 확인해 주세요." }, 502);
        if (e instanceof Anthropic.RateLimitError) return json({ error: "요청이 많아 잠시 막혔습니다. 1분 뒤 다시 시도해 주세요." }, 429);
        if (e instanceof Anthropic.APIError) return json({ error: "Claude API 오류(" + (e.status || "연결") + "). 잠시 뒤 다시 시도해 주세요." }, 502);
        return json({ error: e.message || "검색하지 못했습니다." }, e.status || 500);
      }
    }
    if (p === "/api/enrich" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || !["cellar","wish"].includes(body.kind) || typeof body.id !== "string") return json({ error: "잘못된 요청입니다." }, 400);
      const x = await patchItem(env, body.kind, body.id, y => { y.enriching = true; delete y.needsInfo; return y; });
      if (!x) return json({ error: "없는 기록입니다." }, 404);
      ctx.waitUntil(enrich(env, body.kind, body.id));
      return json({ ok: true, apiKey: !!env.ANTHROPIC_API_KEY });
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
        const KEEP = ["tasting", "enrichedAt"];
        if (i >= 0){ KEEP.forEach(k => { if (item[k] === undefined && list[i][k] !== undefined) item[k] = list[i][k]; }); list[i] = { ...item, _id: id, createdAt: list[i].createdAt || now, updatedAt: now }; }
        else list.push({ ...item, _id: id, createdAt: item.createdAt || now });
        body.id = id;
      }
      // "마셨어요"·"샀어요"처럼 두 기록을 함께 바꾸는 요청
      if (body.also && KINDS.includes(body.also.kind)) {
        const l2 = d[body.also.kind];
        if (body.also.delete) d[body.also.kind] = l2.filter(x => x._id !== body.also.id);
        else { const j = l2.findIndex(x => x._id === body.also.id); if (j >= 0 && body.also.patch) l2[j] = { ...l2[j], ...clean(body.also.patch) }; }
      }
      const wantEnrich = request.method === "POST" && body.enrich === true && (body.kind === "cellar" || body.kind === "wish");
      if (wantEnrich){ const x = d[body.kind].find(y => y._id === body.id); if (x){ x.enriching = true; delete x.needsInfo; } }
      d.version += 1; d.updatedAt = new Date().toISOString();
      await save(env, d);
      if (wantEnrich) ctx.waitUntil(enrich(env, body.kind, body.id));
      return json({ ok: true, id: body.id, version: d.version, enriching: wantEnrich });
    }
    return json({ error: "없는 요청입니다." }, 404);
  }
};
