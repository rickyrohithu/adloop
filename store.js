// AdLoop persistence.
//
// Production (Vercel): set DATABASE_URL to a Postgres connection string.
// Local development: with no DATABASE_URL, data is kept in data.json so the
// app still runs with a simple `npm start`.
//
// Everything is async so callers do not care which backend is active.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pg from "pg";

const DATABASE_URL = process.env.DATABASE_URL || "";
const DATA_FILE = process.env.DATA_FILE || path.join(process.cwd(), "data.json");

export const usingPostgres = Boolean(DATABASE_URL);

// Vercel and Render have no persistent disk by default. Refuse to start there
// without a database instead of silently losing every campaign on the next deploy.
// Render users who attached a persistent disk can opt in by setting DATA_FILE.
if (!usingPostgres && (process.env.VERCEL || process.env.RENDER) && !process.env.DATA_FILE) {
  throw new Error(
    "DATABASE_URL is required on Vercel/Render because their filesystem is temporary. " +
    "Add a Postgres connection string (Neon, Supabase, ...) to the service's environment variables. " +
    "If you attached a persistent disk on Render, also set DATA_FILE to a path on that disk.",
  );
}

// ---------------------------------------------------------------------------
// Postgres backend
// ---------------------------------------------------------------------------
let pool = null;

