// Tests for the scrapers' checkpoint decisions: when a detail page that keeps
// coming back without the listing counts as gone, and when the AutoScout24
// scrape starts over, resumes, or may replace raw_ads_as24.json.
// Run: node src/checkpoints.test.js
const assert = require('assert');
const { missTracker } = require('./detail_misses');
const { planRun, canComplete } = require('./as24_plan');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}\n      ${e.message}`);
    process.exitCode = 1;
  }
}

// one run of the details step: pages is a list of [id, 'found' | 'noData'];
// returns the ids marked gone, or 'softBlock'
function run(misses, pages) {
  const t = missTracker(misses);
  const gone = [];
  for (const [id, outcome] of pages) {
    if (outcome === 'found') gone.push(...t.found(id));
    else if (t.noData(id).softBlock) return 'softBlock';
  }
  return [...gone, ...t.end()];
}

test('a listing missing in 3 runs, each among real pages, counts as gone', () => {
  const misses = {};
  assert.deepStrictEqual(run(misses, [[1, 'noData'], [2, 'found']]), []);
  assert.deepStrictEqual(run(misses, [[1, 'noData'], [3, 'found']]), []);
  assert.deepStrictEqual(misses, { 1: 2 });
  assert.deepStrictEqual(run(misses, [[1, 'noData'], [4, 'found']]), [1]);
  assert.deepStrictEqual(misses, {});
});

test('a listing that shows up again starts counting from zero', () => {
  const misses = { 1: 2 };
  assert.deepStrictEqual(run(misses, [[1, 'found']]), []);
  assert.deepStrictEqual(misses, {});
});

test('5 misses in a row are a soft block: nothing counted, nothing gone', () => {
  const misses = { 1: 2, 2: 2 };
  assert.strictEqual(run(misses, [[9, 'found'], [1, 'noData'], [2, 'noData'], [3, 'noData'], [4, 'noData'], [5, 'noData']]), 'softBlock');
  assert.deepStrictEqual(misses, { 1: 2, 2: 2 });
});

test('a run the site cut short (403) counts none of its trailing misses', () => {
  const misses = { 1: 2 };
  const t = missTracker(misses);
  t.noData(1);
  t.noData(2);
  t.rollback();
  assert.deepStrictEqual(misses, { 1: 2 });
});

test('a run that ends normally trusts its trailing misses', () => {
  const misses = { 1: 2 };
  assert.deepStrictEqual(run(misses, [[1, 'noData'], [2, 'noData']]), [1]);
  assert.deepStrictEqual(misses, { 2: 1 });
});

const fresh = (day) => ({ action: 'fresh', progress: { day, segments: {}, skipped: [] } });

test('AutoScout24: a new scrape after a complete one on an earlier day, none on the same day', () => {
  const done = { day: '2026-12-17', segments: { '0:20000': { done: true } }, skipped: [], done: true };
  assert.deepStrictEqual(planRun(done, '2026-12-18'), fresh('2026-12-18'));
  assert.deepStrictEqual(planRun(done, '2026-12-17').action, 'skip');
  assert.deepStrictEqual(planRun(undefined, '2026-12-18'), fresh('2026-12-18'));
  assert.deepStrictEqual(planRun({ '0:20000': { done: true } }, '2026-12-18'), fresh('2026-12-18')); // pre-Dec format
});

test('AutoScout24: an unfinished scrape resumes on the next days, and starts over once it is 3 days old', () => {
  const open = { day: '2026-12-17', segments: { '0:20000': { done: true }, '20001:28000': { lastPage: 7 } }, skipped: [{ min: 0, max: 20000, page: 4 }] };
  assert.deepStrictEqual(planRun(open, '2026-12-18'), { action: 'resume', progress: open });
  assert.deepStrictEqual(planRun(open, '2026-12-19').action, 'resume');
  assert.deepStrictEqual(planRun(open, '2026-12-20'), fresh('2026-12-20'));
  assert.deepStrictEqual(planRun({ day: '2026-12-17', segments: {} }, '2026-12-17').progress.skipped, []);
});

test('AutoScout24: the scrape replaces the live file only with every band done and at most 5 pages skipped', () => {
  const bands = ['0:20000', '20001:28000'];
  const p = (segments, skipped) => ({ segments, skipped: Array.from({ length: skipped }, (_, i) => ({ page: i + 2 })) });
  const allDone = { '0:20000': { done: true }, '20001:28000': { done: true } };
  assert.strictEqual(canComplete(p(allDone, 0), bands), true);
  assert.strictEqual(canComplete(p(allDone, 5), bands), true);
  assert.strictEqual(canComplete(p(allDone, 6), bands), false);
  assert.strictEqual(canComplete(p({ '0:20000': { done: true }, '20001:28000': { lastPage: 3 } }, 0), bands), false);
});

console.log(`\n${passed} passed`);
