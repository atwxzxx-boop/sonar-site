// Shared helpers for the owner-only API routes (api/owner/[...path].js)
const { getSession, origin } = require('./session');
const D = 'https://discord.com/api/v10';

function json(res, code, o) {
  res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(o == null ? {} : o));
}
const fail = (message, code) => Object.assign(new Error(message), { code });

// Only the bot owner may pass. Answers 401/403 itself and returns null when not allowed.
function requireOwner(req, res) {
  const s = getSession(req);
  if (!s) { json(res, 401, { error: 'not_logged_in' }); return null; }
  if (!process.env.OWNER_ID || s.id !== process.env.OWNER_ID) { json(res, 403, { message: 'Only the bot owner can do this.' }); return null; }
  const o = req.headers.origin;
  if (req.method !== 'GET' && o && o !== origin(req)) { json(res, 403, { message: 'Blocked: request came from another site.' }); return null; }
  return s;
}

/* ---- Discord, as the bot ---- */
async function bot(method, path, body, reason) {
  const t = process.env.DISCORD_BOT_TOKEN;
  if (!t) throw fail('no_bot_token', 503);
  for (let i = 0; i < 2; i++) {
    const headers = { Authorization: 'Bot ' + t, 'Content-Type': 'application/json' };
    if (reason) headers['X-Audit-Log-Reason'] = encodeURIComponent(String(reason).slice(0, 300));
    const r = await fetch(D + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i === 0) {
      const j = await r.json().catch(() => ({}));
      await new Promise(x => setTimeout(x, Math.min((j.retry_after || 1) * 1000, 3000)));
      continue;
    }
    if (r.status === 204) return null;
    const data = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(fail('discord_' + r.status, 502), { discord: r.status });
    return data;
  }
}
async function botGuilds() {
  const out = []; let after = '';
  for (let i = 0; i < 20; i++) {
    const page = await bot('GET', '/users/@me/guilds?limit=200&with_counts=true' + (after ? '&after=' + after : ''));
    out.push(...page);
    if (page.length < 200) break;
    after = page[page.length - 1].id;
  }
  return out;
}
// Run fn over items, n at a time. Never throws: returns [{ok, v|e}] in order.
async function pool(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) {
    out.push(...await Promise.all(items.slice(i, i + n).map(x => fn(x).then(v => ({ ok: true, v }), e => ({ ok: false, e })))));
  }
  return out;
}

/* ---- Storage: Upstash Redis over REST (add it from the Vercel Marketplace / Storage tab) ---- */
async function kv(...cmd) {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const tok = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !tok) throw fail('no_store', 503);
  const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + tok }, body: JSON.stringify(cmd.map(String)) });
  if (!r.ok) throw fail('store_failed', 502);
  return (await r.json()).result;
}
async function hgetall(key) {
  const a = await kv('HGETALL', key), o = {};
  const put = (k, v) => { try { o[k] = JSON.parse(v); } catch (e) {} };
  if (Array.isArray(a)) for (let i = 0; i < a.length; i += 2) put(a[i], a[i + 1]);
  else if (a) Object.keys(a).forEach(k => put(k, a[k]));
  return o;
}

/* ---- Optional: your bot's own small API (for ping, uptime, restart, sync commands) ---- */
async function botApi(method, path) {
  const base = process.env.BOT_API_URL;
  if (!base) throw fail('no_bot_api', 501);
  const r = await fetch(base.replace(/\/$/, '') + path, { method, headers: { Authorization: 'Bearer ' + (process.env.BOT_API_KEY || '') }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw fail('bot_api_failed', 502);
  return r.json().catch(() => ({}));
}

module.exports = { json, fail, requireOwner, bot, botGuilds, pool, kv, hgetall, botApi };
