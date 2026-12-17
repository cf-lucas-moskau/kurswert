// Captures: mobile.de pages Lucas opened in his own Chrome, read by the
// Kurswert extension (extension/) and posted to the dashboard server. The
// server parses each into a record and appends it to <data>/captures/<day>.jsonl:
//   { capturedAt, url, kind: 'search', ads: [searchAd...] }   a results page
//   { capturedAt, url, kind: 'listing', ad: detailAd }       a listing page
// The nightly folds every record into raw_ads.json / raw_details.json like a
// scrape: by ad id, the newest observation wins, so folding again is a no-op.
const fs = require('fs');
const path = require('path');
const { parseSrp, parseVip, slimDetail } = require('./mobile_parse');

const MAX_BYTES = 8 * 1024 * 1024;
const MOBILE_URL = /^https:\/\/(suchen|www)\.mobile\.de\//;

// Tailscale hands out 100.64.0.0/10; loopback is this machine itself
function fromTailnet(address) {
  const ip = String(address || '').replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const m = ip.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

// A posted body { url, flight } -> a record, or { error } saying what is wrong.
function toRecord(body, capturedAt) {
  if (typeof body?.url !== 'string' || !MOBILE_URL.test(body.url)) return { error: 'url must be a mobile.de page' };
  if (typeof body.flight !== 'string' || !body.flight) return { error: 'flight must be the page payload as a string' };
  const ads = (parseSrp(body.flight)?.searchResults.items || []).filter((a) => Number.isSafeInteger(a.id) && a.attr);
  if (ads.length) return { capturedAt, url: body.url, kind: 'search', ads };
  const ad = parseVip(body.flight)?.ad;
  if (Number.isSafeInteger(ad?.id)) return { capturedAt, url: body.url, kind: 'listing', ad: slimDetail(ad) };
  return { error: 'no listing data on this page' };
}

const idsOf = (record) => (record.kind === 'search' ? record.ads.map((a) => a.id) : [record.ad.id]);
const dayOf = (iso) => new Date(iso).toLocaleDateString('sv-SE'); // local YYYY-MM-DD

function append(dir, record) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${dayOf(record.capturedAt)}.jsonl`), JSON.stringify(record) + '\n');
}

function readDay(dir, day) {
  const file = path.join(dir, `${day}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; } // a line cut short by a crash
  });
}

function readAll(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
    .flatMap((f) => readDay(dir, f.slice(0, -'.jsonl'.length)));
}

const EXPIRE_DAYS = 14;

// Folds records into the scraped data. Search ads carry seenAt (scrape,
// value-newest, captures alike); detail ads from captures carry capturedAt.
// An ad whose newest sighting is a capture (viaCapture) and that nobody has
// seen for EXPIRE_DAYS is taken as sold and dropped; captures that old are
// not folded again. Scraped ads are left to the sweep (src/scrape.js).
function fold(records, rawAds, details, now = new Date()) {
  const cutoff = new Date(now.getTime() - EXPIRE_DAYS * 864e5).toISOString();
  const before = new Set(rawAds.map((a) => a.id));
  const byId = new Map(rawAds.map((a) => [a.id, a]));
  const outDetails = { ...details };
  const listings = new Set();
  const pages = new Set();
  const fresh = records.filter((r) => r.capturedAt >= cutoff);
  for (const r of fresh.sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : 1))) {
    if (r.kind === 'search') {
      for (const ad of r.ads) {
        if (byId.get(ad.id)?.seenAt >= r.capturedAt) continue;
        byId.set(ad.id, { ...ad, seenAt: r.capturedAt, viaCapture: true });
        listings.add(ad.id);
      }
    } else if (!(outDetails[r.ad.id]?.capturedAt >= r.capturedAt)) {
      outDetails[r.ad.id] = { ...r.ad, capturedAt: r.capturedAt };
      pages.add(r.ad.id);
    }
  }
  let expired = 0;
  for (const [id, ad] of byId) if (ad.viaCapture && ad.seenAt < cutoff) { byId.delete(id); expired++; }
  const added = [...listings].filter((id) => !before.has(id)).length;
  return {
    rawAds: [...byId.values()],
    details: outDetails,
    counts: { listings: listings.size, added, refreshed: listings.size - added, detailPages: pages.size, expired },
  };
}

module.exports = { MAX_BYTES, EXPIRE_DAYS, fromTailnet, toRecord, idsOf, dayOf, append, readDay, readAll, fold };