if (usingPostgres) {
  pool = new pg.Pool({
    connectionString: DATABASE_URL,
    ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 30000,
  });
  pool.on("error", err => console.error("postgres pool error:", err.message));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id text PRIMARY KEY,
      name text NOT NULL,
      email text NOT NULL UNIQUE,
      password_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id text PRIMARY KEY,
      user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_keys (
      key text PRIMARY KEY,
      user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS campaigns (
      id text PRIMARY KEY,
      user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      business text NOT NULL,
      goal text NOT NULL DEFAULT '',
      budget double precision,
      whatsapp text NOT NULL DEFAULT '',
      created timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS variants (
      id text PRIMARY KEY,
      campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      slug text NOT NULL UNIQUE,
      headline text NOT NULL,
      body text NOT NULL,
      cta text NOT NULL,
      offer text NOT NULL DEFAULT '',
      status text NOT NULL DEFAULT 'active',
      clicks integer NOT NULL DEFAULT 0,
      svg text NOT NULL DEFAULT '',
      page jsonb NOT NULL DEFAULT '{}'::jsonb,
      predicted_score integer,
      prediction_reason text NOT NULL DEFAULT '',
      photo text NOT NULL DEFAULT '',
      photo_at bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS leads (
      id text PRIMARY KEY,
      variant_id text NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
      user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name text NOT NULL,
      phone text NOT NULL,
      ts timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS campaigns_user_idx ON campaigns(user_id);
    CREATE INDEX IF NOT EXISTS variants_user_idx ON variants(user_id);
    CREATE INDEX IF NOT EXISTS variants_campaign_idx ON variants(campaign_id);
    CREATE INDEX IF NOT EXISTS leads_user_idx ON leads(user_id);
    CREATE INDEX IF NOT EXISTS leads_variant_idx ON leads(variant_id);
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS mcp_keys_user_idx ON mcp_keys(user_id);
  `);
}

const iso = d => (d instanceof Date ? d.toISOString() : String(d));
const mapUser = (r, withHash = false) => ({
  id: r.id,
  name: r.name,
  email: r.email,
  ...(withHash ? { passwordHash: r.password_hash } : {}),
  createdAt: iso(r.created_at),
});
const mapSession = r => ({
  id: r.session_id,
  userId: r.user_id,
  expiresAt: iso(r.expires_at),
  user: mapUser({ id: r.user_id, name: r.name, email: r.email, created_at: r.user_created_at }),
});
const mapCampaign = r => ({
  id: r.id,
  userId: r.user_id,
  business: r.business,
  goal: r.goal,
  budget: r.budget == null ? undefined : Number(r.budget),
  whatsapp: r.whatsapp,
  created: iso(r.created),
});
const mapVariant = r => ({
  id: r.id,
  campaignId: r.campaign_id,
  userId: r.user_id,
  slug: r.slug,
  headline: r.headline,
  body: r.body,
  cta: r.cta,
  offer: r.offer,
  status: r.status,
  clicks: r.clicks,
  svg: r.svg,
  page: r.page && typeof r.page === "object" ? r.page : {},
  predictedScore: r.predicted_score == null ? null : Number(r.predicted_score),
  predictionReason: r.prediction_reason,
  photo: r.photo,
  photoAt: Number(r.photo_at || 0),
});
const mapLead = r => ({
  id: r.id,
  variantId: r.variant_id,
  userId: r.user_id,
  name: r.name,
  phone: r.phone,
  ts: iso(r.ts),
});

// ---------------------------------------------------------------------------
// Local JSON backend (development only)
// ---------------------------------------------------------------------------
const emptyDb = () => ({ users: [], sessions: [], mcpKeys: [], campaigns: [], variants: [], leads: [] });
let fileDb = emptyDb();

if (!usingPostgres) {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    fileDb = { ...emptyDb(), ...parsed };
  } catch {}
  for (const k of Object.keys(emptyDb())) if (!Array.isArray(fileDb[k])) fileDb[k] = [];
}

const flush = () => {
  if (!usingPostgres) fs.writeFileSync(DATA_FILE, JSON.stringify(fileDb, null, 2));
};
const publicUser = u => ({ id: u.id, name: u.name, email: u.email, createdAt: u.createdAt });

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
export async function createUser({ id, name, email, passwordHash }) {
  if (usingPostgres) {
    const { rows } = await pool.query(
      `insert into users (id, name, email, password_hash) values ($1,$2,$3,$4) returning *`,
      [id, name, email, passwordHash],
    );
    return mapUser(rows[0]);
  }
  const user = { id, name, email, passwordHash, createdAt: new Date().toISOString() };
  fileDb.users.push(user);
  // Adopt any campaigns saved before accounts existed (local upgrades only).
  if (!fileDb.campaigns.some(c => c.userId)) {
    for (const k of ["campaigns", "variants", "leads"]) {
      for (const row of fileDb[k]) if (!row.userId) row.userId = id;
    }
  }
  flush();
  return publicUser(user);
}

export async function findUserByEmail(email) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from users where email = $1 limit 1`, [email]);
    return rows[0] ? mapUser(rows[0], true) : null;
  }
  const user = fileDb.users.find(u => u.email === email);
  return user ? { ...user } : null;
}

export async function findUserById(userId) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from users where id = $1 limit 1`, [userId]);
    return rows[0] ? mapUser(rows[0]) : null;
  }
  const user = fileDb.users.find(u => u.id === userId);
  return user ? publicUser(user) : null;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
export async function createSession({ id, userId, expiresAt }) {
  if (usingPostgres) {
    await pool.query(`insert into sessions (id, user_id, expires_at) values ($1,$2,$3)`, [id, userId, expiresAt]);
    return;
  }
  fileDb.sessions.push({ id, userId, expiresAt: iso(expiresAt), createdAt: new Date().toISOString() });
  flush();
}

export async function findSession(sessionId) {
  if (usingPostgres) {
    const { rows } = await pool.query(
      `select s.id as session_id, s.user_id, s.expires_at,
              u.name, u.email, u.created_at as user_created_at
         from sessions s join users u on u.id = s.user_id
        where s.id = $1 limit 1`,
      [sessionId],
    );
    return rows[0] ? mapSession(rows[0]) : null;
  }
  const session = fileDb.sessions.find(s => s.id === sessionId);
  if (!session) return null;
  const user = fileDb.users.find(u => u.id === session.userId);
  if (!user) return null;
  return { id: session.id, userId: session.userId, expiresAt: session.expiresAt, user: publicUser(user) };
}

export async function deleteSession(sessionId) {
  if (usingPostgres) {
    await pool.query(`delete from sessions where id = $1`, [sessionId]);
    return;
  }
  fileDb.sessions = fileDb.sessions.filter(s => s.id !== sessionId);
  flush();
}

export async function deleteExpiredSessions() {
  if (usingPostgres) {
    await pool.query(`delete from sessions where expires_at < now()`);
    return;
  }
  const now = Date.now();
  fileDb.sessions = fileDb.sessions.filter(s => new Date(s.expiresAt).getTime() > now);
  flush();
}

// ---------------------------------------------------------------------------
// MCP keys (one per account)
// ---------------------------------------------------------------------------
export async function ensureMcpKey(userId) {
  if (usingPostgres) {
    const existing = await pool.query(`select key from mcp_keys where user_id = $1 order by created_at asc limit 1`, [userId]);
    if (existing.rows[0]) return existing.rows[0].key;
    const key = "mcp_" + crypto.randomBytes(18).toString("hex");
    await pool.query(`insert into mcp_keys (key, user_id) values ($1,$2) on conflict (key) do nothing`, [key, userId]);
    return key;
  }
  let row = fileDb.mcpKeys.find(k => k.userId === userId);
  if (!row) {
    row = { key: "mcp_" + crypto.randomBytes(18).toString("hex"), userId, createdAt: new Date().toISOString() };
    fileDb.mcpKeys.push(row);
    flush();
  }
  return row.key;
}

export async function findUserByMcpKey(key) {
  if (usingPostgres) {
    const { rows } = await pool.query(
      `select u.* from mcp_keys k join users u on u.id = k.user_id where k.key = $1 limit 1`,
      [key],
    );
    return rows[0] ? mapUser(rows[0]) : null;
  }
  const row = fileDb.mcpKeys.find(k => k.key === key);
  if (!row) return null;
  const user = fileDb.users.find(u => u.id === row.userId);
  return user ? publicUser(user) : null;
}

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------
export async function listCampaigns(userId) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from campaigns where user_id = $1 order by created asc`, [userId]);
    return rows.map(mapCampaign);
  }
  return fileDb.campaigns.filter(c => c.userId === userId).map(c => ({ ...c }));
}

