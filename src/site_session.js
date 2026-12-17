// Per-site state for one calendar day, shared by every scraper process that
// day through <data>/site_sessions.json: how many pages were opened, and
// whether the site stopped us (403 or a challenge page). value-newest, details
// and the sweep together stay within the day's page budget, and a block in one
// of them stops the others until tomorrow. Pure fs, so the nightly can read it
// without loading Playwright.
//
// Every change re-reads the file and writes it back atomically, so two
// processes (a manual run next to the nightly) add up their pages instead of
// overwriting each other, and each sees a stop the other recorded.
const fs = require('fs');
const { dataFile } = require('./paths');
const { writeFileAtomic } = require('./write_atomic');

// exit code of a scraper the site stopped; the nightly skips the rest of that site
const BLOCKED_EXIT = 75;

const day = (now = new Date()) => now.toLocaleDateString('sv-SE'); // local YYYY-MM-DD

function readAll() {
  try {
    return JSON.parse(fs.readFileSync(dataFile('site_sessions.json'), 'utf8'));
  } catch {
    return {}; // missing, or unreadable from before writes were atomic
  }
}

function today(site, now = new Date()) {
  const s = readAll()[site];
  return s?.day === day(now) ? s : { day: day(now), pages: 0, stopped: null };
}

// applies change(todayState) -> newState and returns the new state
function update(site, change, now = new Date()) {
  const all = readAll();
  const cur = all[site]?.day === day(now) ? all[site] : { day: day(now), pages: 0, stopped: null };
  all[site] = change(cur);
  writeFileAtomic(dataFile('site_sessions.json'), JSON.stringify(all, null, 1));
  return all[site];
}

module.exports = { BLOCKED_EXIT, today, update };
