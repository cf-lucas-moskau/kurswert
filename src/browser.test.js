// Tests for browser.js against a fake Chrome: what each page outcome does to
// the run, the day's budget and the site's stop flag. Run: node src/browser.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.KURSWERT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'kurswert-browser-'));
process.env.MOBILE_PAGES_PER_DAY = '6';
const { openSite, runOnSite, SiteStop } = require('./browser');
const sessions = require('./site_session');

let passed = 0;
async function test(name, fn) {
  fs.rmSync(path.join(process.env.KURSWERT_DATA, 'site_sessions.json'), { force: true });
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}\n      ${e.stack}`);
    process.exitCode = 1;
  }
}

const START = 'https://www.mobile.de/';
// A fake Chrome. replies[url] is the list of answers to successive loads:
// a status, 'timeout', or { status, data, title, app }. Unlisted urls answer
// 200 with data. app: whether the page is the site's own (rendered its app).
// Tests pass 'e' as the extractor; any other expression is the app check.
function fakeChrome(replies = {}) {
  const loads = [];
  const sleeps = [];
  let current = {};
  const page = {
    goto: async (url) => {
      loads.push(url);
      const next = replies[url]?.shift() ?? { status: 200, data: { url } };
      if (next === 'timeout') throw new Error('Timeout 60000ms exceeded');
      current = typeof next === 'number' ? { status: next } : next;
      return { status: () => current.status };
    },
    waitForFunction: async () => null,
    evaluate: async (expr) => (expr === 'e' ? current.data ?? null : current.app ?? true),
    title: async () => current.title ?? 'mobile.de',
    screenshot: async () => null,
    getByRole: () => ({ first: () => ({ click: async () => null }) }),
  };
  const chrome = {
    loads, sleeps, launched: 0, closed: 0,
    launch: async () => { chrome.launched++; return { pages: () => [page], newPage: async () => page, close: async () => { chrome.closed++; } }; },
    sleep: async (ms) => { sleeps.push(ms); },
  };
  return chrome;
}
const open = (chrome, opts) => openSite('mobile.de', { launch: chrome.launch, sleep: chrome.sleep, ...opts });
const rejects = async (promise) => {
  try { await promise; } catch (e) { return e; }
  throw new Error('expected a rejection');
};

(async () => {
  await test('pages are counted against the day and the budget ends the run without blocking the site', async () => {
    const chrome = fakeChrome();
    const { visit } = await open(chrome);
    for (let i = 1; i <= 5; i++) assert.deepStrictEqual(await visit(`https://x/${i}`, 'e'), { url: `https://x/${i}` });
    const stop = await rejects(visit('https://x/6', 'e'));
    assert.ok(stop instanceof SiteStop);
    assert.deepStrictEqual([stop.blocked, stop.message], [false, 'page budget for this run used (6/6 pages today), resuming tomorrow']);
    assert.deepStrictEqual([chrome.loads.length, sessions.today('mobile.de').pages, sessions.today('mobile.de').stopped], [6, 6, null]);
    const next = await rejects(open(fakeChrome()));
    assert.deepStrictEqual([next.blocked, next.message], [false, 'page budget for this run used (6/6 pages today), resuming tomorrow']);
  });

  await test('a 403 that clears on one reload 30s later returns the page', async () => {
    const chrome = fakeChrome({ 'https://x/a': [403, { status: 200, data: { ok: 1 } }] });
    const { visit } = await open(chrome);
    assert.deepStrictEqual(await visit('https://x/a', 'e'), { ok: 1 });
    assert.deepStrictEqual([chrome.loads, chrome.sleeps.at(-1), sessions.today('mobile.de').pages], [[START, 'https://x/a', 'https://x/a'], 30000, 3]);
    assert.strictEqual(sessions.today('mobile.de').stopped, null);
  });

  await test('a 403 that survives the reload stops the site for the day, for every later process too', async () => {
    const chrome = fakeChrome({ 'https://x/a': [403, 403] });
    const { visit } = await open(chrome);
    const stop = await rejects(visit('https://x/a', 'e'));
    assert.strictEqual(stop.blocked, true);
    assert.deepStrictEqual(
      [sessions.today('mobile.de').stopped.reason, sessions.today('mobile.de').stopped.url, sessions.today('mobile.de').pages],
      ['HTTP 403', 'https://x/a', 3]);
    const later = fakeChrome();
    const again = await rejects(open(later));
    assert.deepStrictEqual([again.blocked, again.message, later.launched], [true, 'stopped today (HTTP 403), resuming tomorrow', 0]);
  });

  await test('a stop recorded by another process ends this one at its next page', async () => {
    const chrome = fakeChrome();
    const { visit } = await open(chrome);
    sessions.update('mobile.de', (s) => ({ ...s, pages: s.pages + 2, stopped: { reason: 'HTTP 429' } }));
    const stop = await rejects(visit('https://x/a', 'e'));
    assert.deepStrictEqual([stop.blocked, chrome.loads, sessions.today('mobile.de').pages], [true, [START], 3]);
  });

  await test('the site\'s own page without data throws noData; two 5xx only skip the page; neither stops the site', async () => {
    const chrome = fakeChrome({
      'https://x/empty': [{ status: 200, title: 'Tesla Model 3 - nicht mehr verfügbar' }],
      'https://x/5xx': [503, 502],
      'https://x/once': [500, { status: 200, data: { ok: 2 } }],
    });
    const { visit } = await open(chrome);
    const empty = await rejects(visit('https://x/empty', 'e'));
    assert.deepStrictEqual([empty.noData, empty instanceof SiteStop], [true, false]);
    assert.strictEqual(await visit('https://x/5xx', 'e'), null);
    assert.deepStrictEqual(await visit('https://x/once', 'e'), { ok: 2 });
    assert.deepStrictEqual(sessions.today('mobile.de'), { day: new Date().toLocaleDateString('sv-SE'), pages: 6, stopped: null });
  });

  await test('a 200 that isn\'t the site\'s own page stops the site as a soft block, whatever its title', async () => {
    for (const [reply, title] of [[{ status: 200, title: 'mobile.de', app: false }, 'mobile.de'], [{ status: 200, title: 'Access denied' }, 'Access denied']]) {
      fs.rmSync(path.join(process.env.KURSWERT_DATA, 'site_sessions.json'), { force: true });
      const chrome = fakeChrome({ 'https://x/a': [reply] });
      const stop = await rejects((await open(chrome)).visit('https://x/a', 'e'));
      assert.deepStrictEqual([stop.blocked, sessions.today('mobile.de').stopped.reason], [true, `soft block: 200 without the site's page ("${title}")`]);
    }
  });

  await test('404 and 410 throw gone; a timeout is retried once', async () => {
    const chrome = fakeChrome({ 'https://x/sold': [410], 'https://x/slow': ['timeout', { status: 200, data: { ok: 3 } }] });
    const { visit } = await open(chrome);
    const gone = await rejects(visit('https://x/sold', 'e'));
    assert.deepStrictEqual([gone.gone, gone.message], [true, 'gone:410']);
    assert.deepStrictEqual(await visit('https://x/slow', 'e'), { ok: 3 });
    assert.strictEqual(sessions.today('mobile.de').pages, 4);
  });

  await test('a retry is a page like any other: it never goes past the budget', async () => {
    const chrome = fakeChrome({ 'https://x/5': [403] });
    const { visit } = await open(chrome);
    for (let i = 1; i <= 4; i++) await visit(`https://x/${i}`, 'e');
    const stop = await rejects(visit('https://x/5', 'e'));
    assert.deepStrictEqual([stop.blocked, chrome.loads.length, sessions.today('mobile.de').pages], [false, 6, 6]);
  });

  await test('a reserve leaves pages of the day for later steps, but never more than half', async () => {
    const chrome = fakeChrome();
    const { visit } = await open(chrome, { reserve: 2 });
    for (let i = 1; i <= 3; i++) await visit(`https://x/${i}`, 'e');
    const stop = await rejects(visit('https://x/4', 'e'));
    assert.deepStrictEqual([stop.message, sessions.today('mobile.de').pages], ['page budget for this run used (4/4 pages today), resuming tomorrow', 4]);
    fs.rmSync(path.join(process.env.KURSWERT_DATA, 'site_sessions.json'));
    const big = await open(fakeChrome(), { reserve: 40 }); // more than the 6-page day
    await big.visit('https://x/1', 'e');
    await big.visit('https://x/2', 'e');
    assert.strictEqual((await rejects(big.visit('https://x/3', 'e'))).message, 'page budget for this run used (3/3 pages today), resuming tomorrow');
  });

  await test('two processes writing the session at once both get counted', async () => {
    const { spawn } = require('child_process');
    const script = `const s = require(${JSON.stringify(path.join(__dirname, 'site_session.js'))});
      for (let i = 0; i < 200; i++) s.update('autoscout24', (x) => ({ ...x, pages: x.pages + 1 }));`;
    const run = () => new Promise((resolve, reject) => spawn(process.execPath, ['-e', script], { env: process.env, stdio: 'inherit' })
      .on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`)))));
    await Promise.all([run(), run(), run()]);
    assert.strictEqual(sessions.today('autoscout24').pages, 600);
  });

  await test('runOnSite exits 75 on a block, 0 on the budget, and always closes Chrome', async () => {
    const blocked = fakeChrome({ 'https://x/a': [403, 403] });
    let saved = false;
    await runOnSite('mobile.de', async (visit) => {
      try { await visit('https://x/a', 'e'); } finally { saved = true; }
    }, { launch: blocked.launch, sleep: blocked.sleep });
    assert.deepStrictEqual([process.exitCode, saved, blocked.closed], [75, true, 1]);
    process.exitCode = undefined;
    fs.rmSync(path.join(process.env.KURSWERT_DATA, 'site_sessions.json'));
    const budget = fakeChrome();
    await runOnSite('mobile.de', async (visit) => { for (;;) await visit('https://x/a', 'e'); }, { launch: budget.launch, sleep: budget.sleep });
    assert.deepStrictEqual([process.exitCode, budget.closed, budget.loads.length], [undefined, 1, 6]);
  });

  console.log(`\n${passed} passed`);
})();