export async function getCampaign(userId, campaignId) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from campaigns where id = $1 and user_id = $2 limit 1`, [campaignId, userId]);
    return rows[0] ? mapCampaign(rows[0]) : null;
  }
  const c = fileDb.campaigns.find(c => c.id === campaignId && c.userId === userId);
  return c ? { ...c } : null;
}

export async function getCampaignById(campaignId) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from campaigns where id = $1 limit 1`, [campaignId]);
    return rows[0] ? mapCampaign(rows[0]) : null;
  }
  const c = fileDb.campaigns.find(c => c.id === campaignId);
  return c ? { ...c } : null;
}

export async function createCampaign(userId, campaign) {
  const c = { ...campaign, userId };
  if (usingPostgres) {
    const { rows } = await pool.query(
      `insert into campaigns (id, user_id, business, goal, budget, whatsapp, created)
       values ($1,$2,$3,$4,$5,$6,$7) returning *`,
      [c.id, userId, c.business, c.goal || "", c.budget ?? null, c.whatsapp || "", c.created || new Date()],
    );
    return mapCampaign(rows[0]);
  }
  const row = {
    id: c.id,
    userId,
    business: c.business,
    goal: c.goal || "",
    budget: c.budget,
    whatsapp: c.whatsapp || "",
    created: iso(c.created || new Date()),
  };
  fileDb.campaigns.push(row);
  flush();
  return { ...row };
}

// ---------------------------------------------------------------------------
// Variants
// ---------------------------------------------------------------------------
const VARIANT_COLS = {
  headline: "headline",
  body: "body",
  cta: "cta",
  offer: "offer",
  status: "status",
  clicks: "clicks",
  svg: "svg",
  page: "page",
  predictedScore: "predicted_score",
  predictionReason: "prediction_reason",
  photo: "photo",
  photoAt: "photo_at",
};

export async function listVariants(userId, campaignId) {
  if (usingPostgres) {
    const { rows } = campaignId
      ? await pool.query(`select * from variants where user_id = $1 and campaign_id = $2 order by created_at asc`, [userId, campaignId])
      : await pool.query(`select * from variants where user_id = $1 order by created_at asc`, [userId]);
    return rows.map(mapVariant);
  }
  return fileDb.variants
    .filter(v => v.userId === userId && (!campaignId || v.campaignId === campaignId))
    .map(v => ({ ...v }));
}

export async function getVariant(userId, variantId) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from variants where id = $1 and user_id = $2 limit 1`, [variantId, userId]);
    return rows[0] ? mapVariant(rows[0]) : null;
  }
  const v = fileDb.variants.find(v => v.id === variantId && v.userId === userId);
  return v ? { ...v } : null;
}

export async function getVariantById(variantId) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from variants where id = $1 limit 1`, [variantId]);
    return rows[0] ? mapVariant(rows[0]) : null;
  }
  const v = fileDb.variants.find(v => v.id === variantId);
  return v ? { ...v } : null;
}

