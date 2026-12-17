// Captures: mobile.de pages Lucas opened in his own Chrome, read by the
// Kurswert extension (extension/) and posted to the dashboard server. The
// server parses each into a record and appends it to <data>/captures/<day>.jsonl:
//   { capturedAt, url, kind: 'search', ads: [searchAd...] }   a results page
//   { capturedAt, url, kind: 'listing', ad: detailAd }       a listing page
// Only Tesla listings whose fields have the types downstream code expects are
// kept. The nightly folds the records into raw_ads.json / raw_details.json like
// a scrape: by ad id, the newest observation wins, so folding again is a no-op.
const fs = require('fs');
const path = require('path');
const { parseSrp, parseVip, slimDetail } = require('./mobile_parse');

const MAX_BYTES = 8 * 1024 * 1024;
const EXPIRE_DAYS = 14;
const MIN_COVERAGE = 0.5; // share of listings seen within EXPIRE_DAYS before any expire
const MOBILE_URL = /^https:\/\/(suchen|www)\.mobile\.de\//;
// the extension's id, pinned by the "key" in extension/manifest.json
const EXTENSION_ORIGIN = 'chrome-extension://mddknngegebljncnfikbgiddoejeckhe';

const isLoopback = (ip) => ip === '127.0.0.1' || ip === '::1';
const plainIp = (address) => String(address || '').replace(/^::ffff:/, '');

// Tailscale hands out 100.64.0.0/10; loopback is this machine itself
function fromTailnet(address) {
  const ip = plainIp(address);
  if (isLoopback(ip)) return true;
  const m = ip.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

// Writes come from the extension, or without an Origin from this machine
// (curl). Any web page sends its own Origin, so it can't post captures.
const allowedWriter = (origin, address) => (origin ? origin === EXTENSION_ORIGIN : isLoopback(plainIp(address)));

const isStr = (v) => typeof v === 'string';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => Number.isSafeInteger(v) && v > 0;

// a search ad as parseSrp maps it, with the types pricing reads
function validSearchAd(a) {
  return isObj(a) && isId(a.id) && a.make === 'Tesla' && isStr(a.model) && a.model !== ''
    && isObj(a.attr) && Object.values(a.attr).every(isStr)
    && Number.isFinite(a.price?.grossAmount) && a.price.grossAmount > 0
    && isStr(a.shortTitle) && isStr(a.subTitle)
    && (a.previewImage === null || isStr(a.previewImage?.src))
    && isObj(a.contactInfo) && isStr(a.contactInfo.sellerType);
}

// a listing page's ad, with the types labels and the trim classifier read
function validDetail(ad) {
  return isObj(ad) && isId(ad.id) && ad.make === 'Tesla'
    && Array.isArray(ad.attributes) && ad.attributes.every((x) => isObj(x) && isStr(x.tag) && isStr(x.value))
    && (ad.features === undefined || (Array.isArray(ad.features) && ad.features.every(isStr)))
    && (ad.htmlDescription == null || isStr(ad.htmlDescription))
    && (ad.price?.grossAmount === undefined || Number.isFinite(ad.price.grossAmount));
}

const tryParse = (parse, s) => {
  try { return parse(s); } catch { return null; }
};

// A posted body { url, flight } -> a record, or { error } saying what is wrong.
function toRecord(body, capturedAt) {
  if (typeof body?.url !== 'string' || !MOBILE_URL.test(body.url)) return { error: 'url must be a mobile.de page' };
  if (typeof body.flight !== 'string' || !body.flight) return { error: 'flight must be the page payload as a string' };
  const found = tryParse(parseSrp, body.flight)?.searchResults?.items;
  if (Array.isArray(found) && found.length) {
    const ads = found.filter(validSearchAd);
    return ads.length ? { capturedAt, url: body.url, kind: 'search', ads } : { error: 'no Tesla listings on this page' };
  }
  const ad = tryParse(parseVip, body.flight)?.ad;
  if (ad) return validDetail(ad) ? { capturedAt, url: body.url, kind: 'listing', ad: slimDetail(ad) } : { error: 'not a Tesla listing' };
  return { error: 'no listing data on this page' };
}

const idsOf = (record) => (record.kind === 'search' ? record.ads.map((a) => a.id) : [record.ad.id]);
const dayOf = (iso) => new Date(iso).toLocaleDateString('sv-SE'); // local YYYY-MM-DD
const cutoffOf = (now) => new Date(now.getTime() - EXPIRE_DAYS * 864e5);

// the leading newline closes a line an interrupted append left open
function append(dir, record) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${dayOf(record.capturedAt)}.jsonl`), '\n' + JSON.stringify(record) + '\n');
}

function readDay(dir, day) {
  const file = path.join(dir, `${day}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; } // a line cut short by a crash
  });
}

const dayFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort() : []);

