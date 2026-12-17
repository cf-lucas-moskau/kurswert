# Scraping mobile.de: what works and why

Written 2026-07-14 after successfully pulling all 1594 Tesla listings (1123 in Germany) into a CSV. Everything here was verified against the live site that day.

## The short version

mobile.de is protected by Akamai, but every classic search-results page and every detail page embeds its full data as JSON in `window.__INITIAL_STATE__`. So the winning approach is: drive real headed Chrome with Playwright, navigate like a normal visitor, and read the embedded JSON. No HTML parsing, no hidden API reverse-engineering.

## What gets blocked

Verified by trying each one:

1. curl gets 403 immediately, regardless of headers. Same for mobile.de's mobile JSON API (`m.mobile.de/svc/s/`).
2. Headless Chrome (including the Playwright MCP browser) gets 403 on the first request. Akamai fingerprints the browser.
3. Headed real Chrome (`channel: 'chrome'`, `headless: false`, fresh persistent profile, `--disable-blink-features=AutomationControlled`) passes cleanly.
4. But a passing session gets rate-limited after roughly 40 page loads: hard 403s that persist for at least 15 minutes on that session. The block is tied to the browser profile (cookies), not the IP. A brand-new profile directory passes again immediately, from the same IP, even on the exact URL that was just blocked.

Until Dec 2026 `src/browser.js` answered this by rotating to a fresh profile every 15 pages and on every block. That is dodging a rate limit, not using the site like a person, and it was removed.

**Update Dec 2026:** on 2026-12-16 at 01:50 UTC the nightly got a 403 on page 3 of the 35001:45000 segment, about 88 search pages into a run that matched the previous 50 nights in volume and pacing. Every fresh profile after that got 403 too: 7 rotations with backoff up to 210s, then a rerun that rotated through 8 more profiles on the very first URL, knocking for 35 minutes in all. Eight hours later a single fresh Playwright Chrome still got the 403 (`server: AkamaiGHost`) on the homepage. The earlier 403s in the log (6.11., 12.11.) were single ones that cleared after a 30s cooldown on the same profile, which is why `browser.js` still reloads a 403 once after 30s before stopping. The failure on 29.10. was unrelated (playwright missing from node_modules). Since then mobile.de refuses any Playwright-driven Chrome on the very first request, the homepage, with "Zugriff verweigert / Access denied" (Akamai, error ref shown on the page). Verified 2026-12-17 10:38 CET from the same IP within two minutes: Playwright + fresh profile + masking flag = 403; Playwright + no masking (`navigator.webdriver` true) = 403; plain Chrome started by hand with a fresh profile = homepage loads. The block is on the automated browser, not the IP or the pacing.

What `src/browser.js` does now, and what we deliberately do not do:

- One persistent profile per site in `<data>/browser/<site>`, kept between runs: cookies, consent, history.
- No `--disable-blink-features=AutomationControlled`: `navigator.webdriver` stays true, so the site can see it is automated. AutoScout24 serves it normally (verified 2026-12-17, 6 pages).
- One tab, start page first, 6-14s per page on mobile.de plus a 45-120s break every 10-20 pages.
- A daily page budget per site (`MOBILE_PAGES_PER_DAY`, default 100; `AS24_PAGES_PER_DAY`, default unlimited), shared by every script through `<data>/site_sessions.json`.
- On a 403 or 429 that survives one reload 30s later, or a soft block: screenshot to `<data>/fail-<site>-*.png`, mark the site stopped for the day, exit 75. No further retries, no new profiles. The nightly skips that site's remaining steps and carries on.
- A soft block is a 200 that is not the site's own page: mobile.de's pages carry inline `self.__next_f.push(` scripts, AutoScout24's a `#__NEXT_DATA__` tag, and a bot interstitial has neither, whatever its title says. A challenge-like title counts too.
- The site's own page without listing data (a removed ad answered with 200, say) is skipped. Details counts it toward gone (3 runs), but only once a real listing page in the same run shows the site answers normally; 5 such pages in a row are treated as a soft block and counted for nothing (`src/detail_misses.js`).
- A 5xx or timeout is tried once more, then skipped and never counted toward gone. The sweep ends that run and resumes at that page, moving past it after 3 runs. AutoScout24 records the page as skipped and goes on: it retries skipped pages at the end and still completes with up to 5 unreadable pages; an unfinished scrape resumes on later days and only starts over once it is 3 days old (`src/as24_plan.js`).
- Every request, retries included, is checked against the day's stop flag and budget first, and `site_sessions.json` is re-read and written atomically on every change, so a manual run next to the nightly adds up instead of overwriting.
- Out of bounds: proxies or IP rotation, stealth or fingerprint plugins, CAPTCHA solving, anything else that hides automation. If the site blocks the honest version, report it; don't escalate.

## The A/B test trap

