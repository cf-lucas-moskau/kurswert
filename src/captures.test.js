// Tests for parsing mobile.de pages and folding browser captures, plus the
// path end to end: extension payload -> dashboard server -> nightly.
// Run: node src/captures.test.js
// The fixtures in src/fixtures are synthetic pages in the flight format
// mobile.de served in Dec 2026 (see LEARNINGS.md), not recordings.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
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
// a results page whose listings array is exactly `listings`
const searchFlight = (listings) => `2:["$","main",null,{"data":${JSON.stringify({ numResultsTotal: listings.length, listings, pageNumber: 1 })}}]\n`;
const SEARCH_URL = 'https://suchen.mobile.de/fahrzeuge/search.html?ms=135%3B%3B%3B';
const NEWEST_URL = 'https://suchen.mobile.de/fahrzeuge/search.html?ms=135%3B%3B%3B&sb=doc&od=down';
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
// one listing as it sits in the page's flight payload
const rawListing = (over = {}) => ({
  id: 5001, make: { localized: 'Tesla' }, model: { localized: 'Model 3' },
  attr: { cn: 'DE', fr: '06/2021', ml: '48.120 km' }, price: { grs: { amount: 31490 } }, contact: { enumType: 'DEALER' }, ...over,
});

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

  await test('malformed listings and other makes never become records, and parsing them never throws', () => {
    const at = '2026-12-17T20:00:00.000Z';
    const ids = (listings) => {
      const r = Captures.toRecord({ url: SEARCH_URL, flight: searchFlight(listings) }, at);
      return r.error || r.ads.map((a) => a.id);
    };
    assert.strictEqual(ids([null]), 'no listing data on this page');
    assert.strictEqual(ids([rawListing({ attr: { fr: '06/2021', ml: 48120 } })]), 'no Tesla listings on this page');
    assert.strictEqual(ids([rawListing({ make: { localized: 'BMW' } })]), 'no Tesla listings on this page');
    assert.strictEqual(ids([rawListing({ price: { grs: { amount: '31490' } } })]), 'no Tesla listings on this page');
    assert.strictEqual(ids([rawListing({ id: '5001' })]), 'no Tesla listings on this page');
    assert.deepStrictEqual(ids([rawListing({ id: 1, make: { localized: 'BMW' } }), rawListing({ id: 2 }), rawListing({ id: 3, attr: [] })]), [2]);
    const detail = (ad) => Captures.toRecord({ url: LISTING_URL, flight: `5:["$","section",null,{"listing":${JSON.stringify(ad)}}]\n` }, at);
    assert.deepStrictEqual(detail({ id: 9, make: 'BMW', attributes: [] }), { error: 'not a Tesla listing' });
    assert.deepStrictEqual(detail({ id: 9, make: 'Tesla', attributes: [{ tag: 'mileage', value: 61200 }] }), { error: 'not a Tesla listing' });
    assert.strictEqual(detail({ id: 9, make: 'Tesla', attributes: [{ tag: 'mileage', value: '61.200 km' }] }).kind, 'listing');
  });

  await test('folding keeps the newest observation per id and a second fold changes nothing', () => {
    const page = (capturedAt, price) => ({ capturedAt, url: SEARCH_URL, kind: 'search', ads: [{ ...MODEL_S, price: { grossAmount: price } }, { id: 7, attr: {} }] });
    const scraped = [{ id: 7, attr: {}, seenAt: '2026-12-18T01:00:00.000Z' }, { id: 9, attr: {}, seenAt: '2026-12-10T01:00:00.000Z' }];
    const records = [
      page('2026-12-17T21:00:00.000Z', 19999),
      page('2026-12-17T20:00:00.000Z', 20999),
      { capturedAt: '2026-12-17T20:05:00.000Z', url: LISTING_URL, kind: 'listing', ad: { id: 445566001, htmlDescription: 'x' } },
    ];
    const now = new Date('2026-12-18T12:00:00.000Z');
    const first = Captures.fold(records, scraped, {}, { now });
    assert.deepStrictEqual(first.counts, { listings: 1, added: 1, refreshed: 0, detailPages: 1, expired: 0, expiryHeld: 0, stamped: 0 });
    assert.deepStrictEqual(first.rawAds.map((a) => [a.id, a.price?.grossAmount ?? null, a.seenAt]), [
      [7, null, '2026-12-18T01:00:00.000Z'], // the nightly scrape saw it later than the capture
      [9, null, '2026-12-10T01:00:00.000Z'],
      [445566001, 19999, '2026-12-17T21:00:00.000Z'],
    ]);
    assert.deepStrictEqual(first.details[445566001], { id: 445566001, htmlDescription: 'x', capturedAt: '2026-12-17T20:05:00.000Z' });
    const again = Captures.fold(records, first.rawAds, first.details, { now });
    assert.deepStrictEqual(again.counts, { listings: 0, added: 0, refreshed: 0, detailPages: 0, expired: 0, expiryHeld: 0, stamped: 0 });
    assert.deepStrictEqual(again.rawAds, first.rawAds);
  });

  await test('a listing page counts as seeing a known ad, and never overwrites a newer fetch or removal', () => {
    const at = (h) => `2026-12-17T${h}:00:00.000Z`;
    const listing = (id, h, price) => ({ capturedAt: at(h), url: LISTING_URL, kind: 'listing', ad: { id, price: { grossAmount: price } } });
    const raw = [{ id: 1, attr: {}, price: { grossAmount: 30000 }, seenAt: at(10) }];
    const details = { 2: { gone: true, goneAt: at(12) }, 3: { id: 3, fetchedAt: at(12) } };
    const r = Captures.fold([listing(1, 11, 28500), listing(2, 11, 1), listing(3, 11, 1)], raw, details, { now: new Date(at(13)) });
    assert.deepStrictEqual(r.rawAds, [{ id: 1, attr: {}, price: { grossAmount: 28500 }, seenAt: at(11) }]);
    assert.deepStrictEqual([r.details[2], r.details[3]], [{ gone: true, goneAt: at(12) }, { id: 3, fetchedAt: at(12) }]);
    assert.deepStrictEqual(r.counts.detailPages, 1);
  });

  await test('a listing unseen for 14 days expires, old captures are not folded back, ads without seenAt get 14 days from now', () => {
    const records = [{ capturedAt: '2026-12-01T10:00:00.000Z', url: SEARCH_URL, kind: 'search', ads: [{ id: 1, attr: {} }, { id: 2, attr: {} }] },
      { capturedAt: '2026-12-10T10:00:00.000Z', url: SEARCH_URL, kind: 'search', ads: [{ id: 2, attr: {} }] }];
    const scraped = [{ id: 3, attr: {}, seenAt: '2026-11-01T01:00:00.000Z' }, { id: 4, attr: {} }];
    const at = (iso) => Captures.fold(records, scraped, {}, { now: new Date(iso) });
    const early = at('2026-12-14T09:00:00.000Z');
    assert.deepStrictEqual([early.rawAds.map((a) => a.id), early.counts.expired, early.counts.stamped], [[4, 1, 2], 1, 1]);
    assert.strictEqual(early.rawAds[0].seenAt, '2026-12-14T09:00:00.000Z');
    const later = Captures.fold([], early.rawAds, {}, { now: new Date('2026-12-16T09:00:00.000Z') }); // id 1 last seen 15 days ago
    assert.deepStrictEqual([later.rawAds.map((a) => a.id), later.counts.expired], [[4, 2], 1]);
    assert.deepStrictEqual(at('2026-12-16T09:00:00.000Z').rawAds.map((a) => a.id), [4, 2]);
  });

  await test('a long block without browsing expires nothing; expiry resumes once most of the market is seen again', () => {
    const market = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, attr: {}, seenAt: '2026-12-01T02:00:00.000Z' }));
    const now = new Date('2026-12-30T12:00:00.000Z'); // four weeks of 403s, nobody browsing
    const blocked = Captures.fold([], market, {}, { now });
    assert.deepStrictEqual([blocked.rawAds.length, blocked.counts.expired, blocked.counts.expiryHeld], [100, 0, 100]);
    const glance = { capturedAt: '2026-12-30T10:00:00.000Z', url: SEARCH_URL, kind: 'search', ads: market.slice(0, 20).map(({ id }) => ({ id, attr: {} })) };
    const browsed = Captures.fold([glance], market, {}, { now }); // a short look: 20 of 100 seen
    assert.deepStrictEqual([browsed.rawAds.length, browsed.counts.expired, browsed.counts.expiryHeld], [100, 0, 80]);
    const sweep = { ...glance, ads: market.slice(0, 60).map(({ id }) => ({ id, attr: {} })) };
    const swept = Captures.fold([sweep], market, {}, { now }); // most of the market seen again
    assert.deepStrictEqual([swept.rawAds.length, swept.counts.expired, swept.counts.expiryHeld], [60, 40, 0]);
  });

  await test('only page 1 of all Teslas newest-first counts as the new-arrivals order', () => {
    const base = 'https://suchen.mobile.de/fahrzeuge/search.html?dam=false&isSearchRequest=true&ms=135%3B%3B%3B&ref=srp&sb=doc&od=down&vc=Car';
    assert.deepStrictEqual([
      base, `${base}&pageNumber=1`, `${base}&pageNumber=2`, base.replace('ms=135%3B%3B%3B', 'ms=135%3B2%3B%3B'),
      `${base}&p=%3A30000`, `${base}&fr=2021%3A`, base.replace('dam=false', 'dam=true'), base.replace('od=down', 'od=up'), 'not a url',
    ].map(Captures.isAllNewestFirst), [true, true, false, false, false, false, false, false, false]);
  });

  await test('a captured newest-first page becomes the new-arrivals order when it is newer than value-newest\'s', () => {
    const rec = (url, day) => ({ capturedAt: `${day}T20:00:00.000Z`, url, kind: 'search', ads: [{ id: 8, attr: {} }, { id: 6, attr: {} }] });
    const now = new Date('2026-12-18T12:00:00.000Z');
    assert.deepStrictEqual(Captures.fold([rec(NEWEST_URL, '2026-12-17')], [], {}, { now, newestFetchedAt: '2026-12-16' }).newest,
      { fetchedAt: '2026-12-17', ids: [8, 6] });
    assert.strictEqual(Captures.fold([rec(NEWEST_URL, '2026-12-17')], [], {}, { now, newestFetchedAt: '2026-12-17' }).newest, null);
    assert.strictEqual(Captures.fold([rec(SEARCH_URL, '2026-12-17')], [], {}, { now, newestFetchedAt: '' }).newest, null);
  });

  await test('capture files older than 14 days are pruned and not read; a cut-off line never swallows the next one', () => {
    const dir = tmp();
    for (const day of ['2026-11-20', '2026-12-03', '2026-12-04', '2026-12-17']) fs.writeFileSync(path.join(dir, `${day}.jsonl`), '');
    fs.writeFileSync(path.join(dir, 'notes.txt'), '');
    const now = new Date('2026-12-18T12:00:00');
    assert.deepStrictEqual(Captures.prune(dir, now), ['2026-11-20.jsonl', '2026-12-03.jsonl']);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['2026-12-04.jsonl', '2026-12-17.jsonl', 'notes.txt']);
    fs.writeFileSync(path.join(dir, '2026-12-17.jsonl'), '{"capturedAt":"2026-12-17T10:00:00.000Z","kind":"sea');
    Captures.append(dir, { capturedAt: '2026-12-17T11:00:00.000Z', kind: 'listing', ad: { id: 5 } });
    assert.deepStrictEqual(Captures.readRecent(dir, now).map((r) => r.ad.id), [5]);
  });

  await test('only Tailscale and this machine may reach the endpoint, and only the extension (or local curl) may write', () => {
    assert.deepStrictEqual(
      ['100.75.11.36', '::ffff:100.64.0.1', '100.127.255.254', '127.0.0.1', '100.128.0.1', '100.63.0.1', '192.168.1.5', '::ffff:10.0.0.2', undefined]
        .map(Captures.fromTailnet),
      [true, true, true, true, false, false, false, false, false]);
    const ext = Captures.EXTENSION_ORIGIN;
    assert.deepStrictEqual([
      [ext, '100.80.1.2'], [ext, '127.0.0.1'], [undefined, '127.0.0.1'], [undefined, '::ffff:127.0.0.1'],
      [undefined, '100.80.1.2'], ['https://evil.example', '127.0.0.1'], ['chrome-extension://someotherextensionid', '100.80.1.2'], ['null', '127.0.0.1'],
    ].map(([origin, ip]) => Captures.allowedWriter(origin, ip)), [true, true, true, true, false, false, false, false]);
  });

  await test('the extension id the server trusts is the one the manifest key pins', () => {
    const { key } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
    const hex = crypto.createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
    const id = [...hex].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
    assert.strictEqual(`chrome-extension://${id}`, Captures.EXTENSION_ORIGIN);
  });

  await test('end to end: the server stores posted pages, survives bad ones, and the nightly folds them into raw_ads', async () => {
    const dir = tmp();
    const port = 18500 + Math.floor(Math.random() * 1000);
    const server = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'web', 'serve.js')], {
        env: { ...process.env, KURSWERT_DATA: dir, HOST: '127.0.0.1', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.once('data', () => resolve(child));
      child.once('exit', (code) => reject(new Error(`server exited ${code}`)));
    });
    let exited = false;
    server.once('exit', () => { exited = true; });
    try {
      const url = `http://127.0.0.1:${port}/api/capture`;
      const post = (body, origin = Captures.EXTENSION_ORIGIN) => fetch(url, {
        method: 'POST', headers: origin ? { Origin: origin } : {}, body: typeof body === 'string' ? body : JSON.stringify(body),
      }).then(async (r) => [r.status, await r.json()]);
      assert.deepStrictEqual(await post(payload('mobile-search.html', NEWEST_URL)), [200, { kind: 'search', listings: 2, today: 2 }]);
      assert.deepStrictEqual(await post(payload('mobile-search.html', SEARCH_URL), null), [200, { kind: 'search', listings: 2, today: 2 }]);
      assert.deepStrictEqual(await post(payload('mobile-listing.html', LISTING_URL)), [200, { kind: 'listing', listings: 1, today: 3 }]);
      assert.deepStrictEqual(await post(payload('mobile-search.html', SEARCH_URL), 'https://evil.example'),
        [403, { error: 'captures are accepted from the Kurswert extension only' }]);
      assert.deepStrictEqual(await post({ url: SEARCH_URL, flight: searchFlight([null, { id: {} }]) }), [422, { error: 'no listing data on this page' }]);
      assert.deepStrictEqual(await post({ url: SEARCH_URL, flight: searchFlight([rawListing({ attr: { ml: 48120 } })]) }), [422, { error: 'no Tesla listings on this page' }]);
      assert.deepStrictEqual(await post({ url: SEARCH_URL, flight: searchFlight([rawListing({ make: { localized: 'BMW' } })]) }), [422, { error: 'no Tesla listings on this page' }]);
      assert.deepStrictEqual(await post('not json'), [400, { error: 'body must be JSON' }]);
      assert.deepStrictEqual(await post('null'), [422, { error: 'url must be a mobile.de page' }]);
      assert.deepStrictEqual(await fetch(`http://127.0.0.1:${port}/%E0%A4%A`).then((r) => r.status), 500);
      // past the limit the server answers 413 and drops the connection instead of reading on
      const big = await new Promise((resolve) => {
        const req = http.request(url, { method: 'POST', headers: { Origin: Captures.EXTENSION_ORIGIN, 'Content-Length': Captures.MAX_BYTES + 1 } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c)).on('end', () => resolve([res.statusCode, JSON.parse(body)]));
        });
        req.on('error', () => null);
        req.write('x'.repeat(64 * 1024));
      });
      assert.deepStrictEqual(big, [413, { error: `capture over ${Captures.MAX_BYTES} bytes` }]);
      assert.deepStrictEqual(await fetch(url).then((r) => r.json()), { today: 3 });
      assert.strictEqual(exited, false, 'the dashboard is still running');
    } finally {
      await new Promise((r) => { if (exited) r(); else { server.once('exit', r); server.kill(); } });
    }
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'pricing', 'nightly.js'), '--only=captures'], {
      env: { ...process.env, KURSWERT_DATA: dir }, encoding: 'utf8',
    });
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(fs.readFileSync(path.join(dir, 'nightly.log'), 'utf8'),
      /mobile\.de: 2 listings from captures \(2 new, 0 refreshed\), 1 listing pages, 0 listings expired after 14 days unseen, from 3 captured pages in the last 14 days; new-arrivals order from a captured newest-first page \(2 cars\)/);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'raw_ads.json'), 'utf8'));
    assert.deepStrictEqual(raw.map((a) => a.id), [445566001, 445566002]);
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'raw_details.json'), 'utf8'))), ['445566003']);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'newest_ids.json'), 'utf8')).ids, [445566001, 445566002]);
  });

  console.log(`\n${passed} passed`);
})();
