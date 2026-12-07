// GET /auth/discord  ->  sends the user to Discord to log in
const crypto = require('crypto');
const { STATE, seal, setCookie, origin, safeNext } = require('../_lib/session');

module.exports = (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const next = safeNext(url.searchParams.get('next'));
    const state = crypto.randomBytes(16).toString('hex');
    setCookie(req, res, STATE, seal({ state, next, exp: Date.now() + 10 * 60 * 1000 }), 600);
    const q = new URLSearchParams({
      client_id: process.env.DISCORD_CLIENT_ID,
      redirect_uri: origin(req) + '/auth/callback',
      response_type: 'code',
      scope: 'identify guilds',
      state,
      prompt: 'none'
    });
    res.statusCode = 302;
    res.setHeader('Location', 'https://discord.com/oauth2/authorize?' + q);
    res.end();
  } catch (e) {
    console.error(e); res.statusCode = 302; res.setHeader('Location', '/login.html?error=failed'); res.end();
  }
};
