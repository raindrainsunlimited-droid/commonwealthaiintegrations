// Logs a visit to /truck (the truck decal QR code) for the CRM's QR scans tab.
// site.js calls it once per page load with navigator.sendBeacon. Public, POST
// only, and it always answers 204: a visitor never sees an error from it.
// Stored per hit: time, path, device type, a daily visitor hash and the
// referrer's host. No IP address and no full user agent.
import crypto from 'node:crypto';
import { q } from './_lib/db.js';
import { clientIp } from './_lib/auth.js';

const PATHS = ['/truck'];
const BOTS = /bot|crawl|spider|slurp|preview|facebookexternalhit|facebot|embedly|quora link|whatsapp|telegram|discord|slack|vkshare|pinterest|bingpreview|headless|lighthouse|pagespeed|curl|wget|python|node-fetch|axios|go-http|java\/|okhttp|monitor|uptime|scan|validator/i;
const DAILY_CAP = 5000; // keeps a flood of fake hits from filling the database

function device(ua) {
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua))) return 'iPad';
  if (/iPhone|iPod/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android';
  return 'Desktop';
}

function refHost(raw) {
  try {
    const h = new URL(String(raw)).hostname.toLowerCase().replace(/^www\./, '');
    return h === 'cwintegrations.ai' ? '' : h.slice(0, 120);
  } catch { return ''; }
}

const nyDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

async function log(req) {
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || BOTS.test(ua)) return;
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  if (!body || typeof body !== 'object') body = {};
  const path = PATHS.includes(body.p) ? body.p : '/truck';
  const visitor = crypto.createHash('sha256')
    .update(clientIp(req) + '|' + ua + '|' + nyDate() + '|' + (process.env.CRM_SESSION_SECRET || ''))
    .digest('hex').slice(0, 16);
  const seen = await q("select 1 from crm_qr_hits where visitor = $1 and at > now() - interval '30 minutes' limit 1", [visitor]);
  if (seen.length) return;
  const n = (await q("select count(*)::int as n from crm_qr_hits where at > now() - interval '1 day'"))[0].n;
  if (n >= DAILY_CAP) return;
  await q('insert into crm_qr_hits (path, device, visitor, referrer) values ($1, $2, $3, $4)',
    [path, device(ua), visitor, refHost(body.r)]);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.method === 'POST') {
    try { await log(req); } catch (e) { console.error('qr-hit', e); }
  }
  res.statusCode = 204;
  res.end();
}
