/*
 * PER-TICK LEG RING (/debug/tick-legs).
 *
 * WHY THIS FILE EXISTS: the 2026-10-02 429-storm postmortem found the slow
 * ticks' leg split unrecoverable — scan_history keeps 8 columns and the
 * heartbeat only the LATEST tick's legs, so by the time anyone asked "which
 * leg held it", the answer had already rotated out of /health. The ring
 * (src/worker.ts, TICK_LEG_RING_SIZE ticks, this isolate, zero round trips)
 * is the fix; these tests pin its contract:
 *
 *   1. `buildTickLegRow` maps the summary's legs, the front split and the
 *      candidate chain's own readings (the last phase, the organic wait and
 *      the per-gate reject counters — 2026-10-22, the layer that lets a slow
 *      tick be attributed AFTER it rotated out of /health) into the row, and
 *      COPIES the maps/steps/counters (a later mutation of scanner state must
 *      not rewrite a recorded tick).
 *   2. A tick with no summary — a cut, a shed, an early return — records
 *      `null` legs, never fabricated zeros: "no reading" and "spent 0ms" are
 *      different answers, and the cut note is what names the held stage.
 *   3. The ring trims to capacity keeping the newest, and the view is newest
 *      first with a clamped limit.
 *   4. The flush path really records BEFORE the completion write, and the
 *      /debug/tick-legs route is registered — a ring nobody fills or serves
 *      is decoration, and neither can be told from a live reading.
 *
 * Run: node scripts/test-tick-legs.js (npm run test:unit runs it after the
 * build, beside the other standalone suites).
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  buildTickLegRow,
  recordTickLeg,
  tickLegRows,
  tickLegRingSize,
  resetTickLegRing,
  slowTickLegDue,
  parseTickLegRing,
  nextSlowTickRing,
  TICK_LEG_RING_SIZE,
  TICK_LEG_SLOW_MS,
  TICK_LEG_SLOW_RING_SIZE,
} = require("../dist/worker.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ❌ ${name}: ${err.message}`);
  }
}

const STEP_ZERO = { bump: 0, init: 0, gate: 0, outage: 0, json: 0, claim: 0 };

/** A minimal but complete input; tests override the half they exercise. */
function input(over = {}) {
  return {
    at: 1_700_000_000_000,
    via: "cron",
    ok: true,
    ms: 5145,
    err: null,
    cut: false,
    cutNote: null,
    preTick: null,
    subs: null,
    dbStmts: null,
    dbCalls: null,
    summary: null,
    skip: null,
    ...over,
  };
}

