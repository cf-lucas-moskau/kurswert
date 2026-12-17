// The AutoScout24 scrape's checkpoint decisions, kept pure so they can be
// tested: whether a run starts over, resumes or has nothing to do, and whether
// the scrape may replace raw_ads_as24.json.
//
// progress: { day, segments: { "min:max": { lastPage, done, failed } },
//             skipped: [{ min, max, page }], done }
const MAX_AGE_DAYS = 2; // an unfinished scrape older than this starts over
const SKIP_TOLERANCE = 5; // list pages a complete scrape may be missing

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);

// -> { action: 'fresh' | 'resume' | 'skip', progress }
function planRun(progress, today) {
  const fresh = { action: 'fresh', progress: { day: today, segments: {}, skipped: [] } };
  if (!progress?.day || !progress.segments) return fresh;
  if (progress.done) return progress.day === today ? { action: 'skip', progress } : fresh;
  if (daysBetween(progress.day, today) > MAX_AGE_DAYS) return fresh;
  return { action: 'resume', progress: { skipped: [], ...progress } };
}

// every segment done and only a few pages skipped
function canComplete(progress, segmentKeys) {
  return segmentKeys.every((k) => progress.segments[k]?.done) && progress.skipped.length <= SKIP_TOLERANCE;
}

module.exports = { MAX_AGE_DAYS, SKIP_TOLERANCE, planRun, canComplete };
