// Browsing a marketplace the way a person does: one visible Chrome with one
// profile per site, kept between runs (cookies, consent, history), a single
// tab, a visit to the start page first, several seconds per page with longer
// breaks now and then, and no more pages per day than a person clicking
// through the listings into a spreadsheet would open.
//
// What a page load can come to:
//   data      what extractFn read from the page
//   null      transient: 5xx or no response, twice. Skip it, try again later.
//   noData    thrown with .noData: the site's own page (its app rendered) but
//             without listing data, e.g. a removed ad answered with 200
//   gone      404/410, thrown with .gone: the listing was removed
//   SiteStop  403/429 after one reload, or a soft block (a 200 that isn't the
//             site's own page, or a challenge title): the site is stopped for
//             the day in site_sessions.json (blocked); or the day's page
//             budget is used (not blocked). No new profiles, no backoff
//             loops. See LEARNINGS.md.
const { chromium } = require('playwright');
const path = require('path');
const { DATA, dataFile } = require('./paths');
const sessions = require('./site_session');

const SITES = {
  'mobile.de': {
    start: 'https://www.mobile.de/',
    appPage: `[...document.querySelectorAll('script:not([src])')].some((s) => s.textContent.startsWith('self.__next_f.push('))`,
    pause: [6000, 14000],
    breakEvery: [10, 20],
    breakMs: [45000, 120000],
    pagesPerDay: Number(process.env.MOBILE_PAGES_PER_DAY || 100),
  },
  autoscout24: {
    start: 'https://www.autoscout24.de/',
    appPage: `Boolean(document.getElementById('__NEXT_DATA__'))`,
    pause: [3000, 6000],
    breakEvery: null,
    pagesPerDay: Number(process.env.AS24_PAGES_PER_DAY || Infinity),
  },
};

const CHALLENGE = /zugriff verweigert|access denied|captcha|bist du ein mensch|are you a robot/i;
const RELOAD_AFTER_403_MS = 30000;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const between = ([lo, hi]) => lo + Math.random() * (hi - lo);

class SiteStop extends Error {
  constructor(message, blocked) {
    super(message);
    this.blocked = blocked;
  }
}

const launchChrome = (profileDir) => chromium.launchPersistentContext(profileDir, {
  channel: 'chrome',
  headless: false,
  viewport: { width: 1400, height: 900 },
  locale: 'de-DE',
});

// reserve: pages of today's budget this run leaves for later steps (at most half)
async function openSite(site, { reserve = 0, launch = launchChrome, sleep = wait } = {}) {
  const cfg = SITES[site];
  // a reserve never takes more than half the day, so a small budget still runs every step
  const limit = cfg.pagesPerDay - Math.min(reserve, Math.floor(cfg.pagesPerDay / 2));
  const check = (s) => {
    if (s.stopped) throw new SiteStop(`stopped today (${s.stopped.reason}), resuming tomorrow`, true);
    if (s.pages >= limit) throw new SiteStop(`page budget for this run used (${s.pages}/${limit} pages today), resuming tomorrow`, false);
  };
  check(sessions.today(site));

  const ctx = await launch(path.join(DATA, 'browser', site));
  const page = ctx.pages()[0] || (await ctx.newPage());
  let pagesThisRun = 0;
  let nextBreak = cfg.breakEvery && Math.round(between(cfg.breakEvery));

  const stop = async (reason, url) => {
    const shot = dataFile(`fail-${site}-${Date.now()}.png`);
    await page.screenshot({ path: shot }).catch(() => null);
    sessions.update(site, (s) => ({ ...s, stopped: { at: new Date().toISOString(), reason, url, screenshot: shot } }));
    return new SiteStop(`${reason} on ${url}: stopping ${site} for today, resuming tomorrow (screenshot ${shot})`, true);
  };

  // the pause a person takes before opening the next page
  const pace = () => {
    if (pagesThisRun === 0) return 0;
    if (nextBreak && pagesThisRun >= nextBreak) {
      nextBreak = pagesThisRun + Math.round(between(cfg.breakEvery));
      const ms = between(cfg.breakMs);
      console.log(`  (break ${Math.round(ms / 1000)}s)`);
      return ms;
    }
    return between(cfg.pause);
  };

  // one request: checked against today's stop flag and budget, then counted
  const request = async (url, pauseMs) => {
    sessions.update(site, (s) => (check(s), { ...s, pages: s.pages + 1 }));
    await sleep(pauseMs);
    pagesThisRun++;
    try {
      return (await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })).status();
    } catch (e) {
      console.log(`  nav error: ${e.message.split('\n')[0]}`);
      return 0;
    }
  };

  // a page load as a person makes it, with one more try as a person would
  async function load(url) {
    let status = await request(url, pace());
    if (status === 0 || status >= 500 || status === 403 || status === 429) {
      const denied = status === 403 || status === 429;
      console.log(`  ${status ? `HTTP ${status}` : 'no response'}, trying once more${denied ? ' in 30s' : ''}`);
      status = await request(url, denied ? RELOAD_AFTER_403_MS : between(cfg.pause));
    }
    if (status === 403 || status === 429) throw await stop(`HTTP ${status}`, url);
    return status;
  }

  async function visit(url, extractFn) {
    const status = await load(url);
    if (status === 410 || status === 404) {
      const err = new Error(`gone:${status}`);
      err.gone = true;
      throw err;
    }
    if (status !== 200) {
      console.log(`  ${status ? `HTTP ${status}` : 'no response'} twice, skipping ${url}`);
      return null;
    }
    await page.waitForFunction(extractFn, null, { timeout: 20000 }).catch(() => null);
    const result = await page.evaluate(extractFn).catch(() => null);
    if (result) return result;
    const title = await page.title().catch(() => '');
    // a bot interstitial doesn't render the site's own app, whatever its title
    const isApp = await page.evaluate(cfg.appPage).catch(() => false);
    if (CHALLENGE.test(title) || !isApp) throw await stop(`soft block: 200 without the site's page ("${title}")`, url);
    const err = new Error(`no listing data on ${url} (title "${title}")`);
    err.noData = true;
    throw err;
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
  console.log(`  (${site}: browser ready, ${sessions.today(site).pages}/${limit} pages used today)`);
  return { visit, close: () => ctx.close().catch(() => null) };
}

// Runs work(visit) in a session on site. A SiteStop ends the work cleanly: the
// script's own finally saves its checkpoint, and a block exits BLOCKED_EXIT so
// the nightly moves on to the other sources.
async function runOnSite(site, work, opts) {
  let session;
  try {
    session = await openSite(site, opts);
    await work(session.visit);
  } catch (e) {
    if (!(e instanceof SiteStop)) throw e;
    console.log(`${site}: ${e.message}`);
    if (e.blocked) process.exitCode = sessions.BLOCKED_EXIT;
  } finally {
    await session?.close();
  }
}

module.exports = { runOnSite, openSite, SiteStop };
