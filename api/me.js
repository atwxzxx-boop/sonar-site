// GET /api/me  ->  who is logged in, and which servers they can manage with Sonar
const { NAME, getSession, setCookie } = require('./_lib/session');
const D = 'https://discord.com/api/v10';
const ADMIN = 0x8n, MANAGE_GUILD = 0x20n;

function json(res, code, o) {
  res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(o));
}

async function botGuildIds() {
  const t = process.env.DISCORD_BOT_TOKEN; if (!t) return null;   // not set: skip the "is Sonar in it?" check
  const ids = new Set(); let after = '';
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${D}/users/@me/guilds?limit=200${after ? '&after=' + after : ''}`, { headers: { Authorization: 'Bot ' + t } });
    if (!r.ok) return null;
    const page = await r.json();
    page.forEach(g => ids.add(g.id));
    if (page.length < 200) break;
    after = page[page.length - 1].id;
  }
  return ids;
}

module.exports = async (req, res) => {
  const s = getSession(req);
  if (!s) return json(res, 401, { error: 'not_logged_in' });
  try {
    const gr = await fetch(D + '/users/@me/guilds', { headers: { Authorization: 'Bearer ' + s.t } });
    if (gr.status === 401) { setCookie(req, res, NAME, '', 0); return json(res, 401, { error: 'expired' }); }
    if (!gr.ok) return json(res, 502, { error: 'discord' });
    const all = await gr.json();
    const bot = await botGuildIds();
    const guilds = all
      .filter(g => g.owner || (BigInt(g.permissions || 0) & (ADMIN | MANAGE_GUILD)) !== 0n)
      .filter(g => !bot || bot.has(g.id))
      .map(g => ({ id: g.id, name: g.name, icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=64` : null }));
    json(res, 200, {
      id: s.id,
      username: s.name,
      avatar_url: s.av ? `https://cdn.discordapp.com/avatars/${s.id}/${s.av}.png?size=64` : null,
      is_owner: !!process.env.OWNER_ID && s.id === process.env.OWNER_ID,
      guilds
    });
  } catch (e) { console.error(e); json(res, 502, { error: 'discord' }); }
};
