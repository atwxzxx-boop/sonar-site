// Replaces dashboard-api.js. No open port needed: the bot only makes OUTBOUND calls to Upstash Redis.
//   - every 60s  : writes ping / uptime / server count to Redis (the website reads it)
//   - every 20s  : checks Redis for a "sync-commands" or "restart" request from the website
//   - every 30s  : reads maintenance mode + status text that you set on the Bot control page
// Needs Node 18+ (built-in fetch) and these in the bot's .env (same values as in Vercel):
//   UPSTASH_REDIS_REST_URL=...
//   UPSTASH_REDIS_REST_TOKEN=...

const URL_ = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

module.exports = function startDashboardBridge({ client, rest, Routes, ALL_COMMANDS_JSON, GLOBAL_BODY, CONFIG, isApproved, fmtUptime }) {
  let maintenance = false;
  let presence = '';
  const api = { isMaintenance: () => maintenance };

  if (!URL_ || !TOK) {
    console.log('Dashboard bridge off: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in .env');
    return api;
  }

  async function kv(...cmd) {
    const r = await fetch(URL_, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOK },
      body: JSON.stringify(cmd.map(String)),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) throw new Error('Redis ' + r.status);
    return (await r.json()).result;
  }

  /* ---- re-register slash commands in every approved server ---- */
  let syncing = false;
  async function syncAll() {
    if (syncing) return;
    syncing = true;
    let ok = 0, failed = 0;
    try {
      for (const g of client.guilds.cache.values()) {
        if (!isApproved(g.id)) continue;
        const full = g.id === CONFIG.mainGuildId || g.id === process.env.DEV_GUILD_ID;
        try {
          await rest.put(Routes.applicationGuildCommands(client.user.id, g.id), { body: full ? ALL_COMMANDS_JSON : GLOBAL_BODY });
          ok++;
        } catch (e) {
          failed++;
          console.error(`Dashboard sync failed in ${g.name}:`, e.message);
        }
      }
    } finally {
      syncing = false;
      console.log(`Dashboard command sync: ${ok} ok, ${failed} failed`);
    }
  }

  /* ---- 1) report status (expires on its own, so the site shows "–" if the bot is down) ---- */
  async function reportStatus() {
    const ping = Math.round(client.ws.ping);
    const status = { ping: ping < 0 ? null : ping, uptime: fmtUptime(process.uptime()), servers: client.guilds.cache.size };
    await kv('SET', 'sonar:bot:status', JSON.stringify(status), 'EX', 150);
  }

  /* ---- 2) pick up requests from the website ---- */
  async function checkCommand() {
    const cmd = await kv('GETDEL', 'sonar:bot:cmd'); // read and delete in one step, so it only runs once
    if (cmd === 'sync-commands') { console.log('Dashboard: sync requested'); syncAll(); }
    else if (cmd === 'restart') {
      console.log('Dashboard: restart requested');
      setTimeout(() => process.exit(0), 500); // your process manager (pm2, systemd, Docker...) must start it again
    }
  }

  /* ---- 3) maintenance mode + status text ---- */
  async function readSettings() {
    const raw = await kv('HGET', 'sonar:settings', 'owner');
    const cfg = raw ? JSON.parse(raw) : {};
    maintenance = !!cfg.maintenance;
    if (cfg.presence && cfg.presence !== presence && client.user) {
      presence = cfg.presence;
      client.user.setPresence({ activities: [{ name: presence }] });
    }
  }

  const safe = (fn, name) => () => fn().catch(e => console.error(`Dashboard ${name} failed:`, e.message));
  const run = (fn, name, ms) => { const f = safe(fn, name); f(); setInterval(f, ms); };

  run(reportStatus, 'status report', 60 * 1000);
  run(checkCommand, 'command check', 20 * 1000);
  run(readSettings, 'settings read', 30 * 1000);
  console.log('Dashboard bridge running (Redis)');

  return api;
};