// the records still within the expiry window
function readRecent(dir, now = new Date()) {
  const first = dayOf(cutoffOf(now).toISOString());
  return dayFiles(dir).filter((f) => f.slice(0, 10) >= first).flatMap((f) => readDay(dir, f.slice(0, 10)));
}

// deletes day files entirely older than the expiry window; returns their names
function prune(dir, now = new Date()) {
  const first = dayOf(cutoffOf(now).toISOString());
  const old = dayFiles(dir).filter((f) => f.slice(0, 10) < first);
  for (const f of old) fs.rmSync(path.join(dir, f));
  return old;
}

// newest observation time of a stored detail entry (fetched, captured or gone)
const detailTime = (d) => d?.capturedAt || d?.fetchedAt || d?.goneAt || '';

// filters that narrow a search; a page with any of them is not "all newest"
const FILTERS = ['p', 'fr', 'ml', 'pw', 'c', 'ft', 'tr', 'ecol', 'cn', 'zip', 'zipr', 'sld', 'dam', 'st', 'bat', 'pvo', 'sc', 'door'];

// page 1 of all Teslas, most recently listed first, with no filter: the same
// search value-newest reads (dam=false there just hides damaged cars)
function isAllNewestFirst(url) {
  let q;
  try { q = new URL(url).searchParams; } catch { return false; }
  return q.get('sb') === 'doc' && q.get('od') === 'down' && q.get('ms') === '135;;;'
    && (q.get('pageNumber') ?? '1') === '1'
    && FILTERS.every((f) => !q.has(f) || (f === 'dam' && q.get(f) === 'false'));
}

// Folds records into the scraped data and expires stale listings. Search ads
// carry seenAt (scrape, value-newest, captures alike); a listing page captured
// later also counts as a sighting of a known ad. An ad nobody has seen for
// EXPIRE_DAYS is taken as sold and dropped, but only while at least
// MIN_COVERAGE of the listings were seen in that time; an ad from before seenAt
// existed is stamped now and gets the same 14 days. newestFetchedAt is the day
// of newest_ids.json: a later captured page of all Teslas newest-first replaces it.
function fold(records, rawAds, details, { now = new Date(), newestFetchedAt = '' } = {}) {
  const cutoff = cutoffOf(now).toISOString();
  const nowIso = now.toISOString();
  const before = new Set(rawAds.map((a) => a.id));
  let stamped = 0;
  const byId = new Map(rawAds.map((a) => [a.id, a.seenAt ? a : (stamped++, { ...a, seenAt: nowIso })]));
  const outDetails = { ...details };
  const listings = new Set();
  const pages = new Set();
  let newest = null;
  const fresh = records.filter((r) => r.capturedAt >= cutoff).sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : 1));
  for (const r of fresh) {
    if (r.kind === 'search') {
      for (const ad of r.ads) {
        if (byId.get(ad.id)?.seenAt >= r.capturedAt) continue;
        byId.set(ad.id, { ...ad, seenAt: r.capturedAt });
        listings.add(ad.id);
      }
      if (isAllNewestFirst(r.url) && r.capturedAt.slice(0, 10) > newestFetchedAt) {
        newest = { fetchedAt: r.capturedAt.slice(0, 10), ids: r.ads.map((a) => a.id) };
      }
      continue;
    }
    const known = byId.get(r.ad.id);
    if (known && !(known.seenAt >= r.capturedAt)) {
      const price = r.ad.price?.grossAmount ?? known.price?.grossAmount;
      byId.set(r.ad.id, { ...known, price: { ...known.price, grossAmount: price }, seenAt: r.capturedAt });
      listings.add(r.ad.id);
    }
    if (detailTime(outDetails[r.ad.id]) < r.capturedAt) {
      outDetails[r.ad.id] = { ...r.ad, capturedAt: r.capturedAt };
      pages.add(r.ad.id);
    }
  }
  // Unseen for 14 days means sold only while the market is being watched: if
  // under MIN_COVERAGE of the listings were seen in that time (mobile.de blocks
  // the scraper and nobody browsed), nothing expires.
  const stale = [...byId.values()].filter((ad) => ad.seenAt < cutoff);
  const covered = (byId.size - stale.length) >= MIN_COVERAGE * byId.size;
  if (covered) for (const ad of stale) byId.delete(ad.id);
  const added = [...listings].filter((id) => !before.has(id)).length;
  return {
    rawAds: [...byId.values()],
    details: outDetails,
    newest,
    counts: {
      listings: listings.size, added, refreshed: listings.size - added, detailPages: pages.size,
      expired: covered ? stale.length : 0, expiryHeld: covered ? 0 : stale.length, stamped,
    },
  };
}

module.exports = {
  MAX_BYTES, EXPIRE_DAYS, MIN_COVERAGE, EXTENSION_ORIGIN,
  fromTailnet, allowedWriter, toRecord, idsOf, dayOf, append, readDay, readRecent, prune, isAllNewestFirst, fold,
};
