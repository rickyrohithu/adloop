# AdLoop

Claude writes the ads (via MCP). AdLoop stores them, hosts a tracked landing page per ad, and counts clicks and leads.

## Why the old ads disappeared on Vercel/Render

Both Vercel and Render give the app a temporary filesystem. Vercel functions get only `/tmp`; a Render web service's disk is reset on every deploy unless you pay for and attach a persistent disk. The old code wrote `data.json` next to the app, so every new deploy started with an empty file.

The app now stores everything in **Postgres** when `DATABASE_URL` is set. Locally, with no `DATABASE_URL`, it falls back to `data.json` so development still works.

Data written before this change was already lost on the hosted deployment and cannot be recovered from it.

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000, create an account at `/signup`, and log in. Local data is saved to `data.json` (git-ignored).

To use Postgres locally too:

```bash
DATABASE_URL="postgres://user:pass@localhost:5432/adloop" npm start
```

## Deploy on Render

1. Create a free Postgres database, for example [Neon](https://neon.tech) or [Supabase](https://supabase.com).
2. Copy the **pooled** connection string (Neon calls it "Pooled connection"; Supabase has a pooler host).
3. In Render: open your **Web Service → Environment**, add:
   - `DATABASE_URL` = your Postgres connection string (required)
   - `NODE_ENV` = `production` (optional, makes cookies `Secure`)
   - `BASE_URL` = `https://your-service.onrender.com` (optional; Render provides `RENDER_EXTERNAL_URL` automatically)
4. Under **Settings**, confirm:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/login` (optional)
5. Push to GitHub, or use **Manual Deploy → Deploy latest commit**.

Tables are created automatically on the first request. If `DATABASE_URL` is missing, the app now fails loudly instead of silently losing data. On Render's free tier the service sleeps after inactivity, so the first request after a while is slower.

## Deploy on Vercel

1. Create the same Postgres database and copy its pooled connection string.
2. In Vercel: **Project → Settings → Environment Variables**, add `DATABASE_URL`.
3. Redeploy.

`api/index.js` and `vercel.json` are only used by Vercel; Render ignores them.

## Accounts

- `/signup` creates an account and logs the person in.
- `/login` and `/logout` work with a 30-day, HTTP-only session cookie.
- Every campaign, ad, click and lead is scoped to its owner. Two accounts cannot see each other's data.
- Passwords are hashed with scrypt; plaintext passwords are never stored.

## Connect Claude

Each account gets its own MCP URL. Open the dashboard and copy the URL under **Connect Claude**, then add it to Claude as a custom connector.

The old single-key setup still works if you set both `MCP_KEY` and `MCP_USER_EMAIL` (the account that key should act as).

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | On Render/Vercel | Postgres connection string |
| `BASE_URL` | No | Public URL used in generated links |
| `RENDER_EXTERNAL_URL` | Automatic on Render | Used for generated links |
| `MCP_KEY` | No | Legacy single MCP key |
| `MCP_USER_EMAIL` | With `MCP_KEY` | Account the legacy key belongs to |
| `DATA_FILE` | No | Local JSON path (default `./data.json`) |
| `PORT` | No | Local port (default `3000`) |

## Files

- `server.js` — Express app, pages, MCP tools
- `store.js` — Postgres + local JSON storage layer
- `api/index.js` — Vercel serverless entry point (ignored on Render)
- `vercel.json` — Vercel rewrites (ignored on Render)

## Before opening signup to the public

Signup is currently open to anyone. Before promoting the app, consider adding email verification, login rate limiting, and a password-reset flow.
