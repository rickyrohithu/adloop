// AdLoop: Claude writes the ads (via MCP). This app stores, edits, tracks and serves them.
// There is NO AI in this file: no model calls, no AI keys.
import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || "demo";
const ADMIN_PASS = process.env.ADMIN_PASS || "demo123";
const MCP_KEY = process.env.MCP_KEY || "adloop-demo-key";
const DATA_FILE = process.env.DATA_FILE || path.join(process.cwd(), "data.json");

// ---------- tiny JSON store ----------
let db = { campaigns: [], variants: [], leads: [] };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch { }
const save = () => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
const id = (n = 6) => crypto.randomBytes(n).toString("hex").slice(0, n);
const esc = (s = "") => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const baseUrl = req => process.env.BASE_URL || `${req.headers["x-forwarded-proto"] || req.protocol}://${req.get("host")}`;

const stats = v => ({
    clicks: v.clicks || 0,
    leads: db.leads.filter(l => l.variantId === v.id).length,
});

// ---------- creative template (SVG, no AI) ----------
const PALETTES = [["#FF6B35", "#1B1B3A"], ["#2EC4B6", "#0B132B"], ["#7B2CBF", "#FFF"], ["#E63946", "#1D3557"], ["#F4A261", "#264653"]];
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
const css = `*{box-sizing:border-box}body{font-family:system-ui,sans-serif;margin:0;background:#f6f7fb;color:#15172b}
.w{max-width:980px;margin:0 auto;padding:24px 16px}h1{margin:0 0 4px}a{color:#4a4af4}
.card{background:#fff;border-radius:14px;padding:18px;margin:14px 0;box-shadow:0 1px 4px #0001}
.grid{display:grid;grid-template-columns:260px 1fr;gap:18px}@media(max-width:700px){.grid{grid-template-columns:1fr}}
input,textarea{width:100%;padding:9px;border:1px solid #ccd;border-radius:8px;font:inherit;margin:3px 0 9px}
button,.btn{background:#4a4af4;color:#fff;border:0;border-radius:8px;padding:10px 16px;font:inherit;cursor:pointer;text-decoration:none;display:inline-block}
.pill{display:inline-block;background:#eef;border-radius:99px;padding:3px 10px;font-size:13px;margin-right:6px}
.win{background:#e6f8ec}small{color:#667}img{max-width:100%;border-radius:10px}`;
const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${css}</style></head><body><div class="w">${body}</div></body></html>`;

// ---------- app ----------
const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

const auth = (req, res, next) => {
    const [u, p] = Buffer.from((req.headers.authorization || "").split(" ")[1] || "", "base64").toString().split(":");
    if (u === ADMIN_USER && p === ADMIN_PASS) return next();
    res.set("WWW-Authenticate", 'Basic realm="AdLoop"').status(401).send("Login required");
};

// Dashboard
app.get("/", auth, (req, res) => {
    const rows = db.campaigns.slice().reverse().map(c => {
        const vs = db.variants.filter(v => v.campaignId === c.id);
        const clicks = vs.reduce((a, v) => a + stats(v).clicks, 0), leads = vs.reduce((a, v) => a + stats(v).leads, 0);
        return `<div class="card"><a href="/c/${c.id}"><b>${esc(c.business)}</b></a> <span class="pill">${esc(c.goal || "")}</span><br><small>Budget ₹${esc(c.budget || 0)} · ${vs.length} ads · ${clicks} clicks · ${leads} leads</small></div>`;
    }).join("") || `<div class="card">No campaigns yet. In Claude, say: "Make me a campaign for my bakery" and it will appear here.</div>`;
    res.send(page("AdLoop", `<h1>AdLoop</h1><small>Claude writes the ads. This app runs them.</small>${rows}`));
});

// Campaign editor + results
app.get("/c/:id", auth, (req, res) => {
    const c = db.campaigns.find(x => x.id === req.params.id);
    if (!c) return res.status(404).send("Not found");
    const vs = db.variants.filter(v => v.campaignId === c.id);
    const best = vs.reduce((m, v) => (stats(v).leads * 100 + stats(v).clicks > (m ? stats(m).leads * 100 + stats(m).clicks : -1) ? v : m), null);
    const cards = vs.map(v => {
        const s = stats(v), link = `${baseUrl(req)}/r/${v.slug}`;
        return `<div class="card grid ${best && best.id === v.id && s.clicks ? "win" : ""}">
