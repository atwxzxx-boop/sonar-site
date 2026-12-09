// All /api/owner/* routes (owner only). One file so it counts as one Vercel function.
//   GET  /api/owner/overview            POST /api/owner/settings
//   GET  /api/owner/servers             POST /api/owner/servers/:id/{leave|ban|approve|deny|unban}
//   GET  /api/owner/bans                POST /api/owner/bans        DELETE /api/owner/bans/:id
//   POST /api/owner/broadcast           POST /api/owner/sync-commands    POST /api/owner/restart
const { json, requireOwner, bot, botGuilds, pool, kv, hgetall } = require('../_lib/owner');

const PRESENCES = ['Watching over your servers', 'Protecting ERLC servers', 'Running /help'];
const ID = /^\d{15,22}$/;
const MSG = {
  no_store: 'Storage isn’t set up yet. Add Upstash Redis in your Vercel project (Storage tab).',
  store_failed: 'Couldn’t reach storage. Try again.',
  no_bot_token: 'DISCORD_BOT_TOKEN isn’t set in Vercel.',
  no_bot_api: 'The bot control API isn’t connected yet (BOT_API_URL).',
  bot_api_failed: 'The bot didn’t respond.'
};

async function readCfg() { try { const v = await kv('HGET', 'sonar:settings', 'owner'); return v ? JSON.parse(v) : {}; } catch (e) { return {}; } }
const setServer = (id, status, name) => kv('HSET', 'sonar:servers', id, JSON.stringify({ status, name: name || '' }));

const BRAND = 'Sonar Systems';
const TYPES = {
  update: { label: 'Update', emoji: '🆕', color: 0x6ec8ff },
  news: { label: 'News', emoji: '📰', color: 0x9b8cff },
  maintenance: { label: 'Maintenance', emoji: '🛠️', color: 0xfaa61a },
  important: { label: 'Important', emoji: '🚨', color: 0xed4245 }
};
// Same place the bot's /globalannounce posts: the text channel with "bot-updates" in its name
async function updatesChannel(g) {
  const chs = await bot('GET', `/guilds/${g.id}/channels`);
  const c = chs.find(x => x.type === 0 && String(x.name).includes('bot-updates'));
  return c ? c.id : null;
}

