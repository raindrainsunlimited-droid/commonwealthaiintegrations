// The CRM's one API route: /api/crm
//   GET  ?a=boot          -> who is signed in + everything they may see
//   POST { a: "...", ...} -> sign up, sign in, save a lead, invoices, team
// Every POST must carry the header "x-crm: 1" (a page on another site cannot
// send it without a CORS preflight, which this route never approves).
import crypto from 'node:crypto';
import { q } from './_lib/db.js';
import {
  checkPassword, clearCookie, clientIp, currentUser, hashPassword,
  isAdmin, recordFail, sessionCookie, tooManyFails,
} from './_lib/auth.js';

const STATUSES = ['new', 'no_answer', 'callback', 'appointment', 'no_show', 'not_interested', 'closed'];
const MONEY = ['amount', 'monthly', 'closeNotes'];
// Per-item prices are money too: reps see only the item names on others' closes.
function hideItemPrices(l) { if (Array.isArray(l.items)) l.items = l.items.map((x) => ({ n: x.n, m: x.m, p: null })); }

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };

const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v) => (Number.isFinite(+v) && v !== '' && v !== null ? Math.round(+v * 100) / 100 : null);
const newId = () => crypto.randomUUID();

function leadOut(row, me) {
  const l = { ...row.data, id: row.id, status: row.status, assignedTo: row.assigned_to, closedBy: row.closed_by,
    createdAt: row.created_at, updatedAt: row.updated_at };
  // Reps see the money only on deals they closed themselves.
  if (!isAdmin(me) && row.closed_by !== me.id) { for (const k of MONEY) delete l[k]; hideItemPrices(l); }
  return l;
}

function invOut(row) {
  return { ...row.data, id: row.id, number: 'CW-' + String(row.number).padStart(4, '0'), leadId: row.lead_id,
    status: row.status, createdAt: row.created_at, updatedAt: row.updated_at };
}

async function teamList() {
  return q('select id, email, name, role, status, created_at from crm_users order by created_at');
}

async function boot(me) {
  const [leads, settingsRows, names] = await Promise.all([
    q('select * from crm_leads order by updated_at desc'),
    q("select value from crm_settings where key = 'main'"),
    q("select id, name from crm_users where status = 'active'"),
  ]);
  const out = {
    me: { id: me.id, name: me.name, email: me.email, role: me.role },
    leads: leads.map((r) => leadOut(r, me)),
    people: names.map((p) => ({ id: p.id, name: p.name })),
    settings: settingsRows[0]?.value || {},
  };
  if (isAdmin(me)) {
    out.invoices = (await q('select * from crm_invoices order by number desc')).map(invOut);
    out.team = await teamList();
    out.emailReady = Boolean(process.env.RESEND_API_KEY && process.env.CRM_FROM_EMAIL);
  }
  return out;
}

function cleanLead(input) {
  const d = {
    name: str(input.name, 120), business: str(input.business, 160), phone: str(input.phone, 40),
    email: str(input.email, 160), trade: str(input.trade, 80), source: str(input.source, 120),
    notes: str(input.notes, 5000), when: str(input.when, 30), apptType: str(input.apptType, 60),
    packages: Array.isArray(input.packages) ? input.packages.map((p) => str(p, 120)).filter(Boolean).slice(0, 40) : [],
    items: Array.isArray(input.items) ? input.items.slice(0, 40).map((x) => ({ n: str(x?.n, 120), p: num(x?.p), m: Boolean(x?.m) })).filter((x) => x.n) : [],
    amount: num(input.amount), monthly: num(input.monthly), closedAt: str(input.closedAt, 10),
    closeNotes: str(input.closeNotes, 3000),
    history: Array.isArray(input.history) ? input.history.slice(-40).map((h) => ({ at: str(h?.at, 40), to: str(h?.to, 20), by: str(h?.by, 80) })) : [],
  };
  return d;
}

