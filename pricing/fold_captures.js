// Folds the mobile.de pages captured by the browser extension (<data>/captures,
// see src/captures.js) into raw_ads.json and raw_details.json, newest wins per
// ad id, and drops listings nobody has seen for 14 days. Capture files older
// than that are deleted. Safe to rerun: already-folded captures change nothing.
//   node pricing/fold_captures.js
const fs = require('fs');
const { dataFile } = require('../src/paths');
const Captures = require('../src/captures');
const { writeFileAtomic } = require('../src/write_atomic');

const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);

const dir = dataFile('captures');
const pruned = Captures.prune(dir);
const records = Captures.readRecent(dir);
const newestIds = readJson(dataFile('newest_ids.json'), null);
const { rawAds, details, newest, counts } = Captures.fold(records, readJson(dataFile('raw_ads.json'), []), readJson(dataFile('raw_details.json'), {}), {
  newestFetchedAt: newestIds?.fetchedAt || '',
});
if (counts.listings || counts.expired || counts.stamped) writeFileAtomic(dataFile('raw_ads.json'), JSON.stringify(rawAds));
if (counts.detailPages) writeFileAtomic(dataFile('raw_details.json'), JSON.stringify(details));
// a captured "newest first" results page becomes the New-arrivals order train builds
if (newest) writeFileAtomic(dataFile('newest_ids.json'), JSON.stringify(newest));
console.log(`mobile.de: ${counts.listings} listings from captures (${counts.added} new, ${counts.refreshed} refreshed), ` +
  `${counts.detailPages} listing pages, ${counts.expired} listings expired after ${Captures.EXPIRE_DAYS} days unseen, ` +
  (counts.expiryHeld ? `expiry held for ${counts.expiryHeld} unseen listings (under ${Captures.MIN_COVERAGE * 100}% of the market seen in ${Captures.EXPIRE_DAYS} days), ` : '') +
  `from ${records.length} captured pages in the last ${Captures.EXPIRE_DAYS} days` +
  (newest ? `; new-arrivals order from a captured newest-first page (${newest.ids.length} cars)` : '') +
  (pruned.length ? `; deleted ${pruned.length} capture files older than ${Captures.EXPIRE_DAYS} days` : ''));