module.exports = async (req, res) => {
  const me = requireOwner(req, res); if (!me) return;
  const parts = new URL(req.url, 'http://x').pathname.replace(/^\/api\/owner\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const [a, b, c] = parts, m = req.method;
  let body = req.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } } body = body || {};

  try {
    /* ---------- Bot control ---------- */
    if (a === 'overview' && m === 'GET') {
      const gs = await botGuilds(), cfg = await readCfg();
      // the bot writes its ping/uptime to Redis every minute (expires by itself if the bot is down)
      let st = {}; try { const v = await kv('GET', 'sonar:bot:status'); if (v) st = JSON.parse(v); } catch (e) {}
      return json(res, 200, {
        servers: gs.length, members: gs.reduce((n, g) => n + (g.approximate_member_count || 0), 0),
        ping: st.ping != null ? st.ping : null, uptime: st.uptime || null,
        maintenance: !!cfg.maintenance, presence: cfg.presence || PRESENCES[0], presences: PRESENCES
      });
    }
    if (a === 'settings' && m === 'POST') {
      const cfg = await readCfg();
      if ('maintenance' in body) cfg.maintenance = !!body.maintenance;
      if ('presence' in body) { if (!PRESENCES.includes(body.presence)) return json(res, 400, { message: 'Unknown status text.' }); cfg.presence = body.presence; }
      await kv('HSET', 'sonar:settings', 'owner', JSON.stringify(cfg));
      return json(res, 200, { ok: true });
    }
    // the bot checks for this request every ~20 seconds, then runs it
    if ((a === 'sync-commands' || a === 'restart') && m === 'POST') { await kv('SET', 'sonar:bot:cmd', a, 'EX', 120); return json(res, 200, { ok: true }); }

    /* ---------- All servers ---------- */
    if (a === 'servers' && !b && m === 'GET') {
      const [gs, rec] = await Promise.all([botGuilds(), hgetall('sonar:servers').catch(() => ({}))]);
      const seen = new Set();
      const rows = gs.map(g => { seen.add(g.id); return { id: g.id, name: g.name, icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=64` : null, members: g.approximate_member_count || 0, status: (rec[g.id] && rec[g.id].status) || 'approved', erlc: false }; });
      Object.keys(rec).forEach(id => { if (!seen.has(id) && rec[id].status === 'banned') rows.push({ id, name: rec[id].name || id, members: 0, status: 'banned', erlc: false }); });
      return json(res, 200, { servers: rows });
    }
    if (a === 'servers' && ID.test(b || '') && c && m === 'POST') {
      if (c === 'leave') await bot('DELETE', '/users/@me/guilds/' + b);
      else if (c === 'approve' || c === 'unban') await kv('HDEL', 'sonar:servers', b);
      else if (c === 'deny') { await bot('DELETE', '/users/@me/guilds/' + b).catch(() => {}); await kv('HDEL', 'sonar:servers', b); }
      else if (c === 'ban') {
        let name = ''; try { name = (await bot('GET', '/guilds/' + b)).name; } catch (e) {}
        await setServer(b, 'banned', name);
        await bot('DELETE', '/users/@me/guilds/' + b).catch(() => {});
      } else return json(res, 404, {});
      return json(res, 200, { ok: true });
    }

    /* ---------- Global bans ---------- */
    if (a === 'bans' && !b && m === 'GET') {
      const rec = await hgetall('sonar:bans');
      const rows = Object.keys(rec).map(id => ({ id, user: rec[id].name && rec[id].name !== id ? rec[id].name + ' (' + id + ')' : id, reason: rec[id].reason || '—', added_by: rec[id].by, at: rec[id].at }))
        .sort((x, y) => String(y.at).localeCompare(String(x.at)));
      return json(res, 200, { bans: rows });
    }
    if (a === 'bans' && !b && m === 'POST') {
      const id = String(body.discord_id || '').trim(), reason = String(body.reason || '').trim().slice(0, 200) || 'Global ban';
      if (!ID.test(id)) return json(res, 400, { message: 'Enter a valid Discord user ID.' });
      if (id === process.env.OWNER_ID) return json(res, 400, { message: 'You can’t ban yourself.' });
      let name = id;
      try { const u = await bot('GET', '/users/' + id); name = u.global_name || u.username || id; }
      catch (e) { if (e.discord === 404) return json(res, 422, { message: 'No Discord user has that ID.' }); }
      const gs = await botGuilds();
      const rs = await pool(gs, 10, g => bot('PUT', `/guilds/${g.id}/bans/${id}`, {}, 'Sonar global ban: ' + reason));
      const hit = gs.filter((g, i) => rs[i].ok).map(g => g.id);
      let old = {}; try { const v = await kv('HGET', 'sonar:bans', id); if (v) old = JSON.parse(v); } catch (e) {}
      const guilds = Array.from(new Set([].concat(old.guilds || [], hit)));
      await kv('HSET', 'sonar:bans', id, JSON.stringify({ name, reason, by: me.name, at: new Date().toISOString(), guilds }));
      return json(res, 200, { ok: true, banned: hit.length, total: gs.length });
    }
    if (a === 'bans' && ID.test(b || '') && m === 'DELETE') {
      let rec = {}; try { const v = await kv('HGET', 'sonar:bans', b); if (v) rec = JSON.parse(v); } catch (e) { throw e; }
      // only lift the bans Sonar placed, never ones server staff made themselves
      await pool(rec.guilds || [], 10, gid => bot('DELETE', `/guilds/${gid}/bans/${b}`, null, 'Sonar global ban removed'));
      await kv('HDEL', 'sonar:bans', b);
      return json(res, 200, { ok: true });
    }

    /* ---------- Broadcast (same embed as /globalannounce, posted in each #bot-updates) ---------- */
    if (a === 'broadcast' && m === 'POST') {
      const T = TYPES[body.type] || TYPES.update;
      const title = String(body.title || '').trim(), text = String(body.message || '').trim(), img = String(body.image || '').trim();
      if (!title) return json(res, 400, { message: 'Add a title first.' });
      if (!text) return json(res, 400, { message: 'Write a message first.' });
      if (title.length > 200) return json(res, 400, { message: 'Keep the title under 200 characters.' });
      if (text.length > 4000) return json(res, 400, { message: 'Keep the message under 4,000 characters.' });
      if (img && !/^https?:\/\/\S+$/i.test(img)) return json(res, 400, { message: 'The image must be a direct link starting with http:// or https://.' });
      const self = await bot('GET', '/users/@me');
      const avatar = self.avatar ? `https://cdn.discordapp.com/avatars/${self.id}/${self.avatar}.png?size=256` : undefined;
      const embed = {
        color: T.color,
        author: { name: `${BRAND} • ${T.label}`, icon_url: avatar },
        title: `${T.emoji}  ${title}`,
        description: text,
        thumbnail: avatar ? { url: avatar } : undefined,
        footer: { text: `${BRAND} • Protecting Servers Everyday` },
        timestamp: new Date().toISOString(),
        image: img ? { url: img } : undefined
      };
      const [gs, rec] = await Promise.all([botGuilds(), hgetall('sonar:servers').catch(() => ({}))]);
      const targets = gs.filter(g => !(rec[g.id] && rec[g.id].status === 'banned'));
      let missing = 0;
      const rs = await pool(targets, 5, async g => {
        const ch = await updatesChannel(g);
        if (!ch) { missing++; throw new Error('no_channel'); }
        return bot('POST', `/channels/${ch}/messages`, { embeds: [embed], allowed_mentions: { parse: [] } });
      });
      const sent = rs.filter(r => r.ok).length;
      return json(res, 200, { ok: true, sent, missing, failed: targets.length - sent - missing, total: targets.length });
    }

    return json(res, 404, {});
  } catch (e) {
    console.error(e);
    const code = [400, 404, 422, 501, 502, 503].includes(e.code) ? e.code : 502;
    json(res, code, { message: MSG[e.message] || (e.discord === 403 ? 'Discord refused. Check Sonar’s permissions.' : 'Something went wrong. Try again.') });
  }
};
