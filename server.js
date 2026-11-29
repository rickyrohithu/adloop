// AdLoop: Claude writes the ads (via MCP). This app stores, edits, tracks and serves them.
// There is NO AI in this file: no model calls, no AI keys.
import express from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as store from "./store.js";

const PORT = process.env.PORT || 3000;
// Legacy single-key MCP access. New accounts get their own key from the dashboard.
const MCP_KEY = process.env.MCP_KEY || "";
const MCP_USER_EMAIL = (process.env.MCP_USER_EMAIL || "").trim().toLowerCase();

const id = (n = 6) => crypto.randomBytes(n).toString("hex").slice(0, n);
const esc = (s = "") => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const baseUrl = req => process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `${req.headers["x-forwarded-proto"] || req.protocol}://${req.get("host")}`;

const stats = (v, leads) => ({
  clicks: v.clicks || 0,
  leads: leads.filter(l => l.variantId === v.id).length,
});

// ---------- landing page content (Claude sends it, the owner can edit it) ----------
const S = (x, n) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, n);
function cleanPage(p = {}) {
  const arr = (a, n) => (Array.isArray(a) ? a.slice(0, n) : []);
  return {
    urgency: S(p.urgency, 80), address: S(p.address, 160), hours: S(p.hours, 80),
    highlights: arr(p.highlights, 5).map(x => S(x, 40)).filter(Boolean),
    items: arr(p.items, 6).map(i => ({ name: S(i?.name, 60), price: S(i?.price, 20), note: S(i?.note, 80) })).filter(i => i.name),
    steps: arr(p.steps, 4).map(x => S(x, 80)).filter(Boolean),
    faqs: arr(p.faqs, 4).map(f => ({ q: S(f?.q, 100), a: S(f?.a, 240) })).filter(f => f.q && f.a),
  };
}
const lines = t => String(t || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
const pageFromForm = b => cleanPage({
  urgency: b.urgency, address: b.address, hours: b.hours, highlights: lines(b.highlights), steps: lines(b.steps),
  items: lines(b.items).map(l => { const p = l.split("|").map(x => x.trim()); return { name: p[0], price: p[1], note: p[2] }; }),
  faqs: lines(b.faqs).map(l => { const k = l.indexOf("|"); return k < 0 ? {} : { q: l.slice(0, k), a: l.slice(k + 1) }; }),
});
const cleanPhoto = s => (typeof s === "string" && s.length < 900000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s) ? s : "");
const PAGE_SCHEMA = z.object({
  urgency: z.string().max(80).optional().describe("Deadline or reason to act now, e.g. 'Orders close 20 Dec'. Only if the owner gave one."),
  highlights: z.array(z.string().max(40)).max(5).optional().describe("Short scrolling phrases, e.g. 'Baked fresh daily'"),
  items: z.array(z.object({ name: z.string().max(60), price: z.string().max(20).optional(), note: z.string().max(80).optional() })).max(6).optional().describe("Menu or price list. Use only items and prices the owner gave."),
  steps: z.array(z.string().max(80)).max(4).optional().describe("How to order, in order"),
  faqs: z.array(z.object({ q: z.string().max(100), a: z.string().max(240) })).max(4).optional().describe("Questions customers ask, answered only from facts the owner gave"),
  address: z.string().max(160).optional(), hours: z.string().max(80).optional(),
}).optional();

