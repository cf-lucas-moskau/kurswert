// Sweeps all search-result listings for one make from mobile.de.
//
// Data source is the listing data embedded in every search-results page (see
// mobile_parse.js). The search is split into price segments because mobile.de caps
// pagination at 50 pages; segments that are still too big get split
// recursively. A sweep spans as many runs as the daily page budget needs
// (src/browser.js): progress is checkpointed after every page and the next run
// continues where the last one stopped; a completed sweep starts a new one.
// Every ad seen gets seenAt. Listings nobody has seen for 14 days are dropped
// by the nightly's captures step (src/captures.js), not here, so a sweep that
// misses a car (its price moved into a band already done) never deletes it.
//
// Usage:
//   node src/scrape.js              # Tesla (make id 135)
//   MAKE_ID=3500 node src/scrape.js # BMW
// Start over: delete data/progress.json.
const fs = require('fs');
const path = require('path');
const { runOnSite, SiteStop } = require('./browser');
const { extractSrp } = require('./mobile_parse');
const { writeFileAtomic } = require('./write_atomic');

const MAKE_ID = process.env.MAKE_ID || '135'; // 135 = Tesla
const { DATA } = require('./paths');
const RAW = path.join(DATA, 'raw_ads.json');
const PROGRESS = path.join(DATA, 'progress.json');
const BASE = 'https://suchen.mobile.de/fahrzeuge/search.html';
const MAX_SAFE_RESULTS = 900; // 50-page cap x ~20 ads, with margin

fs.mkdirSync(DATA, { recursive: true });
const ads = new Map();
if (fs.existsSync(RAW)) {
  for (const ad of JSON.parse(fs.readFileSync(RAW, 'utf8'))) ads.set(ad.id, ad);
  console.log(`resumed with ${ads.size} ads`);
}
// { cuts, segments: { "min:max": { split, numPages, lastPage, done } }, done }
let progress = fs.existsSync(PROGRESS) ? JSON.parse(fs.readFileSync(PROGRESS, 'utf8')) : { done: true };
if (!progress.segments && !progress.done) {
  // checkpoint from before multi-night sweeps: segment entries at the top level
  const segments = {};
  for (const [key, s] of Object.entries(progress)) segments[key] = s.done ? { done: true } : { split: false, ...s };
  progress = { cuts: null, segments };
}
if (progress.done) {
  progress = { cuts: null, segments: {} };
  console.log('starting a new sweep');
}

function saveState() {
  writeFileAtomic(RAW, JSON.stringify([...ads.values()]));
  writeFileAtomic(PROGRESS, JSON.stringify(progress, null, 1));
}

function searchUrl({ min, max, page }) {
  const params = new URLSearchParams({
    dam: 'false',
    isSearchRequest: 'true',
    ms: `${MAKE_ID};;;`,
    ref: 'srp',
    sb: 'p', // sort by price ascending: stable order while paginating
    od: 'up',
    vc: 'Car',
  });
  if (min != null || max != null) params.set('p', `${min ?? ''}:${max ?? ''}`);
  if (page && page > 1) params.set('pageNumber', String(page));
  return `${BASE}?${params.toString()}`;
}

const PAGE_TRIES = 3;

// a results page, or null when it had no usable data (5xx, or no results in it)
async function tryResults(visit, url) {
  try {
    return await visit(url, extractSrp);
  } catch (e) {
    if (e.noData) return null;
    throw e;
  }
}

// a page the sweep can't do without (a segment's first page): no data ends the run
async function results(visit, url) {
  const page = await tryResults(visit, url);
  if (!page) throw new SiteStop('a first results page had no data, resuming there next run', false);
  return page;
}

function collect(sr) {
  const seenAt = new Date().toISOString();
  let added = 0;
  for (const item of sr.items || []) {
    if (!item.id) continue;
    if (!ads.has(item.id)) added++;
    ads.set(item.id, { ...item, seenAt });
  }
  return added;
}

async function scrapeSegment(visit, min, max) {
  const key = `${min}:${max}`;
  const seg = (progress.segments[key] ||= {});
  if (seg.done) return;
  if (seg.split == null) {
    const sr = (await results(visit, searchUrl({ min, max, page: 1 }))).searchResults;
    collect(sr);
    Object.assign(seg, { split: sr.numResultsTotal > MAX_SAFE_RESULTS && max - min > 1, numPages: sr.numPages, lastPage: 1 });
    saveState();
    console.log(`segment p=${key} -> ${sr.numResultsTotal} results, ${sr.numPages} pages`);
  } else {
    console.log(`segment p=${key}: resuming after page ${seg.lastPage}/${seg.numPages}`);
  }
  if (seg.split) {
    const mid = Math.floor((min + max) / 2);
    await scrapeSegment(visit, min, mid);
    await scrapeSegment(visit, mid + 1, max);
  } else {
    for (let p = seg.lastPage + 1; p <= seg.numPages; p++) {
      const page = await tryResults(visit, searchUrl({ min, max, page: p }));
      if (!page) {
        // end the run and come back to this page; after PAGE_TRIES runs move past it
        seg.misses = (seg.misses || 0) + 1;
        if (seg.misses < PAGE_TRIES) {
          saveState();
          throw new SiteStop(`page ${p} of p=${key} had no data (${seg.misses}/${PAGE_TRIES}), resuming there next run`, false);
        }
        console.log(`  page ${p} of p=${key} had no data in ${PAGE_TRIES} runs, skipping it`);
        Object.assign(seg, { misses: 0, lastPage: p });
        saveState();
        continue;
      }
      seg.misses = 0;
      const next = page.searchResults;
      if (next.page !== p) {
        // the segment shrank since its first page: redo it from page 1 next run
        progress.segments[key] = {};
        saveState();
        throw new SiteStop(`asked page ${p} of p=${key}, got ${next.page}: redoing that segment next run`, false);
      }
      const added = collect(next);
      seg.lastPage = p;
      saveState();
      console.log(`  page ${p}/${seg.numPages}: +${added} (total unique ${ads.size})`);
    }
  }
  progress.segments[key] = { done: true };
  saveState();
}

runOnSite('mobile.de', async (visit) => {
  try {
    if (!progress.cuts) {
      // price percentiles from an unsegmented first page shape the segments
      const probe = await results(visit, searchUrl({ page: 1 }));
      const total = probe.searchResults.numResultsTotal;
      console.log(`${total} listings total for make ${MAKE_ID}`);
      const pct = Object.assign({}, ...(probe.aggregations?.p || []));
      // the new search experience exposes no price percentiles; fall back to
      // fixed Tesla-shaped cuts (oversized segments still split recursively)
      const fromAgg = [pct['25.0'], pct['50.0'], pct['75.0'], pct['95.0']].filter(Boolean);
      progress.cuts = total > MAX_SAFE_RESULTS
        ? (fromAgg.length ? fromAgg : [22000, 28000, 35000, 45000]).map((v) => Math.round(parseFloat(v)))
        : [];
      saveState();
    }
    let lo = 0;
    for (const cut of [...progress.cuts, 10000000]) {
      await scrapeSegment(visit, lo, cut);
      lo = cut + 1;
    }
    progress.done = true;
    console.log(`\nSWEEP DONE: ${ads.size} unique listings in ${RAW}`);
  } finally {
    saveState();
  }
});
