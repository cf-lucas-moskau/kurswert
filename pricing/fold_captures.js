// Folds the mobile.de pages captured by the browser extension (<data>/captures,
// see src/captures.js) into raw_ads.json and raw_details.json, newest wins per
// ad id. Safe to rerun: already-folded captures change nothing.
//   node pricing/fold_captures.js
const fs = require('fs');
const { dataFile } = require('../src/paths');
const Captures = require('../src/captures');

const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);

const records = Captures.readAll(dataFile('captures'));
const { rawAds, details, counts } = Captures.fold(records, readJson(dataFile('raw_ads.json'), []), readJson(dataFile('raw_details.json'), {}));
if (counts.listings || counts.expired) fs.writeFileSync(dataFile('raw_ads.json'), JSON.stringify(rawAds));
if (counts.detailPages) fs.writeFileSync(dataFile('raw_details.json'), JSON.stringify(details));
console.log(`mobile.de: ${counts.listings} listings from captures (${counts.added} new, ${counts.refreshed} refreshed), ` +
  `${counts.detailPages} listing pages, ${counts.expired} captured listings expired after ${Captures.EXPIRE_DAYS} days unseen, ` +
  `from ${records.length} captured pages in total`);