export async function getVariantBySlug(slug) {
  if (usingPostgres) {
    const { rows } = await pool.query(`select * from variants where slug = $1 limit 1`, [slug]);
    return rows[0] ? mapVariant(rows[0]) : null;
  }
  const v = fileDb.variants.find(v => v.slug === slug);
  return v ? { ...v } : null;
}

export async function createVariant(userId, variant) {
  const v = { ...variant, userId };
  if (usingPostgres) {
    const { rows } = await pool.query(
      `insert into variants
        (id, campaign_id, user_id, slug, headline, body, cta, offer, status, clicks, svg, page, predicted_score, prediction_reason, photo, photo_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning *`,
      [v.id, v.campaignId, userId, v.slug, v.headline, v.body, v.cta, v.offer || "", v.status || "active",
        v.clicks || 0, v.svg || "", JSON.stringify(v.page || {}), v.predictedScore ?? null,
        v.predictionReason || "", v.photo || "", v.photoAt || 0],
    );
    return mapVariant(rows[0]);
  }
  const row = {
    id: v.id,
    campaignId: v.campaignId,
    userId,
    slug: v.slug,
    headline: v.headline,
    body: v.body,
    cta: v.cta,
    offer: v.offer || "",
    status: v.status || "active",
    clicks: v.clicks || 0,
    svg: v.svg || "",
    page: v.page || {},
    predictedScore: v.predictedScore ?? null,
    predictionReason: v.predictionReason || "",
    photo: v.photo || "",
    photoAt: v.photoAt || 0,
  };
  fileDb.variants.push(row);
  flush();
  return { ...row };
}

export async function updateVariant(userId, variantId, patch) {
  if (usingPostgres) {
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(VARIANT_COLS)) {
      if (patch[key] === undefined) continue;
      values.push(key === "page" ? JSON.stringify(patch[key] || {}) : patch[key]);
      sets.push(`${column} = $${values.length}`);
    }
    if (!sets.length) return getVariant(userId, variantId);
    values.push(variantId, userId);
    const { rows } = await pool.query(
      `update variants set ${sets.join(", ")} where id = $${values.length - 1} and user_id = $${values.length} returning *`,
      values,
    );
    return rows[0] ? mapVariant(rows[0]) : null;
  }
  const v = fileDb.variants.find(v => v.id === variantId && v.userId === userId);
  if (!v) return null;
  for (const key of Object.keys(VARIANT_COLS)) if (patch[key] !== undefined) v[key] = patch[key];
  flush();
  return { ...v };
}

export async function incrementClicks(variantId) {
  if (usingPostgres) {
    const { rows } = await pool.query(`update variants set clicks = clicks + 1 where id = $1 returning *`, [variantId]);
    return rows[0] ? mapVariant(rows[0]) : null;
  }
  const v = fileDb.variants.find(v => v.id === variantId);
  if (!v) return null;
  v.clicks = (v.clicks || 0) + 1;
  flush();
  return { ...v };
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------
export async function listLeads(userId, variantIds) {
  if (usingPostgres) {
    const { rows } = variantIds
      ? await pool.query(`select * from leads where user_id = $1 and variant_id = any($2::text[]) order by ts asc`, [userId, variantIds])
      : await pool.query(`select * from leads where user_id = $1 order by ts asc`, [userId]);
    return rows.map(mapLead);
  }
  return fileDb.leads
    .filter(l => l.userId === userId && (!variantIds || variantIds.includes(l.variantId)))
    .map(l => ({ ...l }));
}

export async function createLead({ id, variantId, userId, name, phone, ts }) {
  if (usingPostgres) {
    const { rows } = await pool.query(
      `insert into leads (id, variant_id, user_id, name, phone, ts) values ($1,$2,$3,$4,$5,$6) returning *`,
      [id, variantId, userId, name, phone, ts instanceof Date ? ts : new Date(ts || Date.now())],
    );
    return mapLead(rows[0]);
  }
  const row = { id, variantId, userId, name, phone, ts: iso(ts || new Date()) };
  fileDb.leads.push(row);
  flush();
  return { ...row };
}