async function saveLead(me, input) {
  if (!input || typeof input !== 'object') fail(400, 'No lead sent.');
  const status = STATUSES.includes(input.status) ? input.status : 'new';
  const data = cleanLead(input);
  if (!data.name && !data.business && !data.phone) fail(400, 'Add at least a name, business or phone.');
  const id = typeof input.id === 'string' && /^[\w-]{8,64}$/.test(input.id) ? input.id : newId();
  const old = (await q('select * from crm_leads where id = $1', [id]))[0];

  let closedBy = old?.closed_by ?? null;
  if (status === 'closed' && (!old || old.status !== 'closed')) closedBy = me.id;
  if (status !== 'closed') closedBy = null;

  // A rep can't change the money on someone else's close.
  if (!isAdmin(me) && old && old.closed_by && old.closed_by !== me.id && status === 'closed') {
    for (const k of MONEY) data[k] = old.data[k] ?? (k === 'closeNotes' ? '' : null);
    data.items = old.data.items || [];
    data.packages = old.data.packages || [];
  }
  if (status === 'closed' && (data.amount === null || !data.packages.length)) fail(400, 'A closed lead needs the packages and the amount.');

  let assigned = input.assignedTo == null || input.assignedTo === '' ? null : Number(input.assignedTo);
  if (!isAdmin(me) && assigned !== null && assigned !== me.id) assigned = old?.assigned_to ?? null;
  if (!old && assigned === null && !isAdmin(me)) assigned = me.id;

  const rows = await q(
    `insert into crm_leads (id, data, status, assigned_to, closed_by) values ($1, $2, $3, $4, $5)
     on conflict (id) do update set data = excluded.data, status = excluded.status,
       assigned_to = excluded.assigned_to, closed_by = excluded.closed_by, updated_at = now()
     returning *`,
    [id, JSON.stringify(data), status, assigned, closedBy],
  );
  return { lead: leadOut(rows[0], me) };
}

function cleanInvoice(input) {
  const items = Array.isArray(input.items) ? input.items.slice(0, 50).map((x) => ({
    d: str(x?.d, 300), qty: num(x?.qty) || 1, price: num(x?.price) || 0,
  })).filter((x) => x.d || x.price) : [];
  const payLink = str(input.payLink, 500);
  if (payLink && !/^https:\/\/\S+$/i.test(payLink)) fail(400, 'The pay link must start with https://');
  return {
    client: str(input.client, 120), business: str(input.business, 160), email: str(input.email, 160),
    issued: str(input.issued, 10), due: str(input.due, 10), items, payLink, note: str(input.note, 3000),
    kind: str(input.kind, 20), paidAt: str(input.paidAt, 10), sentAt: str(input.sentAt, 40),
  };
}

async function saveInvoice(me, input) {
  if (!isAdmin(me)) fail(403, 'Only the owner and admins can work on invoices.');
  const data = cleanInvoice(input || {});
  if (!data.items.length) fail(400, 'Add at least one line item.');
  const status = ['draft', 'sent', 'paid', 'void'].includes(input.status) ? input.status : 'draft';
  const id = typeof input.id === 'string' && /^[\w-]{8,64}$/.test(input.id) ? input.id : newId();
  const old = (await q('select number from crm_invoices where id = $1', [id]))[0];
  const number = old ? old.number : ((await q('select coalesce(max(number), 0) + 1 as n from crm_invoices'))[0].n);
  const leadId = typeof input.leadId === 'string' ? input.leadId.slice(0, 64) : null;
  const rows = await q(
    `insert into crm_invoices (id, number, lead_id, data, status) values ($1, $2, $3, $4, $5)
     on conflict (id) do update set data = excluded.data, status = excluded.status, updated_at = now()
     returning *`,
    [id, number, leadId, JSON.stringify(data), status],
  );
  return { invoice: invOut(rows[0]) };
}