test("a full tick maps every leg and the front split", () => {
  const row = buildTickLegRow(
    input({
      preTick: {
        at: 1_700_000_000_000 - 6_000,
        steps: { ...STEP_ZERO, init: 1223, claim: 260 },
        preStartMs: 1150,
        preRaceMs: 260,
        raceMs: 15_090,
      },
      subs: 29,
      // The DB half of the invocation's spend (2026-10-16): `subs` counts fetch
      // calls only and a D1 binding call is not a fetch, so the statements a
      // tick issued ride their own pair of fields.
      dbStmts: 118,
      dbCalls: 41,
      summary: {
        profiles: 21,
        pool: 79,
        candidates: 0,
        pushed: 0,
        feedsMs: 530,
        preFeedMs: 236,
        poolMs: 2400,
        poolWaitMs: 1870,
        poolLegMs: {
          "pool-read": 1870,
          "front-write": 258,
          pairs: 1202,
          "pairs-jup": 168,
        },
        feedLegMs: { profiles: 210, pump: 320, boosts: 490 },
        feedJoinMs: 505,
        pairs: 98,
        pairsJup: 98,
        pairsReused: 4,
        pairsMissing: 3,
        pairsMissingFeed: 2,
        pairsMissingPool: 1,
        pairsFallbackAsked: 5,
        pairsFallbackNoPair: 2,
        pairsFallbackNoRoom: 1,
        jupHttp429: 2,
        jupNon2xx: 1,
        jupBackoff: 3,
        evalMs: 1624,
        dbMs: 1200,
        poolStale: 1259,
        poolSliced: 140,
        poolSliceLanes: { hot: 20, near: 70, far: 40, filler: 10 },
        poolServed: { hot: 18, near: 60, far: 30, filler: 10 },
        poolZoneCandidates: { hot: 1, near: 0, far: 0, filler: 0 },
        poolZonePushed: { hot: 0, near: 0, far: 0, filler: 0 },
        feedCandidates: { jup: 2, pump: 1 },
        feedCandidatesUnique: { jup: 1, pump: 1 },
        feedPushes: { jup: 1 },
        candidateFunnel: {
          tokens: 2,
          seen: 1,
          deferred: 0,
          gate: 1,
          "gate.jupiter": 1,
          sendDeferred: 0,
          claimLost: 0,
          sendFailed: 0,
          outboxed: 0,
          sendAbandoned: 0,
          pushed: 1,
        },
        poolFarFiltered: 3,
        poolFarExplored: 1,
        poolMisses: 1,
        poolUnreadable: 2,
        // The chain's own readings (2026-10-22): which step the tick was in
        // and what the expensive waits cost — the half that survives a slow
        // tick in the ring instead of only in the latest heartbeat.
        pushPhase: "send:organic-wait",
        organicMs: 3400,
        organicWaited: 1,
        organicRetried: 0,
        organicStatus: 429,
        walletAnalysis: 1,
        flurryRpcCalls: 7,
        fails: {
          mcap: 3,
          chg: 0,
          age: 0,
          flow: 0,
          crime: 0,
          flurry: 0,
          liqRatio: 0,
          sus: 0,
          organic: 0,
          other: 9,
        },
      },
    }),
  );
  assert.equal(row.ms, 5145);
  assert.equal(row.preStartMs, 1150);
  assert.equal(row.preRaceMs, 260);
  assert.equal(row.raceMs, 15_090);
  assert.equal(row.steps.init, 1223);
  assert.equal(row.steps.claim, 260);
  assert.equal(row.subs, 29);
  assert.equal(row.dbStmts, 118);
  assert.equal(row.dbCalls, 41);
  assert.equal(row.pool, 79);
  assert.equal(row.feedsMs, 530);
  assert.equal(row.poolMs, 2400);
  assert.equal(row.poolWaitMs, 1870);
  assert.deepEqual(row.poolLegMs, {
    "pool-read": 1870,
    "front-write": 258,
    pairs: 1202,
    "pairs-jup": 168,
  });
  // The FEED phase's split rides the same row (2026-10-16): `feedsMs` is one
  // number, and the ring is where a finished tick's per-leg reading survives —
  // the heartbeat keeps only the latest tick and scan_history eight columns.
  assert.deepEqual(row.feedLegMs, { profiles: 210, pump: 320, boosts: 490 });
  assert.equal(row.feedJoinMs, 505);
  assert.equal(row.pairs, 98);
  assert.equal(row.pairsJup, 98);
  assert.equal(row.pairsReused, 4, "the cache bridge's contribution is carried into the ring");
  assert.equal(row.pairsMissing, 3);
  assert.equal(row.pairsMissingFeed, 2, "the feed half is carried into the ring");
  assert.equal(row.pairsMissingPool, 1, "the actionable pool half is carried too");
  assert.equal(row.pairsFallbackAsked, 5, "the fallback's ask is carried");
  assert.equal(row.pairsFallbackNoPair, 2, "Jupiter's no-pair answer is carried apart");
  assert.equal(row.pairsFallbackNoRoom, 1, "the no-room loss is carried too");
  assert.equal(row.jupHttp429, 2, "Jupiter's 429 count is carried into the ring");
  assert.equal(row.jupNon2xx, 1, "and its other non-2xx answers");
  assert.equal(row.jupBackoff, 3, "and the backoff-skipped calls");
  assert.equal(row.evalMs, 1624);
  assert.equal(row.dbMs, 1200);
  assert.equal(row.poolStale, 1259);
  assert.equal(row.poolSliced, 140);
  assert.deepEqual(row.poolLanes, { hot: 20, near: 70, far: 40, filler: 10 });
  assert.deepEqual(row.poolServed, { hot: 18, near: 60, far: 30, filler: 10 });
  assert.deepEqual(row.poolZoneCandidates, { hot: 1, near: 0, far: 0, filler: 0 });
  assert.deepEqual(row.poolZonePushed, { hot: 0, near: 0, far: 0, filler: 0 });
  assert.deepEqual(row.feedCandidates, { jup: 2, pump: 1 }, "feed candidates are attributed by source");
  assert.deepEqual(
    row.feedCandidatesUnique,
    { jup: 1, pump: 1 },
    "unique feed candidates are attributed separately",
  );
  assert.deepEqual(row.feedPushes, { jup: 1 }, "successful feed pushes are attributed by source");
  assert.equal(row.candidateFunnel.gate, 1, "candidate gate drops survive the ring");
  assert.equal(row.candidateFunnel["gate.jupiter"], 1, "the gate reason is named");
  assert.equal(row.poolFarFiltered, 3, "the far lane's removed rows survive the ring");
  assert.equal(row.poolFarExplored, 1, "and its exploration lane is visible");
  assert.equal(row.poolMisses, 1);
  assert.equal(row.poolUnreadable, 2);
  assert.equal(row.pushPhase, "send:organic-wait");
  assert.equal(row.organicMs, 3400);
  assert.equal(row.organicWaited, 1);
  assert.equal(row.organicRetried, 0);
  assert.equal(row.organicStatus, 429);
  assert.equal(row.walletAnalysis, 1);
  assert.equal(row.flurryRpcCalls, 7);
  assert.equal(row.fails.mcap, 3);
  assert.equal(row.fails.other, 9);
});