<div><img src="/creative/${v.id}.svg" alt="ad"><br><a href="/creative/${v.id}.svg" download="ad-${v.id}.svg">Download creative</a></div>
<form method="post" action="/v/${v.id}">
<label>Headline<input name="headline" value="${esc(v.headline)}"></label>
<label>Body<textarea name="body" rows="3">${esc(v.body)}</textarea></label>
<label>Offer<input name="offer" value="${esc(v.offer || "")}"></label>
<label>Call to action<input name="cta" value="${esc(v.cta)}"></label>
<label>Image (SVG code from Claude; leave empty to use the default template)<textarea name="svg" rows="3" style="font-family:monospace;font-size:12px">${esc(v.svg || "")}</textarea></label>
${v.predictedScore != null ? `<p><span class="pill">Predicted ${esc(v.predictedScore)}/100</span> <small>${esc(v.predictionReason || "")}</small></p>` : ""}
<span class="pill">${s.clicks} clicks</span><span class="pill">${s.leads} leads</span><span class="pill">${esc(v.status)}</span>
<p><small>Tracked link: <a href="${link}" target="_blank">${link}</a></small></p>
<button>Save</button> <button name="status" value="${v.status === "paused" ? "active" : "paused"}">${v.status === "paused" ? "Resume" : "Pause"}</button></form></div>`;
    }).join("") || `<div class="card">No ads yet. Ask Claude to add variants.</div>`;
    const leads = db.leads.filter(l => vs.some(v => v.id === l.variantId)).slice(-20).reverse()
        .map(l => `<tr><td>${esc(l.name)}</td><td>${esc(l.phone)}</td><td>${esc(l.ts.slice(0, 16).replace("T", " "))}</td></tr>`).join("");
    res.send(page(c.business, `<a href="/">← All campaigns</a><h1>${esc(c.business)}</h1><small>${esc(c.goal || "")} · Budget ₹${esc(c.budget || 0)}</small>${cards}
<div class="card"><b>Latest leads</b><table width="100%">${leads || "<tr><td>None yet</td></tr>"}</table></div>`));
});

app.post("/v/:id", auth, (req, res) => {
    const v = db.variants.find(x => x.id === req.params.id);
    if (!v) return res.status(404).send("Not found");
    for (const k of ["headline", "body", "offer", "cta", "status"]) if (req.body[k] !== undefined) v[k] = String(req.body[k]).slice(0, 500);
    if (req.body.svg !== undefined) v.svg = cleanSvg(req.body.svg);
    save(); res.redirect(`/c/${v.campaignId}`);
});

app.get("/creative/:file", (req, res) => {
    const v = db.variants.find(x => x.id === req.params.file.replace(".svg", ""));
    if (!v) return res.status(404).end();
    res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.type("image/svg+xml").send(creativeSvg(v, db.campaigns.find(c => c.id === v.campaignId)));
});

// Public: tracked link + landing page (works with no login, no Claude)
app.get("/r/:slug", (req, res) => {
    const v = db.variants.find(x => x.slug === req.params.slug);
    if (!v || v.status === "paused") return res.status(404).send(page("Offer ended", "<div class='card'>This offer has ended.</div>"));
    v.clicks = (v.clicks || 0) + 1; save();
    const c = db.campaigns.find(x => x.id === v.campaignId);
    const wa = c.whatsapp ? `<a class="btn" href="https://wa.me/${esc(c.whatsapp.replace(/\D/g, ""))}?text=${encodeURIComponent("Hi! I saw your offer: " + v.headline)}">Chat on WhatsApp</a>` : "";
    res.send(page(v.headline, `<div class="card"><small>${esc(c.business)}</small><h1>${esc(v.headline)}</h1>