// ---------- creative template (SVG, no AI) ----------
const PALETTES = [["#FF6B35", "#1B1B3A"], ["#2EC4B6", "#0B132B"], ["#7B2CBF", "#FFF"], ["#E63946", "#FFFFFF"], ["#F4A261", "#264653"]];
function wrap(text, max) {
  const words = String(text || "").split(/\s+/), lines = []; let cur = "";
  for (const w of words) { if ((cur + " " + w).trim().length > max) { lines.push(cur.trim()); cur = w; } else cur += " " + w; }
  if (cur.trim()) lines.push(cur.trim());
  return lines.slice(0, 5);
}
// Claude can send its own SVG design. We only store it, after stripping anything executable.
function cleanSvg(s = "") {
  s = String(s).slice(0, 30000).trim();
  if (!/^<svg[\s>]/i.test(s)) return "";
  return s
    .replace(/<\s*(script|foreignObject|iframe|object|embed|audio|video)[\s\S]*?(<\/\s*\1\s*>|$)/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s(?:xlink:)?href\s*=\s*("(?!#)[^"]*"|'(?!#)[^']*')/gi, "")
    .replace(/url\(\s*['"]?(?!#)[^)]*\)/gi, "none");
}
function creativeSvg(v, c) {
  if (v.svg) return v.svg;
  const [bg, fg] = PALETTES[parseInt(v.id.slice(0, 2), 16) % PALETTES.length];
  const head = wrap(v.headline, 18), body = wrap(v.body, 34);
  let y = 230;
  const h = head.map(l => `<text x="70" y="${(y += 82)}" font-size="68" font-weight="800" fill="${fg}">${esc(l)}</text>`).join("");
  y += 30;
  const b = body.map(l => `<text x="70" y="${(y += 46)}" font-size="34" fill="${fg}" opacity=".9">${esc(l)}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1080" font-family="Helvetica,Arial,sans-serif">
<rect width="1080" height="1080" fill="${bg}"/><circle cx="960" cy="140" r="260" fill="${fg}" opacity=".08"/>
<text x="70" y="120" font-size="34" font-weight="700" fill="${fg}" letter-spacing="3">${esc((c?.business || "").toUpperCase())}</text>
${v.offer ? `<rect x="70" y="150" rx="30" width="${Math.min(900, 60 + v.offer.length * 20)}" height="60" fill="${fg}"/><text x="100" y="192" font-size="30" font-weight="700" fill="${bg}">${esc(v.offer)}</text>` : ""}
${h}${b}
<rect x="70" y="940" rx="40" width="${Math.min(900, 80 + (v.cta || "").length * 24)}" height="80" fill="${fg}"/>
<text x="110" y="993" font-size="38" font-weight="800" fill="${bg}">${esc(v.cta)}</text></svg>`;
}

// ---------- page chrome ----------
const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..800&family=Instrument+Sans:wght@400..700&display=swap" rel="stylesheet">`;
const fmt = n => Number(n || 0).toLocaleString("en-IN");
const css = `
:root{--paper:#EEF0F6;--ink:#12131F;--muted:#5B5F77;--line:#D5D9E8;--blue:#2F3CF0;--coral:#FF5C7C;--disp:"Bricolage Grotesque",system-ui,sans-serif}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 "Instrument Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.w{max-width:1040px;margin:0 auto;padding:0 20px 90px}
.top{display:flex;align-items:center;justify-content:space-between;padding:22px 0}
.mark{display:flex;align-items:center;gap:10px;font:800 23px var(--disp);letter-spacing:-.02em;color:var(--ink);text-decoration:none}
.back{color:var(--muted);text-decoration:none;font-weight:500}.back:hover{color:var(--blue)}
h1{font:800 clamp(36px,7vw,60px)/1 var(--disp);letter-spacing:-.035em;margin:26px 0 10px}
h2{font:800 28px/1.1 var(--disp);letter-spacing:-.02em;margin:48px 0 4px}
h3{font:700 26px/1.1 var(--disp);letter-spacing:-.02em;margin:0 0 8px}
p{margin:0 0 10px}small,.muted{color:var(--muted)}
.lede{color:var(--muted);font-size:18px;max-width:52ch}
.stats{display:flex;flex-wrap:wrap;gap:12px 48px;margin:30px 0 6px;padding-top:18px;border-top:2px solid var(--ink)}
.stat b{display:block;font:800 44px/1 var(--disp);letter-spacing:-.03em}
.stat span{color:var(--muted);font-size:15px}
.row{display:grid;grid-template-columns:1fr repeat(4,84px);gap:12px;align-items:center;padding:20px 0;border-bottom:1px solid var(--line);color:inherit;text-decoration:none}
.row:hover .rname b{color:var(--blue)}
.rname b{display:block;font:700 24px/1.1 var(--disp);letter-spacing:-.02em}
.rnum b{display:block;font:700 20px/1.2 var(--disp)}.rnum small{font-size:13px}
.empty{padding:40px 0;max-width:46ch}
.empty b{display:block;font:700 24px/1.15 var(--disp);margin-bottom:8px}
.ad{display:grid;grid-template-columns:236px 1fr;gap:30px;padding:30px 0;border-top:1px solid var(--line)}
.ad.lead{border-top:3px solid var(--blue)}
.art img{width:100%;aspect-ratio:1;display:block;border-radius:6px;background:#dde}
.tools{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:10px;font-size:14px}
.tools a,.linkbtn{color:var(--blue);background:none;border:0;padding:0;font:inherit;text-decoration:underline;cursor:pointer}
.tag{display:inline-block;font-size:13px;font-weight:600;padding:2px 10px;border-radius:99px;background:var(--blue);color:#fff;margin:0 6px 8px 0}
.tag.off{background:var(--line);color:var(--muted)}
.copy{font-size:17px;max-width:56ch}
.meta{color:var(--muted);font-size:15px}.meta b{color:var(--ink)}
.meter{display:grid;gap:10px;margin:18px 0 6px;max-width:540px}
.m{display:grid;grid-template-columns:96px 1fr 84px;gap:12px;align-items:center;font-size:14px}
.m b{text-align:right;font-weight:700}
.track{height:10px;background:#fff;border-radius:99px;overflow:hidden;border:1px solid var(--line)}
.fill{height:100%;transform-origin:left;animation:grow .9s cubic-bezier(.2,.7,.2,1) both}
.fill.p{background:var(--coral)}.fill.a{background:var(--blue)}
@keyframes grow{from{transform:scaleX(0)}}
@media (prefers-reduced-motion:reduce){.fill{animation:none}}
.why{font-size:14px;color:var(--muted);max-width:56ch}
.acts{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:14px}
details{margin-top:6px;flex:1 1 100%}summary{cursor:pointer;font-weight:600;color:var(--blue);width:max-content}
label{display:block;font-size:14px;font-weight:600;margin-top:14px}
input,textarea{width:100%;margin-top:5px;padding:11px 12px;border:1px solid var(--line);border-radius:8px;background:#fff;font:inherit;color:inherit}
textarea.code{font:12px/1.4 ui-monospace,Menlo,monospace}
.btn{display:inline-block;background:var(--ink);color:#fff;border:0;border-radius:8px;padding:11px 18px;font:600 15px/1 "Instrument Sans",sans-serif;cursor:pointer;text-decoration:none}
.btn:hover{background:var(--blue)}
.btn[disabled]{opacity:.55;cursor:not-allowed}.btn[disabled]:hover{background:transparent;color:var(--ink)}
.ig{margin-top:22px;max-width:640px}
.igbtn{display:inline-flex;align-items:center;gap:10px;padding:13px 18px 13px 16px;border:0;border-radius:14px;color:#fff;font:700 16px "Instrument Sans",sans-serif;background:linear-gradient(115deg,#833AB4 0%,#E1306C 55%,#F77737 100%);box-shadow:0 10px 24px -10px rgba(225,48,108,.7);cursor:not-allowed}
.igbtn .soon{background:rgba(255,255,255,.26);border-radius:99px;padding:3px 10px;font-size:12px;font-weight:600}
.ig .note{margin:12px 0 0;font-size:15px;color:var(--muted)}.ig .note b{color:var(--ink)}
.btn.ghost{background:transparent;color:var(--ink);border:1.5px solid var(--ink)}.btn.ghost:hover{background:var(--ink);color:#fff}
:focus-visible{outline:3px solid var(--blue);outline-offset:2px}
table{width:100%;border-collapse:collapse;margin-top:10px}
th{text-align:left;font-weight:600;color:var(--muted);font-size:14px}
td,th{padding:11px 12px 11px 0;border-bottom:1px solid var(--line);vertical-align:top}
@media(max-width:720px){
 .ad{grid-template-columns:1fr;gap:16px}.art{max-width:320px}
 .row{grid-template-columns:repeat(4,1fr)}.rname{grid-column:1/-1}
 .stat b{font-size:36px}.m{grid-template-columns:80px 1fr 70px}.top .muted{display:none}
}
.who{display:flex;align-items:center;gap:14px;font-size:14px}
.who form{margin:0}
.authwrap{min-height:68vh;display:grid;place-items:center;padding:26px 0}
.authcard{width:100%;max-width:440px;background:#fff;border:1px solid var(--line);border-radius:18px;padding:30px;box-shadow:0 22px 60px -34px rgba(18,19,31,.45)}
.authcard h1{font-size:34px;margin:0 0 8px}
.authcard .lede{font-size:16px;margin-bottom:20px}
.authcard .btn{display:block;width:100%;margin-top:20px;text-align:center}
.authalt{margin:18px 0 0;font-size:15px;color:var(--muted);text-align:center}
.authalt a{color:var(--blue);font-weight:600}
.err{background:#FFE9EE;color:#A3123B;border:1px solid #FFC2D1;border-radius:10px;padding:10px 12px;font-size:15px;margin:0 0 10px}
.mcp{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:10px;background:#fff;border:1px solid var(--line);border-radius:12px;padding:12px 14px;max-width:680px}
.mcp code{font:13px/1.4 ui-monospace,Menlo,monospace;word-break:break-all;flex:1 1 320px}
.mcp .linkbtn{font-size:14px}
`;
const page = (title, body, script = "", user = null) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${FONTS}<style>${css}</style></head><body><div class="w">
<header class="top"><a class="mark" href="/"><svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><circle cx="11" cy="15" r="8.5" fill="none" stroke="#2F3CF0" stroke-width="3.5"/><circle cx="19" cy="15" r="8.5" fill="none" stroke="#FF5C7C" stroke-width="3.5"/></svg>AdLoop</a>${user ? `<span class="who"><span class="muted">${esc(user.email)}</span><form method="post" action="/logout"><button class="linkbtn">Log out</button></form></span>` : `<span class="muted">Claude writes the ads. You run them.</span>`}</header>
${body}</div><script>${script}</script></body></html>`;

function authPage(kind, { error = "", values = {} } = {}) {
  const isSignup = kind === "signup";
  const next = values.next ? `<input type="hidden" name="next" value="${esc(values.next)}">` : "";
  return page(isSignup ? "Create your account" : "Log in", `<div class="authwrap"><div class="authcard">
<h1>${isSignup ? "Create your account" : "Welcome back"}</h1>
<p class="lede">${isSignup ? "Your campaigns, ads and leads stay private to your account." : "Log in to see your campaigns, ads and leads."}</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="${isSignup ? "/signup" : "/login"}">
${next}
${isSignup ? `<label>Name<input name="name" autocomplete="name" required value="${esc(values.name || "")}"></label>` : ""}
<label>Email<input type="email" name="email" autocomplete="email" required value="${esc(values.email || "")}"></label>
<label>Password<input type="password" name="password" autocomplete="${isSignup ? "new-password" : "current-password"}" minlength="${isSignup ? 8 : 1}" required></label>
${isSignup ? `<label>Confirm password<input type="password" name="confirm" autocomplete="new-password" minlength="8" required></label>` : ""}
<button class="btn">${isSignup ? "Create account" : "Log in"}</button>
</form>
<p class="authalt">${isSignup ? `Already have an account? <a href="/login">Log in</a>` : `New here? <a href="/signup">Create an account</a>`}</p>
</div></div>`);
}
const PHOTO_JS = `document.addEventListener('change',function(e){var f=e.target;if(!f.matches||!f.matches('input[type=file][data-photo]'))return;var file=f.files[0];if(!file)return;var img=new Image();img.onload=function(){var s=Math.min(1,1200/Math.max(img.width,img.height)),c=document.createElement('canvas');c.width=Math.round(img.width*s);c.height=Math.round(img.height*s);c.getContext('2d').drawImage(img,0,0,c.width,c.height);f.form.querySelector('[name=photo_new]').value=c.toDataURL('image/jpeg',.78);f.nextElementSibling.textContent='Photo ready. Click Save changes.'};img.src=URL.createObjectURL(file)});`;
const COPY_JS = `document.addEventListener('click',function(e){var b=e.target.closest('[data-copy]');if(!b)return;navigator.clipboard.writeText(b.dataset.copy).then(function(){var t=b.textContent;b.textContent='Copied';setTimeout(function(){b.textContent=t},1400)})})`;

// ---------- app ----------
const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- accounts ----------
const COOKIE_NAME = "adloop_session";
const SESSION_SECONDS = 60 * 60 * 24 * 30;

const hashPassword = password => {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
};

const verifyPassword = (password, stored) => {
  const [scheme, salt, hash] = String(stored || "").split(":");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const known = Buffer.from(hash, "hex");
  const test = crypto.scryptSync(password, salt, 64);
  return test.length === known.length && crypto.timingSafeEqual(test, known);
};

const parseCookies = req => {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    try { out[key] = decodeURIComponent(part.slice(i + 1)); }
    catch { out[key] = part.slice(i + 1); }
  }
  return out;
};

const cookieAttrs = () => (process.env.VERCEL || process.env.NODE_ENV === "production" ? "; Secure" : "");
const setSessionCookie = (res, sessionId) =>
  res.append("Set-Cookie", `${COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}${cookieAttrs()}`);
const clearSessionCookie = res =>
  res.append("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieAttrs()}`);

const startSession = async userId => {
  const sessionId = crypto.randomBytes(32).toString("hex");
  await store.createSession({ id: sessionId, userId, expiresAt: new Date(Date.now() + SESSION_SECONDS * 1000) });
  return sessionId;
};

const safeNext = value => (typeof value === "string" && /^\/(?!\/)[^\\\s]*$/.test(value) ? value : "/");

app.use(ah(async (req, res, next) => {
  req.user = null;
  req.sessionId = null;
  const sessionId = parseCookies(req)[COOKIE_NAME];
  if (!sessionId) return next();
  const session = await store.findSession(sessionId);
  if (!session) return next();
  if (new Date(session.expiresAt).getTime() <= Date.now()) {
    await store.deleteSession(sessionId);
    return next();
  }
  req.user = session.user;
  req.sessionId = sessionId;
  next();
}));

const requireAuth = (req, res, next) => {
  if (req.user) return next();
  const nextUrl = req.originalUrl && req.originalUrl !== "/" ? `?next=${encodeURIComponent(req.originalUrl)}` : "";
  res.redirect(`/login${nextUrl}`);
};

app.get("/signup", (req, res) => {
  if (req.user) return res.redirect("/");
  res.send(authPage("signup"));
});

app.post("/signup", ah(async (req, res) => {
  if (req.user) return res.redirect("/");
  const name = String(req.body.name || "").trim().slice(0, 80);
  const email = String(req.body.email || "").trim().toLowerCase().slice(0, 200);
  const password = String(req.body.password || "");
  const confirm = String(req.body.confirm || "");
  const values = { name, email, next: safeNext(req.body.next) };
  const fail = (status, error) => res.status(status).send(authPage("signup", { error, values }));

  if (!name) return fail(400, "Please enter your name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(400, "Please enter a valid email address.");
  if (password.length < 8) return fail(400, "Your password needs at least 8 characters.");
  if (password.length > 200) return fail(400, "That password is too long.");
  if (password !== confirm) return fail(400, "The two passwords do not match.");
  if (await store.findUserByEmail(email)) return fail(409, "An account with that email already exists. Try logging in instead.");

  let user;
  try {
    user = await store.createUser({ id: id(12), name, email, passwordHash: hashPassword(password) });
  } catch (err) {
    if (err && (err.code === "23505" || /unique/i.test(err.message || ""))) {
      return fail(409, "An account with that email already exists. Try logging in instead.");
    }
    throw err;
  }

  const sessionId = await startSession(user.id);
  setSessionCookie(res, sessionId);
  res.redirect(safeNext(req.body.next));
}));

app.get("/login", (req, res) => {
  if (req.user) return res.redirect(safeNext(req.query.next));
  res.send(authPage("login", { values: { next: safeNext(req.query.next) } }));
});

app.post("/login", ah(async (req, res) => {
  if (req.user) return res.redirect("/");
  const email = String(req.body.email || "").trim().toLowerCase().slice(0, 200);
  const password = String(req.body.password || "");
  const values = { email, next: safeNext(req.body.next) };
  const user = await store.findUserByEmail(email);

  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).send(authPage("login", { error: "Email or password is incorrect.", values }));
  }

  await store.deleteExpiredSessions();
  const sessionId = await startSession(user.id);
  setSessionCookie(res, sessionId);
  res.redirect(safeNext(req.body.next));
}));

app.post("/logout", ah(async (req, res) => {
  if (req.sessionId) await store.deleteSession(req.sessionId);
  clearSessionCookie(res);
  res.redirect("/login");
}));

// Dashboard
app.get("/", requireAuth, ah(async (req, res) => {
  const [campaigns, variants, leads, mcpKey] = await Promise.all([
    store.listCampaigns(req.user.id),
    store.listVariants(req.user.id),
    store.listLeads(req.user.id),
    store.ensureMcpKey(req.user.id),
  ]);
  const all = variants.map(v => stats(v, leads));
  const clicks = all.reduce((a, s) => a + s.clicks, 0), leadCount = all.reduce((a, s) => a + s.leads, 0);
  const rate = clicks ? Math.round(leadCount / clicks * 100) : 0;
  const rows = campaigns.slice().reverse().map(c => {
    const vs = variants.filter(v => v.campaignId === c.id);
    const cl = vs.reduce((a, v) => a + stats(v, leads).clicks, 0), ld = vs.reduce((a, v) => a + stats(v, leads).leads, 0);
    return `<a class="row" href="/c/${c.id}"><span class="rname"><b>${esc(c.business)}</b><small>${esc(c.goal || "")}</small></span>
<span class="rnum"><b>${vs.length}</b><small>ads</small></span><span class="rnum"><b>${cl}</b><small>clicks</small></span><span class="rnum"><b>${ld}</b><small>leads</small></span><span class="rnum"><b>₹${fmt(c.budget)}</b><small>budget</small></span></a>`;
  }).join("") || `<div class="empty"><b>No campaigns yet</b>Open Claude and ask for one, for example "Make a Christmas campaign for my bakery with 4 ads." It appears here as soon as Claude sends it.</div>`;
  const mcpUrl = `${baseUrl(req)}/mcp/${mcpKey}`;
  res.send(page("AdLoop", `<h1>Campaigns</h1>
<div class="stats"><div class="stat"><b>${fmt(campaigns.length)}</b><span>campaigns</span></div><div class="stat"><b>${fmt(clicks)}</b><span>clicks</span></div><div class="stat"><b>${fmt(leadCount)}</b><span>leads</span></div><div class="stat"><b>${rate}%</b><span>of clicks became leads</span></div></div>
<h2>Connect Claude</h2>
<p class="muted">Add this URL as a custom connector in Claude. It is private to your account.</p>
<div class="mcp"><code>${esc(mcpUrl)}</code><button type="button" class="linkbtn" data-copy="${esc(mcpUrl)}">Copy</button></div>
<div>${rows}</div>`, COPY_JS, req.user));
}));

// Campaign editor + results
app.get("/c/:id", requireAuth, ah(async (req, res) => {
  const c = await store.getCampaign(req.user.id, req.params.id);
  if (!c) return res.status(404).send(page("Not found", `<h1>Campaign not found</h1><p><a class="back" href="/">Back to campaigns</a></p>`, "", req.user));
  const vs = await store.listVariants(req.user.id, c.id);
  const allLeads = await store.listLeads(req.user.id);
  const best = vs.reduce((m, v) => (stats(v, allLeads).leads * 100 + stats(v, allLeads).clicks > (m ? stats(m, allLeads).leads * 100 + stats(m, allLeads).clicks : -1) ? v : m), null);
  const cl = vs.reduce((a, v) => a + stats(v, allLeads).clicks, 0), ld = vs.reduce((a, v) => a + stats(v, allLeads).leads, 0);
  const cards = vs.map(v => {
    const pg = v.page || cleanPage({}), s = stats(v, allLeads), link = `${baseUrl(req)}/r/${v.slug}`, isBest = best && best.id === v.id && s.clicks > 0;
    const rate = s.clicks ? Math.round(s.leads / s.clicks * 100) : null;
    const pred = v.predictedScore != null ? `<div class="m"><span>Predicted</span><div class="track"><div class="fill p" style="width:${Math.max(2, Math.min(100, v.predictedScore))}%"></div></div><b>${esc(v.predictedScore)}/100</b></div>` : "";
    const act = `<div class="m"><span>Lead rate</span><div class="track"><div class="fill a" style="width:${rate === null ? 0 : Math.max(2, rate)}%"></div></div><b>${rate === null ? "No clicks" : rate + "%"}</b></div>`;
    return `<article class="ad ${isBest ? "lead" : ""}">
<div class="art"><img src="/creative/${v.id}.svg" alt="Ad image: ${esc(v.headline)}">
<div class="tools"><a href="/creative/${v.id}.svg" download="ad-${v.id}.svg">Download image</a><button type="button" class="linkbtn" data-copy="${esc(link)}">Copy link</button><a href="${esc(link)}" target="_blank" rel="noopener">Open page</a></div></div>
<div>
${isBest ? `<span class="tag">Leading</span>` : ""}${v.status === "paused" ? `<span class="tag off">Paused</span>` : ""}
<h3>${esc(v.headline)}</h3><p class="copy">${esc(v.body)}</p>
<p class="meta">${v.offer ? `<b>${esc(v.offer)}</b> &nbsp;` : ""}Button: <b>${esc(v.cta)}</b> &nbsp; <b>${s.clicks}</b> clicks, <b>${s.leads}</b> leads</p>
<div class="meter">${pred}${act}</div>
${v.predictionReason ? `<p class="why">Why Claude predicted this: ${esc(v.predictionReason)}</p>` : ""}
<div class="acts">
<form method="post" action="/v/${v.id}"><button class="btn ghost" name="status" value="${v.status === "paused" ? "active" : "paused"}">${v.status === "paused" ? "Resume page" : "Pause page"}</button></form>
<details><summary>Edit this ad and its page</summary>
<form method="post" action="/v/${v.id}">
<label>Headline<input name="headline" value="${esc(v.headline)}"></label>
<label>Body<textarea name="body" rows="3">${esc(v.body)}</textarea></label>
<label>Offer<input name="offer" value="${esc(v.offer || "")}"></label>
<label>Button text<input name="cta" value="${esc(v.cta)}"></label>
<input type="hidden" name="page_form" value="1">
<label>Photo for the page (optional, a real photo of your product works best)<input type="file" accept="image/*" data-photo><small>${v.photo ? "A photo is set. Choose another to replace it." : "No photo yet."}</small><input type="hidden" name="photo_new"></label>
${v.photo ? `<label style="font-weight:500"><input type="checkbox" name="photo_remove" value="1" style="width:auto;display:inline;margin:0 6px 0 0">Remove current photo</label>` : ""}
<label>Deadline line<input name="urgency" value="${esc(pg.urgency)}"></label>
<label>Highlights (one per line)<textarea name="highlights" rows="3">${esc(pg.highlights.join("\n"))}</textarea></label>
<label>What's on offer (one per line: name | price | note)<textarea name="items" rows="5">${esc(pg.items.map(i => [i.name, i.price, i.note].join(" | ").replace(/( \| )+$/, "")).join("\n"))}</textarea></label>
<label>How to order (one step per line)<textarea name="steps" rows="3">${esc(pg.steps.join("\n"))}</textarea></label>
<label>Questions (one per line: question | answer)<textarea name="faqs" rows="4">${esc(pg.faqs.map(f => f.q + " | " + f.a).join("\n"))}</textarea></label>
<label>Address<input name="address" value="${esc(pg.address)}"></label>
<label>Opening hours<input name="hours" value="${esc(pg.hours)}"></label>
<details style="margin-top:14px"><summary>Advanced: ad image code (SVG)</summary>
<label>Leave empty to use the default design.<textarea class="code" name="svg" rows="4">${esc(v.svg || "")}</textarea></label></details>
<p style="margin-top:14px"><button class="btn">Save changes</button></p></form></details>
</div></div></article>`;
  }).join("") || `<div class="empty"><b>No ads yet</b>Ask Claude to add ad variants to this campaign.</div>`;
  const names = Object.fromEntries(vs.map(v => [v.id, v.headline]));
  const leadRows = allLeads.filter(l => names[l.variantId]).slice(-20).reverse()
    .map(l => `<tr><td>${esc(l.name)}</td><td>${esc(l.phone)}</td><td>${esc(names[l.variantId])}</td><td>${esc(l.ts.slice(0, 16).replace("T", " "))}</td></tr>`).join("");
  res.send(page(c.business, `<a class="back" href="/">All campaigns</a>
<h1>${esc(c.business)}</h1><p class="lede">${esc(c.goal || "")}${c.budget ? `. Budget ₹${fmt(c.budget)}.` : ""}</p>
<div class="stats"><div class="stat"><b>${vs.length}</b><span>ads</span></div><div class="stat"><b>${cl}</b><span>clicks</span></div><div class="stat"><b>${ld}</b><span>leads</span></div><div class="stat"><b>${cl ? Math.round(ld / cl * 100) : 0}%</b><span>lead rate</span></div></div>
<div class="ig"><button class="igbtn" disabled aria-disabled="true" title="Coming soon"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>Connect Instagram<span class="soon">Coming soon</span></button>
<p class="note">For now, download your image and post it yourself. Run paid ads in <b>Meta Ads Manager</b> (or the Meta Business Suite app), then come back here to see which ad brought leads.</p></div>
<h2>Ads</h2><p class="muted">Coral is what Claude predicted. Blue is what actually happened.</p>${cards}
<h2>Latest leads</h2>${leadRows ? `<table><tr><th>Name</th><th>Phone</th><th>From ad</th><th>Time</th></tr>${leadRows}</table>` : `<p class="muted" style="margin-top:10px">No leads yet. Share a tracked link and they show up here.</p>`}`, COPY_JS + PHOTO_JS, req.user));
}));

app.post("/v/:id", requireAuth, ah(async (req, res) => {
  const v = await store.getVariant(req.user.id, req.params.id);
  if (!v) return res.status(404).send("Not found");
  const patch = {};
  for (const k of ["headline", "body", "offer", "cta", "status"]) if (req.body[k] !== undefined) patch[k] = String(req.body[k]).slice(0, 500);
  if (req.body.svg !== undefined) patch.svg = cleanSvg(req.body.svg);
  if (req.body.page_form) patch.page = pageFromForm(req.body);
  if (req.body.photo_remove) patch.photo = "";
  else if (req.body.photo_new) { const p = cleanPhoto(req.body.photo_new); if (p) { patch.photo = p; patch.photoAt = Date.now(); } }
  await store.updateVariant(req.user.id, v.id, patch);
  res.redirect(`/c/${v.campaignId}`);
}));

app.get("/creative/:file", ah(async (req, res) => {
  const v = await store.getVariantById(req.params.file.replace(".svg", ""));
  if (!v) return res.status(404).end();
  const c = await store.getCampaignById(v.campaignId);
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.type("image/svg+xml").send(creativeSvg(v, c));
}));

// Public: tracked link + landing page (works with no login, no Claude)
function shell(req, v, title, inner, desc = "") {
  const [bg, fg] = PALETTES[parseInt(v.id.slice(0, 2), 16) % PALETTES.length];
  const og = v.photo ? `<meta property="og:image" content="${esc(baseUrl(req))}/photo/${v.id}?v=${v.photoAt || 0}">` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">${og}${FONTS}<style>
:root{--bg:${bg};--fg:${fg};--ink:#14151F;--muted:#5E6278;--line:#E4E6EF}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;color:var(--ink);background:#fff;font:17px/1.55 "Instrument Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased;padding-bottom:84px}
h1,h2{font-family:"Bricolage Grotesque",system-ui,sans-serif}
a{color:inherit}.in{max-width:900px;margin:0 auto;padding:0 22px}
.bar{position:absolute;top:0;left:0;right:0;z-index:3}
.bar .in{display:flex;justify-content:space-between;align-items:center;padding-top:18px;padding-bottom:18px}
.bname{font:800 20px "Bricolage Grotesque",sans-serif;letter-spacing:-.02em}
.pill{background:rgba(255,255,255,.96);color:var(--ink);text-decoration:none;font-weight:600;font-size:15px;padding:9px 16px;border-radius:99px}
.hero{position:relative;background:var(--bg);color:var(--fg);min-height:88vh;display:flex;align-items:flex-end;padding:110px 0 54px}
.hero.ph{color:#fff;background-size:cover;background-position:center}
.hero:not(.ph){min-height:68vh;overflow:hidden}
.hero:not(.ph):before{content:"";position:absolute;right:-16vw;top:10vh;width:62vw;height:62vw;max-width:520px;max-height:520px;border-radius:50%;background:var(--fg);opacity:.1}
.hero .in{position:relative}
.hero.thanks{min-height:62vh}
h1{font-weight:800;font-size:clamp(38px,11vw,104px);line-height:.93;letter-spacing:-.04em;margin:0 0 20px}
.urg{display:inline-block;font-weight:600;font-size:15px;padding:6px 14px;border-radius:99px;border:1.5px solid currentColor;margin:0 0 20px}
.lead{font-size:clamp(18px,2.4vw,22px);max-width:36ch;margin:0 0 26px}
.cta{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.btn1{display:inline-block;background:#fff;color:var(--ink);text-decoration:none;font-weight:700;font-size:18px;padding:16px 26px;border-radius:14px}
.badge{display:inline-block;background:var(--bg);color:var(--fg);font-weight:700;padding:10px 18px;border-radius:99px;border:2px solid var(--fg)}
.hero:not(.ph) .badge{background:var(--fg);color:var(--bg)}
.mq{background:var(--fg);color:var(--bg);overflow:hidden;white-space:nowrap;padding:14px 0;font:700 20px "Bricolage Grotesque",sans-serif}
.mq div{display:inline-block;animation:mq 28s linear infinite}
.mq span{margin:0 26px}.mq span:after{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:currentColor;margin-left:52px;opacity:.6}
@keyframes mq{to{transform:translateX(-50%)}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.mq div{animation:none}.mq{white-space:normal;text-align:center}}
.blk{padding:64px 0}.blk h2{font-weight:800;font-size:clamp(30px,5vw,44px);line-height:1;letter-spacing:-.03em;margin:0 0 26px}
.alt{background:#F5F6FA}
.two{display:grid;gap:48px}@media(min-width:900px){.two.both{grid-template-columns:1.2fr 1fr}}
.menu,.steps{list-style:none;margin:0;padding:0}
.it{padding:14px 0;border-bottom:1px solid var(--line)}
.it .l{display:flex;align-items:baseline;gap:10px}.it b{font-size:19px;font-weight:600}
.it .d{flex:1;border-bottom:2px dotted #C9CCDA;transform:translateY(-5px)}
.it .pr{font:800 22px "Bricolage Grotesque",sans-serif;white-space:nowrap}.it b{min-width:0}.it small{color:var(--muted);display:block;margin-top:2px;font-size:15px}
.steps{counter-reset:s}.steps li{counter-increment:s;display:flex;gap:16px;padding:12px 0;align-items:flex-start;font-size:18px}
.steps li:before{content:counter(s);flex:none;width:40px;height:40px;border-radius:50%;background:var(--bg);color:var(--fg);font:800 20px/40px "Bricolage Grotesque",sans-serif;text-align:center}
.form{background:var(--bg);color:var(--fg)}.form p{margin:-10px 0 22px;max-width:40ch}
.card{background:#fff;color:var(--ink);border-radius:20px;padding:26px;max-width:520px}
@media(min-width:900px){.fgrid{display:grid;grid-template-columns:1fr 1fr;gap:56px;align-items:center}.fgrid h2{font-size:clamp(40px,5vw,60px)}.fgrid p{font-size:20px}}
label{display:block;font-weight:600;font-size:15px;margin-top:12px}
input{width:100%;margin-top:5px;padding:14px;border:1.5px solid #D5D9E8;border-radius:10px;font:inherit}
button.go{width:100%;margin-top:18px;background:var(--ink);color:#fff;border:0;border-radius:12px;padding:16px;font:700 18px "Instrument Sans",sans-serif;cursor:pointer}
.wa{display:block;text-align:center;background:#128C7E;color:#fff;text-decoration:none;font-weight:700;font-size:17px;padding:14px;border-radius:12px;margin-top:12px}
:focus-visible{outline:3px solid #2F3CF0;outline-offset:2px}
.faq details{border-bottom:1px solid var(--line);padding:16px 0}
.faq summary{cursor:pointer;font-weight:600;font-size:18px;list-style:none;display:flex;justify-content:space-between;gap:16px}
.faq summary::-webkit-details-marker{display:none}.faq summary:after{content:"+";font-size:24px;line-height:1}.faq details[open] summary:after{content:"\\2013"}
.faq p{margin:10px 0 0;color:var(--muted)}
.where p{margin:0 0 8px;font-size:18px}.where a{font-weight:600}
.foot{padding:30px 0;text-align:center;color:var(--muted);font-size:14px}
.stick{position:fixed;left:0;right:0;bottom:0;z-index:5;display:flex;gap:10px;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:#fff;border-top:1px solid var(--line)}
.stick a{flex:1;text-align:center;text-decoration:none;font-weight:700;padding:14px;border-radius:12px;background:var(--ink);color:#fff}.stick a.w{background:#128C7E}
@media(max-width:380px){.hero{padding-top:84px}.lead{margin-bottom:18px}.urg{margin-bottom:14px}}
@media(max-width:819px){.hero.ph{min-height:calc(100vh - 84px);min-height:calc(100svh - 84px)}.hero{padding-bottom:40px}}
@media(min-width:820px){.stick{display:none}body{padding-bottom:0}}
</style></head><body>${inner}</body></html>`;
}
const waLink = (c, text) => c.whatsapp ? `https://wa.me/${esc(String(c.whatsapp).replace(/\D/g, ""))}?text=${encodeURIComponent(text)}` : "";
app.get("/photo/:id", ah(async (req, res) => {
  const v = await store.getVariantById(req.params.id);
  if (!v || !v.photo) return res.status(404).end();
  res.set("Cache-Control", "public, max-age=300").type("image/jpeg").send(Buffer.from(v.photo.split(",")[1], "base64"));
}));
app.get("/r/:slug", ah(async (req, res) => {
  const v = await store.getVariantBySlug(req.params.slug);
  if (!v || v.status === "paused") return res.status(404).send(page("Offer ended", `<h1>This offer has ended</h1><p class="lede">Ask the business for their latest deal.</p>`));
  await store.incrementClicks(v.id);
  const c = await store.getCampaignById(v.campaignId);
  if (!c) return res.status(404).send(page("Offer ended", `<h1>This offer has ended</h1><p class="lede">Ask the business for their latest deal.</p>`));
  const pg = v.page || cleanPage({});
  const wa = waLink(c, "Hi! I saw your offer: " + v.headline);
  const rep = pg.highlights.length ? Array(Math.ceil(10 / pg.highlights.length)).fill(pg.highlights).flat() : [];
  const mq = rep.length ? `<div class="mq" aria-hidden="true"><div>${rep.map(h => `<span>${esc(h)}</span>`).join("")}${rep.map(h => `<span>${esc(h)}</span>`).join("")}</div></div>` : "";
  const menu = pg.items.length ? `<div><h2>What's on offer</h2><ul class="menu">${pg.items.map(i => `<li class="it"><div class="l"><b>${esc(i.name)}</b>${i.price ? `<span class="d"></span><span class="pr">${esc(i.price)}</span>` : ""}</div>${i.note ? `<small>${esc(i.note)}</small>` : ""}</li>`).join("")}</ul></div>` : "";
  const steps = pg.steps.length ? `<div><h2>How to order</h2><ol class="steps">${pg.steps.map(s => `<li>${esc(s)}</li>`).join("")}</ol></div>` : "";
  const info = menu || steps ? `<section class="blk alt"><div class="in two ${menu && steps ? "both" : ""}">${menu}${steps}</div></section>` : "";
  const faq = pg.faqs.length ? `<section class="blk faq"><div class="in"><h2>Questions</h2>${pg.faqs.map(f => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join("")}</div></section>` : "";
  const where = pg.address || pg.hours ? `<section class="blk alt where"><div class="in"><h2>Find us</h2>${pg.address ? `<p>${esc(pg.address)}<br><a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pg.address)}" target="_blank" rel="noopener">Open in Google Maps</a></p>` : ""}${pg.hours ? `<p>${esc(pg.hours)}</p>` : ""}</div></section>` : "";
  const bg = v.photo ? ` style="background-image:linear-gradient(180deg,rgba(0,0,0,.25) 0%,rgba(0,0,0,.78) 100%),url('/photo/${v.id}?v=${v.photoAt || 0}')"` : "";
  res.send(shell(req, v, `${v.headline} | ${c.business}`, `
<header class="bar" style="color:${v.photo ? "#fff" : "var(--fg)"}"><div class="in"><span class="bname">${esc(c.business)}</span>${wa ? `<a class="pill" href="${wa}">WhatsApp us</a>` : ""}</div></header>
<section class="hero ${v.photo ? "ph" : ""}"${bg}><div class="in">${pg.urgency ? `<p class="urg">${esc(pg.urgency)}</p>` : ""}<h1>${esc(v.headline)}</h1><p class="lead">${esc(v.body)}</p>
<div class="cta"><a class="btn1" href="#get">${esc(v.cta)}</a>${v.offer ? `<span class="badge">${esc(v.offer)}</span>` : ""}</div></div></section>
${mq}${info}
<section class="blk form" id="get"><div class="in fgrid"><div><h2>${esc(v.cta)}</h2><p>Leave your number and ${esc(c.business)} will get back to you.</p></div>
<div class="card"><form method="post" action="/r/${v.slug}/lead"><label>Your name<input name="name" autocomplete="name" required></label><label>Phone number<input name="phone" type="tel" autocomplete="tel" required></label><button class="go">Send my details</button></form>${wa ? `<a class="wa" href="${wa}">Or chat on WhatsApp</a>` : ""}</div></div></section>
${faq}${where}<div class="foot">Page by AdLoop</div>
<nav class="stick"><a href="#get">${esc(v.cta)}</a>${wa ? `<a class="w" href="${wa}">WhatsApp</a>` : ""}</nav>`, v.body));
}));
app.post("/r/:slug/lead", ah(async (req, res) => {
  const v = await store.getVariantBySlug(req.params.slug);
  if (!v) return res.status(404).end();
  const c = await store.getCampaignById(v.campaignId);
  if (!c) return res.status(404).end();
  const name = String(req.body.name || "").slice(0, 80);
  await store.createLead({ id: id(10), variantId: v.id, userId: v.userId, name, phone: String(req.body.phone || "").slice(0, 30), ts: new Date() });
  const wa = waLink(c, "Hi! I just sent my details: " + v.headline);
  res.send(shell(req, v, "Thank you", `<section class="hero thanks"><div class="in"><h1>Thank you, ${esc(name.split(" ")[0] || "friend")}.</h1><p class="lead">${esc(c.business)} has your details and will contact you soon.</p>${wa ? `<div class="cta"><a class="btn1" href="${wa}">Chat on WhatsApp now</a></div>` : ""}</div></section><div class="foot">Page by AdLoop</div>`, "Thank you"));
}));

// ---------- MCP (Claude connects here) ----------
function buildMcp(req, user) {
  const s = new McpServer({ name: "adloop", version: "1.0.0" });
  const out = o => ({ content: [{ type: "text", text: JSON.stringify(o, null, 2) }] });
  s.tool("create_campaign", "Create an ad campaign for a small business. Returns campaign_id.",
    { business: z.string(), goal: z.string(), budget: z.number().optional(), whatsapp: z.string().optional().describe("Business WhatsApp number with country code") },
    async a => {
      const c = await store.createCampaign(user.id, {
        id: id(), business: a.business, goal: a.goal, budget: a.budget, whatsapp: a.whatsapp || "", created: new Date(),
      });
      return out({ campaign_id: c.id, edit_url: `${baseUrl(req)}/c/${c.id}` });
    });
  s.tool("add_ad_variant", "Add one ad variant with its own landing page. Fill `page` with real details the owner gave you: menu items and prices, a deadline, address, hours, how to order, FAQs. NEVER invent prices, addresses, reviews, awards or claims; leave a field out if the owner did not say. Also give predicted_score (0-100, how likely this ad is to get leads) and prediction_reason. image_svg is optional and should be skipped unless the owner asks for a drawn image. The app hosts the page, adds a tracked link and counts clicks and leads.",
    { campaign_id: z.string(), headline: z.string().max(80), body: z.string().max(220), cta: z.string().max(30), offer: z.string().max(40).optional(),
      image_svg: z.string().max(30000).optional(), page: PAGE_SCHEMA, predicted_score: z.number().min(0).max(100).optional(), prediction_reason: z.string().max(300).optional() },
    async a => {
      const c = await store.getCampaign(user.id, a.campaign_id);
      if (!c) return out({ error: "campaign not found" });
      const v = await store.createVariant(user.id, {
        id: id(8), slug: id(5), campaignId: c.id, headline: a.headline, body: a.body, cta: a.cta,
        offer: a.offer || "", status: "active", clicks: 0, svg: cleanSvg(a.image_svg),
        page: cleanPage(a.page || {}), predictedScore: a.predicted_score ?? null, predictionReason: a.prediction_reason || "",
      });
      return out({ variant_id: v.id, tracked_link: `${baseUrl(req)}/r/${v.slug}`, creative_url: `${baseUrl(req)}/creative/${v.id}.svg`, edit_url: `${baseUrl(req)}/c/${c.id}` });
    });
  s.tool("get_results", "Get clicks and leads per variant so you can write better ads next time.",
    { campaign_id: z.string() },
    async a => {
      const [variants, leads] = await Promise.all([
        store.listVariants(user.id, a.campaign_id),
        store.listLeads(user.id),
      ]);
      return out(variants.map(v => ({ variant_id: v.id, headline: v.headline, status: v.status, predicted_score: v.predictedScore, prediction_reason: v.predictionReason, ...stats(v, leads) })));
    });
  s.tool("update_variant", "Edit or pause/resume an existing ad variant.",
    { variant_id: z.string(), headline: z.string().optional(), body: z.string().optional(), cta: z.string().optional(), offer: z.string().optional(), status: z.enum(["active", "paused"]).optional(), image_svg: z.string().max(30000).optional(), page: PAGE_SCHEMA },
    async ({ variant_id, image_svg, page, ...f }) => {
      const v = await store.getVariant(user.id, variant_id);
      if (!v) return out({ error: "variant not found" });
      const patch = {};
      if (image_svg !== undefined) patch.svg = cleanSvg(image_svg);
      if (page !== undefined) patch.page = cleanPage(page);
      for (const [key, value] of Object.entries(f)) if (value !== undefined) patch[key] = value;
      const updated = await store.updateVariant(user.id, v.id, patch);
      return out({ ok: true, variant: updated });
    });
  return s;
}
app.post("/mcp/:key", ah(async (req, res) => {
  const key = req.params.key;
  let user = await store.findUserByMcpKey(key);
  if (!user && MCP_KEY && key === MCP_KEY && MCP_USER_EMAIL) user = await store.findUserByEmail(MCP_USER_EMAIL);
  if (!user) return res.status(401).json({ error: "bad key" });
  const server = buildMcp(req, user);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}));
app.get("/mcp/:key", (req, res) => res.status(405).json({ error: "Use POST" }));

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).send(page("Something went wrong", `<h1>Something went wrong</h1><p class="lede">Please try again in a moment.</p>`, "", req.user));
});

// On Vercel the Express app is exported as a serverless function. Locally we
// listen on a port like a normal Node server.
export default app;
if (!process.env.VERCEL) app.listen(PORT, () => console.log(`AdLoop on :${PORT}${process.env.DATABASE_URL ? "" : "  (local JSON store)"}`));
