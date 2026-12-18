// Postgres for the CRM. In production DATABASE_URL comes from the Neon
// database connected to this Vercel project (Storage tab). Tables are created
// on first use, so there is no migration step.
import { neon } from '@neondatabase/serverless';

let sqlFn = null;
let ready = null;

export function sql() {
  if (sqlFn) return sqlFn;
  // Local testing only: CRM_DEV_PGLITE=1 uses an in-memory Postgres (PGlite)
  // instead of Neon. Never set in Vercel.
  if (process.env.CRM_DEV_PGLITE && !process.env.VERCEL) {
    const pg = import('@electric-sql/pglite').then(({ PGlite }) => new PGlite());
    sqlFn = { query: async (text, params) => (await (await pg).query(text, params)).rows };
    return sqlFn;
  }
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw Object.assign(new Error('The CRM database is not connected yet (DATABASE_URL is missing).'), { status: 503 });
  sqlFn = neon(url);
  return sqlFn;
}

// Run a parameterized query: q('select * from x where id = $1', [id]).
export async function q(text, params = []) {
  await init();
  return sql().query(text, params);
}

export function init() {
  if (!ready) {
    const s = sql();
    ready = (async () => {
      await s.query(`create table if not exists crm_users (
        id serial primary key,
        email text unique not null,
        name text not null default '',
        pass_hash text not null,
        role text not null default 'rep',
        status text not null default 'pending',
        created_at timestamptz not null default now()
      )`);
      await s.query(`create table if not exists crm_leads (
        id text primary key,
        data jsonb not null,
        status text not null default 'new',
        assigned_to int,
        closed_by int,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )`);
      await s.query(`create table if not exists crm_invoices (
        id text primary key,
        number int not null,
        lead_id text,
        data jsonb not null,
        status text not null default 'draft',
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )`);
      await s.query(`create table if not exists crm_payments (
        id text primary key,
        lead_id text,
        invoice_id text,
        data jsonb not null,
        created_at timestamptz not null default now()
      )`);
      await s.query(`create table if not exists crm_settings (
        key text primary key,
        value jsonb not null
      )`);
      await s.query(`create table if not exists crm_login_fails (
        ip text not null,
        at timestamptz not null default now()
      )`);
      // One row per visit to /truck (the truck decal QR code). No IP or full
      // user agent: visitor is a daily hash, so unique visitors can be counted.
      await s.query(`create table if not exists crm_qr_hits (
        id serial primary key,
        at timestamptz not null default now(),
        path text not null,
        device text not null default '',
        visitor text not null default '',
        referrer text not null default ''
      )`);
      await s.query('create index if not exists crm_qr_hits_at on crm_qr_hits (at)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