${v.offer ? `<p><span class="pill">${esc(v.offer)}</span></p>` : ""}<p>${esc(v.body)}</p>${wa}</div>
<div class="card"><b>${esc(v.cta)}</b><form method="post" action="/r/${v.slug}/lead"><input name="name" placeholder="Your name" required><input name="phone" placeholder="Phone number" required><button>Send</button></form></div>`));
});
app.post("/r/:slug/lead", (req, res) => {
    const v = db.variants.find(x => x.slug === req.params.slug);
    if (!v) return res.status(404).end();
    db.leads.push({ variantId: v.id, name: String(req.body.name || "").slice(0, 80), phone: String(req.body.phone || "").slice(0, 30), ts: new Date().toISOString() });
    save(); res.send(page("Thanks", "<div class='card'><h1>Thank you!</h1>We'll contact you soon.</div>"));
});

// ---------- MCP (Claude connects here) ----------
function buildMcp(req) {
    const s = new McpServer({ name: "adloop", version: "1.0.0" });
    const out = o => ({ content: [{ type: "text", text: JSON.stringify(o, null, 2) }] });
    s.tool("create_campaign", "Create an ad campaign for a small business. Returns campaign_id.",
        { business: z.string(), goal: z.string(), budget: z.number().optional(), whatsapp: z.string().optional().describe("Business WhatsApp number with country code") },
        async a => { const c = { id: id(), ...a, created: new Date().toISOString() }; db.campaigns.push(c); save(); return out({ campaign_id: c.id, edit_url: `${baseUrl(req)}/c/${c.id}` }); });
    s.tool("add_ad_variant", "Add one ad variant to a campaign. Design the ad image yourself and pass it as image_svg (a complete 1080x1080 <svg> with viewBox, text, shapes and colours; no scripts, no external images or fonts). Also give predicted_score (0-100, how likely this ad is to get leads) and prediction_reason. The app stores them and adds a tracked link and landing page.",
        {
            campaign_id: z.string(), headline: z.string().max(80), body: z.string().max(220), cta: z.string().max(30), offer: z.string().max(40).optional(),
            image_svg: z.string().max(30000).optional(), predicted_score: z.number().min(0).max(100).optional(), prediction_reason: z.string().max(300).optional()
        },
        async a => {
            const c = db.campaigns.find(x => x.id === a.campaign_id); if (!c) return out({ error: "campaign not found" });
            const v = {
                id: id(8), slug: id(5), campaignId: c.id, headline: a.headline, body: a.body, cta: a.cta, offer: a.offer || "", status: "active", clicks: 0,
                svg: cleanSvg(a.image_svg), predictedScore: a.predicted_score ?? null, predictionReason: a.prediction_reason || ""
            };
            db.variants.push(v); save();
            return out({ variant_id: v.id, tracked_link: `${baseUrl(req)}/r/${v.slug}`, creative_url: `${baseUrl(req)}/creative/${v.id}.svg`, edit_url: `${baseUrl(req)}/c/${c.id}` });
        });
    s.tool("get_results", "Get clicks and leads per variant so you can write better ads next time.",
        { campaign_id: z.string() },
        async a => out(db.variants.filter(v => v.campaignId === a.campaign_id).map(v => ({ variant_id: v.id, headline: v.headline, status: v.status, predicted_score: v.predictedScore, prediction_reason: v.predictionReason, ...stats(v) }))));
    s.tool("update_variant", "Edit or pause/resume an existing ad variant.",
        { variant_id: z.string(), headline: z.string().optional(), body: z.string().optional(), cta: z.string().optional(), offer: z.string().optional(), status: z.enum(["active", "paused"]).optional(), image_svg: z.string().max(30000).optional() },
        async ({ variant_id, image_svg, ...f }) => {
            const v = db.variants.find(x => x.id === variant_id); if (!v) return out({ error: "variant not found" });
            if (image_svg !== undefined) v.svg = cleanSvg(image_svg);
            Object.assign(v, Object.fromEntries(Object.entries(f).filter(([, x]) => x !== undefined))); save(); return out({ ok: true, variant: v });
        });
    return s;
}
app.post("/mcp/:key", async (req, res) => {
    if (req.params.key !== MCP_KEY) return res.status(401).json({ error: "bad key" });
    const server = buildMcp(req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
});
app.get("/mcp/:key", (req, res) => res.status(405).json({ error: "Use POST" }));

app.listen(PORT, () => console.log(`AdLoop on :${PORT}  MCP at /mcp/${MCP_KEY}`));