// local-token.js: the headers for calling ANOTHER bot's local API (#356).
//
// Every bot's local server wants its per-launch token, except the few routes
// local-server.js's isOpenRoute names. Each instance writes the token to
// ~/.vibeconferencing/local-tokens/<port>.token, readable only by this user.
// Read it per request, like the MCP does, because a restarted bot has a new one.
//
// JSON content type too: the gate answers a POST without it with 415 (#908),
// so a caller that sends the token but no Content-Type still fails.

const fs = require('fs');
const os = require('os');
const path = require('path');

function readLocalToken(port) {
  try {
    return fs.readFileSync(path.join(os.homedir(), '.vibeconferencing', 'local-tokens', `${port}.token`), 'utf8').trim() || null;
  } catch {
    return null; // auth disabled on that bot, or no token yet: let it answer 401 if it minds
  }
}

function botAuthHeaders(port, { json = false } = {}) {
  const headers = {};
  const tok = readLocalToken(port);
  if (tok) headers.Authorization = `Bearer ${tok}`;
  if (json) headers['Content-Type'] = 'application/json';
  return headers;
}

module.exports = { readLocalToken, botAuthHeaders };
