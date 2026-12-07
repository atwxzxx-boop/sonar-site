// POST /auth/logout
const { NAME, setCookie } = require('../_lib/session');
module.exports = (req, res) => {
  setCookie(req, res, NAME, '', 0);
  res.statusCode = 204; res.end();
};
