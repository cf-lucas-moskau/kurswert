// Visits each listing's detail page and saves the full embedded ad object
// (spec attributes, equipment list, seller description, dealer address with
// coordinates, gallery images, battery info, price rating thresholds).
//
// Reads ids from data/raw_ads.json, checkpoints into data/raw_details.json
// after every ad — kill and rerun to resume. Already-fetched ads are skipped.
//
// Usage:
//   node src/fetch_details.js            # all missing ads, within today's page budget
//   LIMIT=10 node src/fetch_details.js   # test run
const fs = require('fs');
const path = require('path');
const { runOnSite } = require('./browser');
const { extractVip, slimDetail } = require('./mobile_parse');

const { DATA } = require('./paths');
const RAW = path.join(DATA, 'raw_ads.json');
const DETAILS = path.join(DATA, 'raw_details.json');
const LIMIT = parseInt(process.env.LIMIT || '0', 10);

const ads = JSON.parse(fs.readFileSync(RAW, 'utf8'));
const details = fs.existsSync(DETAILS) ? JSON.parse(fs.readFileSync(DETAILS, 'utf8')) : {};

// NEWEST_ONLY=1 restricts the fetch to the fresh arrivals recorded by
// value_newest (data/newest_ids.json), so vetting new cars stays fast and
// doesn't pull in the whole backlog. Default: fetch every not-yet-fetched id.
let candidateIds = ads.map((a) => a.id);
if (process.env.NEWEST_ONLY === '1') {
  const nf = path.join(DATA, 'newest_ids.json');
  const newest = fs.existsSync(nf) ? new Set(JSON.parse(fs.readFileSync(nf, 'utf8')).ids.map(String)) : new Set();
  candidateIds = candidateIds.filter((id) => newest.has(String(id)));
  console.log(`NEWEST_ONLY: limiting to ${candidateIds.length} fresh-arrival ids`);
}
// gone = listing was removed from mobile.de between scrape and detail fetch
const country = Object.fromEntries(ads.map((a) => [a.id, a.attr?.cn]));
// German listings first: they train the market model, so their labels matter most
const pending = candidateIds
  .filter((id) => !(id in details))
  .sort((a, b) => (country[b] === 'DE') - (country[a] === 'DE'));
console.log(`${ads.length} ads, ${Object.keys(details).length} already fetched, ${pending.length} pending`);

runOnSite('mobile.de', async (visit) => {
  let fetched = 0;
  try {
    for (const id of pending) {
      if (LIMIT && fetched >= LIMIT) break;
      const url = `https://suchen.mobile.de/fahrzeuge/details.html?id=${id}`;
      try {
        details[id] = slimDetail((await visit(url, extractVip)).ad);
      } catch (e) {
        if (!e.gone) throw e;
        // permanently removed (410/404): record so we don't re-attempt every run
        details[id] = { gone: true };
        console.log(`  ${id}: gone (${e.message})`);
      }
      fetched++;
      fs.writeFileSync(DETAILS, JSON.stringify(details));
      if (fetched % 10 === 0) console.log(`progress: ${fetched}/${LIMIT || pending.length} this run, ${Object.keys(details).length} total`);
    }
    console.log(`\nDONE this run: ${fetched} fetched, ${Object.keys(details).length}/${ads.length} total in ${DETAILS}`);
    console.log('next: node src/build_details_csv.js');
  } finally {
    fs.writeFileSync(DETAILS, JSON.stringify(details));
  }
});
