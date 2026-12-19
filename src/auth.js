'use strict';
// Real authentication: registered users, scrypt password hashes, HS256 JWTs.
// (No third-party JWT library: HS256 is a 10-line HMAC and we reject alg=none by construction.)
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const b64u = (x) => Buffer.from(x).toString('base64url');

function signJwt(payload, secret, ttlSec) {
  const iat = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat, exp: iat + ttlSec };
  const data = `${b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64u(JSON.stringify(body))}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

/** Returns the payload, or null for anything wrong: bad shape, bad signature, wrong alg, expired. */
function verifyJwt(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (header.alg !== 'HS256') return null; // never accept "none" or other algorithms
    const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
    const given = Buffer.from(parts[2], 'base64url');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (_) { return null; }
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

async function checkPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const hash = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(hashHex, 'hex');
  return want.length === hash.length && crypto.timingSafeEqual(want, hash);
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
let DUMMY = null; // so "unknown email" costs the same time as "wrong password"

function createAuth({ db, config }) {
  const tokenFor = (userId) => signJwt({ sub: userId }, config.jwtSecret, config.jwtTtlSec);

  return {
    tokenFor,
    verify: (token) => verifyJwt(token, config.jwtSecret),

    async register(email, password) {
      email = String(email || '').trim().toLowerCase();
      if (!EMAIL.test(email)) return { error: 'INVALID_EMAIL' };
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) return { error: 'WEAK_PASSWORD' };
      const id = `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
      try {
        await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)',
          [id, email, await hashPassword(password)]);
      } catch (e) {
        if (e.code === '23505') return { error: 'EMAIL_TAKEN' };
        throw e;
      }
      return { userId: id, token: tokenFor(id) };
    },

    async login(email, password) {
      email = String(email || '').trim().toLowerCase();
      const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email=$1', [email]);
      if (!rows[0]) {
        DUMMY = DUMMY || await hashPassword('dummy-password');
        await checkPassword(String(password || ''), DUMMY);
        return { error: 'BAD_CREDENTIALS' };
      }
      if (!(await checkPassword(String(password || ''), rows[0].password_hash))) return { error: 'BAD_CREDENTIALS' };
      return { userId: rows[0].id, token: tokenFor(rows[0].id) };
    },
  };
}

module.exports = { createAuth, signJwt, verifyJwt };
