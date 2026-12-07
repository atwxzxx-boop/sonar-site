// All /api/guilds/:id/* routes, for people who manage a server that has Sonar.
//   GET  /api/guilds/:id/overview
//   GET  /api/guilds/:id/settings      POST /api/guilds/:id/settings
//   GET  /api/guilds/:id/erlc          POST /api/guilds/:id/erlc {key}     DELETE /api/guilds/:id/erlc
//   GET  /api/guilds/:id/audit
const { json, bot, kv } = require('../_lib/owner');
const { getSession, origin, seal } = require('../_lib/session');
const D = 'https://discord.com/api/v10';
const ADMIN = 0x8n, MANAGE_GUILD = 0x20n;
const ID = /^\d{15,22}$/;

const DEF = { sync_bans: true, sync_kicks: true, sync_unbans: true, auto_mass: false, auto_names: false, auto_kill: false, log_channel_id: '', log_sync: true, log_errors: true };
const LABEL = { sync_bans: 'ban sync', sync_kicks: 'kick sync', sync_unbans: 'unban sync', auto_mass: 'mass command protection', auto_names: 'blocked usernames', auto_kill: 'kill-spam protection', log_channel_id: 'the log channel', log_sync: 'sync result posts', log_errors: 'error posts' };
const MSG = {
  no_store: 'Storage isn’t set up yet. Add Upstash Redis in your Vercel project (Storage tab).',
  store_failed: 'Couldn’t reach storage. Try again.',
  no_bot_token: 'DISCORD_BOT_TOKEN isn’t set in Vercel.'
};

const key = gid => 'sonar:guild:' + gid;
const parse = v => { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } };
async function readSettings(gid) { return Object.assign({}, DEF, parse(await kv('HGET', key(gid), 'settings')) || {}); }
async function channels(gid) {
  const c = await bot('GET', `/guilds/${gid}/channels`);
  return c.filter(x => x.type === 0 || x.type === 5).sort((a, b) => a.position - b.position).map(x => ({ id: x.id, name: x.name }));
}
async function audit(gid, actor, text) {
  try { await kv('LPUSH', 'sonar:audit:' + gid, JSON.stringify({ actor, text, at: new Date().toISOString() })); await kv('LTRIM', 'sonar:audit:' + gid, 0, 99); } catch (e) {}
}