async function sendInvoice(me, body) {
  if (!isAdmin(me)) fail(403, 'Only the owner and admins can send invoices.');
  const key = process.env.RESEND_API_KEY, from = process.env.CRM_FROM_EMAIL;
  if (!key || !from) fail(503, 'Email sending is not set up yet.');
  const row = (await q('select * from crm_invoices where id = $1', [String(body.id)]))[0];
  if (!row) fail(404, 'Invoice not found. Save it first.');
  const to = row.data.email;
  if (!/^\S+@\S+\.\S+$/.test(to || '')) fail(400, "The invoice has no valid email address.");
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from, to: [to], subject: str(body.subject, 300), text: str(body.text, 20000), html: String(body.html || '').slice(0, 60000),
      reply_to: process.env.CRM_REPLY_TO || undefined,
    }),
  });
  if (!r.ok) fail(502, 'The email service refused it: ' + (await r.text()).slice(0, 200));
  const data = { ...row.data, sentAt: new Date().toISOString() };
  const rows = await q("update crm_invoices set data = $2, status = case when status = 'paid' then status else 'sent' end, updated_at = now() where id = $1 returning *", [row.id, JSON.stringify(data)]);
  return { invoice: invOut(rows[0]) };
}

async function setUser(me, body) {
  if (!isAdmin(me)) fail(403, 'Only the owner and admins can manage the team.');
  const target = (await q('select * from crm_users where id = $1', [Number(body.id)]))[0];
  if (!target) fail(404, 'No such account.');
  if (target.role === 'owner') fail(403, "Owner accounts can't be changed here.");
  if (body.remove) {
    if (me.role !== 'owner') fail(403, 'Only the owner can delete accounts.');
    await q('delete from crm_users where id = $1', [target.id]);
    return { team: await teamList() };
  }
  const role = ['admin', 'rep'].includes(body.role) ? body.role : target.role;
  if (role === 'admin' && target.role !== 'admin' && me.role !== 'owner') fail(403, 'Only the owner can make someone an admin.');
  if (target.role === 'admin' && me.role !== 'owner') fail(403, 'Only the owner can change an admin.');
  const status = ['active', 'disabled', 'pending'].includes(body.status) ? body.status : target.status;
  await q('update crm_users set role = $2, status = $3 where id = $1', [target.id, role, status]);
  return { team: await teamList() };
}

async function signup(req, res, body) {
  const name = str(body.name, 80), email = str(body.email, 160).toLowerCase(), pw = String(body.password || '');
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) fail(400, 'Enter your name and a valid email.');
  if (pw.length < 10) fail(400, 'Use a password of at least 10 characters.');
  const exists = (await q('select 1 from crm_users where email = $1', [email]))[0];
  if (exists) fail(409, 'That email already has an account. Sign in instead.');
  await q("insert into crm_users (email, name, pass_hash, role, status) values ($1, $2, $3, 'rep', 'pending')", [email, name, hashPassword(pw)]);
  return { ok: true, pending: true };
}

async function login(req, res, body) {
  const ip = clientIp(req);
  if (await tooManyFails(ip)) fail(429, 'Too many tries. Wait 15 minutes and try again.');
  const email = str(body.email, 160).toLowerCase();
  const u = (await q('select * from crm_users where email = $1', [email]))[0];
  if (!u || !checkPassword(String(body.password || ''), u.pass_hash)) {
    await recordFail(ip);
    fail(401, 'Wrong email or password.');
  }
  if (u.role === 'owner' && u.email.startsWith('owner:')) fail(401, 'Wrong email or password.');
  if (u.status === 'pending') fail(403, 'Your account is waiting for approval from the owner.');
  if (u.status !== 'active') fail(403, 'This account has been turned off.');
  res.setHeader('Set-Cookie', sessionCookie(u.id));
  return { ok: true };
}

// Owners sign in with their name and the one shared owner password.
// The password is CRM_OWNER_PASSWORD in Vercel until an owner changes it in
// the CRM; after that its hash lives in crm_settings ('ownerPass').
async function ownerPasswordOk(pw) {
  const saved = (await q("select value from crm_settings where key = 'ownerPass'"))[0]?.value;
  if (saved?.hash) return checkPassword(pw, saved.hash);
  const env = process.env.CRM_OWNER_PASSWORD;
  if (!env || env.length < 10) fail(503, 'The owner password is not set up yet (CRM_OWNER_PASSWORD).');
  const a = crypto.createHash('sha256').update(pw).digest(), b = crypto.createHash('sha256').update(env).digest();
  return crypto.timingSafeEqual(a, b);
}

