// Bookkeeping for detail pages that come back as mobile.de's own page but
// without the listing: usually a removed ad still answered with 200. After
// MAX_MISSES such runs the listing counts as gone. A run of misses is only
// trusted once a real listing page shows the site answers normally (or the run
// ends without trouble); STREAK_LIMIT misses in a row look like a soft block
// instead, so they are undone and the caller stops. 5xx and timeouts are not
// misses at all.
//
// misses: { id: failed runs }, persisted by the caller (detail_misses.json).
const MAX_MISSES = 3;
const STREAK_LIMIT = 5;

function missTracker(misses) {
  let streak = [];
  // the streak is trusted: ids at MAX_MISSES are gone
  const settle = () => {
    const gone = streak.filter((id) => misses[id] >= MAX_MISSES);
    for (const id of gone) delete misses[id];
    streak = [];
    return gone;
  };
  return {
    // returns { softBlock: true } when this miss completes a suspicious streak
    noData(id) {
      misses[id] = (misses[id] || 0) + 1;
      streak.push(id);
      if (streak.length < STREAK_LIMIT) return { softBlock: false };
      this.rollback();
      return { softBlock: true };
    },
    // a real listing page: returns the ids of the streak now counted as gone
    found(id) {
      delete misses[id];
      return settle();
    },
    // the run ended without trouble (done, LIMIT, budget)
    end: settle,
    // the run ended because the site pushed back: the streak proves nothing
    rollback() {
      for (const id of streak) if (--misses[id] <= 0) delete misses[id];
      streak = [];
    },
  };
}

module.exports = { MAX_MISSES, STREAK_LIMIT, missTracker };
