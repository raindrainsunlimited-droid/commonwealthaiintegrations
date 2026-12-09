// Accounts and sessions for the CRM.
// - Passwords: salted scrypt hashes.
// - Session: a signed cookie (user id + expiry, HMAC with CRM_SESSION_SECRET).
//   The account is re-read from the database on every request, so disabling
//   someone takes effect on their next click.
import crypto from 'node:crypto';
import { q } from './db.js';

const COOKIE = 'cw_crm';
const DAYS = 30;

function secret() {
  const s = process.env.CRM_SESSION_SECRET;
  if (!s || s.length < 32) throw Object.assign(new Error('CRM_SESSION_SECRET is missing or too short.'), { status: 503 });
  return s;
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function checkPassword(pw, stored) {
  const [kind, saltHex, keyHex] = String(stored).split('$');
  if (kind !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(keyHex, 'hex');
  return want.length === key.length && crypto.timingSafeEqual(key, want);
}

function sign(payload) {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
}

export function sessionCookie(userId) {
  const exp = Date.now() + DAYS * 864e5;
  const payload = `${userId}.${exp}`;
  return `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${DAYS * 86400}`;
}

export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

function readCookie(req) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
}

// The signed-in, active account, or null.
export async function currentUser(req) {
  const token = readCookie(req);
  if (!token) return null;
  const [id, exp, sig] = token.split('.');
  if (!id || !exp || !sig) return null;
  const good = sign(`${id}.${exp}`);
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  if (Number(exp) < Date.now()) return null;
  const rows = await q('select id, email, name, role, status from crm_users where id = $1', [Number(id)]);
  const u = rows[0];
  if (!u || u.status !== 'active') return null;
  return u;
}

export const isAdmin = (u) => u && (u.role === 'owner' || u.role === 'admin');

export function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

// At most 20 failed sign-ins per IP per 15 minutes.
export async function tooManyFails(ip) {
  const rows = await q("select count(*)::int as n from crm_login_fails where ip = $1 and at > now() - interval '15 minutes'", [ip]);
  return rows[0].n >= 20;
}

export async function recordFail(ip) {
  await q('insert into crm_login_fails (ip) values ($1)', [ip]);
  await q("delete from crm_login_fails where at < now() - interval '1 day'");
}