module.exports = async (req, res) => {
  const s = getSession(req);
  if (!s) return json(res, 401, { error: 'not_logged_in' });
  const o = req.headers.origin;
  if (req.method !== 'GET' && o && o !== origin(req)) return json(res, 403, { message: 'Blocked: request came from another site.' });

  const parts = new URL(req.url, 'http://x').pathname.replace(/^\/api\/guilds\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const [gid, section] = parts, m = req.method;
  if (!ID.test(gid || '') || !section) return json(res, 404, {});
  let body = req.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } } body = body || {};

  try {
    // 1) The caller must manage this server (the bot owner can open any server)
    if (!process.env.OWNER_ID || s.id !== process.env.OWNER_ID) {
      const gr = await fetch(D + '/users/@me/guilds', { headers: { Authorization: 'Bearer ' + s.t } });
      if (gr.status === 401) return json(res, 401, { error: 'expired' });
      if (!gr.ok) return json(res, 502, { message: 'Couldn’t check your servers with Discord. Try again.' });
      const g = (await gr.json()).find(x => x.id === gid);
      if (!g || !(g.owner || (BigInt(g.permissions || 0) & (ADMIN | MANAGE_GUILD)) !== 0n)) return json(res, 403, { message: 'You can’t manage that server.' });
    }
    // 2) Sonar must be in it
    try { await bot('GET', '/guilds/' + gid); }
    catch (e) { if (e.discord === 404 || e.discord === 403) return json(res, 403, { message: 'Sonar isn’t in that server.' }); throw e; }

    /* ---------- Overview ---------- */
    if (section === 'overview' && m === 'GET') {
      const [st, rc, er] = (await kv('HMGET', key(gid), 'stats', 'recent', 'erlc')).map(parse);
      const stats = Object.assign({ bans: 0, kicks: 0, verified: '–' }, st || {}, { erlc_linked: !!er });
      return json(res, 200, { stats, recent: Array.isArray(rc) ? rc.slice(0, 20) : [] });
    }

    /* ---------- Settings (Moderation, Auto protection, Logging) ---------- */
    if (section === 'settings' && m === 'GET') {
      const [settings, chs] = await Promise.all([readSettings(gid), channels(gid)]);
      return json(res, 200, { settings, channels: chs });
    }
    if (section === 'settings' && m === 'POST') {
      const cur = await readSettings(gid), next = Object.assign({}, cur), notes = [];
      for (const k of Object.keys(body)) {
        if (!(k in DEF)) continue;
        if (k === 'log_channel_id') {
          const id = String(body[k] || '');
          if (!(await channels(gid)).some(c => c.id === id)) return json(res, 400, { message: 'That channel isn’t in this server.' });
          next[k] = id;
        } else next[k] = !!body[k];
        if (next[k] !== cur[k]) notes.push(typeof next[k] === 'boolean' ? (next[k] ? 'turned on ' : 'turned off ') + LABEL[k] : 'changed ' + LABEL[k]);
      }
      await kv('HSET', key(gid), 'settings', JSON.stringify(next));
      if (notes.length) await audit(gid, s.name, notes.join(', '));
      return json(res, 200, { ok: true });
    }

    /* ---------- ERLC link ---------- */
    if (section === 'erlc' && m === 'GET') {
      const er = parse(await kv('HGET', key(gid), 'erlc'));
      return json(res, 200, er ? { linked: true, name: er.name, linked_by: er.by } : { linked: false });
    }
    if (section === 'erlc' && m === 'POST') {
      const k = String(body.key || '').trim();
      if (!k || k.length > 200) return json(res, 400, { message: 'Paste your ERLC server key.' });
      let info = null, bad = false;
      for (const v of ['v1', 'v2']) {
        try {
          const r = await fetch(`https://api.policeroleplay.community/${v}/server`, { headers: { 'Server-Key': k }, signal: AbortSignal.timeout(8000) });
          if (r.ok) { info = await r.json(); break; }
          if (r.status === 401 || r.status === 403 || r.status === 422) { bad = true; break; }
        } catch (e) {}
      }
      if (!info) return json(res, bad ? 422 : 502, { message: bad ? 'That server key isn’t valid.' : 'Couldn’t reach ERLC. Try again.' });
      const name = info.Name || info.name || 'ERLC server';
      // the key is encrypted with SESSION_SECRET before it is stored
      await kv('HSET', key(gid), 'erlc', JSON.stringify({ name, by: s.name, at: new Date().toISOString(), key: seal({ k, exp: Date.now() + 3650 * 864e5 }) }));
      await audit(gid, s.name, 'linked the ERLC server “' + name + '”');
      return json(res, 200, { ok: true });
    }
    if (section === 'erlc' && m === 'DELETE') {
      await kv('HDEL', key(gid), 'erlc');
      await audit(gid, s.name, 'unlinked the ERLC server');
      return json(res, 200, { ok: true });
    }

    /* ---------- Audit log ---------- */
    if (section === 'audit' && m === 'GET') {
      const rows = (await kv('LRANGE', 'sonar:audit:' + gid, 0, 49)) || [];
      return json(res, 200, { entries: rows.map(parse).filter(Boolean) });
    }

    return json(res, 404, {});
  } catch (e) {
    console.error(e);
    const code = [400, 404, 422, 501, 502, 503].includes(e.code) ? e.code : 502;
    json(res, code, { message: MSG[e.message] || 'Something went wrong. Try again.' });
  }
};
