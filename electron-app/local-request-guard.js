// local-request-guard.js: checks every local HTTP server applies before routing.
//
// Binding 127.0.0.1 keeps other machines out. It does not keep out a web page
// in the user's own browser, which can send requests to 127.0.0.1 like any
// other address. Two checks close that:
//
//   Host. A page that points its own domain at 127.0.0.1 (DNS rebinding) is
//   same-origin with us as far as the browser is concerned, so CORS never
//   applies, but the browser still sends that domain as the Host header. A
//   request whose Host is not a loopback name is refused.
//
//   Origin on writes. A page can POST to us without a preflight (a form, or
//   fetch with a text/plain body). Browsers attach Origin to every such
//   cross-site POST, so a write that carries an Origin we do not allow is
//   refused. Our own callers (the MCP server, the skills' curl lines, other
//   bots) send no Origin at all.
//
// VIBECONF_ALLOWED_HOSTS (comma list of hostnames) adds to the loopback names,
// for a setup that reaches the API through a named tunnel or proxy.

const { allowedOrigins } = require('./docs-origins.js');

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]', '::1'];

function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const i = h.lastIndexOf(':');
  return i === -1 ? h : h.slice(0, i);
}

function hostAllowed(hostHeader, env = process.env) {
  const name = hostnameOf(hostHeader);
  // HTTP/1.0 clients send none. Every browser does, so allowing the gap gives a
  // page nothing.
  if (!name) return true;
  if (LOOPBACK_HOSTS.includes(name)) return true;
  const extra = String(env.VIBECONF_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return extra.includes(name);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Why a request should be refused, or null to let it through.
function refusal(req, { extraOrigins = [] } = {}) {
  if (!hostAllowed(req.headers && req.headers.host)) return 'host not allowed';
  const origin = req.headers && req.headers.origin;
  if (origin && !SAFE_METHODS.has(String(req.method || 'GET').toUpperCase())
      && !allowedOrigins(extraOrigins).has(origin)) {
    return 'origin not allowed';
  }
  return null;
}

// Apply the checks; answers 403 and returns true when the request was refused.
function refuse(req, res, opts) {
  const why = refusal(req, opts);
  if (!why) return false;
  res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: false, success: false, error: why }));
  return true;
}

module.exports = { hostAllowed, refusal, refuse };
