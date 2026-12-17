// The full market refresh, in order, for an unattended nightly run:
//
//   npm run nightly               # run, or resume the last unfinished run
//   npm run nightly -- --fresh    # start over even if the last run is unfinished
//   npm run nightly -- --dry-run  # log the plan, run nothing, change nothing
//   npm run nightly -- --only=captures,train  # just these steps, outside the resumable run
//
// Resumable at two levels: each step's script checkpoints its own progress,
// and <data>/nightly_state.json records finished steps, so a rerun after a
// crash skips them (the resets in particular never run twice in one refresh).
// value-newest runs before details/label/train so the fresh arrivals it merges
// get vetted in the same pass. ANTHROPIC_API_KEY comes from the environment or
// <repo>/.env.local, so label runs via the API. Without it, label queues the unlabeled
// cars (see label.js); train marks them pendingLabel so they are shown but are
// never a deal until `npm run label-claude` has vetted them.
//
// Output goes to <data>/nightly.log, ending with a one-line summary.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DATA, dataFile } = require('../src/paths');
const Deal = require('../web/deal');
const { loadEnvLocal } = require('../src/env');
const { BLOCKED_EXIT, today: siteToday } = require('../src/site_session');

const ROOT = path.join(__dirname, '..');

// mobile.de first and within its daily page budget (src/browser.js): the
// freshest arrivals, then their detail pages, then whatever budget is left
// continues the multi-night sweep. A site that blocks us is skipped for the
// rest of the night; the other source, labeling and training still run.
const STEPS = [
  { name: 'value-newest', script: 'pricing/value_newest.js', site: 'mobile.de' },
  { name: 'details', script: 'src/fetch_details.js', site: 'mobile.de' },
  { name: 'scrape', script: 'src/scrape.js', site: 'mobile.de' },
  // the pages Lucas opened himself (extension/), whether or not mobile.de let us in
  { name: 'captures', script: 'pricing/fold_captures.js' },
  { name: 'reset-as24', reset: ['raw_ads_as24.json', 'progress_as24.json'] },
  { name: 'scrape-as24', script: 'src/scrape_autoscout.js', site: 'autoscout24' },
  { name: 'label', script: 'pricing/label.js' },
  { name: 'train', script: 'pricing/train.js' },
];

const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);

// Runs the steps not yet completed in the current run. exec(step) resolves to
// 'done', 'failed', or 'blocked' (the step's site stopped us). State is saved
// after every step when statePath is set.
async function runNightly({ steps, statePath, exec, log, fresh = false, now = () => new Date().toISOString() }) {
  let state = statePath ? readJson(statePath, null) : null;
  if (!state || state.finishedAt || fresh) state = { startedAt: now(), completed: [], blocked: {} };
  else log(`resuming run from ${state.startedAt}, done: ${state.completed.join(', ') || 'nothing'}`);
  state.blocked ||= {};
  const save = () => statePath && fs.writeFileSync(statePath, JSON.stringify(state, null, 1));
  save();
  for (const step of steps) {
    if (state.completed.includes(step.name)) continue;
    const blocked = step.site && state.blocked[step.site];
    if (blocked) {
      log(`step ${step.name}: skipped, ${step.site} blocked us earlier tonight`);
      blocked.push(step.name);
    } else {
      log(`step ${step.name}: start`);
      const result = await exec(step);
      if (result === 'failed') {
        log(`step ${step.name}: FAILED, rerun npm run nightly to resume here`);
        save();
        return { ok: false, state };
      }
      if (result === 'blocked') {
        state.blocked[step.site] = [step.name];
        log(`step ${step.name}: ${step.site} BLOCKED, partial results kept, skipping ${step.site} until tomorrow`);
      } else {
        log(`step ${step.name}: done`);
      }
    }
    state.completed.push(step.name);
    save();
  }
  state.finishedAt = now();
  save();
  return { ok: true, state };
}

