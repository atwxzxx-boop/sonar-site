// GET /auth/callback  ->  Discord sends the user back here with ?code=
const { NAME, STATE, seal, open, parseCookies, setCookie, origin } = require('../_lib/session');

function go(res, to) { res.statusCode = 302; res.setHeader('Location', to); res.end(); }

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('error')) return go(res, '/login.html?error=denied');
    const st = parseCookies(req)[STATE], saved = st && open(st);
    // one-time state: clear it no matter what happens next
    setCookie(req, res, STATE, '', 0);
    if (!saved || saved.state !== url.searchParams.get('state')) return go(res, '/login.html?error=state');
    const code = url.searchParams.get('code');
    if (!code) return go(res, '/login.html?error=failed');

    const tr = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: origin(req) + '/auth/callback'
      })
    });
    if (!tr.ok) return go(res, '/login.html?error=failed');
    const tok = await tr.json();

    const ur = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: 'Bearer ' + tok.access_token } });
    if (!ur.ok) return go(res, '/login.html?error=failed');
    const u = await ur.json();

    const life = Math.min((tok.expires_in || 604800) * 1000, 7 * 864e5);
    const session = {
      id: u.id,
      name: u.global_name || u.username,
      av: u.avatar || null,
      t: tok.access_token,           // encrypted inside the cookie, never shown to the browser
      exp: Date.now() + life
    };
    setCookie(req, res, NAME, seal(session), Math.floor(life / 1000));
    go(res, '/' + saved.next);
  } catch (e) {
    console.error(e); go(res, '/login.html?error=failed');
  }
};