test("the row copies its maps — later mutation must not rewrite a tick", () => {
  const steps = { ...STEP_ZERO, init: 1 };
  const legMap = { pairs: 5 };
  const feedMap = { pump: 6 };
  const candidateMap = { jup: 2 };
  const uniqueCandidateMap = { jup: 1 };
  const pushMap = { jup: 1 };
  const funnelMap = { tokens: 1, pushed: 1 };
  const failsMap = {
    mcap: 2,
    chg: 0,
    age: 0,
    flow: 0,
    crime: 0,
    flurry: 0,
    liqRatio: 0,
    sus: 0,
    organic: 0,
    other: 4,
  };
  const row = buildTickLegRow(
    input({
      preTick: { at: 1, steps, preStartMs: 1, preRaceMs: 2, raceMs: 3 },
      summary: {
        poolLegMs: legMap,
        feedLegMs: feedMap,
        feedCandidates: candidateMap,
        feedCandidatesUnique: uniqueCandidateMap,
        feedPushes: pushMap,
        candidateFunnel: funnelMap,
        fails: failsMap,
      },
    }),
  );
  steps.init = 99;
  legMap.pairs = 99;
  feedMap.pump = 99;
  candidateMap.jup = 99;
  uniqueCandidateMap.jup = 99;
  pushMap.jup = 99;
  funnelMap.pushed = 99;
  failsMap.mcap = 99;
  assert.equal(row.steps.init, 1);
  assert.equal(row.poolLegMs.pairs, 5);
  assert.equal(row.feedLegMs.pump, 6);
  assert.equal(row.feedCandidates.jup, 2, "per-feed candidate counts are copied too");
  assert.equal(row.feedCandidatesUnique.jup, 1, "unique candidate counts are copied too");
  assert.equal(row.feedPushes.jup, 1, "feed pushes are copied too");
  assert.equal(row.candidateFunnel.pushed, 1, "the candidate funnel is copied, not aliased");
  assert.equal(row.fails.mcap, 2, "the counters are copied, not aliased");
});

test("a cut tick with no summary records null legs, not zeros", () => {
  const row = buildTickLegRow(
    input({
      ok: false,
      ms: 15_502,
      err: "scan exceeded its 15500ms race window (…) , cut in the pool stage (13625ms in)",
      cut: true,
      cutNote: "cut in the pool stage (13625ms in)",
    }),
  );
  assert.equal(row.ok, false);
  assert.equal(row.cut, true);
  assert.equal(row.cutNote, "cut in the pool stage (13625ms in)");
  assert.equal(row.feedsMs, null);
  assert.equal(row.poolMs, null);
  assert.equal(row.poolLegMs, null);
  assert.equal(row.pairsMissing, null);
  assert.equal(row.pairsReused, null, "no summary = no fabricated bridge count");
  assert.equal(row.pairsMissingFeed, null);
  assert.equal(row.pairsMissingPool, null);
  assert.equal(row.pairsFallbackAsked, null, "no summary = no fabricated fallback outcome");
  assert.equal(row.pairsFallbackNoPair, null);
  assert.equal(row.pairsFallbackNoRoom, null);
  assert.equal(row.jupHttp429, null, "no summary = no fabricated 429 count");
  assert.equal(row.jupNon2xx, null);
  assert.equal(row.jupBackoff, null);
  assert.equal(row.feedLegMs, null, "no summary = no feed legs, not empty maps");
  assert.equal(row.feedJoinMs, null);
  assert.equal(row.evalMs, null);
  assert.equal(row.poolStale, null);
  assert.equal(row.poolSliced, null);
  assert.equal(row.poolLanes, null, "no summary = no fabricated lane cohort");
  assert.equal(row.poolZoneCandidates, null);
  assert.equal(row.feedCandidates, null);
  assert.equal(row.feedCandidatesUnique, null);
  assert.equal(row.feedPushes, null);
  assert.equal(row.candidateFunnel, null);
  assert.equal(row.poolFarFiltered, null);
  assert.equal(row.poolMisses, null);
  assert.equal(row.preStartMs, null);
  assert.equal(row.steps, null);
  assert.equal(row.pushPhase, null);
  assert.equal(row.organicMs, null);
  assert.equal(row.fails, null, "no summary = no counters, not zeros");
});

