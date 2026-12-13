// Accounts and sessions. Passwords: scrypt with a random salt. Sessions: a random token in an
// HttpOnly, SameSite=Strict cookie; only its SHA-256 hash is stored, so a database leak gives no sessions.
const crypto = require('crypto');

const COOKIE = 'lc_session';
const SESSION_MS = 7 * 24 * 3600 * 1000;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(salt, 'base64'), expected.length, SCRYPT);
  return crypto.timingSafeEqual(actual, expected);
}
// Spent on logins for unknown emails, so response time does not reveal which emails exist.
const DUMMY_HASH = hashPassword('not-a-real-password');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function createAuth({ q, now = Date.now }) {
  function createSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    q('DELETE FROM sessions WHERE expires_at < ?').run(now());
    q('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, now() + SESSION_MS);
    return token;
  }

  // Cookie header -> user row (without the password hash), or null.
  function userFromCookie(cookieHeader) {
    const token = parseCookies(cookieHeader)[COOKIE];
    if (!token || token.length > 100) return null;
    return q(`SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
              WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha256(token), now()) || null;
  }

  const endSession = (cookieHeader) => {
    const token = parseCookies(cookieHeader)[COOKIE];
    if (token) q('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  };

  const setCookie = (req, res, token) => res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: SESSION_MS,
  });
  const clearCookie = (req, res) => res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/' });

  return { createSession, userFromCookie, endSession, setCookie, clearCookie };
}

module.exports = { createAuth, hashPassword, verifyPassword, DUMMY_HASH, parseCookies, COOKIE };