async function ownerLogin(req, res, body) {
  const ip = clientIp(req);
  if (await tooManyFails(ip)) fail(429, 'Too many tries. Wait 15 minutes and try again.');
  const name = str(body.name, 60).replace(/\s+/g, ' ');
  if (!name) fail(400, 'Enter your name.');
  if (!(await ownerPasswordOk(String(body.password || '')))) {
    await recordFail(ip);
    fail(401, 'Wrong owner password.');
  }
  // One owner account per name (case doesn't matter), made on first sign-in.
  const key = 'owner:' + name.toLowerCase();
  let u = (await q('select * from crm_users where email = $1', [key]))[0];
  if (!u) u = (await q("insert into crm_users (email, name, pass_hash, role, status) values ($1, $2, '!', 'owner', 'active') returning *", [key, name]))[0];
  res.setHeader('Set-Cookie', sessionCookie(u.id));
  return { ok: true };
}

async function setOwnerPassword(me, body) {
  if (me.role !== 'owner') fail(403, 'Only owners can change the owner password.');
  if (!(await ownerPasswordOk(String(body.current || '')))) fail(403, 'The current owner password is wrong.');
  const pw = String(body.password || '');
  if (pw.length < 10) fail(400, 'Use at least 10 characters.');
  await q("insert into crm_settings (key, value) values ('ownerPass', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify({ hash: hashPassword(pw) })]);
  return { ok: true };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    if (req.method === 'GET') {
      const me = await currentUser(req);
      if (!me) {
        return res.status(401).json({ error: 'Sign in' });
      }
      return res.status(200).json(await boot(me));
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (req.headers['x-crm'] !== '1') return res.status(403).json({ error: 'Missing header' });
    const body = typeof req.body === 'object' && req.body ? req.body : JSON.parse(req.body || '{}');
    const a = body.a;

    if (a === 'signup') return res.status(200).json(await signup(req, res, body));
    if (a === 'ownerLogin') return res.status(200).json(await ownerLogin(req, res, body));
    if (a === 'login') return res.status(200).json(await login(req, res, body));
    if (a === 'logout') { res.setHeader('Set-Cookie', clearCookie); return res.status(200).json({ ok: true }); }

    const me = await currentUser(req);
    if (!me) return res.status(401).json({ error: 'Your sign-in ran out. Sign in again.' });

    let out;
    if (a === 'saveLead') out = await saveLead(me, body.lead);
    else if (a === 'deleteLead') {
      if (!isAdmin(me)) fail(403, 'Only the owner and admins can delete leads.');
      await q('delete from crm_leads where id = $1', [String(body.id)]);
      out = { ok: true };
    } else if (a === 'saveInvoice') out = await saveInvoice(me, body.invoice);
    else if (a === 'sendInvoice') out = await sendInvoice(me, body);
    else if (a === 'saveSettings') {
      if (!isAdmin(me)) fail(403, 'Only the owner and admins can change settings.');
      const s = body.settings || {};
      const v = { bizName: str(s.bizName, 120), signature: str(s.signature, 120), phone: str(s.phone, 40),
        payLink: str(s.payLink, 500), payInstructions: str(s.payInstructions, 2000), terms: Math.min(Math.max(parseInt(s.terms) || 7, 0), 120),
        packages: Array.isArray(s.packages) ? s.packages.slice(0, 60).map((x) => ({ n: str(x?.n, 120), m: x?.m ? 1 : 0 })).filter((x) => x.n) : [] };
      if (v.payLink && !/^https:\/\/\S+$/i.test(v.payLink)) fail(400, 'The pay link must start with https://');
      await q("insert into crm_settings (key, value) values ('main', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(v)]);
      out = { settings: v };
    } else if (a === 'setUser') out = await setUser(me, body);
    else if (a === 'setOwnerPassword') out = await setOwnerPassword(me, body);
    else fail(400, 'Unknown action');
    return res.status(200).json(out);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('crm error', e);
    return res.status(status).json({ error: status >= 500 && !e.status ? 'Something went wrong on the server.' : e.message });
  }
}
