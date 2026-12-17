// Scrapes all Tesla listings from AutoScout24 (the second big EU marketplace)
// into data/raw_ads_as24.json, mapped to the mobile.de search-listing shape so
// features/train/labels work unchanged. Each ad gets source 'autoscout24' and an
// id prefixed "as24:" so it can never collide with a mobile.de id.
//
// Data source is __NEXT_DATA__ on the classic list page. AutoScout24 caps
// pagination at 200 pages, so the search is split into price segments that are
// halved until each fits. One full scrape a day: it collects into
// raw_ads_as24.next.json, checkpointed after every page (kill and rerun to
// resume, also on a later day), and replaces raw_ads_as24.json only once every
// segment is done with at most a few list pages unreadable (src/as24_plan.js).
// A blocked or unfinished run leaves the last complete scrape in place.
//
// Usage:
//   node src/scrape_autoscout.js
// Start over: delete data/progress_as24.json.
const fs = require('fs');
const path = require('path');
const { runOnSite } = require('./browser');
const { writeFileAtomic } = require('./write_atomic');
const { planRun, canComplete } = require('./as24_plan');

const { DATA } = require('./paths');
const RAW = path.join(DATA, 'raw_ads_as24.json');
const NEXT = path.join(DATA, 'raw_ads_as24.next.json');
const PROGRESS = path.join(DATA, 'progress_as24.json');
const BASE = 'https://www.autoscout24.de/lst/tesla';
// same EU footprint mobile.de returns; Germany is what the model trains on
const COUNTRIES = 'D,A,B,E,F,I,L,NL';
const MAX_PAGES = 200;
const TODAY = new Date().toLocaleDateString('sv-SE');

fs.mkdirSync(DATA, { recursive: true });
const ads = new Map();
// see src/as24_plan.js for the shape
let progress = fs.existsSync(PROGRESS) ? JSON.parse(fs.readFileSync(PROGRESS, 'utf8')) : {};

function saveState() {
  writeFileAtomic(NEXT, JSON.stringify([...ads.values()]));
  writeFileAtomic(PROGRESS, JSON.stringify(progress, null, 1));
}

// a list page, or null when it had no usable data
async function listPage(visit, url) {
  try {
    return await visit(url, extractList);
  } catch (e) {
    if (e.noData) return null;
    throw e;
  }
}

function searchUrl({ min, max, page }) {
  const params = new URLSearchParams({
    atype: 'C',
    cy: COUNTRIES,
    damaged_listing: 'exclude',
    desc: '0',
    sort: 'price', // stable order while paginating
    ustate: 'N,U',
    page: String(page || 1),
  });
  if (min != null) params.set('pricefrom', String(min));
  if (max != null) params.set('priceto', String(max));
  return `${BASE}?${params.toString()}`;
}

const extractList = () => {
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) return null;
  try {
    const pp = JSON.parse(el.textContent).props.pageProps;
    if (!Array.isArray(pp.listings)) return null;
    return {
      listings: pp.listings,
      numberOfResults: pp.numberOfResults,
      numberOfPages: pp.numberOfPages,
      page: Number(pp.pageQuery?.page || 1),
    };
  } catch { return null; }
};

// AutoScout24 country codes on listings are ISO-2; normalize the odd ones
const COUNTRY = { D: 'DE', A: 'AT', B: 'BE', E: 'ES', F: 'FR', I: 'IT', L: 'LU' };

const modelFromText = (t) => {
  const m = (t || '').match(/model\s*([3sxy])\b/i);
  return m ? `Model ${m[1].toUpperCase()}` : 'Andere';
};

// Map one AutoScout24 listing to the mobile.de search-ad shape.
function toAd(l) {
  const details = {};
  for (const d of l.vehicleDetails || []) details[d.ariaLabel] = d.data;
  const v = l.vehicle || {};
  const cn = COUNTRY[l.location?.countryCode] || l.location?.countryCode || null;
  const variant = [v.modelVersionInput, v.variant, v.subtitle].filter(Boolean).join(' ');
  const img = (l.images || [])[0];
  const model = v.model === 'Sonstige' ? modelFromText(variant) : v.model;
  return {
    id: `as24:${l.id}`,
    source: 'autoscout24',
    url: `https://www.autoscout24.de${l.url}`,
    attr: {
      fr: details.Erstzulassung,
      ml: details.Kilometerstand || v.mileageInKm,
      pw: details.Leistung,
      cn,
      z: l.location?.zip || null,
      loc: l.location?.city || null,
    },
    make: v.make,
    // AutoScout24 files some Teslas under "Sonstige"; the variant text usually names the model
    model,
    shortTitle: `${v.make || 'Tesla'} ${model || ''}`.trim(),
    subTitle: variant,
    price: { grossAmount: l.price?.priceRaw ?? null },
    contactInfo: { country: cn, sellerType: l.seller?.type === 'Dealer' ? 'DEALER' : 'PRIVATE' },
    sellerId: l.seller?.id ? `as24:${l.seller.id}` : null,
    previewImage: img ? { src: img.replace(/\/\d+x\d+\.webp$/, '/480x360.webp') } : null,
  };
}