// New cars = first seen since the run started; deals use the dashboard defaults.
function summarize({ listings, calibration, startedAt, queued, blocked = {} }) {
  const since = Date.parse(startedAt);
  const isNew = (l) => l.firstSeen && Date.parse(l.firstSeen) >= since;
  const terms = Deal.defaultTerms(calibration);
  const deals = listings.map((l) => Deal.withDeal(l, terms)).filter((l) => l.isDealNow);
  const newOn = (src) => listings.filter((l) => l.source === src && isNew(l)).length;
  const blocks = Object.entries(blocked).map(([site, names]) => `, ${site} BLOCKED (skipped ${names.join(', ')})`).join('');
  return `nightly ${startedAt.slice(0, 16)}: ${newOn('mobile.de')} new on mobile.de, ${newOn('autoscout24')} new on AutoScout24, ` +
    `${deals.length} deals (${deals.filter(isNew).length} among new cars), ${queued} cars queued for labeling${blocks}`;
}

function makeLogger(file) {
  return (line) => {
    const out = `[${new Date().toISOString()}] ${line}\n`;
    process.stdout.write(out);
    fs.appendFileSync(file, out);
  };
}

// one run at a time: a second nightly (or a manual one) would fight over the
// same Chrome profiles and data files
function acquireLock(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    process.kill(pid, 0);
    return false;
  } catch {}
  fs.writeFileSync(file, String(process.pid));
  return true;
}

function execStep(step, logFile) {
  if (step.reset) {
    for (const f of step.reset) fs.rmSync(dataFile(f), { force: true });
    return Promise.resolve('done');
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [step.script], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = fs.openSync(logFile, 'a');
    const tee = (chunk) => { process.stdout.write(chunk); fs.writeSync(out, chunk); };
    child.stdout.on('data', tee);
    child.stderr.on('data', tee);
    child.on('close', (code) => {
      fs.closeSync(out);
      resolve(code === 0 ? 'done' : step.site && code === BLOCKED_EXIT ? 'blocked' : 'failed');
    });
  });
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length).split(',');
  fs.mkdirSync(DATA, { recursive: true });
  const logFile = dataFile('nightly.log');
  const log = makeLogger(logFile);
  const lock = dataFile('nightly.lock');
  if (!dryRun && !acquireLock(lock)) {
    log('another nightly run is in progress, exiting');
    process.exit(1);
  }
  log(`nightly ${dryRun ? 'dry run' : 'start'}, data dir ${DATA}`);
  const fromEnvFile = loadEnvLocal();
  if (fromEnvFile.length) log(`loaded ${fromEnvFile.join(', ')} from .env.local`);
  if (!process.env.ANTHROPIC_API_KEY) log('no ANTHROPIC_API_KEY: label will queue new cars for npm run label-claude');
  // the dry run reads today's site state, so a site that already stopped us
  // shows up as blocked in the plan
  const dryExec = async (s) => {
    const stopped = s.site && siteToday(s.site).stopped;
    if (stopped) return log(`  would skip node ${s.script}: ${s.site} stopped us today (${stopped.reason})`), 'blocked';
    log(`  would ${s.reset ? `delete ${s.reset.join(', ')}` : `run node ${s.script}`}`);
    return 'done';
  };
  const exec = dryRun ? dryExec : (s) => execStep(s, logFile);
  const { ok, state } = await runNightly({
    steps: only ? STEPS.filter((s) => only.includes(s.name)) : STEPS,
    exec, log, fresh: process.argv.includes('--fresh'),
    statePath: dryRun || only ? null : dataFile('nightly_state.json'),
  });
  if (!dryRun) fs.rmSync(lock, { force: true });
  if (!ok) process.exit(1);
  const { listings = [], calibration = null } = readJson(dataFile('valuations.json'), {});
  log(summarize({ listings, calibration, startedAt: state.startedAt, queued: readJson(dataFile('label_queue.json'), []).length, blocked: state.blocked }));
}

if (require.main === module) main();

module.exports = { STEPS, runNightly, summarize };
