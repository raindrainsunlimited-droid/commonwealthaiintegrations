// Sends invoices from the owner's own mailbox on Namecheap Private Email.
// An owner connects it once in Settings. The mailbox password is stored
// encrypted (AES-256-GCM, key derived from CRM_SESSION_SECRET) and is never
// sent back to the browser. The server address is fixed on purpose.
import crypto from 'node:crypto';
import { q } from './db.js';

const HOST = 'mail.privateemail.com';

function key() {
  const s = process.env.CRM_SESSION_SECRET;
  if (!s || s.length < 32) throw Object.assign(new Error('CRM_SESSION_SECRET is missing or too short.'), { status: 503 });
  return crypto.createHash('sha256').update('crm-mailbox:' + s).digest();
}

function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

function open(sealed) {
  const [iv, tag, body] = String(sealed).split('.').map((x) => Buffer.from(x, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString('utf8');
}

async function transport(user, pass) {
  const { default: nodemailer } = await import('nodemailer');
  // Local testing only: a fake mail server on this machine. Never on Vercel.
  const dev = process.env.CRM_DEV_PGLITE && !process.env.VERCEL && process.env.CRM_DEV_SMTP_PORT;
  return nodemailer.createTransport({
    ...(dev ? { host: '127.0.0.1', port: Number(dev), secure: false, ignoreTLS: true } : { host: HOST, port: 465, secure: true }),
    auth: { user, pass }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
  });
}

function explain(e) {
  const msg = e.code === 'EAUTH'
    ? "Private Email didn't accept that email address and password."
    : e.code === 'EENVELOPE' ? 'The mail server refused the address it was going to.'
      : "Couldn't reach the Private Email server. Try again in a minute.";
  return Object.assign(new Error(msg), { status: 502 });
}

async function mailbox() {
  return (await q("select value from crm_settings where key = 'mailbox'"))[0]?.value || null;
}

export async function mailboxAddress() { return (await mailbox())?.email || ''; }

export async function connectMailbox(email, pass) {
  const t = await transport(email, pass);
  try { await t.verify(); } catch (e) { throw explain(e); } finally { t.close(); }
  await q("insert into crm_settings (key, value) values ('mailbox', $1) on conflict (key) do update set value = excluded.value",
    [JSON.stringify({ email, pass: seal(pass) })]);
}

export async function disconnectMailbox() { await q("delete from crm_settings where key = 'mailbox'"); }

// Returns false when no mailbox is connected.
export async function sendFromMailbox({ fromName, to, subject, text, html }) {
  const box = await mailbox();
  if (!box) return false;
  let pass;
  try { pass = open(box.pass); } catch { throw Object.assign(new Error('The saved email sign-in no longer works. Connect the email again in Settings.'), { status: 503 }); }
  const t = await transport(box.email, pass);
  try {
    // The copy to the sender is the record of what went out.
    await t.sendMail({ from: { name: fromName, address: box.email }, to, bcc: box.email, subject, text, html });
  } catch (e) { throw explain(e); } finally { t.close(); }
  return true;
}