Fresh profiles are randomly assigned to mobile.de's new search experience (title contains "PKW-Suche", breadcrumb "Meine Pkw-Suche", plus a GDPR consent wall). That page renders results client-side and does NOT expose `__INITIAL_STATE__.search`. It looks like a soft-block but is just an experiment bucket. Detection: HTTP 200 but no search state and title contains "PKW-Suche". Fix: rotate to a new profile, which rerolls the assignment. The classic experience has been the common bucket so far; a couple of rerolls always landed there.

**Update Oct 2026:** the new experience is now served to every profile, so rerolling no longer helps. The data is still in the HTML: the Next.js RSC flight payload sits in inline `<script>self.__next_f.push([1,"..."])</script>` tags. Search pages carry an object `{"numResultsTotal":N,"listings":[...],"pageNumber":P}` (same `attr` codes as before, price under `price.grs.amount`, titles only in the rendered card props next to each `listingId`). Detail pages carry the full ad as a `"listing":{...}` prop, with the seller description split into a separate text row referenced as `"$<id>"` (`<id>:T<hex byte length>,<text>`). Read the script tags, not the `self.__next_f` array: after hydration Next.js swaps `push` for a callback and later chunks never reach the array. `src/mobile_parse.js` maps both back to the classic shapes; the scrapers run it in the page, the dashboard server on pages captured by the browser extension.

## Where the data lives

Search results page (`suchen.mobile.de/fahrzeuge/search.html`):

```
window.__INITIAL_STATE__.search.srp.data.searchResults
  .numResultsTotal, .numPages, .page, .items[]
window.__INITIAL_STATE__.search.srp.data.aggregations
  .p = price percentiles (1/5/25/50/75/95/99) — used for auto-segmentation
```

Each item with an `id` is an ad (items without `id` are ad slots / banners). Ads carry: price (`price.grossAmount`), `attr` (zip, city, country, first registration `fr`, power `pw`, fuel `ft`, mileage `ml`, transmission `tr`, color `ecol`, battery `bc`, doors, seats, category), `contactInfo` (dealer name, phone, rating, seller type), `priceRating`, `make`, `model`, title/subtitle, image URLs.

Detail page (`suchen.mobile.de/fahrzeuge/details.html?id=<id>`):

```
window.__INITIAL_STATE__.search.vip.ads[<id>].data.ad
```

Much richer: `attributes` (full spec table incl. trim line, previous owners, plug types, interior, weight, HU), `features` (complete equipment list), `htmlDescription` (seller text), `contactInfo` with street address, `latLong`, opening hours and homepage, `galleryImages` (all image URLs), `batteryInformation`, `priceRating` with market price thresholds, `financePlan`.

## Pagination cap and price segmentation

The SRP paginates at most 50 pages (~20 ads per page), whatever the result count. To get everything above ~1000 results, split the search into price bands via the `p=min:max` URL param. `src/scrape.js` does this automatically: it reads the price percentiles from the first page's aggregations, builds 5 bands, and recursively halves any band that still exceeds ~900 results. Sorting by price ascending (`sb=p&od=up`) keeps the order stable while paginating; dedup by ad id handles the rest.

Useful URL params: `ms=135;;;` (make id; Tesla=135, model id goes in the second slot), `p=min:max` price band, `pageNumber=N`, `vc=Car`, `sb=p&od=up` sort. Make ids are embedded in the search page's makes list (`"i":135,"n":"Tesla"`).

Note: results include EU-wide inventory, not just Germany. Filter on the country column (`attr.cn === 'DE'`) if you want Germany only.

## Operational notes

- Both scrapers checkpoint after every page/ad and resume on rerun. Kill them freely.
- Expect a listing count drift of a few ads over a run (listings appear/disappear live).
- At human pace a mobile.de page costs ~15-20s on average including breaks, so the default 100-page day is about half an hour. A full sweep is ~100 search pages and spans about two nights next to value-newest and the new cars' detail pages (details leave 40 pages of the day for the sweep). The sweep never deletes: a car whose price moved into a band already done would look sold. The nightly's captures step drops any listing nobody has seen for 14 days instead, but only while at least half the listings were seen in those 14 days: a long block with nobody browsing never empties the dataset.
- Raw JSON is kept (`data/raw_ads.json`, `data/raw_details.json`) so CSV columns can be changed without re-scraping.
- Chrome windows are visible while scraping (headless gets blocked). Don't interact with them.

## How to refresh / extend

- Refresh listings: `rm data/raw_ads.json data/progress.json && npm run scrape && npm run csv`
- Refresh details for new listings only: `npm run details` (skips ids already in raw_details.json)
- Full detail refresh: `rm data/raw_details.json && npm run details`
- Another make: `MAKE_ID=3500 npm run scrape` (BMW). Everything else adapts automatically.
- More columns: edit `src/build_csv.js` / `src/build_details_csv.js` and rerun — no scraping needed.

## If it breaks

Check in this order: (1) screenshot in `fail-*.png` — is it a consent wall, a captcha, or a redesign? (2) Open a results page by hand: does the flight payload still carry `{"numResultsTotal"` and a listing page `"listing":{`? If not, `parseSrp` / `parseVip` in `src/mobile_parse.js` need the new shape; find it via DevTools. `src/browser.js` should survive a redesign untouched.
