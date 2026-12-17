// Visits each listing's detail page and saves the full embedded ad object
// (spec attributes, equipment list, seller description, dealer address with
// coordinates, gallery images, battery info, price rating thresholds).
//
// Reads ids from data/raw_ads.json, checkpoints into data/raw_details.json
// after every ad: kill and rerun to resume. Already-fetched ads are skipped.
// A page that fails (5xx, timeout) is tried again next run. mobile.de's own
// page without the listing (a removed ad answered with 200) counts as gone
// after 3 such runs; a streak of them stops the run as a soft block instead
// (src/detail_misses.js). The run leaves up to SWEEP_RESERVE pages of the
// day's budget for the market sweep after it.
//
// Usage:
//   node src/fetch_details.js            # all missing ads, within today's page budget
//   LIMIT=10 node src/fetch_details.js   # test run
const fs = require('fs');
const path = require('path');
const { runOnSite, SiteStop } = require('./browser');
const { extractVip, slimDetail } = require('./mobile_parse');
const { writeFileAtomic } = require('./write_atomic');
const { MAX_MISSES, STREAK_LIMIT, missTracker } = require('./detail_misses');
const sessions = require('./site_session');

const { DATA } = require('./paths');
const RAW = path.join(DATA, 'raw_ads.json');
const DETAILS = path.join(DATA, 'raw_details.json');
const MISSES = path.join(DATA, 'detail_misses.json');
const LIMIT = parseInt(process.env.LIMIT || '0', 10);
const SWEEP_RESERVE = 40;

const ads = JSON.parse(fs.readFileSync(RAW, 'utf8'));
const details = fs.existsSync(DETAILS) ? JSON.parse(fs.readFileSync(DETAILS, 'utf8')) : {};
const misses = fs.existsSync(MISSES) ? JSON.parse(fs.readFileSync(MISSES, 'utf8')) : {}; // id -> failed runs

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
const country = Object.fromEntries(ads.map((a) => [a.id, a.attr?.cn]));
// German listings first: they train the market model, so their labels matter most
const pending = candidateIds
  .filter((id) => !(id in details))
  .sort((a, b) => (country[b] === 'DE') - (country[a] === 'DE'));
console.log(`${ads.length} ads, ${Object.keys(details).length} already fetched, ${pending.length} pending`);

function save() {
  writeFileAtomic(DETAILS, JSON.stringify(details));
  writeFileAtomic(MISSES, JSON.stringify(misses));
}

const markGone = (ids, why) => {
  for (const id of ids) {
    details[id] = { gone: true, goneAt: new Date().toISOString() };
    console.log(`  ${id}: ${why}, counting it as gone`);
  }
};

runOnSite('mobile.de', async (visit) => {
  const tracker = missTracker(misses);
  let fetched = 0;
  try {
    for (const id of pending) {
      if (LIMIT && fetched >= LIMIT) break;
      const url = `https://suchen.mobile.de/fahrzeuge/details.html?id=${id}`;
      try {
        const page = await visit(url, extractVip);
        if (page) {
          details[id] = { ...slimDetail(page.ad), fetchedAt: new Date().toISOString() };
          markGone(tracker.found(id), `no listing data in ${MAX_MISSES} runs`);
        } else {
          console.log(`  ${id}: no response, trying again next run`);
        }
      } catch (e) {
        if (e instanceof SiteStop) {
          if (e.blocked) tracker.rollback();
          throw e;
        }
        if (e.gone) {
          // permanently removed (410/404): record so we don't re-attempt every run
          details[id] = { gone: true, goneAt: new Date().toISOString() };
          console.log(`  ${id}: gone (${e.message})`);
        } else if (e.noData) {
          console.log(`  ${id}: no listing data (${misses[id] + 1 || 1}/${MAX_MISSES} runs)`);
          if (tracker.noData(id).softBlock) {
            const reason = `soft block: ${STREAK_LIMIT} listing pages in a row without data`;
            sessions.update('mobile.de', (s) => ({ ...s, stopped: { at: new Date().toISOString(), reason, url } }));
            throw new SiteStop(`${reason}, stopping mobile.de for today, nothing marked gone`, true);
          }
        } else {
          console.log(`  ${id}: failed (${e.message.split('\n')[0]}), trying again next run`);
        }
      }
      fetched++;
      save();
      if (fetched % 10 === 0) console.log(`progress: ${fetched}/${LIMIT || pending.length} this run, ${Object.keys(details).length} total`);
    }
    markGone(tracker.end(), `no listing data in ${MAX_MISSES} runs`);
    console.log(`\nDONE this run: ${fetched} fetched, ${Object.keys(details).length}/${ads.length} total in ${DETAILS}`);
  } catch (e) {
    if (e instanceof SiteStop && !e.blocked) markGone(tracker.end(), `no listing data in ${MAX_MISSES} runs`);
    throw e;
  } finally {
    save();
  }
}, { reserve: SWEEP_RESERVE });