test("the ring trims to capacity, keeping the newest", () => {
  resetTickLegRing();
  for (let i = 1; i <= TICK_LEG_RING_SIZE + 10; i++) {
    recordTickLeg(buildTickLegRow(input({ at: i, ms: i })));
  }
  assert.equal(tickLegRingSize(), TICK_LEG_RING_SIZE);
  const rows = tickLegRows(TICK_LEG_RING_SIZE);
  assert.equal(rows.length, TICK_LEG_RING_SIZE);
  assert.equal(rows[0].at, TICK_LEG_RING_SIZE + 10); // newest first
  assert.equal(rows[rows.length - 1].at, 11); // oldest 10 trimmed
});

test("tickLegRows clamps its limit", () => {
  resetTickLegRing();
  recordTickLeg(buildTickLegRow(input({ at: 1 })));
  recordTickLeg(buildTickLegRow(input({ at: 2 })));
  assert.equal(tickLegRows(1).length, 1);
  assert.equal(tickLegRows(1)[0].at, 2);
  assert.equal(tickLegRows(9999).length, 2);
  assert.equal(tickLegRows(9999)[0].at, 2);
  // A nonsense limit still answers with one tick rather than nothing.
  assert.equal(tickLegRows(0).length, 1);
  resetTickLegRing();
  assert.equal(tickLegRows(5).length, 0);
});

test("the durable threshold: slow is due at 8s, not a millisecond before", () => {
  assert.equal(slowTickLegDue(TICK_LEG_SLOW_MS - 1), false);
  assert.equal(slowTickLegDue(TICK_LEG_SLOW_MS), true);
  assert.equal(slowTickLegDue(14_182), true);
});

test("parseTickLegRing drops junk and keeps the newest rows", () => {
  assert.deepEqual(parseTickLegRing(null), []);
  assert.deepEqual(parseTickLegRing(""), []);
  assert.deepEqual(parseTickLegRing("not json"), []);
  assert.deepEqual(parseTickLegRing("{}"), []);
  assert.deepEqual(parseTickLegRing('[1,null,{"at":"x"},{}]'), []);
  const rows = [];
  for (let i = 1; i <= TICK_LEG_SLOW_RING_SIZE + 5; i++) {
    rows.push({ at: i, ms: 9000 + i });
  }
  const parsed = parseTickLegRing(JSON.stringify(rows));
  assert.equal(parsed.length, TICK_LEG_SLOW_RING_SIZE);
  assert.equal(parsed[0].at, 6); // the oldest 5 dropped
  assert.equal(parsed[parsed.length - 1].at, TICK_LEG_SLOW_RING_SIZE + 5);
});

test("nextSlowTickRing appends this tick and trims the oldest", () => {
  const row = buildTickLegRow(input({ at: 99, ms: 9000 }));
  const seeded = JSON.stringify([
    { at: 1, ms: 9000 },
    { at: 2, ms: 9999 },
  ]);
  assert.deepEqual(nextSlowTickRing(seeded, row).map((r) => r.at), [1, 2, 99]);
  // A full ring drops exactly one, the oldest.
  const full = [];
  for (let i = 1; i <= TICK_LEG_SLOW_RING_SIZE; i++) {
    full.push({ at: i, ms: 9000 });
  }
  const trimmed = nextSlowTickRing(JSON.stringify(full), row);
  assert.equal(trimmed.length, TICK_LEG_SLOW_RING_SIZE);
  assert.equal(trimmed[0].at, 2);
  assert.equal(trimmed[trimmed.length - 1].at, 99);
});

test("the flush records before the completion write, and the route exists", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "src", "worker.ts"),
    "utf8",
  );
  const recordAt = src.indexOf("recordTickLeg(");
  const flushAt = src.indexOf("const flushCompletion =");
  assert.ok(recordAt > 0, "the flush path must record a ring row");
  assert.ok(flushAt > 0, "the completion write must exist");
  assert.ok(
    recordAt < flushAt,
    "the ring must be recorded before the flush it describes",
  );
  assert.ok(
    src.includes('url.pathname === "/debug/tick-legs"'),
    "the /debug/tick-legs route must be registered",
  );
  // The durable half: the sink must be gated on the slow threshold (a write
  // per tick would be the round-trip flood the ring exists to avoid), fired
  // before the flush so the reserve still covers it.
  const slowGateAt = src.indexOf("slowTickLegDue(legRow.ms)");
  const sinkAt = src.indexOf("persistSlowTickLeg(legRow)");
  assert.ok(slowGateAt > 0, "the durable sink is gated on the slow threshold");
  assert.ok(sinkAt > slowGateAt, "a slow tick really fires the durable write");
  assert.ok(
    sinkAt < flushAt,
    "the durable write is fired before the completion flush, not after it",
  );
  assert.ok(
    src.includes("db?.getWorkerState(TICK_LEG_SLOW_KEY)"),
    "the route reads the durable ring, not only the in-memory one",
  );
});

console.log(`\ntick leg ring: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
