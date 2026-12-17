// Browsing a marketplace the way a person does: one visible Chrome with one
// profile per site, kept between runs (cookies, consent, history), a single
// tab, a visit to the start page first, several seconds per page with longer
// breaks now and then, and no more pages per day than a person clicking
// through the listings into a spreadsheet would open.
//
// When the site pushes back (403, 429, a challenge or a page without listing
// data) we stop for the day and record it in site_sessions.json: no retries
// with fresh profiles, no backoff loops. The scripts keep what they have and
// resume from their checkpoints next run. See LEARNINGS.md.
const { chromium } = require('playwright');
const path = require('path');
const { DATA, dataFile } = require('./paths');
const sessions = require('./site_session');

const SITES = {
  'mobile.de': {
    start: 'https://www.mobile.de/',
    pause: [6000, 14000],
    breakEvery: [10, 20],
    breakMs: [45000, 120000],
    pagesPerDay: Number(process.env.MOBILE_PAGES_PER_DAY || 100),
  },
  autoscout24: {
    start: 'https://www.autoscout24.de/',
    pause: [3000, 6000],
    breakEvery: null,
    pagesPerDay: Number(process.env.AS24_PAGES_PER_DAY || Infinity),
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const between = ([lo, hi]) => lo + Math.random() * (hi - lo);

class SiteStop extends Error {
  constructor(message, blocked) {
    super(message);
    this.blocked = blocked;
  }
}

async function openSite(site) {
  const cfg = SITES[site];
  const state = sessions.today(site);
  if (state.stopped) throw new SiteStop(`stopped earlier today (${state.stopped.reason}), resuming tomorrow`, true);
  if (state.pages >= cfg.pagesPerDay) throw new SiteStop(`page budget for today used (${state.pages}/${cfg.pagesPerDay}), resuming tomorrow`, false);

  const ctx = await chromium.launchPersistentContext(path.join(DATA, 'browser', site), {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1400, height: 900 },
    locale: 'de-DE',
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  let pagesThisRun = 0;
  let nextBreak = cfg.breakEvery && Math.round(between(cfg.breakEvery));

  const stop = async (reason, url) => {
    const shot = dataFile(`fail-${site}-${Date.now()}.png`);
    await page.screenshot({ path: shot }).catch(() => null);
    state.stopped = { at: new Date().toISOString(), reason, url, screenshot: shot };
    sessions.save(site, state);
    return new SiteStop(`${reason} on ${url}: stopping ${site} for today, resuming tomorrow (screenshot ${shot})`, true);
  };

  // a page load as a person makes it: pause first, count it against the day
  const load = async (url) => {
    if (state.pages >= cfg.pagesPerDay) throw new SiteStop(`page budget for today used (${state.pages}/${cfg.pagesPerDay}), resuming tomorrow`, false);
    if (pagesThisRun > 0) {
      if (nextBreak && pagesThisRun >= nextBreak) {
        const ms = between(cfg.breakMs);
        console.log(`  (break ${Math.round(ms / 1000)}s)`);
        await sleep(ms);
        nextBreak = pagesThisRun + Math.round(between(cfg.breakEvery));
      } else {
        await sleep(between(cfg.pause));
      }
    }
    pagesThisRun++;
    state.pages++;
    sessions.save(site, state);
    let resp;
    try {
      resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (e) {
      console.log(`  nav error: ${e.message.split('\n')[0]}, trying once more`);
      await sleep(between(cfg.pause));
      resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null);
      if (!resp) throw await stop('page did not load twice', url);
    }
    let status = resp.status();
    if (status === 403 || status === 429) {
      // single 403s (6.11., 12.11.) cleared after one reload 30s later, as a person would try
      console.log(`  HTTP ${status}, reloading once in 30s`);
      await sleep(30000);
      state.pages++;
      sessions.save(site, state);
      status = (await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null))?.status() ?? 0;
      if (status === 403 || status === 429) throw await stop(`HTTP ${status}`, url);
      if (status === 0) throw await stop('page did not load after a 403', url);
    }
    return status;
  };

  // Load url and return what extractFn (run in the page) finds once truthy.
  async function visit(url, extractFn) {
    const status = await load(url);
    // 410 Gone / 404 = listing removed (sold/deleted): the caller marks it gone
    if (status === 410 || status === 404) {
      const err = new Error(`gone:${status}`);
      err.gone = true;
      throw err;
    }
    if (status !== 200) throw await stop(`HTTP ${status}`, url);
    await page.waitForFunction(extractFn, { timeout: 20000 }).catch(() => null);
    const result = await page.evaluate(extractFn);
    if (result) return result;
    const title = await page.title().catch(() => '?');
    throw await stop(`no listing data (title "${title}")`, url);
  }

  try {
    await load(cfg.start);
    // the consent banner, answered once like a visitor does; the profile keeps it
    await page.getByRole('button', { name: /^(Einverstanden|Alle akzeptieren)$/i }).first()
      .click({ timeout: 5000 }).catch(() => null);
  } catch (e) {
    await ctx.close().catch(() => null);
    throw e;
  }
  console.log(`  (${site}: browser ready, ${state.pages}/${cfg.pagesPerDay} pages used today)`);
  return { visit, close: () => ctx.close().catch(() => null) };
}

// Runs work(visit) in a session on site. A SiteStop ends the work cleanly: the
// script's own finally saves its checkpoint, and a block exits BLOCKED_EXIT so
// the nightly moves on to the other sources.
async function runOnSite(site, work) {
  let session;
  try {
    session = await openSite(site);
    await work(session.visit);
  } catch (e) {
    if (!(e instanceof SiteStop)) throw e;
    console.log(`${site}: ${e.message}`);
    if (e.blocked) process.exitCode = sessions.BLOCKED_EXIT;
  } finally {
    await session?.close();
  }
}

module.exports = { runOnSite, SiteStop };