const collectPage = (page) => {
  const before = ads.size;
  for (const l of page.listings) ads.set(`as24:${l.id}`, toAd(l));
  return ads.size - before;
};

// returns true once the segment is done; a segment whose first page fails is
// left for the next run, a later page that fails is recorded in skipped
async function scrapeSegment(visit, min, max) {
  const key = `${min}:${max}`;
  if (progress.segments[key]?.done) {
    console.log(`segment ${key} already done, skipping`);
    return true;
  }
  const url = (page) => searchUrl({ min, max, page });
  const first = await listPage(visit, url(1));
  if (!first) {
    console.log(`segment ${key}: first page had no data, trying it next run`);
    return false;
  }
  console.log(`segment ${key} -> ${first.numberOfResults} results, ${first.numberOfPages} pages`);
  if (first.numberOfPages >= MAX_PAGES && max - min > 1) {
    const mid = Math.floor((min + max) / 2);
    const lower = await scrapeSegment(visit, min, mid);
    const upper = await scrapeSegment(visit, mid + 1, max);
    if (lower && upper) progress.segments[key] = { done: true };
    saveState();
    return lower && upper;
  }
  collectPage(first);
  let numPages = first.numberOfPages;
  const startPage = Math.max(2, (progress.segments[key]?.lastPage || 1) + 1);
  for (let p = startPage; p <= numPages; p++) {
    let next = await listPage(visit, url(p));
    if (next && next.page !== p) {
      // asked page p, got another: read the segment's page count again
      const again = await listPage(visit, url(1));
      if (again && p > again.numberOfPages) {
        console.log(`  segment ${key} shrank to ${again.numberOfPages} pages`);
        collectPage(again);
        numPages = again.numberOfPages;
        break;
      }
      next = null;
    }
    if (next) {
      console.log(`  page ${p}/${numPages}: +${collectPage(next)} (total unique ${ads.size})`);
    } else {
      progress.skipped.push({ min, max, page: p });
      console.log(`  page ${p}/${numPages}: no data, skipped (${progress.skipped.length} skipped so far)`);
    }
    progress.segments[key] = { lastPage: p };
    saveState();
  }
  progress.segments[key] = { done: true };
  saveState();
  return true;
}

runOnSite('autoscout24', async (visit) => {
  // the session is open, so starting over can't lose anything
  const plan = planRun(progress, TODAY);
  if (plan.action === 'skip') return console.log(`today's AutoScout24 scrape is already complete (${RAW})`);
  progress = plan.progress;
  if (plan.action === 'resume' && fs.existsSync(NEXT)) for (const ad of JSON.parse(fs.readFileSync(NEXT, 'utf8'))) ads.set(ad.id, ad);
  console.log(`scraping AutoScout24 (${plan.action === 'fresh' ? 'new scrape' : `resuming the scrape from ${progress.day}`}), ${ads.size} listings so far`);
  try {
    // fixed Tesla-shaped bands; oversized ones are halved recursively
    const cuts = [0, 20000, 28000, 36000, 50000, 10000000];
    const bands = cuts.slice(0, -1).map((c, i) => [c === 0 ? 0 : c + 1, cuts[i + 1]]);
    for (const [min, max] of bands) await scrapeSegment(visit, min, max);
    // one more try at the pages skipped on the way
    for (const s of [...progress.skipped]) {
      const page = await listPage(visit, searchUrl(s));
      if (page?.page !== s.page) continue;
      collectPage(page);
      progress.skipped = progress.skipped.filter((x) => x !== s);
      saveState();
    }
    if (!canComplete(progress, bands.map(([min, max]) => `${min}:${max}`))) {
      return console.log(`\nAutoScout24 scrape not complete yet (${progress.skipped.length} pages skipped), ` +
        `continuing next run; ${RAW} stays as it was`);
    }
    saveState();
    fs.renameSync(NEXT, RAW);
    progress.done = true;
    console.log(`\nDONE: ${ads.size} unique listings in ${RAW}` +
      (progress.skipped.length ? ` (${progress.skipped.length} list pages could not be read)` : ''));
  } finally {
    writeFileAtomic(PROGRESS, JSON.stringify(progress, null, 1));
    if (!progress.done) saveState();
  }
});
