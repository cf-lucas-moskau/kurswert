// Per-site state for one calendar day, shared by every scraper process that
// day through <data>/site_sessions.json: how many pages were opened, and
// whether the site stopped us (403, challenge, no data). value-newest, details
// and the sweep together stay within the day's page budget, and a block in one
// of them stops the others until tomorrow. Pure fs, so the nightly can read it
// without loading Playwright.
const fs = require('fs');
const { dataFile } = require('./paths');

// exit code of a scraper the site stopped; the nightly skips the rest of that site
const BLOCKED_EXIT = 75;

const day = (now = new Date()) => now.toLocaleDateString('sv-SE'); // local YYYY-MM-DD

function readAll() {
  const file = dataFile('site_sessions.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

function today(site, now = new Date()) {
  const s = readAll()[site];
  return s?.day === day(now) ? s : { day: day(now), pages: 0, stopped: null };
}

function save(site, state) {
  const all = readAll();
  all[site] = state;
  fs.writeFileSync(dataFile('site_sessions.json'), JSON.stringify(all, null, 1));
}

module.exports = { BLOCKED_EXIT, today, save };
