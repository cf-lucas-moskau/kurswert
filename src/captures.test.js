// Tests for parsing mobile.de pages and folding browser captures, plus the
// path end to end: extension payload -> dashboard server -> nightly.
// Run: node src/captures.test.js
// The fixtures in src/fixtures are synthetic pages in the flight format
// mobile.de served in Dec 2026 (see LEARNINGS.md), not recordings.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn, spawnSync } = require('child_process');
const { joinFlight } = require('../extension/flight');
const { parseSrp, parseVip, extractSrp, extractVip } = require('./mobile_parse');
const Captures = require('./captures');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}\n      ${e.message}`);
    process.exitCode = 1;
  }
}

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const inlineScripts = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
// what extension/content.js sends for a page
const payload = (name, url) => ({ url, flight: joinFlight(inlineScripts(fixture(name))) });
const SEARCH_URL = 'https://suchen.mobile.de/fahrzeuge/search.html?ms=135%3B%3B%3B';
const LISTING_URL = 'https://suchen.mobile.de/fahrzeuge/details.html?id=445566003';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kurswert-captures-'));

const MODEL_S = {
  id: 445566001, type: 'ad',
  attr: { cn: 'DE', z: '32312', loc: 'Lübbecke', fr: '03/2015', pw: '515 kW (700 PS)', ft: 'Elektro', ml: '253.299 km', tr: 'Automatik', bc: '85 kWh', c: 'Limousine' },
  make: 'Tesla', model: 'Model S', shortTitle: 'Tesla Model S', subTitle: 'P85D*SC01 FREE CHARGE*Leder*',
  previewImage: { src: 'https://img.classistatic.de/api/v1/mo-prod/images/5f/5f845c46-fe00-4aba?rule=mo-360w' },
  price: { grossAmount: 20999 }, priceRating: { rating: 'GOOD_PRICE', ratingLabel: 'Guter Preis' },
  contactInfo: { country: 'DE', sellerType: 'DEALER' }, sellerId: 33211181,
};

(async () => {
  await test('a results page parses into classic search ads, across chunk boundaries', () => {
    const { searchResults } = parseSrp(payload('mobile-search.html').flight);
    assert.deepStrictEqual(searchResults.items[0], MODEL_S);
    assert.deepStrictEqual(searchResults.items.map((a) => [a.id, a.subTitle, a.previewImage, a.contactInfo.sellerType, a.priceRating.ratingLabel]), [
      [445566001, 'P85D*SC01 FREE CHARGE*Leder*', MODEL_S.previewImage, 'DEALER', 'Guter Preis'],
      [445566002, 'Performance "Dual Motor" AWD', null, 'PRIVATE', 'Fairer Preis'],
    ]);
    assert.deepStrictEqual([searchResults.numResultsTotal, searchResults.numPages, searchResults.page], [1896, 50, 1]);
  });

  await test('a listing page parses the ad with attributes, not the decoy listing prop, and decodes the description by UTF-8 bytes', () => {
    const { ad } = parseVip(payload('mobile-listing.html').flight);
    assert.deepStrictEqual([ad.id, ad.make, ad.model, ad.price.grossAmount, ad.contactInfo.sellerType], [445566003, 'Tesla', 'Model Y', 32900, 'DEALER']);
    assert.strictEqual(ad.htmlDescription, '<b>Unfallfrei</b>, Scheckheft gepflegt.<br>Kühlschrank-Kälte: Wärmepumpe, Grüße aus Würzburg.');
    assert.deepStrictEqual(ad.galleryImages, [{ src: 'https://img.classistatic.de/api/v1/mo-prod/images/96/9621dda6?rule=mo-1024w' }]);
  });

  await test('the scrapers\' in-page extractors read the same page from document', () => {
    const doc = (name) => ({ querySelectorAll: () => inlineScripts(fixture(name)).map((textContent) => ({ textContent })) });
    // JSON round trip: objects built in another realm have another Object prototype
    const run = (expr, name) => JSON.parse(JSON.stringify(vm.runInNewContext(expr, { document: doc(name), TextEncoder, TextDecoder })));
    assert.deepStrictEqual(run(extractSrp, 'mobile-search.html').searchResults.items[0], MODEL_S);
    assert.strictEqual(run(extractVip, 'mobile-listing.html').ad.id, 445566003);
    assert.strictEqual(run(extractSrp, 'mobile-listing.html'), null);
  });

  await test('a capture becomes a record only for a mobile.de page with listing data', () => {
    const at = '2026-12-17T20:00:00.000Z';
    const search = Captures.toRecord(payload('mobile-search.html', SEARCH_URL), at);
    assert.deepStrictEqual([search.kind, search.ads.map((a) => a.id), search.capturedAt], ['search', [445566001, 445566002], at]);
    const listing = Captures.toRecord(payload('mobile-listing.html', LISTING_URL), at);
    assert.deepStrictEqual([listing.kind, listing.ad.id, 'similarAdsInfo' in listing.ad], ['listing', 445566003, false]);
    assert.deepStrictEqual(Captures.toRecord(payload('mobile-search.html', 'https://evil.example/mobile.de/'), at), { error: 'url must be a mobile.de page' });
    assert.deepStrictEqual(Captures.toRecord({ url: SEARCH_URL, flight: 42 }, at), { error: 'flight must be the page payload as a string' });
    assert.deepStrictEqual(Captures.toRecord({ url: SEARCH_URL, flight: '0:["$","div",null,{}]' }, at), { error: 'no listing data on this page' });
  });

  await test('folding keeps the newest observation per id and a second fold changes nothing', () => {
    const page = (capturedAt, price) => ({ capturedAt, kind: 'search', ads: [{ ...MODEL_S, price: { grossAmount: price } }, { id: 7, attr: {} }] });
    const scraped = [{ id: 7, attr: {}, seenAt: '2026-12-18T01:00:00.000Z' }, { id: 9, attr: {}, seenAt: '2026-12-01T01:00:00.000Z' }];
    const records = [
      page('2026-12-17T21:00:00.000Z', 19999),
      page('2026-12-17T20:00:00.000Z', 20999),
      { capturedAt: '2026-12-17T20:05:00.000Z', kind: 'listing', ad: { id: 445566001, htmlDescription: 'x' } },
    ];
    const now = new Date('2026-12-18T12:00:00.000Z');
    const first = Captures.fold(records, scraped, { 445566001: { gone: true } }, now);
    assert.deepStrictEqual(first.counts, { listings: 1, added: 1, refreshed: 0, detailPages: 1, expired: 0 });
    assert.deepStrictEqual(first.rawAds.map((a) => [a.id, a.price?.grossAmount ?? null, a.seenAt, a.viaCapture ?? false]), [
      [7, null, '2026-12-18T01:00:00.000Z', false], // the nightly scrape saw it later than the capture
      [9, null, '2026-12-01T01:00:00.000Z', false], // scraped ads are the sweep's to drop, however old
      [445566001, 19999, '2026-12-17T21:00:00.000Z', true],
    ]);
    assert.deepStrictEqual(first.details[445566001], { id: 445566001, htmlDescription: 'x', capturedAt: '2026-12-17T20:05:00.000Z' });
    const again = Captures.fold(records, first.rawAds, first.details, now);
    assert.deepStrictEqual(again.counts, { listings: 0, added: 0, refreshed: 0, detailPages: 0, expired: 0 });
    assert.deepStrictEqual(again.rawAds, first.rawAds);
  });

  await test('a captured listing unseen for 14 days expires and its old captures are not folded back in', () => {
    const records = [{ capturedAt: '2026-12-01T10:00:00.000Z', kind: 'search', ads: [{ id: 1, attr: {} }, { id: 2, attr: {} }] },
      { capturedAt: '2026-12-10T10:00:00.000Z', kind: 'search', ads: [{ id: 2, attr: {} }] }];
    const scraped = [{ id: 3, attr: {}, seenAt: '2026-11-01T01:00:00.000Z' }, { id: 4, attr: {} }];
    const at = (iso) => Captures.fold(records, scraped, {}, new Date(iso));
    assert.deepStrictEqual(at('2026-12-14T09:00:00.000Z').rawAds.map((a) => a.id), [3, 4, 1, 2]);
    const later = at('2026-12-16T09:00:00.000Z'); // 15 days after id 1 was captured, 6 after id 2
    assert.deepStrictEqual([later.rawAds.map((a) => a.id), later.counts.expired], [[3, 4, 2], 0]);
    const expiring = Captures.fold([], at('2026-12-14T09:00:00.000Z').rawAds, {}, new Date('2026-12-16T09:00:00.000Z'));
    assert.deepStrictEqual([expiring.rawAds.map((a) => a.id), expiring.counts.expired], [[3, 4, 2], 1]);
  });

  await test('only Tailscale and this machine may post captures', () => {
    assert.deepStrictEqual(
      ['100.75.11.36', '::ffff:100.64.0.1', '100.127.255.254', '127.0.0.1', '100.128.0.1', '100.63.0.1', '192.168.1.5', '::ffff:10.0.0.2', undefined]
        .map(Captures.fromTailnet),
      [true, true, true, true, false, false, false, false, false]);
  });

  await test('end to end: the server stores posted pages and the nightly folds them into raw_ads', async () => {
    const dir = tmp();
    const port = 18500 + Math.floor(Math.random() * 1000);
    const server = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'web', 'serve.js')], {
        env: { ...process.env, KURSWERT_DATA: dir, HOST: '127.0.0.1', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.once('data', () => resolve(child));
      child.once('exit', (code) => reject(new Error(`server exited ${code}`)));
    });
    try {
      const post = (body) => fetch(`http://127.0.0.1:${port}/api/capture`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
        .then(async (r) => [r.status, await r.json()]);
      assert.deepStrictEqual(await post(payload('mobile-search.html', SEARCH_URL)), [200, { kind: 'search', listings: 2, today: 2 }]);
      assert.deepStrictEqual(await post(payload('mobile-search.html', SEARCH_URL)), [200, { kind: 'search', listings: 2, today: 2 }]);
      assert.deepStrictEqual(await post(payload('mobile-listing.html', LISTING_URL)), [200, { kind: 'listing', listings: 1, today: 3 }]);
      assert.deepStrictEqual(await post({ url: LISTING_URL, flight: 'nothing here' }), [422, { error: 'no listing data on this page' }]);
      assert.deepStrictEqual(await post('not json'), [400, { error: 'body must be JSON' }]);
      assert.deepStrictEqual(await post({ url: SEARCH_URL, flight: 'x'.repeat(Captures.MAX_BYTES) }), [413, { error: `capture over ${Captures.MAX_BYTES} bytes` }]);
      assert.deepStrictEqual(await fetch(`http://127.0.0.1:${port}/api/capture`).then((r) => r.json()), { today: 3 });
    } finally {
      await new Promise((r) => { server.once('exit', r); server.kill(); });
    }
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'pricing', 'nightly.js'), '--only=captures'], {
      env: { ...process.env, KURSWERT_DATA: dir }, encoding: 'utf8',
    });
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(fs.readFileSync(path.join(dir, 'nightly.log'), 'utf8'),
      /mobile\.de: 2 listings from captures \(2 new, 0 refreshed\), 1 listing pages, 0 captured listings expired after 14 days unseen, from 3 captured pages in total/);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'raw_ads.json'), 'utf8'));
    assert.deepStrictEqual(raw.map((a) => a.id), [445566001, 445566002]);
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'raw_details.json'), 'utf8'))), ['445566003']);
  });

  console.log(`\n${passed} passed`);
})();
