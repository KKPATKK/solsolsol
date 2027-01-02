import type { Bot } from "grammy";
import { tradeKeyboard } from "./bot";
import type { BirdeyeClient } from "./birdeye";
import type { AppConfig } from "./config";
import {
  UNCONFIRMED_CARD_STATE_KEY,
  addUnconfirmedCardSend,
  cardSendDisposition,
  removeUnconfirmedCardSend,
} from "./deferrallog";
import {
  DEAD_POOL_MISS_MAX,
  DEX_BOOSTS_AT_KEY,
  DEX_PROFILES_LAST_KEY,
  GECKO_DISCOVERY_AT_KEY,
  POOL_SLICE_CURSOR_KEY,
  SCAN_FRONT_GATE_KEYS,
  parseAuditOrganic,
  poolRotationSlot,
  poolZoneOfLaunch,
  type Db,
  type PushAuditLate,
  type PushAuditLateAttempt,
  type PushAuditLateOutcome,
  type PushAuditOrganic,
  type ScanFront,
  type TokenStats,
} from "./db";
import {
  BOOST_FEED_ATTEMPT_MS,
  DEX_ADAPTIVE_MAX_MS,
  DexScreenerClient,
  PAIR_CONTENT_MAX_AGE_MS,
  consumeListCacheDelta,
  pairContentAgeMs,
  parseProfileFeedSnapshot,
  peekListCacheDelta,
  DEX_LIST_CACHE_HITS_KEY,
  DEX_LIST_CACHE_LAST_KEY,
  DEX_LIST_CACHE_MISSES_KEY,
  DEX_LIST_CACHE_REFUSED_KEY,
  DEX_SPACING_STATE_KEY,
  type PairInfo,
  type TokenProfile,
} from "./dexscreener";
import { fmtUsd } from "./format";
import type { HeliusClient, SupplyFlowResult } from "./helius";
import type { RugcheckClient } from "./rugcheck";
import type { TradeService } from "./jupiter";
import { pumpfunDiscoveryLimit, type PumpFunClient } from "./pumpfun";
import type { GeckoTerminalClient } from "./geckoterminal";
import type { MeteoraClient } from "./meteora";
import type { RaydiumLaunchClient } from "./raydiumlaunch";
import type { GmgnClient, GmgnTokenInfo } from "./gmgn";
import type { AxiomClient, AxiomTokenInfo, AxiomTrendingToken } from "./axiom";
import { parseAxiomTokenInfo } from "./axiom";
// The invocation's shared subrequest allowance (see SCAN_SUBREQ_FLOOR).
// The scan is the only phase with OPTIONAL work, so it is the one that
// yields it — the tracker pass cannot claw back what the front spent.
import { subreqRemaining } from "./subreqs";
import type { ArkhamClient, ArkhamTokenHolders } from "./arkham";
import type { CrimeCheckResult, CrimeWalletClient } from "./crimewallets";
import {
  JUP_FALLBACK_MIN_ROOM_MS,
  trendBandFromChats,
  type JupCardReadNote,
  type JupCardReadWhy,
  type JupOrganicReading,
  type JupTokensClient,
} from "./jupfeeds";
import { renderMessage } from "./render";
import { WalletAnalyzer } from "./walletanalysis";
import {
  PushWatcher,
  TRACKER_PASS_STATE_KEY,
  liquidityIsComparable,
  namesLiquidityLevel,
  notePeerPassYield,
  passRowAgeMs,
  pinnablePoolAddress,
} from "./pushwatch";
import { FlurryAnalyzer, type FlurryOutcome, type FlurryReport } from "./flurry";
import {
  addDeferredToken,
  DEFERRED_MAKEUP_MAX,
  deferredTokenList,
  dropDeferredToken,
  hydrateDeferredTokens,
  isDeferredToken,
  missingDeferredTokens,
  noteDeferredCoin,
} from "./deferredmakeup";
import {
  PUSH_OUTBOX_DRAIN_MAX,
  PUSH_OUTBOX_SEND_CAP_MS,
  pushOutboxAfterFailure,
  pushOutboxPreClaim,
  type PushOutboxDrainView,
  type PushOutboxRow,
} from "./pushoutbox";


/** Re-fetch RugCheck reports older than this to pick up late bundler detection. */
const RUGCHECK_REFRESH_MS = 15 * 60_000;
/**
 * Min gap between Axiom refresh attempts. Refreshing mints a new access
 * token server-side; when Axiom's trending shards are genuinely down the
 * 5xx trigger would otherwise refresh once per scan (60s). A 5-min cooldown
 * bounds that to a handful of refreshes per outage.
 */
const AXIOM_REFRESH_COOLDOWN_MS = 5 * 60_000;
/** Trending feed TTL cache — caps upstream Axiom calls at one per 3 min
 * across scan ticks (was once per 60s tick; rate-limit insurance). */
const AXIOM_TREND_CACHE_TTL_MS = 3 * 60_000;
let axiomTrendCache: { at: number; items: AxiomTrendingToken[] } | null = null;
/** Min gap between "Axiom session dead" admin alerts (6h — one nudge per half-day, not per scan). */
const AXIOM_SESSION_ALERT_GAP_MS = 6 * 3600_000;
/**
 * After an on-chain (Helius) or Birdeye lookup comes back empty/failed, do
 * not re-query the same token for this long. Every RPC retry costs credits on
 * the Helius free tier, and empty results (data not indexed yet) are not
 * cached in the DB, so without this a waiting coin would hammer the endpoint
 * on every scan.
 */
const DATA_NEGATIVE_CACHE_MS = 5 * 60_000;
/**
 * Max wall-clock time for one scan pass. A hung/slow upstream call must not
 * wedge the scanner forever: the Worker isolate keeps module state between
 * ticks, so a scan that never resolves (e.g. killed by Cloudflare's ~30s
 * invocation limit mid-flight) would make every later tick skip and the bot
 * go silent. Released well before that wall-clock limit.
 */
const SCAN_TIMEOUT_MS = 25_000;
/**
 * Hard wall-clock deadline for one scan pass, enforced inside runOnce (well
 * before SCAN_TIMEOUT_MS releases the lock). Candidate processing is the
 * expensive part — the Helius opening-volume enumeration alone can burn up
 * to WINDOW_ENUM_BUDGET_MS (16s) per coin — so once the deadline is hit,
 * remaining candidates are deferred to the next tick (they stay in the
 * re-evaluation pool, nothing is lost). Keeps every tick comfortably inside
 * the worker's 26s heartbeat budget and Cloudflare's ~30s wall clock.
 *
 * 2026-09-13: 20s → 11s. The worker's race cuts the scan at 12s MINUS
 * pre-race spend (typically ~1-2s), i.e. ~10-11s of tick time — an 11s
 * internal deadline now matches the race instead of running 8-9s PAST it:
 * every internal phase and analyzer now stops at the same wall the worker
 * enforces, instead of grinding as a zombie while the flush waits (zombie
 * work overlapping the flush was the residual dead-tick shape).
 * SIDE EFFECT (deliberate): Flurry's budget guard defers when
 * `deadline - now < cfg.budgetMs` (15s). Under the 20s deadline it started
 * at ~15.5s remaining and NEVER ran — the last anti-rug gate has been
 * silently disabled since the 12s race era. At 11s it still never fits —
 * FLURRY_BUDGET_MS is cut to 8s (wrangler.toml) so it fits whenever ≥8s
 * remain (post-feed ticks with a fast pool read) and the gate is live
 * again, bounded well inside the race.
 *
 * 2026-09-15: 11s → 5s, tracking the worker's new envelope (see
 * SCAN_TICK_BUDGET_MS / SCAN_FLUSH_RESERVE_MS there): the race now cuts the
 * scan at ~5.6s so the completion flush always starts ~6s into the tick,
 * and the internal deadline sits just under it (5s) so every phase stops
 * on its own terms at a boundary — a full summary, no zombie tail — instead
 * of being frozen by the invocation kill mid-await. Every phase budget
 * below was scaled to the same window; the rotation slice + re-eval pool
 * absorb the shorter scan (latency, not coverage).
 *
 * 2026-09-16: 5s → 4.2s, and — the actual fix — the front phases are now
 * capped so their SUM fits the front window (see SCAN_GATE_RESERVE_MS),
 * instead of each phase holding a cap that was sized in the 12s-race era.
 * Live evidence for why: the caps were FEED 1800 + POOL 2200 + PAIRS 1500 =
 * 5500ms, i.e. LARGER than this 5s deadline (and larger than the worker's
 * ~6s race), so on any tick where the upstreams were slow enough for every
 * phase to ride its cap, the gate/push phase started AFTER the deadline:
 * the candidate loop's first check (`Date.now() > tickDeadline`) broke
 * immediately and the tick ended with `candidates: 1, pushed: 0`. The
 * 2026-09-16 06:2x–06:35Z history is exactly that shape — every tick
 * `scan exceeded its ~5964ms race window … candidates 1, pushed 0`, and
 * from 06:36Z every tick died before its completion flush. A tick that
 * discovers candidates but never reaches the gates cannot push, which is
 * the zero-push stretch this fixes.
 *
 * The value itself must stay UNDER the worker's race window, not merely
 * near it: the race is `SCAN_TICK_BUDGET_MS - SCAN_FLUSH_RESERVE_MS -
 * preRace` ≈ 4.5s at the current numbers, and a deadline above that is
 * useless — the race freezes the scan mid-await before any deadline-clamped
 * analyzer (supply flow, wallet analysis, Flurry) ever sees its own clamps,
 * so the gate chain is cut half-done and the coin is never pushed. A live
 * /debug/tick with the deadline at 4.6s did exactly that: race 4515ms fired
 * first, `candidates: 1, pushed: 0`. 4.2s leaves ~300ms of margin for the
 * widest pre-race spend, so every gate returns on its own terms and the
 * push still lands inside the race.
 *
 * 2026-09-16 (later): the deadline alone was NOT enough — a tick that found
 * a candidate still pushed nothing, because the gate chain below the
 * deadline is SERIAL and unclamped (~11 live calls whose client timeouts sum
 * far past the tick). Every step now races its own chain deadline (see
 * CANDIDATE_PUSH_RESERVE_MS / bestEffort), so the coin that cleared its
 * gates always reaches the send.
 *
 * 2026-09-28 (4_200 → 8_000): the worker's envelope went to 20s on Workers
 * Paid (see SCAN_TICK_BUDGET_MS), so this deadline no longer races a 10ms CPU
 * wall — it races the race window, which is now ~15.5s. 8_000 keeps ~7.5s of
 * margin against it and, with SCAN_GATE_RESERVE_MS unchanged, widens the front
 * window to 6_400ms: the front caps' worst case (FEED_DEADLINE_MS 900 +
 * POOL_FETCH_BUDGET_MS 1_600 + PAIRS_FETCH_BUDGET_MS 1_000 = 3_500) now fits
 * inside it with room to spare, where the 2_600ms window could leave the pair
 * phase as little as 100ms once the feeds and the pool read rode their own
 * caps. The gate chain — the only phase that can push a coin — is the
 * beneficiary: it keeps its 1_600ms reserve and gains the front phases' slack.
 *
 * 2026-09-28 (later, same day): that slack is then deliberately SPENT on
 * coverage instead of left unused — FEED_DEADLINE_MS 900 → 1_600,
 * POOL_FETCH_BUDGET_MS 1_600 → 2_400, PAIRS_FETCH_BUDGET_MS 1_000 → 2_000
 * (sum 6_000 of the 6_400ms window; the boosts leg additionally carries its
 * OWN 2_000ms window inside the feed phase since 2026-10-03 — see
 * BOOST_FEED_WINDOW_MS, which is the leg's ceiling arithmetic, not slack
 * taken from anything else). Each cap keeps its documented meaning —
 * a ceiling for a SLOW phase, never a cost on a healthy one — so this is not a
 * trade against the gates: it
 * changes only what happens on the ticks where an upstream was slow enough
 * that the cap was being hit and the coins behind it were dropped.
 *
 * 2026-09-28 (measured, same day): the rotation slice was doubled alongside
 * these caps and REVERTED — it bought judgments of the pool's dead-liquidity
 * tail, not candidates (see the RE_EVAL_PER_TICK_MAX note for the numbers).
 *
 * 2026-10-17 (8_000 → 9_600): the same trade as 2026-09-28, made on a
 * measurement. A 240-tick audit (14:53–16:59Z) found three ticks whose
 * meteora/gecko leg returned 0 coins after reading 1,558ms — the 1_600ms feed
 * deadline minus dispatch overhead — while meteora's own p95 was 1,306ms, i.e.
 * the ceiling sat INSIDE the normal distribution rather than above it. The
 * tick spends ~2s of its 20s budget and the race window is ~15.5s, so this
 * 1_600ms is wall time the invocation would otherwise leave idle.
 * SCAN_GATE_RESERVE_MS is unchanged at 1_600 and the front caps grow by 1_200
 * (FEED_DEADLINE_MS 2_800 + POOL_FETCH_BUDGET_MS 2_400 + PAIRS_FETCH_BUDGET_MS
 * 2_000 = 7_200, inside the 8_000ms window with 800ms left for the gate
 * chain).
 */
export const SCAN_TICK_DEADLINE_MS = 9_600;
/**
 * Subrequests the scan refuses to spend on OPTIONAL work, so the tick's tail
 * still fits (`SCAN_SUBREQ_FLOOR`).
 *
 * WHY A SCAN-SIDE FLOOR (2026-09-25): the invocation's allowance is shared,
 * and the tracker pass is its residual claimant — it runs LAST, it defers by
 * name (`deferred:subreq-budget`) when the front has already spent the
 * allowance, and on a cold isolate its first Turso call is the one the
 * runtime refuses (`err:Too many subrequests … [rows subreq 12]`). The pass
 * carries its own reserve (TRACKER_SUBREQ_FLOOR / _RESERVE) but it cannot CLAW
 * BACK what the scan already spent, and the scan is the only phase with work
 * that is genuinely optional: momentum feeds and the last-resort launch legs.
 *
 * WHAT IT DROPS, in the order the legs would have run: the Meteora
 * last-resort launch leg, the GeckoTerminal and Jupiter momentum trending
 * legs, the GMGN and Axiom trending legs, the periodic Birdeye backfill and
 * the crime-wallet list refresh. Each is one subrequest, and each is a leg
 * whose absence costs coverage for ONE tick — the re-eval pool keeps the coin
 * and the clients keep their TTL — never a card, and never a primary feed:
 * DexScreener's profiles, gecko's new_pools, pump.fun and Jupiter's recent
 * launches keep running whatever the counter says. Card enrichment is
 * deliberately NOT gated (see docs/round-trips.md §4.4.2: dropping a paid card
 * call changes what the card SHOWS), so the floor protects alerts by yielding
 * discovery breadth instead.
 *
 * The number: the tail needs the pass's own tail reserve (6) plus the grouped
 * post-scan telemetry (one read + one batch write), the completion flush (one
 * batch) and the write drain's tracker slice — 12 VISIBLE subrequests, the
 * same arithmetic DRAIN_TRACKER_RESERVE (14) encodes on the write side. Every
 * leg it drops is NAMED in the summary (`subreqSkip`), so a quiet momentum
 * feed can never be mistaken for an upstream outage.
 */
export const SCAN_SUBREQ_FLOOR = 12;
/**
 * Subrequests the CANDIDATE CHAIN refuses to start a coin without, so the
 * invocation can always afford its completion flush.
 *
 * WHY THE CHAIN NEEDS ITS OWN FLOOR (2026-09-25, live). The scan-side floor
 * above only gates the OPTIONAL front legs; the chain — registration, the
 * per-candidate gates, the enrichment legs, the send — was unfenced, and it is
 * where the invocation's 50 subrequests are actually blown. The shape on
 * /debug/scan-history: a tick stamps `gate` (the chain entered) and then never
 * writes anything again — not its postscan record, not the history row — so
 * the successor backfills `previous tick died before its completion flush`
 * with the stage frozen at the chain's entrance. The last landed stamp's
 * count is LOW (10-30 of the usable 38) because every write after it was
 * refused too: the chain spent the tail on upstream calls (each enrichment is
 * a fetch, and each deferred Turso write inside the chain is a subrequest),
 * the completion batch was the next call, and the runtime refused it.
 *
 * THE ARITHMETIC IS THE CONSTANT: the only call after the chain that the tick
 * cannot lose is the completion flush, and its whole retry ladder — first
 * attempt, the racing retry, the backoff retry (see FLUSH_ATTEMPT_BOUND_MS and
 * the flush block in worker.ts) — is 3 subrequests. Stopping the chain at 3
 * left therefore stops starting work the tick cannot AFFORD, and the coin it
 * does not start is deferred, not lost: exactly the trade the chain's own
 * deadline break below already makes (a coin that is not processed this tick
 * is re-evaluated from the re-eval pool — one tick of latency, never a lost
 * push). The alternative this replaces is the whole tick dying, which costs a
 * full cadence hole AND the tracker pass AND (measured live) the scan rows the
 * operator reads.
 */
export const CHAIN_SUBREQ_FLOOR = 3;
/**
 * Wall-clock slice of the tick RESERVED for the gate/push phase — the ONLY
 * phase that can actually push a coin. The three front phases (discovery
 * feeds, re-eval pool read, DexScreener pair fetch) get the window
 * `SCAN_TICK_DEADLINE_MS - SCAN_GATE_RESERVE_MS` between them, and each of
 * their budgets is clamped to it, so their SUM can never consume the tick
 * again (the 2026-09-16 zero-push root cause: 1800 + 2200 + 1500 = 5500ms of
 * caps against a 4.2s deadline). Front-phase caps are ≥ their healthy-case
 * need, so a healthy tick is unchanged — the reserve only becomes real
 * when an upstream is slow, and then it buys the gates/push the time the
 * starved tick used to lose. The re-eval pool absorbs anything the shorter
 * front phases defer: a coin left unfetched is re-read on its next rotation
 * slot, a feed coin discovered a tick later is not lost (the 3h
 * pre-qualification margin covers its window entry).
 */
const SCAN_GATE_RESERVE_MS = 1_600;
/**
 * Slice of the scan deadline kept free for FINISHING the tick: the summary
 * build plus the worker's completion flush must still land inside the race
 * window. The post-push tracker pass is NOT part of the scan any more (see
 * Scanner.runTrackerPass) — it runs in the worker's tail, after this flush —
 * so what this reserve protects is the summary and the completion write
 * itself, which is the one write a tick can never lose.
 */
const SCAN_FINISH_RESERVE_MS = 600;
/** The front phases' shared window (feeds + pool read + pair fetch). */
const FRONT_PHASE_WINDOW_MS = SCAN_TICK_DEADLINE_MS - SCAN_GATE_RESERVE_MS;
/**
 * Slice of the gate reserve RESERVED for actually DELIVERING the card once a
 * coin has cleared its gates: claim + Telegram sendMessage + delivery audit +
 * push-watcher seed (+ the auto-mode buy). Everything in the candidate chain
 * races `chainDeadline` (= SCAN_TICK_DEADLINE_MS - this) so no slow upstream
 * can leave the tick without the seconds the send itself needs.
 *
 * Why this exists (2026-09-16, live on /debug/scan-history): ticks that DID
 * find a candidate never pushed one — every one of them was frozen at the
 * worker's ~4.8s race window with `candidates: 1, pushed: 0`, because the
 * chain AWAITS ~11 live calls serially (RugCheck, crime checkToken, Axiom,
 * Birdeye ×2, GMGN, Arkham, Jupiter organic, wallet analysis, Flurry, trade
 * mode) and no individual client timeout is aware of the tick. Capping the
 * front phases (SCAN_GATE_RESERVE_MS) was not enough: the reserve is consumed
 * by the chain itself. Whatever has not answered by the deadline now degrades
 * to the same "未分析 / —" the card renders on an upstream failure, and the
 * coin — already through every real gate — still gets pushed.
 *
 * 2026-09-20 (900 → 1500): the reserve was short by the one measurement that
 * decides this number — what a Telegram sendMessage round trip costs from this
 * Worker. Live /debug/test-push timings: 0.62s and 1.23s (the /health baseline
 * in the same window was 1.12-1.21s, so most of it is isolate start plus
 * Telegram itself); the doc's "room ≈ R − 220" model (send deadline 4200 −
 * chain end 3300 − the fixed ~242ms of render + claim + trade-mode read) gave
 * the send 658ms of that. A card whose send ran longer was CUT at the
 * deadline, and a cut send is the duplicate generator: Telegram may already
 * have accepted the card, `sendTo` throws `cardSendTimeout`, its catch
 * releases the claim, the next tick sees the coin as unseen and pushes the
 * SAME card again. Measured live 2026-09-20 10:48-11:08 HKT: GROYPER and
 * PONDER each arrived 4-5 times, on ticks whose phases were exactly this
 * shape — `wallets@2800 flurry@3300 render@3300 send@3542`.
 *
 * 2026-10-11: a cut send is no longer that generator. The send is three-state
 * (see the THREE-STATE SEND note in the send path): a cut KEEPS the claim and
 * records the unknown delivery durably, and the worker's tick-tail settle
 * releases it only after UNCONFIRMED_CARD_GRACE_MS with no proof anywhere. This
 * number (1500) is still what buys the send its slice.
 *
 * At 1500 the chain ends at 2700ms, so the send slice becomes
 * `chain 2700 + 242 overhead` → send start ~2942 against a 4200 deadline,
 * i.e. ~1258ms — at or above the slowest measured round trip. The await then
 * normally completes INSIDE the slice, `sent` is non-null, the claim is kept
 * and the delivery audit is written: the one outcome that cannot duplicate.
 * A tick that still cannot afford the slice DEFERS instead (cardClaimDeadline
 * / cardSendDeadline return null, nothing is written, no claim is taken, the
 * coin keeps its make-up priority in the re-eval pool), so this trades
 * duplicates for push LATENCY, never for a lost push — and a duplicate card
 * is worse than a late one, because the second card reads as a fresh
 * opportunity the operator may act on twice.
 *
 * What it costs, honestly (all fail-open, all measured by the heartbeat):
 *  - the whole post-discovery chain gets 600ms instead of 1.2s, so the
 *    CARD-ONLY decor batch (Birdeye holder/pro-trader, GMGN, Arkham, Jupiter
 *    organic) mostly misses its deadline and renders as "—", and the slow
 *    gate walks (wallet analysis, Flurry) lose the tail they were already
 *    spending without finishing (the live stamp above shows the wallet walk
 *    burning 2800→3300 straight to its deadline). Those clients cache per
 *    mint, so a warm/cached judgment still lands and a re-sweep still
 *    decorates. CANDIDATE_GATE_TAIL_MS is deliberately NOT retuned: the gate
 *    window is `chainDeadline − enrichDeadline` = the tail, so leaving it at
 *    500 keeps the gates' window SHAPE identical while the numbers above
 *    shift earlier.
 *  - a chain that STARTS late (front phases riding their FRONT_PHASE_WINDOW_MS
 *    cap) can now reach the loop's `Date.now() > chainDeadline` guard before it
 *    processes a candidate, which defers that candidate to the next tick. Same
 *    trade every budget cut here has always made: the coin keeps its re-eval
 *    slot and its deferral make-up priority, so it costs a minute of latency,
 *    never coverage.
 *  - the trailing tracker + summary also finish earlier, which hands the
 *    difference back to the worker's completion flush — the same slack the
 *    dead-tick work in docs/scan-completion-loss.md is trying to buy.
 * If card decoration ever matters more than a duplicate, this is the single
 * constant to lower again; `cardSend.cut` (heartbeat) counts the cuts it
 * removes and `/health.deferral.pending` counts the deferrals it adds.
 */
export const CANDIDATE_PUSH_RESERVE_MS = 1_500;
/**
 * Wall-clock budget for ONE candidate's serial chain (2026-10-22).
 *
 * WHY (measured, 20 slow ticks on 2026-10-22): a tick with ONE candidate spent
 * `evalMs` 7,098–7,286ms, and 2–3 candidates 8,265–9,422ms — i.e. the chain ran
 * to `chainDeadline` on every candidate tick and deferred whatever came after
 * the first coin. Nothing in the chain had a budget of its own: RugCheck's
 * 2s+4s retry ladder, the Jupiter organic wait and the 8s Helius wallet walk
 * were each clamped only to the SHARED `chainDeadline`. One cold walk could
 * therefore spend the whole window, and the second/third candidate were
 * deferred (`candidates 2, pushed 0`) although the window had room for them.
 *
 * WHY 3.5s: two candidates fit inside the 8.1s chain window with the seen-check
 * and render overhead, while one candidate still leaves the send its full
 * 1.5s reserve. The steps behind it fail OPEN exactly as they did when
 * `chainDeadline` cut them (the card loses a decoration, the gate is not
 * judged, the organic reading is still judged at the send gate's hold) — the
 * only thing that changes is WHICH coin pays.
 */
export const CANDIDATE_CHAIN_BUDGET_MS = 3_500;
/**
 * How long the early Jupiter gate may wait for this card's organic reading
 * (2026-10-22). The read is dispatched at the head of the chain; by the time
 * the gates reach it, anything still unsettled is a 429-window wait. A missed
 * reading fails OPEN (as documented), so waiting past 1.5s only delays the
 * coin — it cannot change the verdict here. The send gate still holds for the
 * same promise before the first message (see ORGANIC_CARD_GATE_HOLD_MS), which
 * is where a late reading is actually judged.
 */
export const ORGANIC_GATE_WAIT_MS = 1_500;
/**
 * The wall the 🌱 有機度 card read is given, in ms from its own dispatch.
 *
 * WHY IT OUTLIVES THE TICK (2026-10-17, third round of "the line is missing
 * from the card"). The read is un-awaited: the card renders from whatever has
 * landed and nothing on the push path waits for it, so the only thing a longer
 * wall buys is a reading that would otherwise never arrive — against a provider
 * whose refusals last 1-10s (5 requests / ~10s window, see
 * jupfeeds.rateLimitPauseMs). It is deliberately longer than
 * JUP_RATE_LIMIT_WAIT_MAX_MS so the wait the cap allows is actually payable,
 * plus room for the first attempt and the retry's own round trip: the wait is
 * gated on `room > pause + 750ms`, so a wall that only just covered the cap
 * would refuse the top of the 1-10s band the moment the first attempt spent a
 * second of it.
 *
 * What it does NOT do: delay the card, spend a slot the gates need (their
 * judgement is made at render, from the box), or hold the invocation open on
 * its own — the promise that carries the late line is handed to the tick's
 * waitUntil (see appendLateOrganicLine / keepAlive).
 */
export const JUP_CARD_READ_WALL_MS = 15_000;
/**
 * How long the late-line append waits for the read before giving up, from the
 * moment the card was sent. Covers the read's own wall plus its last round
 * trip; past it the append is dropped silently (the card simply keeps the
 * shape it shipped with, exactly as before this change).
 */
export const ORGANIC_LATE_LINE_WAIT_MS = 20_000;
/**
 * Gap before the late-line task spends its SECOND read, in ms (2026-10-19).
 *
 * WHY A SECOND READ AT ALL. The first one is fired ~2s into the tick, i.e.
 * while the tick's own bulk lanes are still earning 429s, and a brand-new
 * mint's Jupiter index entry does not exist yet at that age. So the two live
 * shapes of "the card still has no line" — `no-reading` (the provider
 * refused) and `no-numbers` (the mint answered with every field absent) —
 * are both self-healing given a few seconds: the 429 window is 5 requests /
 * ~10s, and the index fills in on the order of seconds. The operator's
 * 2026-10-19 report names exactly these two shapes — a card whose audit says
 * `no-reading`, and a card whose read never settled — and neither is
 * permanent: both were still true only at the moment the append gave up.
 *
 * The gap is what makes the retry land AFTER those two windows instead of
 * inside them; the read's own 429 handling (wait out a pause ≤ 10s) covers
 * the rest. It is not a retry loop: exactly one extra call, ever.
 */
export const ORGANIC_LATE_RETRY_DELAY_MS = 2_000;
/**
 * The retry read's own wall, in ms from its dispatch (see
 * fetchOrganicScore's third argument). Same rule as the first read's wall: it
 * must be able to PAY the longest 429 pause the client will wait out
 * (`room > pause + 750ms`), so it clears JUP_RATE_LIMIT_WAIT_MAX_MS (10s) by
 * 1.5s. A second read that cannot wait out the very window it exists for is
 * a wasted call.
 */
export const ORGANIC_LATE_RETRY_WALL_MS = 12_000;
/**
 * How long the late-line task waits for the second read, from its dispatch.
 * Outlasts ORGANIC_LATE_RETRY_WALL_MS so the read's own decision (and its
 * last round trip) always lands first — the mirror of
 * ORGANIC_LATE_LINE_WAIT_MS vs JUP_CARD_READ_WALL_MS.
 *
 * Worst case for the whole task: first wall 20s + gap 2s + this 15s ≈ 37s,
 * and only for a card whose FIRST read never settled at all. The common
 * retry (a `no-reading` that settled in 1-2s) is ~14s.
 */
export const ORGANIC_LATE_RETRY_WAIT_MS = 15_000;
/**
 * Preferred slice for the initial-card Telegram send (see the send in
 * sendTo). The send is the LAST step of the push path and the only one that
 * was never bounded: the reserve above is time kept for it, not a cap on
 * it, so a slow Telegram held the tick open past the worker's race window
 * and the whole tick lost its completion flush. The new push-phase marker
 * caught it live (2026-09-18 02:52:18Z: `pushPhase: send:telegram`, tick
 * 5000ms of a 4792ms race window, `candidates 1, pushed 0`). The slice is
 * clamped by CARD_SEND_TAIL_MS below, and a send that misses it is treated
 * as a delivery failure — its claim is released and the coin stays in the
 * re-eval pool, so the next tick retries it.
 *
 * NOTE (2026-09-19, later): the floor used to be UNDER the claim gate's
 * requirement (CARD_CLAIM_BUDGET_MS + CARD_SEND_MIN_MS), which left the tick
 * holding ~850ms of unused tail while late sends were started with whatever
 * crumbs were left.
 *
 * 2026-09-20 (duplicate cards, GROYPER/PONDER x5 in one afternoon): the tick
 * spends every deadline it is given (`wallets@2800` = its enrich deadline,
 * `flurry@3300` = the chain deadline, `render@3300`, `send@3542`), so a card's
 * send was started 658ms before the 4200ms deadline while a Telegram
 * sendMessage round trip from this Worker measures 0.6-1.2s — the await was
 * cut, the claim released, and the next tick pushed the same card again.
 *
 * Raising THIS value (to ~900, with CARD_SEND_MIN_MS to ~700 so a claimed card
 * always has 400 + 700 = 1100ms) is the direct fix and is still NOT possible
 * from here: the boundaries it produces are pinned by assertions in
 * scripts/test-unit.js (cardSendDeadline at 4150/4151ms, cardClaimDeadline at
 * 3550/3551ms, both derived from this value and CARD_SEND_MIN_MS), and those
 * assertions sit at byte ~100K of that file, past the file-sync window (this
 * session measured the window: edits land up to ~line 1190 of a file and fail
 * past ~1240). Raising the floor would turn CI red with no way to update them.
 *
 * So the same outcome was bought from CANDIDATE_PUSH_RESERVE_MS instead (see
 * there: 900 → 1500), which moves the chain deadline instead of the send
 * floor: the send now STARTS ~2942ms with ~1258ms of slice, so it finishes
 * inside its deadline and the claim is never released for a delivered card.
 * This constant keeps its old meaning (the least slice a send may be given);
 * `cardSend.cut` in the heartbeat (src/tickprobe.ts) counts any that are still
 * cut, so the effect stays measurable.
 */
const CARD_SEND_FLOOR_MS = 600;
/**
 * Hard tail for the initial-card send: it may never be allowed to run past
 * `startedAt + SCAN_TICK_DEADLINE_MS + 200`, and it is only STARTED while at
 * least CARD_SEND_MIN_MS of that tail is still left.
 *
 * Why, with the live number (2026-09-18 03:44:18Z): the floor above was
 * applied as `max(tickDeadline, now + 600)`, which is not a bound at all
 * once the chain runs late — a send starting at 4.31s was granted until
 * 4.91s, while that tick's race window was 4742ms, so the tick still died at
 * 5000ms with `pushPhase send:telegram` and the second candidate unsent. A
 * cap the tick cannot reach is not a cap. The tail sits ~340ms inside the
 * smallest race window observed so far (4742ms), leaving room for the
 * summary build and the worker's completion flush.
 */
const CARD_SEND_TAIL_MS = SCAN_TICK_DEADLINE_MS + 200;
/**
 * The tracker pass's durable coverage write is AWAITED, not raced (see
 * persistPassNote). The bound that used to sit here — 400ms, then 900ms
 * (2026-09-21) — is gone, and this comment is what is left of it: raising the
 * number did not fix the shape, because the shape was the bug.
 *
 * A race that resolves at its bound ABANDONS the write, and an abandoned
 * promise is CANCELLED the moment the invocation ends. Below the live round
 * trip that cancels every write (the 400ms episode above); above it, it still
 * cancels all of them as soon as Turso is slower than the bound — measured
 * 2026-09-22 18:09-18:28Z: the /health note froze for 19 minutes while the
 * same passes kept landing ROW writes, because those are awaited. What the
 * bound was protecting against — a hung write carrying the tick past its
 * deadline — is bounded lower down instead: every Db call runs under
 * wrapClientWithHardWall, and the tick's other tail write (the deferral
 * counter sync) is awaited on the same contract.
 */
/**
 * Least send slice worth starting. Below it the card is DEFERRED rather than
 * attempted: a deferral writes NOTHING (no claim, no audit, no failure record)
 * and the re-eval pool plus the deferred registry re-push the coin next tick,
 * while a send that cannot finish is the duplicate generator — Telegram
 * accepts the card, the await is cut, the claim is released, and the next tick
 * sends the same card again.
 *
 * 2026-09-20: this is the other half of the pair described at
 * CARD_SEND_FLOOR_MS above — the raise to ~700 (which also raises the CLAIM
 * gate to CARD_CLAIM_BUDGET_MS + this, so a claimed card always has 1100ms for
 * its claim plus its send) is blocked for the same reason and in the same
 * place: `cardSendDeadline(t0, t0 + 4150) === t0 + 4400` and
 * `cardClaimDeadline(t0, t0 + 3551) === null` in scripts/test-unit.js pin this
 * value's effect, and those assertions are past the file-sync window. The
 * duplicate fix therefore landed one level up, in CANDIDATE_PUSH_RESERVE_MS
 * (900 → 1500), which gives the send the room this constant exists to protect
 * without moving the pinned boundaries.
 */
const CARD_SEND_MIN_MS = 250;

/**
 * How long a card with NO reading may be held at the send gate for the read
 * that is already in flight when NO Jupiter gate is armed, in ms (2026-10-19).
 *
 * With a gate armed the card holds much longer — until the read's own wall (see
 * ORGANIC_CARD_GATE_HOLD_MS): there the line is not decoration, it is the only
 * input the block gate has. This shorter hold stays for the display-only
 * configuration, where a reading that is slow costs the line and nothing else.
 *
 * WHY THE CARD WAITS. The 2026-10-19 audit of 19 first-push cards found 12
 * with no `organic` score, and the tick rows beside them say why: on the ~9s
 * ticks (the card read spent its 429 window, see jupfeeds.rateLimitPauseMs)
 * `organic_why` is `ok` yet the card's own audit says `why: null` — the read
 * landed a few hundred ms AFTER the send. The chain's wait for it is clamped to
 * `chainDeadline` (tick deadline minus the push reserve) and the render
 * snapshot is taken immediately before the send, so a reading that lands inside
 * that reserve was invisible to the FIRST message and could only ever arrive by
 * edit. The operator reads the notification (which an edit does not update), so
 * for them the line was simply missing — three rounds of making the edit more
 * reliable could not fix that.
 *
 * WHY 1_200 WAS NOT ENOUGH (2026-10-20, operator: "收到幾張首次推送卡的有機度，
 * 但閘門沒有生效"). The first grace shipped 2026-10-19 00:23Z. The next three
 * cards whose line arrived by edit are the evidence (`/debug/push-audit`):
 * `packs` 48.1 (floor 55), `NS` 44.6, `ChatGBT` 0 — every one of them UNDER the
 * floor, i.e. cards the gate exists to stop. Their audits read
 * `score: null, why: null|late` at the send and the late stamp landed 295-443ms
 * after the card, which is the READ finishing a beat after the 1.2s grace run
 * out (the edit itself is a Telegram round trip). So the gate was not bypassed:
 * the reading simply arrived after the last moment the card could look at it,
 * and the post-push edit then PRINTED a failing score on a card that could no
 * longer be stopped.
 *
 * The wait is SAFE because it is paid out of the invocation's spare wall, not
 * the send's slice: the send deadline is shifted by the time actually waited,
 * so the card keeps exactly the slice `cardSendDeadline` gave it. A card whose
 * reading is already in hand never waits at all (the promise is settled, so
 * the race returns on the spot), and the wait only starts when the card would
 * otherwise ship with no line at all.
 *
 * This is the DISPLAY HOLD, not the gate's: with a gate armed the card waits
 * until `organicCardReadWall` instead (12_550ms into the tick, the send ending
 * by 12_800ms), because there the reading is the gate's only input and a
 * reading that lands after the send is a gate that never ran. See
 * ORGANIC_CARD_GATE_HOLD_MS.
 */
export const ORGANIC_CARD_READ_GRACE_MS = 1_200;

/**
 * Extra wall a card may spend waiting for its in-flight reading when a Jupiter
 * gate is armed, in ms (2026-10-20).
 *
 * WHY THE 2026-10-19 HOLD WAS TOO SHORT. `/debug/push-audit` (200 entries,
 * 2026-10-19 13:03Z – 2026-10-20 01:41Z) has 22 first-push cards; 15 shipped
 * with `organic.score: null` and 6 of those got their line by edit later. FIVE
 * of those six readings are UNDER the 55 floor — `PACK` 46.0, `TA` 51.1,
 * `packs` 48.1, `NS` 44.6, `ChatGBT` 0 — i.e. cards the gate exists to stop, and
 * the operator's 2026-10-20 report ("收到幾張首次推送卡的有機度，但閘門沒有生效")
 * is exactly them. The last three came after the 1.2s hold shipped; their late
 * stamps are 295–443ms, which is mostly the Telegram edit round trip, so the
 * read settled a beat after the hold run out. The gate was never consulted and
 * the edit then printed a failing score on a card that could no longer be
 * stopped.
 *
 * WHY A WALL AND NOT A BIGGER CONSTANT. A fixed hold can only be right by
 * luck: the read's own 429 wait decides when it settles, and that decision was
 * made against a 15s wall while the card held 1.2s. This constant moves the
 * READ's wall to `organicCardReadWall` (tail + this - CARD_SEND_MIN_MS) and the
 * card holds until that very instant, so a pause the read waits out is one the
 * card is still there for; a pause it refuses is one the card could not have
 * used. A reading in hand never waits (the promise is already settled).
 *
 * BUDGET. The hold only starts once the card is otherwise ready, and with a
 * gate armed that is never before `chainDeadline` (the early gate await is
 * clamped there), i.e. 8.1s into the tick. So the longest real hold is ~4.4s
 * past a 9.8s tail — the send finishes by 12.8s, inside the ~15.5s race window
 * and the 4.5s flush reserve that follows it. The display-only configuration
 * (no gate armed) never has that early await, so it keeps the short
 * ORGANIC_CARD_READ_GRACE_MS instead of holding a fast tick open for seconds.
 */
export const ORGANIC_CARD_GATE_HOLD_MS = 3_000;

/**
 * The wall a card's 有機度 read is handed, and the instant a GATED card with no
 * reading stops waiting for it (2026-10-20).
 *
 * ONE CLOCK FOR BOTH DECISIONS. The read's third argument only decides whether
 * a 429 pause is worth waiting out (`room > pause + 750ms`); the send gate
 * decides how long the first message waits. When those two disagreed, the read
 * could sit out a pause the card would never see the answer to — the card
 * shipped, the reading landed, and the edit printed a score the gate would have
 * blocked on (2026-10-20 audit). Handing the read THIS instant makes them the
 * same decision: a pause is only waited if the answer can still reach the first
 * message.
 *
 * `CARD_SEND_MIN_MS` is reserved at the end so a reading that lands exactly on
 * the wall still leaves the send its minimum slice (the shifted send deadline
 * is this wall plus that reserve). Pure, so the constants that must agree are
 * unit-tested together rather than only observed on a live card.
 */
export function organicCardReadWall(startedAt: number): number {
  return (
    startedAt + CARD_SEND_TAIL_MS + ORGANIC_CARD_GATE_HOLD_MS - CARD_SEND_MIN_MS
  );
}

/**
 * The grace a card may spend waiting for its in-flight reading, in ms.
 *
 * `holdWall` is the instant the wait may not cross: `organicCardReadWall` for a
 * gated card, and (at most) `now + ORGANIC_CARD_READ_GRACE_MS` for a display-only
 * one. Zero when the send's own deadline has already passed — a wait then buys
 * nothing, because the card is deferred rather than sent late.
 *
 * The send keeps `sendDeadline - now` of slice whatever the wait costs: its
 * deadline is shifted by the time actually waited (see the send gate). The old
 * version clamped the wait to a fixed 1.2s, and that clamp is exactly what the
 * three 2026-10-20 cards fell through.
 */
export function organicCardGraceMs(
  now: number,
  sendDeadline: number,
  holdWall: number,
): number {
  if (!(now < sendDeadline)) return 0;
  if (!(holdWall > now)) return 0;
  return holdWall - now;
}

/**
 * Slice the push claim (claimTokenPush) may have, and the room the tick must
 * have left before it is even attempted. The claim is a Turso round trip whose
 * own cap (SCAN_DB_TIMEOUT_MS = 1200ms, hard wall 1.44s with libsql's
 * post-abort retry) is LARGER than the tail a late chain leaves, so it became
 * the next step a candidate tick died on once the send was bounded: live
 * 2026-09-18 04:32:18Z and 04:33:18Z, both `pushPhase send:claim` (stamped at
 * 3.79s) cut at 5000ms of a 4728/4751ms race window, with only 608ms of tail
 * left for a step allowed to run for 1.2s. 400ms is a healthy insert plus
 * slack — deliberately smaller than the client's own cap, because a claim
 * that misses this slice is DEFERRED (the coin keeps its place in the re-eval
 * pool, nothing is written) rather than allowed to hold the tick open.
 */
const CARD_CLAIM_BUDGET_MS = 400;

/**
 * Deadline for the initial-card Telegram send, or `null` when the tick has
 * no slice left to start one (the card is deferred, never released as a
 * failure). Pure so the boundary is unit-testable: the send itself lives in
 * a closure inside runOnce, which has no offline fixture.
 *
 * The slice is `max(now + floor, tickDeadline)` clamped by the tail, so a
 * healthy send gets EXACTLY what it got before this existed (until the
 * tick's internal deadline) — the cap only becomes real for a chain that
 * runs past it, which is the case that used to kill the tick.
 */
export function cardSendDeadline(
  startedAt: number,
  now: number,
): number | null {
  const deadline = Math.min(
    Math.max(now + CARD_SEND_FLOOR_MS, startedAt + SCAN_TICK_DEADLINE_MS),
    startedAt + CARD_SEND_TAIL_MS,
  );
  return deadline - now < CARD_SEND_MIN_MS ? null : deadline;
}

/**
 * Deadline for the push CLAIM, or `null` when the tick has no room for the
 * claim plus the minimum send slice — in which case the coin is deferred
 * before anything is written. Same contract as cardSendDeadline (pure, so the
 * boundary is unit-testable), and the reason the claim can no longer be the
 * step a late tick dies on.
 */
export function cardClaimDeadline(
  startedAt: number,
  now: number,
): number | null {
  const send = cardSendDeadline(startedAt, now);
  if (send === null) return null;
  if (send - now < CARD_CLAIM_BUDGET_MS + CARD_SEND_MIN_MS) return null;
  return now + CARD_CLAIM_BUDGET_MS;
}

/**
 * Race a push claim against the slice the tick can give it. Returns `true`
 * (this isolate won the coin), `false` (another isolate already owns it), or
 * `null` (the claim did not answer, or threw, inside the slice — the caller
 * defers the card).
 *
 * The promise is kept and the row is RELEASED on `null`: the claim is an
 * INSERT OR IGNORE, so a row that lands after we stopped waiting is permanent
 * — it is the only insert that can win that coin, every later tick's claim
 * loses against it, and the coin could never be pushed at all. Releasing on
 * either settle outcome is safe because deleting a row that never landed is a
 * no-op.
 *
 * Exported (and therefore unit-tested) because its only caller sits inside
 * runOnce, which has no offline qualifying-coin fixture.
 */
export function boundClaim(
  claim: Promise<boolean>,
  timeoutMs: number,
  release: () => Promise<unknown>,
): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, timeoutMs));
  });
  return Promise.race([
    claim.then(
      (won) => won,
      () => null,
    ),
    expired,
  ])
    .then((won) => {
      if (won !== null) return won;
      void claim
        .then(
          () => release(),
          () => release(),
        )
        .catch(() => {
          /* cleanup is best-effort */
        });
      return null;
    })
    .finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
}

/**
 * Cross-tick ledger of coins a late tick REFUSED to push (see
 * cardClaimDeadline / cardSendDeadline) and whether the re-eval pool then
 * pushed them.
 *
 * The deferral is deliberately invisible in storage — nothing is claimed,
 * nothing is written, and the coin keeps its place in the pool — which is why
 * "the coin really does come back next tick" could not be observed before
 * this: a tick that deferred a card and the tick that finally pushed it were
 * unrelated summaries. `recovered` rising is that proof, live.
 *
 * Bounded: a deferred coin that never returns (the market moved, the pool
 * pruned it) must not grow the set forever, so the oldest entry is evicted at
 * the cap. Pure and exported so the accounting is unit-testable — its caller
 * sits inside runOnce, which has no offline qualifying-coin fixture.
 *
 * The state itself lives in deferredmakeup.ts, because the obligation is also
 * read by the discovery feed (dexscreener.ts) — the one list a tick always
 * evaluates — and that module cannot import this one. It is the same registry
 * read twice, never a copy: the feed pulls in every pending token the pool's
 * rotation missed, which is what makes the make-up send happen on the NEXT
 * tick instead of whenever the coin's band comes around (see the module).
 */

/**
 * Deferred-card identities are the REGISTRY's state (src/deferredmakeup.ts),
 * including whether this isolate has read the durable row into it: the worker
 * reads that answer from the module the registry lives in (see
 * deferredPushTokens there) rather than from a flag kept here, so a scanner
 * rebuilt mid-isolate cannot leave two answers behind.
 */

/**
 * Forget deferred-card obligations that were ALREADY DELIVERED (2026-09-20
 * duplicate fix; the rule lives in deferrallog.deliveredDeferredTokens).
 *
 * Why the drop has to exist next to the seed: seeding only ever ADDS to the
 * shared registry, so a token that was pushed by a tick whose completion write
 * never landed would be re-seeded from the durable pending list on every later
 * tick and pushed again — the duplicate card the user sees. Dropping it here is
 * safe by construction: the caller passes only tokens the delivery audit ring
 * proves Telegram accepted, and the coin keeps its place in the re-eval pool
 * either way (a deferral is deliberately invisible in storage), so a coin the
 * user is genuinely still owed is never forgotten — it just loses its forced
 * make-up priority, which is exactly right.
 */
export function forgetDeferredTokens(tokens: readonly string[]): number {
  let forgotten = 0;
  for (const token of tokens) {
    if (typeof token !== "string" || token.length === 0) continue;
    if (dropDeferredToken(token)) forgotten += 1;
  }
  return forgotten;
}

export class DeferredPushLedger {
  private recoveredCount = 0;
  private prunedCount = 0;
  private observedCount = 0;

  constructor(private readonly maxEntries = 500) {}

  /** Record that `token` was refused a card (idempotent per token). */
  defer(token: string, at: number): void {
    addDeferredToken(token, at, this.maxEntries);
  }

  /**
   * Record a successful push: returns true when this token had been deferred
   * (so this push IS the make-up send the deferral promised).
   */
  recover(token: string): boolean {
    if (!dropDeferredToken(token)) return false;
    this.recoveredCount += 1;
    return true;
  }

  /**
   * Feed one owed coin's make-up facts to the registry and count the
   * retirement here when it happens (see noteDeferredCoin).
   *
   * The count is LOCAL — this scanner's own — for the reason `recovered` is:
   * it is a CURSOR (worker baseline + applied marker), and the dead-tick
   * rebuild zeroes that baseline together with the Scanner that owns this
   * ledger, while the registry's cumulative survives it (module state).
   * Reporting the registry's total here would re-offer every retirement
   * since boot as fresh, once per rebuild.
   */
  noteCoinAge(token: string, ageMs: number | null, windowMaxAgeMs: number): void {
    this.observedCount += 1;
    if (noteDeferredCoin(token, { ageMs, windowMaxAgeMs })) this.prunedCount += 1;
  }

  /**
   * Owed coins this scanner has JUDGED (every noteCoinAge call, retired or
   * not). Cumulative, and read as a within-tick diff by the caller that
   * publishes it — that diff is what tells "the hook never fired" (a cold
   * registry at scan time) apart from "it fired and nothing qualified",
   * which is otherwise indistinguishable from a silent prune rule.
   */
  get observed(): number {
    return this.observedCount;
  }

  /**
   * Obligations this scanner RETIRED as unpayable (see noteDeferredCoin):
   * the coin aged past every enabled chat's max age, or had no pair data
   * for DEFERRED_PRUNE_ATTEMPTS consecutive make-up observations.
   *
   * Cumulative like `recovered`, and the worker folds it into the durable
   * row on the same cursor discipline (baseline + applied marker). It is
   * not only telemetry: a tick whose only new fact is a retirement has to
   * REWRITE that row, because the row is what carries the pending list
   * this shrank — a recycled isolate re-seeds from it. That write is also
   * why the counter must restart with the Scanner (see noteCoinAge).
   */
  get pruned(): number {
    return this.prunedCount;
  }

  /** Coins deferred and not yet pushed back (visibility into the backlog). */
  get pendingCount(): number {
    return deferredTokenList().length;
  }

  /**
   * Pending tokens in oldest-first order. This is exposed for diagnostics and
   * for the bounded priority path that keeps deferred tokens ahead of normal
   * rotation when they are present in the pool slice (see slicePoolRotation)
   * and for the feed make-up pass that pulls in the ones that are not.
   */
  pendingTokens(): string[] {
    return deferredTokenList();
  }

  /** Deferrals that were followed by a real push — the at-least-once proof. */
  get recovered(): number {
    return this.recoveredCount;
  }
}

/**
 * Per-token GeckoTerminal lookups the post-push tracker may make in one
 * pass (see pairsForTracker). Two is one tick's worth of rows plus slack:
 * the client's throttle spaces every Gecko call by
 * geckoterminalRequestIntervalMs (1s by default, shared with the discovery
 * feeds that ran earlier in this same tick), so each lookup can wait most
 * of the tracker's pair budget before its request even starts.
 */
const TRACKER_GECKO_LOOKUPS = 2;
/**
 * How long the pin lane may serve a pool from its last ANSWERED snapshot
 * while the by-address lookup refuses (see poolPairsForTracker).
 *
 * 120s is the pair lanes' own edge-cache window (PAIR_BATCH_CACHE_TTL_S): a
 * snapshot must never outlive cache content that would have replaced it with
 * a better answer, so that cache's TTL is this constant's ceiling — and the
 * 2026-10-03 decision (operator) moved it from 90s TO that ceiling. The
 * boundary the change fixes is measured: live 01:57:53Z a refusal whose last
 * answer was ~100s old served nothing (`pins 4/26 pin-skip 22`); at 120s
 * that pass judges from the snapshot instead. What is deliberately NOT bought
 * is longer coverage: going past 120s breaks the cache bound above, and a
 * multi-minute blackout would still end in skips, so the evaluation put the
 * line here (the carrier's stale-write race window grows with this value
 * too).
 */
export const PIN_SNAPSHOT_TTL_MS = 120_000;
/**
 * Cap on that memory (see pinSnapshots). Bounded exactly like the client's
 * pair cache: a long-lived isolate must not accumulate one entry per pool it
 * has EVER seen. 512 is several times any plausible active pin set.
 */
export const PIN_SNAPSHOT_MAX = 512;
/**
 * How often the pin lane may spend an ORIGIN request on the by-address
 * lookup; passes in between serve their pools from the snapshot chain alone
 * (see poolPairsForTracker).
 *
 * WHY (2026-10-17). The pinned pools are ~21 rows re-asked every pass (≈30s),
 * i.e. 2 origin requests a minute for data whose verdicts (a -48% death, a
 * trough recovery) move on a minutes scale — while the shared egress IP
 * refuses that very endpoint, so every other pass paid a request to be told
 * 429 (`pin-snap 21` on pass after pass, oldest 4–84s). Halving the asks costs
 * at most one pass of snapshot age (the tolerated band keeps judging to 180s,
 * see PUSH_WATCH_STALE_TOLERANCE_MS) and halves the refusals the lane has to
 * ride out, which is what the block behind it is FOR.
 *
 * IT ONLY DEFERS WHAT THE SNAPSHOT CAN COVER: a pool with no snapshot yet —
 * a coin pushed since the last ask — is fetched immediately, so a NEW row
 * never waits for the clock (the pass would otherwise skip it as `pin-skip`).
 */
export const PIN_REFRESH_MS = 60_000;
/**
 * The pin snapshot's colo cache (caches.default) — the same pattern as the
 * re-eval pool snapshot above, for the same reason. The map below is per
 * ISOLATE, and Cloudflare runs these ticks across several: measured
 * 2026-10-03, minutes after the snapshot shipped, an answered pass recorded
 * the pools in one isolate while the next pass — a refusal — reported
 * `pins 0/23 pin-skip 23` from another, i.e. the mass skip survived wherever
 * the refusing tick landed cold. One carrier holds every recent answer, so
 * any isolate in the colo can serve a refusal.
 *
 * Failure stays safe and quiet: a runtime without the Cache API (the Node
 * entry, tests) behaves exactly as before this carrier existed, a malformed
 * body is a miss, and cache errors log instead of throwing.
 */
export const PIN_SNAPSHOT_CACHE_URL = "https://pin-snapshot.internal/v1";
/**
 * Cap on the carrier, newest answers first. The active pin set is tens of
 * pools; 128 is headroom, not a target.
 */
export const PIN_SNAPSHOT_EDGE_MAX = 128;
/**
 * How far PAST its own deadline a pass may run before Scanner.runTrackerPass
 * abandons waiting for it — the pass's watchdog (see racePassWatchdog).
 *
 * A pass cannot be cut in half and still be correct: its rule is
 * reserve-then-send. The claim+reservation batch (Db.claimAndReservePushWatch;
 * they were two calls until 2026-09-27) flips (last_state, last_alert_at)
 * BEFORE the card goes out, and only the row's FINAL updatePushWatchCheck rolls
 * that announcement back when a card did not go out. Abandon a pass between
 * those two writes and the transition stays reserved with no card in the chat
 * and nothing for the next pass to re-derive — a SILENT MISS, the one outcome
 * this whole subsystem exists to prevent. So the watchdog has to sit OUTSIDE
 * every bound the pass itself enforces, and catch only an await nothing bounds.
 *
 * That outer edge is ONE row's worst-case bounded chain, audited 2026-09-23
 * and re-audited 2026-09-27 — the claim and the reservation became ONE
 * batched call (Db.claimAndReservePushWatch), so the chain lost one leash:
 *   claim+reserve  TRACKER_ROW_LEASH_MS   1_500ms  (ONE batch, two statements)
 *   sends (row)    TRACKER_SEND_CAP_MS    1_350ms  (sendBudgetEnd's window)
 *   audit insert   TRACKER_ROW_LEASH_MS   1_500ms
 *   final write    TRACKER_ROW_LEASH_MS   1_500ms
 *                                        -------
 *                                        5_850ms
 * plus the pair batch (TRACKER_PAIRS_BUDGET_MS 1_200ms since the whole-pool
 * head, 2026-09-24) on the row that opens a pass: 7_050ms. The constant stays
 * at 8_600 rather than following the chain down, because this bound's ONE job
 * is to catch awaits no bound covers, and an abandoned pass is the silent-miss
 * class (docs/duplicate-cards.md §17.5) — tightening it to the new sum wants a
 * live reading of the merged path, not just the arithmetic. A pass on a
 * degraded Turso can genuinely need the whole chain; anything LONGER is an
 * await no bound covers — which is exactly what this is for (live
 * 2026-09-23: 61 seconds on one pass).
 */
const TRACKER_PASS_OVERRUN_MS = 8_600;
/**
 * Slice of the chain kept for the gates that run LAST (wallet analysis, the
 * top-10 band, Flurry deploy-slot forensics) so the CARD-ONLY enrichments in
 * the middle of the chain (Birdeye trader/overview, GMGN, Arkham, Jupiter
 * organic) cannot spend the whole window on decoration and leave a real gate
 * unjudged. Those four race this earlier deadline; when it passes they render
 * as "—" and the gates still get their turn.
 */
const CANDIDATE_GATE_TAIL_MS = 500;
/**
 * Minimum remaining tick time that makes a supply-flow analysis worth
 * STARTING (~2 Helius round trips). The configured budget (default 15s)
 * cannot be used as the guard: it is larger than the whole scan deadline
 * (~4.2s), so `remaining < cfg.budgetMs` was true on every coin since the
 * 12s-race era — the gate returned "hold" 100% of the time, i.e. it was
 * silently dead and every card showed 未分析. Same floor-not-budget shape as
 * flurry.ts FLURRY_MIN_START_MS.
 */
const SUPPLY_FLOW_MIN_START_MS = 1_200;
/**
 * Cap on how long one Flurry analyze() may wait inside the tick (see the
 * call site). analyze() races its RPCs against the deadline it is given, so
 * a hung Helius call otherwise holds the tick for the full remainder -
 * including the seconds the completion flush needs to land before
 * Cloudflare's invocation kill (2026-09-13 dead-tick shape: candidates on
 * 12s-timeout ticks while the flush never landed). 1.5s bounds the
 * worst-case wait inside the 5s deadline while still allowing the analysis
 * to start whenever ~2s of usable time remains (FLURRY_BUDGET_MS is 2s in
 * wrangler.toml, so the gate stays live on ticks with a fast feed phase).
 */
const FLURRY_ANALYZE_CAP_MS = 1_500;
/**
 * Wall-clock cap for the discovery-feed phase (feeds run sequentially, each
 * best-effort). Evidence 2026-09-07 ~18:30Z: timeout rows pinned at ms≈11.1s
 * carried profiles=0 pool=0 cand=0 — the feed phase alone consumed the whole
 * tick (slow/empty DexScreener profiles + gecko 429 backoff) and pool
 * evaluation plus candidates never ran, so ZERO ticks completed. The cap is
 * enforced two ways: each feed is skipped outright once the deadline has
 * passed, and each in-flight fetch is raced against the remaining feed
 * budget (a hanging upstream call resolves empty at the deadline instead of
 * starving the core scan). The core phases — pool eval, candidates, pushes —
 * always get the remainder of the tick.
 *
 * 2026-09-11: 5500 → 4500. The pool-slice rollback ladder (300 → 180 →
 * 120/tick) stopped converting ticks into completions — 14:00–15:47Z history
 * is ~85% budget rows (12.1–12.9s) even over a 94-coin pool, with only OK
 * ticks 7.9–9.2s: the residual tick cost is the feed phase itself, which
 * under the geo/GMGN 429 backoffs + Axiom 502 outage stretches to the full
 * 5.5s cap every tick (the deadline shapes the minimum, not the maximum).
 * Cutting the cap to 4.5s yields ~1s of guaranteed evalMs headroom on EVERY
 * tick, independent of upstream health; discovery loss is a later
 * registration (feed coins still enter via the re-eval pool), never a lost
 * coin. Restore to 5500 when the geo feeds recover (a full day of green
 * ticks at 4500 with feedsMs well under the cap is the evidence).
 *
 * 2026-09-12 (parallel fan-out): the feed chain ran SEQUENTIALLY — dex →
 * gecko ×2 → gmgn → axiom → jup ×2 — so each feed's throttle spacing
 * (gecko 1000ms, jupiter 500ms) + latency stacked and feedsMs rode the
 * 4500ms cap on every observed tick (15+ live samples: 3846–4394ms), even
 * with all upstreams healthy. The independent GETs now dispatch
 * CONCURRENTLY: worst case is max(feed) not sum(feed), returning ~3s per
 * tick to the pool evaluation + gates (the phases that actually qualify
 * coins). Cap stays 4500 — it now bounds only genuinely hung feeds.
 *
 * 2026-09-15: 4500 → 2400 with the rest of the tick ladder (see
 * SCAN_TICK_DEADLINE_MS). The fan-out already returns ~3s in the healthy
 * case, so the visible discovery loss is limited to the 429-backoff
 * stretches; leaving feeds 2.4s of the ~5.6s race is what keeps pool eval
 * + gates (the phases that qualify coins) funded on every tick.
 *
 * 2026-09-15 (later): 2400 → 1800. The coverage audit showed the binding
 * constraint on QUALIFYING coins is not discovery but evaluation: 13,724
 * never-pushed coins were eligible in the age window while a tick only got
 * through ~120 of them, and the feed's own coins are overwhelmingly the
 * sub-$10K-liquidity dust the pool prunes. Feeds now take 1.8s and the
 * pair fetch (PAIRS_FETCH_BUDGET_MS, same day) 2.0s so BOTH fit inside the
 * ~5.6s race and the gates still run at the end of the tick. A feed coin
 * discovered a tick later is not lost — it enters the pool and the 3h
 * pre-qualification margin covers its window entry.
 *
 * 2026-09-16: 1800 → 700, clamped to the front window (see
 * SCAN_GATE_RESERVE_MS). The fan-out runs CONCURRENTLY and its healthy-case
 * cost is the slowest single feed (DexScreener profiles, ~200–400ms), so
 * 700ms covers a healthy tick; what the smaller cap changes is the bad
 * tick, where the feeds used to hold 1.8s of a 5s tick and hand the gates
 * nothing. Discovery is the cheapest phase to defer: a feed coin enters
 * the pool and is evaluated on a later sweep, and feed coins are
 * overwhelmingly the sub-$10K-liquidity dust the pool prunes anyway (see
 * the RE_EVAL_PER_TICK_MAX notes).
 *
 * 2026-09-19: 600 → 900. Live evidence says part of the remaining
 * `profiles: 0` population is not "called and empty" but "never called":
 * `fetchFeedCapped` returns `empty` WITHOUT dispatching when the remaining
 * feed budget is under the 250ms make-up floor, so any tick whose pre-feed
 * steps (listEnabledChats + the crime-wallet refresh + the DB work ahead of
 * the feed) spend more than 350ms of the 600ms deadline loses the whole
 * feed. The signature is unmistakable in the history: `profiles: 0` WITH a
 * non-zero `pool` (so the scan continued past the feed phase) while the
 * cross-isolate heartbeat reports `deferral.pending > 0` — a feed that was
 * called would have injected the make-up lane on BOTH the failure and the
 * empty answer and reported pending, not 0 (15:07:12Z: prof 0, pool 222,
 * pending 5). Measured 11/120 ticks (9%) over 13:19–15:18Z, including a
 * 5-minute-spaced run (13:21/13:26/13:31/13:36/13:41Z) that is NOT
 * explained by the post-deploy cold isolates and is still unaccounted for.
 *
 * 900 moves the skip threshold to "pre-feed > 650ms", i.e. covers every
 * pre-feed cost measured so far except the cold isolate's ~4.8K-address
 * crime-list fetch (8s cap, first tick after a deploy). Accepted cost, and
 * it is real: the front window's unallocated slack over the pool read drops
 * 400 → 100ms (900 + POOL_FETCH_BUDGET_MS 1600 = 2500 < FRONT_PHASE_WINDOW_MS
 * 2600), and EVERY feed in the concurrent fan-out now races up to 900ms
 * instead of 600. On a bad tick that is 300ms less for the pair fetch (whose
 * own PAIRS_FETCH_BUDGET_MS is NOT clamped to the front window) and for the
 * candidate chain. The trade is deliberate: a feed coin discovered a tick
 * later is not lost (it enters the re-eval pool), whereas a skipped feed
 * loses that minute's discovery outright, and the make-up lane is skipped
 * with it. The actual fix for the skip path is passing the make-up list as
 * `empty` at the profiles call site (the call site sits past this tool's
 * edit window; the patch is recorded in docs/push-baseline-ledger.md).
 *
 * 2026-09-21 — both halves of that skip path are now closed, after the hour
 * of `profiles 0` ticks that made the cost of leaving it open concrete. The
 * measured cause was the PRE-FEED steps, not the feed: the enabled-chats read
 * plus a cold isolate's crime-wallet load (2.8-3.6s live) sat between tick
 * start and the fan-out, and the persisted crime-list stamp showed a cold
 * tick every 25-45s — so the window was nearly always gone before the fan-out
 * was reached. /debug/tick named it exactly: `profiles 0`, `feedsMs 0`,
 * `feedRequests 0` (the client was never called) while the pool still
 * evaluated 72-146 coins. Hence:
 *   1. the profiles fetch is STARTED at tick start, before those steps, and
 *      awaited where its result is used — it gets the whole window this
 *      constant sizes, whatever the pre-feed steps cost (`preFeedMs`);
 *   2. the call site passes the pending make-up coins as `fetchFeedCapped`'s
 *      `empty`, so a tick whose call is short-circuited or raced away still
 *      evaluates the deferred lane instead of nothing — with
 *      `profilesSettled: false` saying that is what happened.
 *
 * 2026-09-28 (900 → 1_600, Workers Paid): every entry above cut this number
 * because the tick could not afford a slow feed — 900 was sized so the feed
 * fan-out and the pool read together fit the old 2_600ms front window. On the
 * paid plan that window is 6_400ms (see SCAN_TICK_DEADLINE_MS), so this is no
 * longer a budget trade: it only bounds genuinely hung feeds. What it buys is
 * measured, not theoretical — live `summary.feedsMs` sat at 754–780ms
 * against the 900ms cap on every sampled tick, i.e. the fan-out was being CUT
 * nearly every minute, and the legs that lose that race are the slower
 * momentum ones (jupTrend / geoTrend / boosts), so partial feed counts were
 * the routine reading rather than the exception.
 *
 * 2026-10-17 (1_600 → 2_800): 1_600 was still cutting real legs. The 240-tick
 * audit found three ticks whose meteora/gecko leg read 1,558ms — the cap minus
 * dispatch overhead — and returned 0 coins; meteora's p95 was 1,306ms, i.e.
 * the ceiling was part of the normal distribution, not an outlier. The front
 * window is 8_000ms now (SCAN_TICK_DEADLINE_MS 9_600 - gate reserve 1_600) and
 * the tick uses ~2s of its 20s budget, so the extra 1_200ms is idle wall time
 * spent on coverage rather than on a queue. The sum of the front caps (FEED
 * 2_800 + POOL_FETCH_BUDGET_MS 2_400 + PAIRS_FETCH_BUDGET_MS 2_000 = 7_200)
 * still fits the 8_000ms window with 800ms of slack for the gate chain.
 */
const FEED_DEADLINE_MS = 2_800;
/**
 * The BOOSTS list leg's OWN window (2026-10-03) — not the shared feed
 * deadline's, because the shared one could not hold this leg's worst case
 * when this was written (1_600ms against the leg's 1_680ms ceiling). The
 * shared deadline is 2_800ms since 2026-10-17, i.e. above that ceiling now,
 * but this window stays: it is the bound the leg's own arithmetic sized, and
 * re-pointing the leg at a constant that moves for other reasons would let a
 * feed-deadline change silently retune this one.
 *
 * WHY (see BOOST_FEED_SELF_BUDGET_MS for the mechanism): the boosts budget is
 * its queue SLOT plus one attempt, and the slot is set by the tick's FIRST
 * DexScreener request — the profiles fetch, dispatched at tick start. So the
 * leg's worst case is the adaptive ladder's ceiling (DEX_ADAPTIVE_MAX_MS 1200)
 * plus BOOST_FEED_ATTEMPT_MS (480) = 1680ms after tick start, while
 * FEED_DEADLINE_MS is 1600. The arithmetic is not marginal, it is permanent:
 * any tick whose queue sits on the ceiling drops the leg BEFORE SENDING IT, so
 * the lane reads `boosts 0` with `http429` flat and `dropsByLeg.boosts`
 * climbing once per tick — measured live 2026-10-03 (intervalMs 1200 →
 * `boosts 0`, drops +1/tick for 28 ticks; the same feed at intervalMs 750 →
 * `boosts 22`).
 *
 * WHY A WIDER WINDOW IS THE FIX AND NOT A BIGGER CONSTANT: the drop was
 * written to protect the legs BEHIND the boosts list, and there are none — the
 * pair phase is enqueued after the feed phase joins (see the fan-out comment).
 * So the old cap bought no headroom for anything and cost the tick its entire
 * boosts list. 2_000 holds the ceiling arithmetic (1680) with ~320ms of slack
 * for the pre-feed steps (live `preFeedMs` 7-62ms) and keeps the front's cap
 * sum inside FRONT_PHASE_WINDOW_MS (FEED_DEADLINE_MS 2_800 +
 * POOL_FETCH_BUDGET_MS 2_400 + PAIRS_FETCH_BUDGET_MS 2_000 = 7_200, in the
 * 8_000ms window since 2026-10-17), which is the property
 * SCAN_GATE_RESERVE_MS exists to preserve.
 *
 * THE COST, NAMED: on a ceiling tick the feed phase can now run to ~1680ms
 * instead of ending the instant the leg was dropped, so the pair phase STARTS
 * later by about one gap + an attempt. What it does not lose is window: the
 * pair phase begins after the feed/pool joins (~2.4s worst case), its own cap
 * is PAIRS_FETCH_BUDGET_MS 2_000, and FRONT_PHASE_WINDOW_MS is 8_000 — so its
 * 2_000ms still fit with seconds to spare and the gates' reserve
 * (SCAN_GATE_RESERVE_MS) is untouched. The reading that moves is `feedsMs`:
 * it can reach ~1_680ms on a ceiling tick where it used to cap at the 1_600ms
 * feed deadline, and that rise is the leg actually being served.
 *
 * SIZED FROM THE ARITHMETIC, not a literal: `DEX_ADAPTIVE_MAX_MS +
 * BOOST_FEED_ATTEMPT_MS` is exactly the leg's worst case, plus
 * BOOST_FEED_WINDOW_SLACK_MS for the pre-feed steps. If either number moves,
 * this window follows instead of quietly re-dropping the leg.
 */
const BOOST_FEED_WINDOW_SLACK_MS = 320;
export const BOOST_FEED_WINDOW_MS =
  DEX_ADAPTIVE_MAX_MS + BOOST_FEED_ATTEMPT_MS + BOOST_FEED_WINDOW_SLACK_MS;
/**
 * Wall-clock cap for the re-eval pool DB read and the token_stats prune
 * (both race against this deadline; see the call sites). Evidence
 * 2026-09-12 09:23–09:41Z: dead-tick clusters with no completion row at
 * all — the libsql client can hang in internal quota/5xx retries (the same
 * hang the worker's flush-retry guard exists for), and an unbounded DB
 * await wedges runOnce past the ~30s wall clock: abort() publishes the
 * in-flight summary but the completion flush shares the wedged client and
 * never lands. Racing these reads converts the wedge into a normal
 * (diagnosable) timeout row whenever the client recovers, and keeps the
 * scanner's phase budget honest when it doesn't.
 *
 * 2026-09-15: 4000 → 2200 with the tick ladder (see SCAN_TICK_DEADLINE_MS):
 * the pool read plus the slice's pair fetches must fit the ~5.6s race
 * alongside the feeds, and a pool read that needs more than 2.2s is the
 * hang this race exists to convert into a timeout (the slice defers, the
 * pool row survives, the next tick re-reads it).
 *
 * 2026-09-16: 2200 → 800, clamped to the front window (see
 * SCAN_GATE_RESERVE_MS). Most ticks are a pool-cache hit (the 90s TTL), so
 * the typical cost is ~0; the cap only bites on the TTL-expiry tick or when
 * Turso is slow, and 800ms is the point where the read has either landed or
 * is the hang this race exists to convert into a fast, diagnosable miss.
 * What it must NOT do is hold 2.2s while the pair phase and the gates wait
 * behind it — the shape that produced candidate-starved timeout rows.
 *
 * 2026-09-16 (later): 800 → 600, same gate-window funding: the pool read is
 * a cache hit (90s TTL) on most ticks, so the cap only bites on the
 * TTL-expiry tick or a slow Turso — and on those a fast, diagnosable miss
 * (slice deferred to the next rotation slot) beats a pool that spent the
 * candidate's gate window.
 *
 * 2026-09-19: 600 → 1400. The 600 ceiling rested on "most ticks are a cache
 * hit, so the cap only bites on the TTL-expiry tick". Live numbers say the
 * opposite: cron ticks land on freshly recycled isolates (the isolate that
 * answered /health reported dex cacheSize 0, i.e. no warm state), so the 90s
 * pool cache is COLD and the read genuinely happens nearly every tick.
 * Measured over 12 real scans (/debug/tick + heartbeat summary): 178, 230,
 * 352, 388, 442, 445, 448, 449, 457, 457, 544ms — the read sits at 59–91%
 * of a 600ms cap, so any Turso wobble crosses it. When it does,
 * fetchFeedCapped resolves the `[]` fallback; if the DexScreener profiles
 * feed is ALSO empty (429-backoff ticks: http429 1 with blockedForMs ≈ 32s),
 * the tick takes the `empty-feed-and-pool` early return and evaluates
 * NOTHING while still reporting ok:true — and the finally below nulls
 * lastSkip, so /health cannot say why (the only trace is profiles=0/pool=0,
 * which is what the 2026-09-19 06:14–06:57Z history shows for 60–100% of
 * ticks per 10 min: the pool sweep was effectively stopped for stretches).
 * 1600 is sized just ABOVE the fastest failure the DB layer can raise:
 * SCAN_DB_TIMEOUT_MS (1200) is only the TRANSPORT signal, and
 * wrapClientWithHardWall races every call against 1.2x it (= 1440ms) because
 * the libsql client retries internally after an abort. Keeping this cap below
 * that wall meant the scanner's silent `[]` could still win the race, which is
 * the whole failure this raise exists to remove; above it, a failed read
 * arrives as an ERROR and can be answered with the last good pool (see
 * src/poolfallback.ts) instead of costing the tick. The worst case still fits
 * the front window (FEED_DEADLINE_MS 2_800 + 2_400 = 5_200 <
 * FRONT_PHASE_WINDOW_MS 8_000), so it cannot eat the 1_600ms gate reserve.
 *
 * 2026-09-28 (1_600 → 2_400, Workers Paid): live `summary.poolMs` reads
 * 159–518ms, so this is not what a healthy tick spends — it is the ceiling a
 * COLD isolate's read hits (the 90s query cache is cold on most cron ticks)
 * and the ceiling for the deeper read a bigger rotation slice would need (see
 * the RE_EVAL_PER_TICK_MAX note: that slice was doubled experimentally on
 * 2026-09-28 and reverted, so this cap is headroom today). Keeping it
 * comfortably above the DB layer's 1_440ms hard wall is what makes a failed
 * read arrive as an ERROR that can be answered with the
 * last good pool (see src/poolfallback.ts) instead of degrading to feed-only.
 */
const POOL_FETCH_BUDGET_MS = 2_400;
/**
 * The re-eval pool's EDGE cache — Cloudflare's Cache API (caches.default) —
 * which is what makes one pool read serve the whole colo instead of one
 * isolate.
 *
 * WHY (2026-09-28): the read is a Turso round trip of 230-770ms (live
 * dbSteps.getReevalPool) and the in-memory query cache below only covers the
 * isolate that made it. Isolates are recycled constantly here, so most cron
 * ticks were cold and paid the read in full. Keyed by rotation slot, the
 * snapshot is shared: the read happens about once per slot per colo.
 *
 * WHAT IS CACHED: one rotation slot's pool QUERY RESULT and nothing else — no
 * seen-state, no gate decisions. A stale snapshot cannot double-push, because
 * the push path re-checks isTokenSeen (exactly the "candidates 1 / pushed 0"
 * dedupe the tick already reports) and every gate is re-evaluated from live
 * pair data; the worst case is re-offering a coin pushed seconds ago.
 *
 * THE KEY IS THE CORRECTNESS BOUNDARY, NOT THE TTL: the URL carries the
 * rotation slot, so an entry can never answer for a later slot. The TTL only
 * decides how long an unreferenced entry lingers, and it is derived from the
 * same configured period as the in-memory cache so the two expire together.
 *
 * Failure is safe and is never silent: a runtime without the Cache API (the
 * Node container entry) leaves the DB read exactly as it was, and a cache
 * error is counted and logged rather than thrown — see poolCache on the
 * summary, where misses (DB reads) climbing with hits flat is the reading that
 * says the cache is not working.
 */
export const POOL_EDGE_CACHE_URL = "https://reeval-pool.internal/";
/**
 * Floor for the snapshot's Cache-Control max-age. It is normally the
 * configured pool-cache period (90s in production); the floor only matters if
 * that is configured below a minute, where an early expiry costs one DB read
 * and nothing else.
 */
export const POOL_EDGE_CACHE_MIN_TTL_S = 60;

/**
 * The slice of the Cache API this cache uses. Declared locally, like the
 * clients' Cloudflare fetch options, because the repo compiles against
 * @types/node and not @cloudflare/workers-types: caches exists in the Worker
 * runtime, not in the Node types.
 */
interface PoolEdgeCache {
  match(request: Request): Promise<Response | null>;
  put(request: Request, response: Response): Promise<void>;
}

/** The colo cache, or null where the runtime has none (the Node entry). */
export function poolEdgeCache(): PoolEdgeCache | null {
  const runtime = globalThis as { caches?: { default?: PoolEdgeCache } };
  return runtime.caches?.default ?? null;
}

/**
 * FNV-1a (32-bit) of the query fingerprint — the snapshot key's discriminator.
 * A cache key needs to be stable and short, not cryptographic.
 */
export function poolKeyHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * The pool SQL's SHAPE version — the half of the snapshot key the bound
 * fingerprint below cannot see.
 *
 * The fingerprint covers the ARGUMENTS a caller passes; this covers the
 * PREDICATE body, which a build can change without touching one. 2026-10-08:
 * DEAD_POOL_CLAUSE grew the freshness mark (`sweeps_since_reading`), so a
 * snapshot written by the previous build answers a DIFFERENT query — one that
 * still admits the corpses the new predicate drops — and without a version bump
 * the satellite cache would serve it for up to its TTL after the deploy, which
 * is exactly the window an operator reads to judge the change. Bump this
 * whenever the pool SQL's shape changes, not only its bounds.
 *
 * 2026-10-09: the pool gained the no-evidence prune the same way (see
 * Db.POOL_MCAP_EVIDENCE_GRACE_MS), so v3 retires every v2 snapshot — a v2
 * entry holds exactly the rows (no mcap reading, past the grace) the new
 * predicate drops.
 */
export const POOL_QUERY_SHAPE_VERSION = "v5-2026-11-13-near-evidenced";

/**
 * The STABLE half of a pool query, as a key fragment.
 *
 * Every bound in this query is expressed as an offset from the tick's clock,
 * so the absolute values drift every tick while the query they describe does
 * not: a fingerprint over the absolutes would miss every tick and cache
 * nothing. Only a chat-settings (or config) change moves what this covers —
 * plus POOL_QUERY_SHAPE_VERSION, which moves it on a change to the SQL itself.
 * seenChatIds is SORTED because the SQL IN-list does not care about order and
 * the front read does not guarantee one.
 */
export function poolQueryFingerprint(
  opts: {
    seenChatIds?: string[];
    sinceMs: number;
    minLaunchMs: number;
    maxLaunchMs: number;
    windowEntryLaunchMs: number;
    limit: number;
    nearSlots?: number;
    farSlots?: number;
    minQualifyMcap?: number;
    maxQualifyMcap?: number;
    minQualifyLiquidity?: number;
  },
  now: number,
): string {
  const relative = [
    now - opts.sinceMs,
    now - opts.minLaunchMs,
    now - opts.maxLaunchMs,
    now - opts.windowEntryLaunchMs,
  ].join(",");
  const gates = [
    opts.limit,
    opts.nearSlots ?? "",
    opts.farSlots ?? "",
    opts.minQualifyMcap ?? "",
    opts.maxQualifyMcap ?? "",
    opts.minQualifyLiquidity ?? "",
  ].join(",");
  const ids = [...(opts.seenChatIds ?? [])].sort().join("+");
  return poolKeyHash(
    POOL_QUERY_SHAPE_VERSION + "|" + ids + "|" + relative + "|" + gates,
  );
}

/**
 * Edge-cache counters, per isolate (the cache itself is colo-wide, so a hit
 * here may be a snapshot another isolate put). Published on the tick summary
 * as poolCache.
 */
const poolCacheCounters = {
  /** Answered by this isolate's in-memory query cache. */
  memory: 0,
  /** Answered by the colo edge cache: work the DB did not do. */
  hits: 0,
  /** Not cached anywhere: the DB read ran (and seeded the cache). */
  misses: 0,
  /** Snapshots this isolate wrote to the edge cache. */
  puts: 0,
  /** Cache calls that threw. Never fatal — the DB read answers instead. */
  errors: 0,
};

export function poolCacheView(): typeof poolCacheCounters & {
  available: boolean;
} {
  return { available: poolEdgeCache() !== null, ...poolCacheCounters };
}

/**
 * The pool slice one tick evaluates, from the read's own result and the
 * isolate's last good snapshot (see getReevalPoolCached).
 *
 * WHY (2026-10-02, measured): the re-eval pool read costs 2.2-2.9s against
 * the 2.4s POOL_FETCH_BUDGET_MS cap, and the cache-miss tick repeats every
 * ~90s (REEVAL_POOL_CACHE_SECONDS = "90" in production), so a sliver of the
 * reads lose the race and the tick used to continue with `[]` — scan_history
 * `pool 73-97` instead of ~1.2K, i.e. a feed-only sweep for the whole minute.
 * The abandoned read is not wasted (it still warms the cache when it lands),
 * but the tick evaluated a fraction of its pool — and the cap bought NO
 * latency: in the live cluster the ticks that lost the read ran no faster
 * than the ones that got it (5.2-6.2s vs 2.8-5.6s across the same 20
 * minutes), because the join waits out the cap either way.
 *
 * Reusing the previous slice is the same trade PoolFallbackDb already makes
 * for a THROWN read — a stale sweep costs one rotation turn, never a wrong
 * push (every gate re-reads live pair data and seen_tokens blocks a
 * duplicate) — and it is strictly better than evaluating nothing. The
 * distinction the Db layer keeps ("a genuinely empty result is NOT masked")
 * cannot be kept here: a timeout and an empty read arrive as the same value
 * (see fetchFeedCapped), and "no reading" must not become "evaluate
 * nothing" on the one tick that has a last good slice to offer. A cold
 * isolate (no snapshot yet) still gets `[]`, which is exactly today's shape.
 */
export function poolSliceForTick(
  read: TokenStats[],
  lastGood: { stats: TokenStats[] } | null,
): TokenStats[] {
  if (read.length > 0) return read;
  return lastGood?.stats ?? read;
}
/**
 * How long a first-seen token stays eligible for re-evaluation. Must cover
 * the qualifying age window (max 28h) plus a registration margin — the
 * operator runs 30h (28h + 2h slack): coins age into the window while
 * sitting in the pool, since the DexScreener profiles feed only ever
 * contains young tokens.
 *
 * Exported so the offline instruments (scripts/cpu-profile.js, test-filters.js,
 * pool-mcap-floor.js) query the tick's pool instead of restating a window:
 * cpu-profile carried 43h/30min until 2026-09-28, i.e. it measured a wider
 * pool than the scanner ever reads.
 */
export const RE_EVAL_WINDOW_MS = 30 * 60 * 60_000;
/**
 * In-memory TTL for the re-eval pool query, from config.reevalPoolCacheMs
 * (REEVAL_POOL_CACHE_SECONDS, default 180 = 3 min). The pool only changes
 * when new coins are recorded, coins are pushed, or the age window slides —
 * nothing that happens between two 60s scans. The query is index-bounded
 * (see Db.getReevalPool: a launch_ms band scan over a few thousand rows
 * instead of the ~400K-row full scan it used to do — the dominant Turso
 * rows-read consumer, alerted 2026-08-16), so this cache cuts the remaining
 * cost to ~1/3 of a per-scan run at the default 3-min TTL. Stale coins are
 * harmless: the push path re-checks isTokenSeen from the DB before sending,
 * and newly discovered feed coins are evaluated via feedProfiles anyway. A
 * coin that ages into the window while the cache is live is pushed at the
 * next cache expiry, at most reevalPoolCacheMs later (the 3h
 * pre-qualification margin keeps most coins already pooled by then).
 */
/**
 * Margin (minutes) around the qualifying age window: the pool also holds
 * coins that will enter the window within 3h, so they are pushed the moment
 * they qualify instead of being picked up only after a later scan.
 *
 * Exported for the same reason as RE_EVAL_WINDOW_MS: the offline instruments
 * must run the tick's margins, not their own.
 */
export const RE_EVAL_AGE_MARGIN_MIN = 180;
/**
 * Max re-eval-pool coins whose pair data is fetched per tick (the live feed
 * is always included on top). The pair fetch is the scan's dominant cost —
 * ~30 addresses per DexScreener batch inside a 10s internal budget — and
 * once the pool passed ~300 coins (10K+ eligible in the age window,
 * observed 2026-09-05) the fetch consumed the whole 15s tick budget: the
 * worker's abort then fired at the next phase boundary and NO coin was ever
 * evaluated (agedEval 0, empty rejects, zero pushes since 2026-09-03).
 * Slicing the pool into a rotating per-tick window bounds the fetch to ~4
 * batches and hands the budget back to the gates. The slice advances by its
 * own length every tick and wraps, so every pool coin is still re-checked
 * once per full sweep (≈ pool/80 ticks ≈ 6 min at 480 coins — still inside
 * the 3/9-min rotation bands); the SQL rotation bands underneath are
 * untouched. A coin crossing a momentum gate is caught within one sweep
 * instead of same-tick — the price of finishing scans at all.
 *
 * 2026-09-08: 120 → 80. Live phase timings post-Jupiter-pacing-fix showed
 * feedsMs 3.8s (was 5.4s) but evalMs GREW to ~2.9s — the freed feed budget
 * went into evaluating the full 120-coin slice, so ticks still landed at
 * ~11.2s and ~2/3 still tripped the 11s budget (13 ok / 25 T/O per 40).
 * 80/tick cuts evalMs ~1s (each slice coin costs one DexScreener batch
 * slot) while the sweep still covers every coin within the rotation bands.
 *
 * 2026-09-09: 80 → 70. After GeckoTerminal recovered (geo + geoTrend ≈ 40
 * more feed coins/tick) and the pool grew to ~540–595 rows, ~half of ticks
 * tripped even the raised 12s budget by only 100–300ms (12.2–12.8s) — the
 * tick cost is bimodal (~9.5s vs ~12.3s) with the slow tail set by pool
 * slice size × DexScreener batch latency. 70/tick shaves ~1s off evalMs,
 * converting the marginal ticks into completions; the sweep stretches from
 * ~7 to ~8 minutes, well inside the 6/18-min rotation bands, and the hot
 * zone (latency-critical near-entry coins) is re-evaluated EVERY scan
 * regardless of the slice size.
 *
 * 2026-09-09 (later): 70 → 60. The geo feeds stayed healthy and the pool
 * grew to ~710–875 rows: 6 of 12 ticks tripped the 12s budget (12.1–12.3s),
 * 4 in a row. The 0.6× pre-filter prunes the bottom of the pool but not
 * enough at this size. 60/tick shaves another ~0.5–1s off evalMs; the sweep
 * stretches to ~12 min (still inside the 6/18-min rotation bands, and the
 * hot zone is evaluated every scan regardless).
 *
 * 2026-09-10: 60 → 90, paired with the maxQualifyMcap ceiling prune. The
 * 9/10 audit showed the signal ordering let pump-and-dump corpses (NVDA/
 * HOOD/LAPTOP — liquidity $0, peaks in the millions) permanently occupy
 * the band LIMITs; capping the pool at 2× the mcap ceiling removes them,
 * so the same tick budget now evaluates live coins. The freed budget buys
 * back the slice: 90/tick ≈ 1 extra batch (+0.7–1s), validated stepwise
 * (green ticks → 120 next).
 *
 * 2026-09-10 (later): 120 → 180, paired with pipelined batch fetching in
 * DexScreenerClient (2 concurrent batch workers over the shared throttle —
 * each batch's network latency now overlaps the next batch's 350ms spacing
 * instead of stacking behind it; dispatch rate unchanged, so 429 exposure
 * is identical). Sequential fetching was the binding constraint, not the
 * budget: 6 batches (180 coins) cost ~2.7s pipelined vs ~4.6s sequential.
 * Full sweep at the ~730-row pool: ~6 ticks (~6 min). Same rollback rule:
 * budget rows re-appearing in scan-history → drop one step.
 *
 * 2026-09-10 (validated): 180 → 300. Two live /health ticks post-deploy
 * measured total scan cost ~6s (feedsMs 3.7s + evalMs 2.1–2.4s) against the
 * 20s tick budget / 12s target with zero budget trips — the pipelined
 * batches left ~6s of headroom, which buys back the requested ~300/tick
 * sweep volume (10 DexScreener batches ≈ ~4.5s pipelined). Full sweep at
 * the ~710–755-row pool: ~3 ticks. Watch scan-history for budget rows as
 * before; the pool's dominant rejection is now the liquidity gate
 * (dead-liquidity corpses, see the REJECT_LOG trace), so extra slice depth
 * mostly raises the chance a live coin is inside the evaluated window.
 *
 * 2026-09-10 (post-mortem): the zero-push stretch since 09-06 was NOT slice
 * starvation — live /health showed ~215 of ~330 evaluated coins/tick failing
 * the liquidity gate (LAPTOP/NEMOTRON/Ggwiz/ZenoCoin: mcap $100K–$500K over
 * $0–$15 LP). These corpses survive the mcap floor/ceiling prunes (their
 * peak mcap is inside/below the band) and their huge max_mcap_observed
 * ranks them FIRST in every rotation band under the signal ordering, so the
 * 300-coin slice re-checked the same dead tape every sweep. Fix: track peak
 * liquidity per coin (max_liquidity_observed) and prune pool coins whose
 * peak liquidity never reached 0.6× the widest chat's liquidity floor —
 * the same pre-qualification semantics as the mcap prunes.
 *
 * 2026-09-11: 300 → 180 (the documented rollback rule: budget rows
 * re-appearing in scan-history → drop one step). Live evidence: 5 of the
 * last 12 ticks tripped the 12s budget (12.1–12.8s) plus 2 dead ticks,
 * while GeckoTerminal and GMGN re-entered 429 backoff — their per-feed
 * backoff retries stretch feedsMs back toward the 5.5s cap, so the
 * 10-batch (300-coin) eval phase no longer fits behind it. 180/tick ≈ 4
 * pipelined batches (−1.5–2s evalMs) converts the marginal ticks back into
 * completions; at the current ~285-row pool the full sweep still finishes
 * in ~2 ticks. Raise back one step only after a full day of zero budget
 * rows with the geo feeds healthy again.
 *
 * 2026-09-11 (later): 180 → 120. The 180 deploy (09:47Z) did NOT clear the
 * budget rows: 14:00–15:06Z history shows the bimodal pattern unchanged
 * (~85% of ticks at 12.1–12.9s, OK ticks 8–9.4s) — including ticks over a
 * tiny 94-coin pool, proving slice size alone wasn't the binding cost; the
 * 429/502-stretched feed phase (geo + GMGN backoffs, Axiom 502 outage) ate
 * the headroom the rollback assumed. One more step down buys ~1s of evalMs
 * back until the upstream feeds recover. Sweep at the ~240-row pool: ~2
 * ticks; hot zone still evaluated every scan.
 *
 * 2026-09-15: 120 → 150, sized by the PAIR PHASE, not by the pool. The 120
 * cap had become the binding constraint (ticks reported pool 323–489 with
 * poolSliced 120 while poolMs spent only ~1.5s of its allowance, so most of
 * every returned pool was never looked at), but the phase that caps the
 * slice is the pair fetch: DexScreener batches are 30 addresses and every
 * request start is spaced by the shared throttle (DEX_REQUEST_INTERVAL_MS,
 * 350ms), so N batches cost N × spacing and 150 + the feed's ~20 coins is
 * 6 batches ≈ 2.1s — the most that fits the ~5.3s race alongside the feed,
 * pool and push-watch phases while still leaving the gate/push phase its
 * ~1s. Measured: a 300-coin slice (11 batches ≈ 3.9s) pushed the tick past
 * the race, so the abort landed BEFORE the gates and the whole fetch was
 * discarded as `agedEval 0` — the exact waste this number now avoids.
 * Raise it only together with a way to fetch more per second (smaller
 * throttle spacing, or a batch cache that is warmer than 3 min); the pair
 * cache already serves repeat coins for free, and coins left over stay in
 * the pool and are re-read on the next slot.
 *
 * 2026-09-15 (later): 150 → 160, sized to the new dispatch spacing. The
 * throttle went 350 → 250ms (DEX_REQUEST_INTERVAL_MS), which fits ~6 batches
 * inside the same 1.5s pairs cap instead of ~5; 160 slice + the feed's ~20
 * coins = 180 addresses = exactly 6 batches of 30, so every requested address
 * is now actually fetched instead of the last 20 being silently dropped past
 * the deadline. Same rule as above: this number moves only with the fetch
 * rate, and the pair cache keeps serving repeat coins for free on top.
 *
 * 2026-09-19: 130 → 90, sized by the PUSH PATH's deadline for the first time.
 * Every other entry here traded breadth for finishing the tick at all; this one
 * trades it for the CARD. The front phases (feeds ~460 + pool ~540 + pair fetch
 * ~1250, then the gates over ~150 coins) were ending at 3.2-3.4s, and the
 * candidate chain then needs ~250-600ms before it can take the claim — whose
 * gate closes at 3550ms (see cardClaimDeadline / CARD_CLAIM_BUDGET_MS). Live
 * over the two hours before this change: 45 of the last 111 ticks found a
 * candidate and EVERY one of them failed to push (`cand>0 & pushed=0` = 45/45,
 * cardSendDeferredTotal climbing ~20/hour), while the held-back counter stayed
 * low — the chain was reaching the claim and arriving late. The slice and the
 * pair budget are the two knobs that buy that time back, and they are one
 * number in practice: 90 + the feed's ~24 = 114 addresses = 4 batches of 30 at
 * the 250ms spacing, i.e. the pair fetch now finishes in ~1s instead of riding
 * its 1250ms cap, and the gates run over ~40 fewer coins. Cost: the pool sweep
 * stretches by ~1.4× (it is bounded by the rotation bands, not by this number —
 * the hot zone is still evaluated every scan and a deferred coin still rides
 * the feed). Raise it back only with a way to fetch more per second, and only
 * after the delivery rate is healthy again.
 *
 * 2026-09-28 (90 → 180: TRIED, MEASURED, REVERTED to 90). The reasoning for the
 * raise was sound on paper — the paid plan removed the 3550ms claim gate that
 * forced the 2026-09-19 cut, the chain deadline is 6_500ms now, and the pair
 * window was doubled to feed a bigger slice — and it was run live for 20
 * minutes. The measurement says this constant is NOT what bounds coins-per-tick:
 *
 *   reading          slice 90 (09:11–09:14Z)   slice 180 (09:20–09:28Z)
 *   poolSliced       90                        180
 *   agedEval         6–7                       7
 *   candidates       0–1                       0
 *   evalMs           968–1_082                 1_987–2_109
 *   heartbeat ms     1_780–2_539               3_400–3_737
 *   fails.other      119–162                   148–200
 *
 * The extra 90 judgments land almost entirely in `fails.other` — the liquidity
 * and 24h-volume gates. The pool read is dominated by coins whose liquidity has
 * already collapsed below the gate, and an old coin dies on that FIRST gate,
 * before the age check and before the momentum gates. In-window coins are
 * already served every scan by the SQL rotation bands (the hot zone), which is
 * why agedEval does not move with this number: the wider slice buys judgments of
 * dust, not candidates, and pays ~1s of CPU per tick (evalMs) plus ~1.2s of tick
 * wall clock for them. Reverted — the constant is back at 90.
 *
 * Where this measurement points instead is the pool's COIN MIX, not the window:
 * /debug/pool reports 16.8K never-pushed coins eligible in the age window while
 * one tick reads ~350–520 of them and only ~7 of the ~200 it judges reach the
 * age + momentum gates. The liquidity prune (minQualifyLiquidity), the band
 * limits and RE_EVAL_POOL_SIZE are the levers denominated in that gap — move
 * one of them with a measurement like this one, not this slice again.
 */
/**
 * WHY 90 → 150 (2026-10-21, measured): the window was NOT what bounded
 * coverage — the ORDER was. getReevalPool returns hot → near → far, and the old
 * two-lane split took the head of each lane off that list, so the hot band
 * (1,007 rows after the prunes: 25 evidenced returned, 939 fillers) filled both
 * heads and near/far were reached only once the WARM isolate's cursor had
 * advanced. Live that day: cold ticks' reject logs read 70–91min (hot only),
 * warm ticks' 276–438min, and near+far (5,139 rows after the prunes) worked out
 * to ~57 min per pass at 90 rows/min, against a 3/12-minute design.
 *
 * With the zone-aware planner (slicePoolZones) the window is split by each
 * band's OWN cadence, sized against the rows the query actually returned:
 *
 *   hot (evidenced)    25 returned                   → 25/tick, every tick (cap 30)
 *   near (evidenced)   403 over its 6-tick recurrence → 68/tick  (3-min sweep)
 *   far (evidenced)    136 over its 24-tick recurrence → 6/tick   (12-min sweep)
 *   filler             ~550                          → 51/tick  (the rest)
 *
 * 150 is exactly 25 + 68 + 6 + 51: the smallest round window that funds the
 * two band cadences the config promises and still leaves the no-evidence filler
 * lane its old rate (the 90-row split gave it 36, and on the WARM delivery
 * only).
 *
 * WHY NOT SIZE THE ZONE TAKES AGAINST ONE SUB-WINDOW'S APPEARANCE? Serving the
 * whole returned near cohort inside the 3 ticks a slot stays visible would need
 * ~135/tick for near alone (~172 if the band is clipped at its 518-row LIMIT),
 * and the measured cost of the 90 → 180 experiment recorded above is ~1s of eval
 * CPU plus ~1.2s of tick wall clock. 150 is the affordable step on that same
 * evidence, and a recurrence-sized take still meets the 3-minute promise — it
 * spreads the same rows over the 6 ticks the near band's 2 slots take to come
 * round. The cost of that choice is stated in docs/pool-coverage-2026-10-21.md
 * §六: a row that leaves the returned list before its zone's cursor reaches it
 * is re-picked when its sub-window comes round again, not served that appearance.
 *
 * THE COST IS PAIR FETCH, and it was sized from the lane's own arithmetic
 * (dexscreener's pair lane: 30 addresses per batch, 250ms spacing, 3 concurrent
 * lanes → `batches × 250 / 3`). A 150-row slice plus the ~170-coin feed and the
 * tracker head is ~340 addresses = 12 batches ≈ 1.0s of pacing inside the
 * 2,000ms pairs cap; live pairs p50 was 257–274 addresses in 1.2–2.2s ticks
 * before this, so the extra ~60 addresses are ~2 batches. The 2026-09-28
 * experiment at 180 is not a counter-example: its extra rows were hot-band
 * FILLERS (every one failed the liquidity gate), which is exactly what
 * zone-aware allocation stops buying.
 */
export const RE_EVAL_PER_TICK_MAX = 150;

/**
 * Share of the per-tick window the HOT zone's EVIDENCED rows may take.
 *
 * WHY A CAP RATHER THAN "ALL OF THEM" (2026-10-21): the hot band is the
 * latency-critical cohort (coins crossing the age gate right now), so it must
 * be served every tick — but it must not own the window. Its evidenced cohort
 * is 25-81 rows at the live band size, which fits 0.18 × 150 = 27 (a 3-tick
 * cycle, the same as 30); the rest of the 730-row hot band is no-evidence
 * fillers, paged by the query and served by the filler lane like every other
 * zone's. Measured before the split: the hot head consumed the whole 90-row
 * window on cold ticks, which is exactly what starved near/far. The 3 rows
 * this gives up versus 0.2 are what funds the filler reservation.
 */
export const POOL_SLICE_HOT_SHARE = 0.18;

/**
 * Share of the per-tick window the NEAR band's evidenced rows may take.
 *
 * WHY A CAP AND NOT JUST THE APPEARANCE TAKE (2026-10-21, later): the take is
 * sized to the ticks the returned sub-window is actually on screen (see
 * slicePoolZones), which is 190 / 3 ≈ 64 at the live cohort — the number the
 * 3-minute promise needs. A busier market grows that cohort, and an uncapped
 * take would then eat the far lane (the budget is granted in priority order).
 * 0.43 × 150 = 64 covers the live 188-row cohort in its 3-tick appearance
 * (188 / 3 ≈ 63, and a 203-row peak still finishes inside the 6-tick
 * recurrence); a larger band degrades to a longer near sweep instead of
 * starving far.
 */
export const POOL_SLICE_NEAR_SHARE = 0.43;

/**
 * Sibling of POOL_SLICE_NEAR_SHARE for the far band: 0.27 × 150 = 40, the
 * appearance take of the live 155-row far cohort (155 / 3 ≈ 52) with room for
 * the 212-row peak (212 / 40 = 6 ticks, far inside the 24-tick recurrence).
 * Same degradation rule as near.
 */
export const POOL_SLICE_FAR_SHARE = 0.27;

/**
 * Share of the per-tick window the FILLER lane is GUARANTEED, not merely
 * offered as the remainder.
 *
 * WHY A RESERVATION (2026-10-21): filler was "what is left after hot/near/far",
 * which made its cadence a function of the other lanes' appetite. When near and
 * far were correctly sized to their appearance takes they took 146 of the 150
 * rows and filler got 4 — ~100 ticks (~50 min) for the returned cohort, and
 * unbounded when a band grew. 0.12 × 150 = 18 rows/tick is the rate the
 * query's paging needs: the page filter (Db.POOL_BAND_ROTATE_BUCKETS) returns
 * one 64th of each band's no-evidence rows — near's two slots carry ~32 each
 * and hot ~11 per slot, so ~84 rows per 3 min ≈ 14/tick — and the lane must at
 * least match that or a bucket would be replaced before it is read (the
 * starvation the page filter exists to remove). Leftover budget still cascades
 * to the better lanes first (see slicePoolZones).
 */
export const POOL_SLICE_FILLER_SHARE = 0.12;

/**
 * The tick interval the zone cadences are derived from, ms.
 *
 * CLOCK_TICK_SECONDS is 30 in production and the durable ring reads 2.0
 * ticks/min. If the clock is off the cadence stretches with the cron delivery
 * (1/min) — the takes are per-tick, so a slower fleet covers the same bands,
 * just later; nothing is skipped.
 */
export const POOL_SLICE_TICK_MS = 30_000;

/**
 * A zone's RECURRENCE, in ticks: `slots × (pool-cache TTL ÷ tick)`.
 *
 * This is the denominator slicePoolZones divides a zone's returned cohort by,
 * and it is the config's own sweep promise. Db.getReevalPool advances the
 * rotation slot once per cache TTL, so a band with S slots returns each
 * sub-window for S × (TTL ÷ tick) ticks and its whole set once per that many.
 * At production (90s cache, 30s tick): near 2 × 3 = 6 ticks = the 3-minute
 * REEVAL_NEAR_SWEEP_MIN, far 8 × 3 = 24 ticks = the 12-minute
 * REEVAL_FAR_SWEEP_MIN.
 *
 * Deriving it from the SLOTS rather than re-deriving it from the sweep minutes
 * matters: config.ts computes slots = sweep ÷ TTL, so the query's rotation and
 * the slice's cadence move together and cannot disagree when a knob changes.
 *
 * Junk answers one slot on one tick (never a division by zero).
 */
export function poolZoneTicks(slots: number, cacheMs: number): number {
  const s = Number.isFinite(slots) && slots > 0 ? Math.floor(slots) : 1;
  const c = Number.isFinite(cacheMs) && cacheMs > 0 ? cacheMs : POOL_SLICE_TICK_MS;
  return Math.max(1, Math.round((s * c) / POOL_SLICE_TICK_MS));
}

/**
 * Far-tier evidence gate (2026-11-12).
 *
 * The pool query already drops rows with no market-cap evidence after the
 * 3h grace, but a far row can still have a market-cap high-water and NO
 * liquidity evidence: `max_liquidity_observed IS NULL` is deliberately
 * fail-open in the query, and the dead-liquidity mark can only judge a row it
 * has actually read. Those rows are old enough that another pair/eval slot is
 * unlikely to turn them into a candidate; the 240-tick audit's far lane was
 * the largest age cohort and the smallest candidate yield.
 *
 * The gate is applied in the scanner BEFORE the slice and pair fetch, so it
 * saves the expensive half of the tick, not just the gate CPU. It is not a
 * hard drop: 1/8 of the no-evidence rows are kept deterministically as the
 * exploration lane, preserving the chance that a late pool appears. The hash
 * is stable across isolates (unlike a per-tick random sample), so a row's
 * exploration turn cannot move just because the request landed on a cold
 * isolate.
 *
 * A row with either a lifetime liquidity reading or a recent one is allowed:
 * the former is evidence the pool existed; the latter is the stronger signal
 * and is bounded by the same freshness mark the query uses.
 */
export const POOL_FAR_NO_EVIDENCE_DIVISOR = 8;

export function poolFarExplorationBucket(token: string): number {
  if (token.length === 0) return 0;
  const first = token.charCodeAt(0);
  const last = token.charCodeAt(token.length - 1);
  return (first + last * 17) % POOL_FAR_NO_EVIDENCE_DIVISOR;
}

export function poolFarEvidenceOk(
  stats: Pick<
    TokenStats,
    "maxMcapObserved" | "maxLiquidityObserved" | "lastLiquidityUsd" | "sweepsSinceReading"
  >,
): boolean {
  if (stats.maxMcapObserved === null || stats.maxMcapObserved === undefined)
    return false;
  if (
    stats.maxLiquidityObserved !== null &&
    stats.maxLiquidityObserved !== undefined
  )
    return true;
  if (stats.lastLiquidityUsd === null || stats.lastLiquidityUsd === undefined)
    return false;
  return (stats.sweepsSinceReading ?? 0) < DEAD_POOL_MISS_MAX;
}

/**
 * The per-zone slice cursors — the rotation's durable memory.
 *
 * One cursor per FAST zone (hot / near / far) plus one for the filler lane.
 * Keeping them per zone is what makes a cadence expressible: the hot cursor
 * must advance every tick, the near cursor every 6, the far one every 24, and
 * a single cursor over a concatenated list can only do one of those. The
 * filler lane stays one list (no-evidence rows from every zone) because its
 * cadence is not a per-zone promise; it is a single slower sweep.
 */
export interface PoolSliceCursors {
  hot: number;
  /**
   * One cursor per NEAR rotation sub-window (see Db.getReevalPoolBatched:
   * `slot % nearSlots`). A single cursor cannot work: the query swaps the
   * returned sub-window every cache TTL, so a shared cursor advances through
   * the ticks a given sub-window is NOT on screen and resumes at an offset
   * foreign to it — rows get re-served and others are skipped (measured
   * 2026-10-21: 60 of 1,240 far rows never served in 600 ticks).
   */
  near: number[];
  /** One cursor per FAR rotation sub-window (`slot % farSlots`). */
  far: number[];
  filler: number;
}

/** Upper bound on a stored cursor, so a corrupt row cannot wrap for ever. */
export const POOL_SLICE_MAX_CURSOR = 1_000_000;

/** Cursors above this many sub-windows are junk, not a rotation (far caps at 48). */
export const POOL_SLICE_MAX_SLOTS = 48;

/**
 * Parse the durable cursor row (Db.POOL_SLICE_CURSOR_KEY).
 *
 * Absent / junk / partially-written rows answer zeros — a rotation without
 * memory is what the code did before the row existed, never a reason to skip a
 * tick. Values are floored and clamped (negative and NaN are not offsets).
 */
export function parsePoolSliceCursors(
  raw: string | null | undefined,
): PoolSliceCursors {
  const zero: PoolSliceCursors = { hot: 0, near: [], far: [], filler: 0 };
  if (raw === null || raw === undefined || raw === "") return zero;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return zero;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return zero;
  }
  const obj = parsed as Record<string, unknown>;
  const clamp = (value: unknown): number => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(POOL_SLICE_MAX_CURSOR, Math.floor(n));
  };
  // A row written by the pre-sub-window build carries ONE number per band; it
  // becomes that band's slot-0 cursor, and the other sub-windows start at 0.
  // Junk / absent answers [] (cursorAt reads that as 0), never a throw.
  const list = (value: unknown): number[] => {
    if (Array.isArray(value)) {
      return value.slice(0, POOL_SLICE_MAX_SLOTS).map(clamp);
    }
    if (value === undefined || value === null) return [];
    return [clamp(value)];
  };
  return {
    hot: clamp(obj.hot),
    near: list(obj.near),
    far: list(obj.far),
    filler: clamp(obj.filler),
  };
}

/** The row's write shape — a REPLACE, exactly like the parse. */
export function serializePoolSliceCursors(cursors: PoolSliceCursors): string {
  const clean = (value: number): number => {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return Math.min(POOL_SLICE_MAX_CURSOR, Math.floor(value));
  };
  const list = (value: number[]): number[] =>
    (Array.isArray(value) ? value : [])
      .slice(0, POOL_SLICE_MAX_SLOTS)
      .map(clean);
  return JSON.stringify({
    hot: clean(cursors.hot),
    near: list(cursors.near),
    far: list(cursors.far),
    filler: clean(cursors.filler),
  });
}

/**
 * The liquidity floor the re-eval pool prunes on, as a fraction of the widest
 * enabled chat's liquidity gate (`minQualifyLiquidity` in the pool query).
 *
 * 0.6 → 0.8 (2026-09-28). The prune is one-way and permanent — a coin dropped
 * here can never be pushed — which is why it sits BELOW the gate itself, and
 * why the raise is only safe in one direction: a coin whose peak liquidity
 * never reached 0.8 × the floor could never have passed the gate it is pruned
 * against, so no coin that could have been pushed is lost, while the dust that
 * occupied every band's LIMIT (measured 2026-09-10: ~215 of ~330 judged
 * coins/tick failed the liquidity gate) is dropped a little further out of the
 * sweep. Exported so a test pins the ratio instead of copying it.
 */
export const POOL_LIQUIDITY_PRUNE_RATIO = 0.8;

/**
 * The MARKET-CAP floor the re-eval pool prunes on, as a fraction of the widest
 * enabled chat's min-market-cap gate (`minQualifyMcap` in the pool query).
 * 0.6 → 0.8 (2026-09-28), the sibling of POOL_LIQUIDITY_PRUNE_RATIO above.
 *
 * The two constants exist to kill ONE confusion: 0.6 used to be the value of
 * BOTH floors, so "the 0.6 prune" named neither. Each is now named for the
 * gate it scales — $40K gate → $32K floor here, $10K gate → $8K there (the
 * LIVE chat gates $60K, so its floor is $48K; the gate is per-chat, so quote
 * the ratio, not a dollar figure, when the ratio is the thing being changed).
 *
 * Same one-way semantics and the same safety argument as its sibling: a coin
 * whose PEAK market cap never reached 0.8 × the gate could never have passed
 * that gate, so no coin that could have been pushed is lost. The COST is
 * larger than the liquidity sibling's, though: a dropped coin stops updating
 * max_mcap_observed, and market cap is the volatile dimension (a $26K coin
 * gapping past a $40K gate is the very shape this bot hunts) while pool depth
 * moves a few percent at a time. MEASURED before the raise, on this pool
 * (scripts/pool-mcap-floor.js: two runs, 3 + 4 rotation slots, with
 * wrangler [vars] overlaid so the bands are production's):
 * the raise stops re-measuring 4-8 rows per sweep (mean 5.4 over the seven
 * slots sampled) out of the 600-730 the pool returns — 0.5-1% — every one of
 * them peaking at 61-79% of the gate; the net pool falls by 3-6 rows, because a
 * band's freed LIMIT backfills 1-2 rows from the same window.
 *
 * The same run found what actually spreads this sweep thin, and it is not this
 * ratio: 86-89% of the rows the pool returns have NO peak mcap at all, and
 * NULL is KEPT (fail-open), so no ratio reaches them — 0.5 through 0.9 moves
 * the whole pool by ten rows. Backfilling max_mcap_observed at registration, or pruning NULL
 * rows after a grace, is that lever.
 *
 * Deliberately NOT propagated to jupfeeds.TREND_BAND_MCAP_FLOOR_RATIO: that
 * band is a DISCOVERY filter and a token it rejects never enters token_stats
 * at all, so it stays LOOSER than this floor on purpose — the safe direction
 * for a filter no later sweep can undo.
 */
export const POOL_MCAP_PRUNE_RATIO = 0.8;

/**
 * Coverage below which a pair-fetch answer is a TRANSPORT reading rather than
 * a per-coin one — the fraction of requested tokens that must come back before
 * a missing token may be counted as a pool coin swept with no reading (see
 * poolSweepMisses).
 *
 * 0.5 is the transport line the pair phase has always read: below it the
 * whole batch is a refusal, not a per-coin answer. It remains ONE of the
 * Jupiter fallback's two triggers (see pairFallbackPlan); the other is a
 * single unanswered rotation-slice coin, so a pool hole is covered even when
 * the Dex lane answered more than half. This guard is deliberately narrower
 * than that second trigger: only a batch at or above half can advance a
 * freshness mark. Measured on this pool: a refused Dex batch reads `pairs
 * 0-96` against ~150-180 asked (docs/round-trips.md §4.36-4.38,
 * docs/gecko-429.md), i.e. coverage far under half, while a healthy tick reads
 * `pairs 155 pairsJup 120 pairsMissing 0`. Below this floor NOTHING is
 * marked, so a 429 window moves no coin's freshness mark.
 */
export const POOL_SWEEP_HEALTHY_COVERAGE = 0.5;

/**
 * The pool coins one sweep asked for and got NO reading back for (2026-10-08)
 * — the input of the re-eval pool's freshness mark (db.DEAD_POOL_MISS_MAX).
 *
 * `answers` is the token→pair map the pair phase ended with (DexScreener plus
 * the Jupiter fallback), `answered`/`requested` its coverage over the WHOLE
 * batch (tracker head included — that is what the lane was asked for). The
 * rule is deliberately narrow in three ways:
 *
 *  - POOL COINS ONLY. The feed's coins (fresh bonding-curve launches) have no
 *    pair BY DESIGN for their first minutes, and marking one would hold it out
 *    of the pool at the exact moment it graduates. The caller passes the
 *    rotation slice, which excludes every feed coin (see scannedProfiles).
 *  - HEALTHY BATCHES ONLY (see POOL_SWEEP_HEALTHY_COVERAGE). A refusal is a
 *    fact about the transport, and the mark may never be advanced by one.
 *  - IT REPORTS; IT NEVER WRITES. The scanner hands the list to the worker's
 *    end-of-tick flush (worker.flushObservedLiquidity), so a coin that DID get
 *    a reading in the same sweep is reset to 0 by that same flush and the two
 *    halves cannot interleave inside a tick.
 *
 * Pure and exported so the rule is testable offline: the coverage guard is the
 * part that must not drift.
 */
export function poolSweepMisses(
  poolTokens: readonly string[],
  answers: { has(token: string): boolean },
  answered: number,
  requested: number,
): string[] {
  if (poolTokens.length === 0 || requested <= 0) return [];
  if (answered < requested * POOL_SWEEP_HEALTHY_COVERAGE) return [];
  return poolTokens.filter((token) => !answers.has(token));
}

/**
 * The OTHER half of the freshness mark's input (2026-10-29): pool coins the
 * sweep ASKED for and got an ENTRY back for, but no liquidity level.
 *
 * WHY IT EXISTS. poolSweepMisses above counts coins the answer left out — a
 * fact about the TRANSPORT. The mark's unit, though, is a READ, and a pair
 * entry with `liquidity: null` is not one: Jupiter answers a pre-graduation
 * coin exactly that way, and any leg may know a token without knowing a
 * reserve. Feeding the mark only `!answers.has(token)` meant those coins never
 * advanced it, so a row that already held a reading (from a tick when a leg
 * DID answer with one) could never age out of the sweep. Measured live
 * 2026-10-29: `sweeps_since_reading >= 3` on 0 of 50,755 eligible rows, i.e.
 * db.DEAD_POOL_MISS_MAX had never fired once.
 *
 * WHAT IT DOES NOT COUNT: a coin whose entry NAMES a level, whatever that
 * level's scale (pushwatch.namesLiquidityLevel). A non-comparable $600 is
 * proof the pool is not empty — it simply may not JUDGE it — so it keeps the
 * coin out of this list. Only an absent/null number is a sweep without a
 * reading.
 *
 * The SAME coverage guard as the miss list (see POOL_SWEEP_HEALTHY_COVERAGE):
 * a refused batch answered for nobody, and a transport failure may never
 * advance the mark. Pure and exported for the same reason.
 */
export function poolSweepNoReading(
  poolTokens: readonly string[],
  answers: {
    get(token: string):
      | { liquidity?: { usd: number | null } | null }
      | undefined;
  },
  answered: number,
  requested: number,
): string[] {
  if (poolTokens.length === 0 || requested <= 0) return [];
  if (answered < requested * POOL_SWEEP_HEALTHY_COVERAGE) return [];
  return poolTokens.filter((token) => {
    const pair = answers.get(token);
    return pair !== undefined && !namesLiquidityLevel(pair);
  });
}

/**
 * Feed misses a tick must have before they trigger the Jupiter pair fallback
 * on their own (2027-01-01).
 *
 * A fresh bonding-curve launch with no pair is normal, so one feed miss must
 * not spend a Jupiter chunk. Measured over 24h of skipped ticks, though, feed
 * misses were the bulk of `pairsMissing`: >20 hit 45 of 81 skipped ticks, a
 * median 25 coins (one 100-mint chunk). The chunk budget and the shared
 * client's rate window still bound a triggered tick to about one extra
 * request.
 */
export const PAIR_FEED_GAP_TRIGGER = 20;

/**
 * The Jupiter pair fallback's entry rule and ask order (2026-10-26).
 *
 * WHY (measured over 240 ticks): `pairsMissing` summed to 1,476 coin-ticks,
 * and the fallback's old entry rule could not address most of them. It fired
 * only when the Dex lane answered for LESS THAN HALF the addresses. A tick
 * where Dex returns 55-90% (some batches succeed, some 429) therefore never
 * asked Jupiter for the rest, even though those coins had a pair and the
 * gates needed it. The live shape is documented from 2026-10-01: `pairs
 * 137-157`, `pairsJup` ABSENT, `pairsMissing 46-68` on every "recovered"
 * tick.
 *
 * The rule is now: enter on the old transport reading (coverage under half)
 * OR when ANY rotation-slice coin is unanswered OR when feed misses exceed
 * PAIR_FEED_GAP_TRIGGER (see that constant). A single feed miss is still not
 * a trigger: the feed's fresh bonding-curve launches often have no pair yet.
 *
 * The ask order is POOL FIRST. This lane is capped (100 mints per request,
 * four bulk requests per provider window) and `missing` used to preserve the
 * address list's feed-first order, so a scarce chunk went to coins that often
 * have no pair while the rotation slice starved at the tail. The tracker head
 * stays last for the same reason it always did: its own pass owns those rows.
 */
export function pairFallbackPlan(
  addresses: readonly string[],
  poolTokens: ReadonlySet<string>,
  answers: { has(token: string): boolean; size: number },
  feedTokens: ReadonlySet<string>,
): {
  missing: string[];
  poolMissing: number;
  feedMissing: number;
  underHalfCoverage: boolean;
} {
  const poolMissing: string[] = [];
  const rest: string[] = [];
  let feedMissing = 0;
  for (const address of addresses) {
    if (answers.has(address)) continue;
    if (poolTokens.has(address)) poolMissing.push(address);
    else {
      rest.push(address);
      if (feedTokens.has(address)) feedMissing += 1;
    }
  }
  return {
    missing: [...poolMissing, ...rest],
    poolMissing: poolMissing.length,
    feedMissing,
    underHalfCoverage: answers.size < addresses.length * 0.5,
  };
}

/**
 * How long the previous tick's resolved pair map may bridge a gap in this
 * tick's two pair lanes, ms.
 *
 * WHY ONE TICK, NOT A NEW STALENESS POLICY. The client caches already have
 * their own bounds (DexScreener 180s, Jupiter 90s, plus the colo layer), and
 * every reading they hand over still has to pass the scan's content-age gate
 * (`PAIR_CONTENT_MAX_AGE_MS`). This map is the LAST layer: when both lanes
 * answer nothing for an address that this isolate resolved last tick, the
 * previous map can keep the gates fed for one tick instead of marking the coin
 * as a pair blind spot. 90s covers two normal 30s ticks plus jitter, while a
 * Jupiter reading may itself be up to 90s old; 90 + 90 = 180, the same bound
 * the gates already accept. Dex readings carry their own `contentAt`, which
 * this helper checks individually.
 *
 * It is deliberately NOT a chain: addresses filled from this cache are marked
 * in `lastPairsFallback`, and the next tick refuses to reuse them. A persistent
 * outage therefore still surfaces as missing coverage after the bridge, rather
 * than resurrecting the same numbers forever.
 */
export const PAIR_CACHE_FALLBACK_MAX_AGE_MS = 90_000;

/**
 * The cross-isolate carrier for the pair bridge (Cloudflare's Cache API).
 *
 * WHY THIS EXISTS: the bridge above originally lived only in
 * `Scanner.lastPairs`, i.e. inside one isolate. Cron ticks are routinely
 * served by a fresh isolate, so the map needed by the very next tick was
 * often not there at all — the bridge could only help a warm isolate. This
 * carrier publishes the last fully-resolved pair map for the colo, so a cold
 * isolate can fill the same gaps without a second Dex/Jupiter request.
 *
 * The carrier is deliberately per-colo, like the re-eval pool and pin
 * snapshots: the Cache API is not a global store. A different colo still
 * starts cold, but any isolate in this colo can answer. Entries are bounded
 * by PAIR_CACHE_FALLBACK_MAX_AGE_MS and by each reading's own content age; the
 * carrier never weakens either guard.
 */
export const PAIR_SNAPSHOT_CACHE_URL = "https://pair-snapshot.internal/v1";
/**
 * Cap on the carrier. The scan's own address list is at most a few hundred
 * (feed + rotation slice + tracker head); 512 is headroom, not a target.
 */
export const PAIR_SNAPSHOT_EDGE_MAX = 512;

/** A resolved pair map plus the age/no-chain metadata the bridge needs. */
export interface PairBridgeSnapshot {
  at: number;
  pairs: Map<string, PairInfo>;
  fallback: Set<string>;
}

/** Shape check for a cached PairInfo; a malformed entry is simply skipped. */
function isPairInfo(value: unknown): value is PairInfo {
  if (!value || typeof value !== "object") return false;
  const pair = value as Partial<PairInfo>;
  return (
    typeof pair.pairAddress === "string" &&
    pair.pairAddress.length > 0 &&
    !!pair.baseToken &&
    typeof pair.baseToken.address === "string"
  );
}

/**
 * Parse a carrier body without trusting it. The cache is an optimization, not
 * an authority: a malformed entry, an old map or an empty map is a miss, and
 * the caller falls back to the lanes. `at` is the time the RESOLVED MAP was
 * captured, not the time this isolate read the cache entry.
 */
export function parsePairBridgeSnapshot(
  raw: unknown,
  now: number,
  maxAgeMs: number = PAIR_CACHE_FALLBACK_MAX_AGE_MS,
): PairBridgeSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as {
    v?: unknown;
    at?: unknown;
    pairs?: unknown;
    fallback?: unknown;
  };
  if (body.v !== 1) return null;
  if (
    typeof body.at !== "number" ||
    !Number.isFinite(body.at) ||
    body.at <= 0 ||
    now - body.at > maxAgeMs
  ) {
    return null;
  }
  const pairs = new Map<string, PairInfo>();
  if (body.pairs && typeof body.pairs === "object") {
    for (const [token, value] of Object.entries(
      body.pairs as Record<string, unknown>,
    )) {
      if (pairs.size >= PAIR_SNAPSHOT_EDGE_MAX) break;
      if (!isPairInfo(value)) continue;
      pairs.set(token, value);
    }
  }
  if (pairs.size === 0) return null;
  const fallback = new Set<string>();
  if (Array.isArray(body.fallback)) {
    for (const token of body.fallback) {
      if (fallback.size >= PAIR_SNAPSHOT_EDGE_MAX) break;
      if (typeof token === "string" && token.length > 0) fallback.add(token);
    }
  }
  return { at: body.at, pairs, fallback };
}

/**
 * Merge the local previous-tick map with the colo carrier. The local map wins
 * when both name an address; the older `at` wins so an undated Jupiter reading
 * from the carrier cannot be made to look younger by a newer local map. If the
 * local map is stale, it is ignored entirely and the carrier stands alone.
 */
export function mergePairBridgeSnapshots(
  local: {
    pairs: ReadonlyMap<string, PairInfo>;
    at: number;
    fallback: ReadonlySet<string>;
  } | null,
  edge: PairBridgeSnapshot | null,
  now: number,
  maxAgeMs: number = PAIR_CACHE_FALLBACK_MAX_AGE_MS,
): PairBridgeSnapshot | null {
  let merged: PairBridgeSnapshot | null = null;
  if (
    local &&
    local.at > 0 &&
    now - local.at <= maxAgeMs &&
    local.pairs.size > 0
  ) {
    merged = {
      at: local.at,
      pairs: new Map(local.pairs),
      fallback: new Set(local.fallback),
    };
  }
  if (!edge) return merged;
  if (!merged) {
    return {
      at: edge.at,
      pairs: new Map(edge.pairs),
      fallback: new Set(edge.fallback),
    };
  }
  const pairs = new Map(merged.pairs);
  for (const [token, pair] of edge.pairs) {
    if (!pairs.has(token)) pairs.set(token, pair);
  }
  return {
    at: Math.min(merged.at, edge.at),
    pairs,
    fallback: new Set([...merged.fallback, ...edge.fallback]),
  };
}

/**
 * Fill this tick's unanswered addresses from the previous resolved pair map
 * (the isolate-local map, or the colo carrier — see
 * PAIR_SNAPSHOT_CACHE_URL).
 *
 * Pure and exported so the safety rules are unit-tested: an entry is reused
 * only when (1) the previous map is young enough, (2) it was not itself a
 * bridged entry, (3) the current lane did not answer it, and (4) — when the
 * source dated its content — the content is still inside the scan gate's bound.
 * Undated readings (the Jupiter leg) are allowed: the map-age bound above is
 * what dates those. Returns the addresses actually filled, so the caller can
 * publish the bridge as its own reading and never let don't-know read as zero.
 */
export function fillPairGapsFromPriorCache(
  addresses: readonly string[],
  answers: Map<string, PairInfo>,
  prior: {
    pairs: ReadonlyMap<string, PairInfo>;
    at: number;
    fallback: ReadonlySet<string>;
  },
  now: number,
  maxCacheAgeMs: number = PAIR_CACHE_FALLBACK_MAX_AGE_MS,
  maxContentAgeMs: number = PAIR_CONTENT_MAX_AGE_MS,
): Set<string> {
  const reused = new Set<string>();
  if (prior.at <= 0 || now - prior.at > maxCacheAgeMs) return reused;
  for (const address of addresses) {
    if (answers.has(address) || prior.fallback.has(address)) continue;
    const pair = prior.pairs.get(address);
    if (pair === undefined) continue;
    const contentAge = pairContentAgeMs(pair, now);
    if (contentAge !== null && contentAge > maxContentAgeMs) continue;
    answers.set(address, pair);
    reused.add(address);
  }
  return reused;
}

/**
 * `worker_state` row: the stamp the MAINTENANCE invocation leaves (see
 * worker.MAINTENANCE_CRON and Scanner.runMaintenanceJobs), as JSON.
 *
 * WHY DURABLE AND JSON: the two jobs it owns are interval-gated for OTHER
 * reasons — the Birdeye backfill by CU (`birdeye_backfill_at`) and the crime
 * list by a TTL — and both stamps live in their own rows. This row answers a
 * third question neither of them can: "did the trigger deliver, and when?" A
 * tick standing down has to be able to tell "the maintenance invocation owns
 * this leg" from "the trigger is dead", and only its own row can say that —
 * exactly the shape pushwatch.TRACKER_PASS_STATE_KEY has for the pass. It is
 * spelled as a literal in db.SCAN_FRONT_GATE_KEYS (that module cannot import
 * this one), so the tick reads it on the front's ONE read and pays no round
 * trip for the check.
 */
export const MAINTENANCE_PASS_STATE_KEY = "maintenance_pass_at";

/**
 * How stale the maintenance row may be before a scan tick takes the legs back.
 *
 * The trigger fires every 5 minutes (worker.MAINTENANCE_CRON, the
 * five-minute expression spelled in wrangler.toml),
 * so a healthy row is 0-300s old and the window is TWO periods plus a minute
 * of jitter — the same arithmetic worker.TRACKER_PASS_FALLBACK_FRESH_MS uses
 * for its 1-minute trigger (2 periods + jitter). Missing one delivery must not
 * cost the legs (the backfill is an hourly job and the crime list is a
 * network fetch, so a tick that takes them back is doing planned work, not
 * repairing damage); missing several must not cost them either, which is why
 * the fallback is automatic rather than operator-driven.
 */
export const MAINTENANCE_PASS_FALLBACK_FRESH_MS = 11 * 60_000;

/** What Scanner.runMaintenanceJobs leaves in MAINTENANCE_PASS_STATE_KEY. */
export interface MaintenancePassStamp {
  /** Epoch ms the pass finished its legs (written just before the stamp). */
  at: number;
  /** Coins the Birdeye backfill seeded this pass (0 = gate/leg not due). */
  backfill: number;
  /** Whether the crime-wallet list answered ok this pass. */
  crime: boolean;
  /**
   * Which region the invoking delivery ran in (see PassRelayTag and worker.ts's
   * relay block). Omitted when the caller cannot say, so a caller with no
   * answer keeps the stamp's old shape.
   */
  relay?: PassRelayTag;
}

/**
 * Parse the maintenance row (pure — unit-tested). Accepts a bare epoch-ms
 * string too, so a row written by a plainer shape still answers "how old is
 * this" instead of reading as absent. Returns null for anything it cannot
 * trust: the caller's fallback direction is to RUN the legs, and that is the
 * safe side (the legs are idempotent and interval-gated).
 */
export function parseMaintenanceStamp(
  raw: string | null | undefined,
): MaintenancePassStamp | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const fromNumber = Number(raw);
  if (Number.isFinite(fromNumber) && fromNumber > 0) {
    return { at: fromNumber, backfill: 0, crime: false };
  }
  try {
    const parsed = JSON.parse(raw) as {
      at?: unknown;
      backfill?: unknown;
      crime?: unknown;
      relay?: unknown;
    };
    const at =
      typeof parsed.at === "number" && Number.isFinite(parsed.at) && parsed.at > 0
        ? parsed.at
        : null;
    if (at === null) return null;
    const backfill =
      typeof parsed.backfill === "number" && Number.isFinite(parsed.backfill)
        ? parsed.backfill
        : 0;
    // The relay reading is validated and passed through ONLY when present —
    // the same shape rule the writers use, so a row without one parses to the
    // byte-identical object /health served before the relay existed.
    const relay =
      parsed.relay === "inner" ||
      parsed.relay === "failed" ||
      parsed.relay === "skipped"
        ? parsed.relay
        : undefined;
    return {
      at,
      backfill,
      crime: parsed.crime === true,
      ...(relay ? { relay } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Age of the maintenance row in ms, or null when absent/unreadable. A stamp in
 * the FUTURE reads as 0, never negative: the clock-skew rule passRowAgeMs uses,
 * so an isolate whose clock ran ahead cannot make the row look dead.
 */
export function maintenancePassAgeMs(
  raw: string | null | undefined,
  nowMs: number,
): number | null {
  const stamp = parseMaintenanceStamp(raw);
  if (stamp === null) return null;
  return Math.max(0, nowMs - stamp.at);
}

/**
 * Whether the maintenance invocation owns the interval-gated legs right now
 * (pure — unit-tested). False for an absent row, an unreadable one and a
 * non-positive window — every reading it cannot trust — which makes the tick
 * run the legs itself, exactly as it did before this split existed.
 */
export function maintenancePassFresh(
  raw: string | null | undefined,
  nowMs: number,
  freshMs: number,
): boolean {
  if (!(freshMs > 0)) return false;
  const stamp = parseMaintenanceStamp(raw);
  if (stamp === null) return false;
  const age = nowMs - stamp.at;
  if (age < 0) return true; // clock skew: never double-run the legs
  return age < freshMs;
}

/**
 * Whether the launch slot's GeckoTerminal new-pools leg may spend a fetch this
 * tick (pure — unit-tested). `intervalMs` is
 * AppConfig.geckoterminalDiscoveryIntervalMs, 0 = no gate.
 *
 * FAIL-OPEN on every reading it cannot trust, the same discipline the push
 * gates keep for missing data: an absent row (a fresh deploy, a brand-new
 * key), a non-numeric row, or a stamp in the FUTURE (clock skew, or a row
 * written by an isolate whose clock ran ahead) all say DUE. The cost of that is
 * one extra fetch; the cost of the other direction is a discovery leg that
 * silently stops for the length of the skew.
 */
export function geckoDiscoveryDue(
  lastAttemptMs: number,
  nowMs: number,
  intervalMs: number,
): boolean {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return true;
  if (!Number.isFinite(lastAttemptMs) || lastAttemptMs <= 0) return true;
  const age = nowMs - lastAttemptMs;
  if (age < 0) return true;
  return age >= intervalMs;
}

/**
 * Whether the DexScreener boosts lane may spend a fetch this tick (pure —
 * unit-tested). Same contract as geckoDiscoveryDue above: `intervalMs` is
 * AppConfig.dexscreenerBoostsIntervalMs, 0 = no gate, and every reading it
 * cannot trust (an absent row, a non-numeric row, a stamp in the FUTURE from
 * clock skew) says DUE — the fail-open direction, because the cost of one extra
 * fetch is one request while the cost of the other direction is a lane that
 * silently stops for the length of the skew.
 *
 * Deliberately its own named function rather than a shared helper: the two
 * gates are the same arithmetic for DIFFERENT reasons — gecko's is quota-bound
 * on a key, this one is rate-bound on the shared egress IP — and a future
 * change to either cadence should not be able to move the other's by accident.
 */
export function boostsDiscoveryDue(
  lastAttemptMs: number,
  nowMs: number,
  intervalMs: number,
): boolean {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return true;
  if (!Number.isFinite(lastAttemptMs) || lastAttemptMs <= 0) return true;
  const age = nowMs - lastAttemptMs;
  if (age < 0) return true;
  return age >= intervalMs;
}

/**
 * The durable stamp a REFUSED boosts fetch should leave, so the lane is due
 * again when its own pause is over instead of a full interval later (pure —
 * unit-tested; null = leave the dispatch stamp alone). The boosts mirror of
 * geckoDiscoveryRetryStamp below — the same min() arithmetic, its own name and
 * its own reasons, so a future change to either leg's retry cannot silently
 * move the other's (the rule boostsDiscoveryDue already states for the gates).
 * Its sibling (geckoDiscoveryRetryStamp) sits just below it.
 *
 * WHY IT EXISTS (live 2026-10-12). The boosts gate is stamped at DISPATCH,
 * which is right for a success and too expensive for a refusal: the leg's
 * origin answers are refused with `error code: 1015` whenever the edge cache
 * has nothing fresh, and ONE such tick then read `boosts 0` with no request
 * allowed for five more minutes — four more ticks of a lane that had nothing
 * wrong with it. The client's own pause is 60s on the first refusal and
 * doubles per consecutive one (see BOOSTS_429_BACKOFF_MS), so aiming the gate
 * at the pause's end turns a refusal into a one-tick loss and leaves a genuine
 * wall back at the old cadence by the fourth refusal — 60 → 120 → 240 → 480s
 * is already past this lane's 300s interval, so the min() clamps it and the
 * widening never turns into a request a minute forever.
 *
 * THE MIN() IS THE SAFETY ARGUMENT, not a detail: the retry is aimed at the
 * pause end but never past `now + interval`, so this can only ever make the
 * leg due EARLIER than the cadence already allowed — a pause the ladder has
 * widened past the interval returns the ordinary gate unchanged.
 *
 * Aimed AT the pause end and not a margin past it for the reason the gecko
 * version documents: ticks arrive one minute apart, so a stamp a hair early
 * only costs that same minute — a paused lane answers without spending a
 * request, so an early retry is never a request paid for nothing.
 *
 * A failure that armed no pause at all — an empty 200 list, a 4xx/5xx, a
 * budget drop that was never sent — returns null and leaves the full interval
 * in place.
 */
export function boostsDiscoveryRetryStamp(
  pauseEndMs: number,
  nowMs: number,
  intervalMs: number,
): number | null {
  if (!Number.isFinite(pauseEndMs) || !Number.isFinite(nowMs)) return null;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
  if (pauseEndMs <= nowMs) return null;
  const retryAt = Math.min(pauseEndMs, nowMs + intervalMs);
  return Math.round(retryAt - intervalMs);
}

/**
 * The durable stamp a REFUSED fetch should leave, so the leg is due again when
 * the host's own pause is over instead of a full interval later (pure —
 * unit-tested; null = leave the dispatch stamp alone).
 *
 * The gate above compares `now - stamp >= intervalMs`, so "due at T" is
 * expressed as `T - intervalMs`.
 *
 * THE MIN() IS THE SAFETY ARGUMENT, not a detail: the retry is aimed at the
 * pause end but never past `now + interval`, so this can only ever make the leg
 * due EARLIER than the cadence already allowed. A keyless feed is the case that
 * matters — its 429 pause is the full 5-minute interval and escalates past it,
 * so the clamp returns the ordinary gate unchanged and the alternate-host probe
 * cadence is exactly what it was (live before this change: the primary's pause
 * and the gate expired together, which is why the retry resumed at all). A
 * keyed feed pauses 60s on a transient 429 (see GECKO_KEYED_429_BACKOFF_MS),
 * and that is the whole gain: one tick of lost discovery instead of five.
 *
 * Aimed AT the pause end and not a margin past it, because ticks arrive one
 * minute apart: a stamp a few seconds late makes the next tick miss its window
 * and pushes the retry out a further minute, while a stamp a hair early only
 * costs that same minute — a paused host answers without spending a request
 * (see GeckoTerminalClient.get), so an early retry is never a request paid for
 * nothing.
 *
 * WHY THIS EXISTS (live 2026-09-28): the dispatch stamp is right — a failed
 * attempt may still have been billed, and retrying every tick until one
 * succeeds is exactly the spend the window exists to stop — but charging a
 * REFUSAL a full interval made one transient 429 zero the leg for a whole
 * window: 5 of 22 requests were refused, `consecutive429` never above 1, and
 * the retry only resumed because the tick's own front overhead happened to
 * carry it past the pause boundary.
 *
 * A failure that armed no pause at all (an empty page, a 5xx) returns null and
 * leaves the full interval in place — the same rule the client keeps for the
 * hosts themselves.
 */
export function geckoDiscoveryRetryStamp(
  pauseEndMs: number,
  nowMs: number,
  intervalMs: number,
): number | null {
  if (!Number.isFinite(pauseEndMs) || !Number.isFinite(nowMs)) return null;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
  if (pauseEndMs <= nowMs) return null;
  const retryAt = Math.min(pauseEndMs, nowMs + intervalMs);
  return Math.round(retryAt - intervalMs);
}

/**
 * Pure rotation-slice over the pool-only token list (exported for offline
 * unit tests). Returns the ≤ maxPerTick window starting at `cursor` plus the
 * next cursor; pools at or below maxPerTick are taken whole with the cursor
 * reset. A full window that would run past the end takes only the remaining
 * tail and resets the cursor — the next tick starts a fresh sweep from the
 * top instead of wrapping back over items it just covered. Successive calls
 * with the returned cursor cover every item exactly once per sweep — no
 * gaps, no duplicates.
 */
export function slicePoolRotation<T>(
  items: T[],
  cursor: number,
  maxPerTick: number,
): { slice: T[]; nextCursor: number } {
  // A deferred initial card is a make-up obligation. When its token is still
  // present in the normal pool, move it ahead of the rotating window so a
  // busy pool cannot make it wait for another sweep. The stronger case — the
  // coin fell out of the query entirely, so this list never sees it — is
  // handled by the feed make-up pass (see deferredmakeup.ts), which pulls it
  // back through the one list the tick always evaluates.
  const priority = items.filter((item) => {
    const token = (item as { tokenAddress?: unknown }).tokenAddress;
    return typeof token === "string" && isDeferredToken(token);
  });
  const ordinary = items.filter((item) => !priority.includes(item));
  const ordered = priority.length > 0 ? [...priority, ...ordinary] : items;
  if (ordered.length <= maxPerTick) return { slice: ordered, nextCursor: 0 };
  const start = cursor % ordered.length;
  const end = start + maxPerTick;
  if (end <= ordered.length) {
    return { slice: ordered.slice(start, end), nextCursor: end % ordered.length };
  }
  return { slice: ordered.slice(start), nextCursor: 0 };
}

/** Write one sub-window's cursor back into its band's per-slot list. */
function withSlot(list: number[], index: number, value: number): number[] {
  const out = Array.isArray(list) ? list.slice() : [];
  while (out.length <= index) out.push(0);
  out[index] = value;
  return out;
}

/**
 * One zone's slice for this tick, plus the ROOM it has left: how many more rows
 * it could serve from the same cursor without wrapping past the zone's end
 * (0 when the zone is taken whole or its window reached the end — the tail
 * rule in slicePoolRotation, which this deliberately does not change).
 */
function planLane<T>(
  items: T[],
  cursor: number,
  take: number,
): { slice: T[]; nextCursor: number; room: number } {
  if (take <= 0 || items.length === 0) {
    return { slice: [], nextCursor: cursor, room: 0 };
  }
  const { slice, nextCursor } = slicePoolRotation(items, cursor, take);
  const start = cursor % items.length;
  const room =
    items.length <= take || start + take >= items.length
      ? 0
      : items.length - start - take;
  return { slice, nextCursor, room };
}

/**
 * Per-feed candidate attribution for the feed half of a tick.
 *
 * Pure so the accounting is testable without a scanner: every candidate
 * whose token is in `feedTokens` is counted under its `discoveredVia`
 * (null/empty → "legacy"), and candidates from the pool slice are ignored.
 * The caller passes the feed half explicitly because the pool slice's
 * discovered source is not the lane that evaluated it.
 */
export function countFeedCandidates(
  candidates: ReadonlyArray<{
    tokenAddress: string;
    discoveredVia?: string | null;
  }>,
  feedTokens: ReadonlySet<string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of candidates) {
    if (!feedTokens.has(c.tokenAddress)) continue;
    const feed = c.discoveredVia || "legacy";
    out[feed] = (out[feed] ?? 0) + 1;
  }
  return out;
}

/**
 * The same attribution as countFeedCandidates, deduped by MINT rather than by
 * (mint, chat) row. `feedCandidates` answers "how many delivery chances did
 * this feed produce this tick"; this answers "how many distinct coins". Both
 * are needed: a multi-chat coin is one discovery but several evaluations, and
 * only the pair can tell candidate inflation from real feed yield.
 */
export function countFeedCandidatesUnique(
  candidates: ReadonlyArray<{
    tokenAddress: string;
    discoveredVia?: string | null;
  }>,
  feedTokens: ReadonlySet<string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!feedTokens.has(c.tokenAddress) || seen.has(c.tokenAddress)) continue;
    seen.add(c.tokenAddress);
    const feed = c.discoveredVia || "legacy";
    out[feed] = (out[feed] ?? 0) + 1;
  }
  return out;
}

/**
 * The tick's pool window, allocated by ZONE and cadence (2026-10-21).
 *
 * WHY THIS REPLACES THE TWO-LANE (EVIDENCE/FILLER) SPLIT: that split answered
 * "which rows can the sweep act on" but not "how often does each band come
 * round". The row order it sliced was getReevalPool's hot → near → far, and
 * the hot band's head is 25 evidenced rows + 939 fillers at the live size —
 * wider than the whole window — so the near/far bands were reached only when a
 * warm isolate's cursor had already advanced past it. Measured 2026-10-21:
 * cold ticks scanned ages 70–91min, warm ticks 276–438min, and near+far (5,139
 * rows after the prunes) worked out to ~57 min per pass against a 3/12-min
 * design.
 *
 * THE ALLOCATION IS NOW DENOMINATED IN THE DESIGN'S OWN NUMBERS:
 *
 *   hot   (evidenced) : every tick, capped at POOL_SLICE_HOT_SHARE of the
 *                       window — the coin about to cross the age gate must not
 *                       wait for a rotation.
 *   near  (evidenced) : len / nearTicks, where nearTicks is the near band's
 *                       recurrence in ticks (poolZoneTicks: 2 slots × 90s ÷
 *                       30s = 6). 403 returned / 6 ≈ 68 per tick, so the band
 *                       is swept once per 3 minutes — the cadence
 *                       REEVAL_NEAR_SWEEP_MIN promises.
 *   far   (evidenced) : len / farTicks, the same derivation (8 × 90s ÷ 30s =
 *                       24, from REEVAL_FAR_SWEEP_MIN): 136 / 24 ≈ 6 per tick,
 *                       i.e. the 12-minute far sweep, on the same delivery as
 *                       everything else.
 *   filler            : whatever the three above leave. The no-evidence rows
 *                       are not a cadence promise; they keep a single slower
 *                       lane, and at 150 they get 51/tick — more than the old
 *                       90-row split's 36, which it only got on warm ticks.
 *
 * THE WINDOW IS A BUDGET, NOT A QUOTA: a zone smaller than its computed take
 * hands the remainder to the next zone (near → far → hot → filler), so an empty
 * band never leaves slots idle. Each zone is served through slicePoolRotation
 * with its OWN cursor, so the tail rule (serve the remainder, reset) and the
 * deferred-coin priority are inherited unchanged, and no row is served twice
 * within a zone's sweep.
 *
 * The takes are computed from the RETURNED list lengths, not from the database
 * bands: the query has already applied its LIMITs, and the rotation's job is to
 * cover what the tick actually can act on. A band the query clipped is not
 * this function's to fix — see docs/pool-coverage-2026-10-21.md for that split.
 *
 * THE APPARENT COHORT IS ROTATING — DIVIDE BY ITS APPEARANCE, NOT THE
 * RECURRENCE (2026-10-21, later the same day). Db.getReevalPoolBatched does not
 * return a stable near/far list: it advances `poolRotationSlot` every cache TTL
 * (90s here) and returns ONE age sub-window of each band (nearSlots 2, farSlots
 * 8). A given sub-window is therefore on screen for `cache / tick` ticks (3) out
 * of its recurrence (`slots × cache / tick`: 6 and 24). Dividing the returned
 * cohort by the RECURRENCE left each sub-window only 1/slots swept, and — worse
 * — the shared per-zone cursor kept advancing on the ticks the sub-window was
 * NOT returned, so when it came back the cursor resumed at an offset foreign to
 * it: rows were re-served and other rows were skipped. The live sizes make that
 * concrete: far's 8 sub-windows were each served ~21 of 155 rows per cycle, and
 * a simulation with the real function left 60 of 1,240 far rows unserved after
 * 600 ticks (~5h). The static-cohort test could not see it because it fed the
 * same array every tick.
 *
 * The take is therefore `ceil(len / appearance)` — the ticks the sub-window is
 * actually shown — so 3 ticks fund a full sub-window and the third tick's tail
 * resets the cursor to 0 (3 × ceil(190/3) = 192 ≥ 190). The recurrence constants
 * still describe the promise (near 3 min, far 12 min), but they are no longer
 * the divisor. `nearSlots`/`farSlots` default to 1, which keeps the old
 * recurrence behaviour for a caller that has a stable cohort (and the tests
 * that model one).
 *
 * THE SHARE CAPS are the safety valve the corrected divisor needs: at the live
 * cohorts the cadence takes are 64 (near) + 52 (far) + 30 (hot) = 146 of 150,
 * leaving the filler lane 4. A band that grows with market activity would ask
 * for more than its share and eat the other lane, so each is capped at its live
 * need plus a row of headroom (0.43 / 0.35 of the window) and degrades to a
 * longer sweep instead. The filler lane is what is left, exactly as it was
 * before this split; at the live size that is ~4/tick, i.e. a ~90-minute sweep
 * for the no-evidence rows — they are not a cadence promise, and 90 minutes is
 * still well inside POOL_MCAP_EVIDENCE_GRACE_MS (3h since 2026-10-27).
 */
export function slicePoolZones<T>(
  zones: { hot: T[]; near: T[]; far: T[]; filler: T[] },
  cursors: PoolSliceCursors,
  maxPerTick: number,
  opts: {
    nearTicks: number;
    farTicks: number;
    /** Rotation sub-windows per band (see Db.getReevalPoolBatched). 1 = stable. */
    nearSlots?: number;
    farSlots?: number;
    /** This tick's pool rotation slot (poolRotationSlot) — selects the sub-window cursor. */
    slot?: number;
  },
): {
  slice: T[];
  cursors: PoolSliceCursors;
  /** Rows served per zone THIS tick — counts, not offsets (unlike cursors). */
  served: { hot: number; near: number; far: number; filler: number };
} {
  const window = Math.max(0, Math.floor(maxPerTick));
  const empty = { hot: 0, near: 0, far: 0, filler: 0 };
  if (window === 0) {
    return { slice: [], cursors, served: empty };
  }
  const ticks = (value: number): number =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
  const slotCount = (value: number | undefined): number =>
    Number.isFinite(value) && (value as number) > 0
      ? Math.floor(value as number)
      : 1;
  // The ticks a sub-window is on screen, from the same two numbers the pool
  // query uses for its slot: recurrence ÷ slots. A junk/absent slot count is 1
  // (a stable cohort), which reduces to the recurrence — the old behaviour.
  const appearance = (recurrence: number, slots: number | undefined): number =>
    Math.max(1, Math.round(recurrence / slotCount(slots)));
  // Which sub-window this tick's query returned. The cursor MUST be that
  // sub-window's own: the alternative (one shared cursor) advances through the
  // ticks this sub-window is off screen and resumes at a foreign offset, which
  // re-serves some rows and skips others — the starvation this fix removes.
  const nearSlots = slotCount(opts.nearSlots);
  const farSlots = slotCount(opts.farSlots);
  const slot = Number.isFinite(opts.slot) ? Math.floor(opts.slot as number) : 0;
  const nearIdx = nearSlots > 1 ? ((slot % nearSlots) + nearSlots) % nearSlots : 0;
  const farIdx = farSlots > 1 ? ((slot % farSlots) + farSlots) % farSlots : 0;
  const cursorOf = {
    hot: cursors.hot,
    near: cursors.near[nearIdx] ?? 0,
    far: cursors.far[farIdx] ?? 0,
    filler: cursors.filler,
  };
  const takes = { hot: 0, near: 0, far: 0, filler: 0 };
  // Wants are computed independently, then GRANTED in priority order against
  // one shrinking budget: a zone's own cadence can ask for more than the
  // window (nearTicks = 1 is the extreme), and the answer must be a truncation,
  // never a slice longer than RE_EVAL_PER_TICK_MAX.
  const wantHot = Math.min(
    zones.hot.length,
    Math.max(1, Math.round(window * POOL_SLICE_HOT_SHARE)),
  );
  // Filler is a RESERVED lane, not the remainder (see
  // POOL_SLICE_FILLER_SHARE): its share is held back before near/far are
  // granted, so a busy evidenced cohort can never squeeze it to zero. An empty
  // filler lane reserves nothing and the budget goes to the other zones as it
  // always did. Any budget the reservation does not use still cascades through
  // the priority order below (filler comes last, as before).
  const fillerReserve = Math.min(
    zones.filler.length,
    Math.max(0, Math.round(window * POOL_SLICE_FILLER_SHARE)),
  );
  // The share caps arbitrate between the two ROTATING bands; a caller with a
  // stable cohort (no slot counts) gets the recurrence take exactly, which is
  // what the pre-rotation contract and its unit test describe.
  const nearCap =
    opts.nearSlots === undefined
      ? zones.near.length
      : Math.floor(window * POOL_SLICE_NEAR_SHARE);
  const farCap =
    opts.farSlots === undefined
      ? zones.far.length
      : Math.floor(window * POOL_SLICE_FAR_SHARE);
  const wantNear = Math.min(
    zones.near.length,
    Math.ceil(
      zones.near.length / appearance(ticks(opts.nearTicks), opts.nearSlots),
    ),
    nearCap,
  );
  const wantFar = Math.min(
    zones.far.length,
    Math.ceil(
      zones.far.length / appearance(ticks(opts.farTicks), opts.farSlots),
    ),
    farCap,
  );
  let budget = window - fillerReserve;
  takes.hot = Math.min(wantHot, budget);
  budget -= takes.hot;
  takes.near = Math.min(wantNear, budget);
  budget -= takes.near;
  takes.far = Math.min(wantFar, budget);
  takes.filler = fillerReserve;
  const plans = {
    hot: planLane(zones.hot, cursorOf.hot, takes.hot),
    near: planLane(zones.near, cursorOf.near, takes.near),
    far: planLane(zones.far, cursorOf.far, takes.far),
    filler: planLane(zones.filler, cursorOf.filler, takes.filler),
  };
  // Spare budget: near first (the band most likely to hold a qualifier), then
  // far, then hot, then the filler lane. A zone's ROOM — not its list length —
  // is what is offered: a zone sitting at the end of its list serves a tail
  // and resets (see slicePoolRotation), so it has nothing more to give this
  // tick even though rows remain behind the cursor. Re-slicing with the SAME
  // cursor only EXTENDS the run, so no zone wraps back and no row is served
  // twice.
  let idle =
    window -
    (plans.hot.slice.length +
      plans.near.slice.length +
      plans.far.slice.length +
      plans.filler.slice.length);
  for (const zone of ["near", "far", "hot", "filler"] as const) {
    if (idle <= 0) break;
    const room = plans[zone].room;
    if (room <= 0) continue;
    const add = Math.min(room, idle);
    const servedBefore = plans[zone].slice.length;
    plans[zone] = planLane(zones[zone], cursorOf[zone], takes[zone] + add);
    takes[zone] += add;
    idle -= plans[zone].slice.length - servedBefore;
  }
  return {
    slice: [
      ...plans.hot.slice,
      ...plans.near.slice,
      ...plans.far.slice,
      ...plans.filler.slice,
    ],
    cursors: {
      hot: plans.hot.nextCursor,
      near: withSlot(cursors.near, nearIdx, plans.near.nextCursor),
      far: withSlot(cursors.far, farIdx, plans.far.nextCursor),
      filler: plans.filler.nextCursor,
    },
    served: {
      hot: plans.hot.slice.length,
      near: plans.near.slice.length,
      far: plans.far.slice.length,
      filler: plans.filler.slice.length,
    },
  };
}

/** One qualifying coin, prepared for a specific chat. */
export interface QualifyingCoin {
  chatId: string;
  profile: TokenProfile;
  pair: PairInfo;
  stats: TokenStats;
}

/**
 * Why a single coin was rejected for one chat (surfaced via /health so the
 * operator can see exactly which filter blocked which coin). Only the coin's
 * first failing gate is recorded, and the list is bounded to keep the
 * heartbeat JSON small.
 */
export interface RejectionEntry {
  symbol: string;
  /**
   * The coin's Solana mint — `pair.baseToken.address`, or the address the coin
   * was looked up by when a pair carries none.
   *
   * WHY (2026-10-11). The rest of this entry is what an operator READS, but a
   * symbol is not an identity: pump.fun hands the same ticker to many mints,
   * and a live sample showed the log's `INTENTS` entries belonging to 08:38 /
   * 09:14 / 09:44 launches while the pushed INTENTS launched at 07:22 — all 16
   * same-symbol candidates in a 100-entry sample failed a ±3-minute
   * launch-time check. Without the mint a rejected coin could not be joined to
   * its own token_stats row (`/debug/token?mint=`), so "the feed read this coin
   * as dead" could not be told apart from "the reading was missing". With it,
   * `/health.summary.rejects` joins to `/debug/token` directly.
   *
   * DATA ONLY: no gate reads this field, so no filter behaviour changes. It
   * costs ~55 bytes per entry (a mint is 32–44 base58 chars) — ~1.1KB on the
   * 20-slot eval ring and ~0.3KB on the five-slot chain ring, which is the
   * byte accounting REJECT_LOG_MAX's 50 → 20 trim was made against.
   */
  token: string;
  ageMin: number;
  mcapUsd: number;
  vol5Usd: number;
  chgPct: number;
  reason: string;
  /**
   * True when this coin is an UNPAID deferred-card obligation (a coin the bot
   * owes somebody a card) rather than one of the feed's own discoveries.
   *
   * Marked because the two are otherwise indistinguishable in the list, and
   * the debt is the entry an operator actually reads the log for: it is the
   * only rejection that explains a standing obligation instead of a missed
   * card (see logBudget — owed coins are also exempt from the feed's slot
   * budget, for the reason recorded there).
   */
  owed?: boolean;
}

/** Rejection reasons from the last completed scan (surfaced via /health). */
/**
 * The four legs the pool stage is made of, in the order they run (see
 * ScanSummary.poolLegMs and Scanner.enterStage, which names each one before it
 * starts and banks the closing one).
 *
 * They are named individually because they are the block the 2026-10-01
 * outage could not attribute: 73 cut ticks said only `cut in the pool stage`,
 * and the four caps behind that word summed to 10_500ms against a 6_400ms
 * window. The cut clause names the leg that was open; this reading names how
 * long each leg took on a tick that finished normally.
 */
export type FrontLeg = "pool-read" | "front-write" | "pairs" | "pairs-jup";

const FRONT_LEG_STAGES: ReadonlySet<string> = new Set<string>([
  "pool-read",
  "front-write",
  "pairs",
  "pairs-jup",
]);

/**
 * The discovery-feed legs, named for ScanSummary.feedLegMs.
 *
 * WHY THEY ARE NAMED INDIVIDUALLY (2026-10-16). The pair lane was the tick's
 * biggest piece and is answered (see docs/tick-pair-phase-2026-10-16.md); the
 * feed phase is the next lever — but `feedsMs` reports it as ONE number, 666–
 * 1,343ms of a 3,125–3,816ms tick, so "which leg to trim" could only be
 * guessed. These names make the long pole readable before anything is cut.
 *
 * The roster is the legs the phase actually has: `gecko` (new-pools, keyed and
 * cadence-held) and `geoTrend` (trending, keyless) are one client's two legs
 * and stay apart on purpose — different cadences, different sizes. `backfill`
 * is the one leg the fan-out does NOT carry: it is awaited in series after the
 * join, which is exactly the shape a per-leg reading exists to make visible.
 */
export type FeedLeg =
  | "profiles"
  | "gecko"
  | "pump"
  | "raydium"
  | "meteora"
  | "geoTrend"
  | "boosts"
  | "gmgn"
  | "axiom"
  | "jup"
  | "jupTrend"
  | "backfill";

export interface ScanSummary {
  profiles: number;
  /**
   * DexScreener boosted-token feed size this scan (paid promotion slots,
   * 0 when disabled/blocked). Optional leg — a drop is named in
   * `subreqSkip`.
   */
  boosts: number;
  /**
   * Whether the boosts cadence gate allowed a fetch on this tick
   * (DEXSCREENER_BOOSTS_INTERVAL_SECONDS + Db.DEX_BOOSTS_AT_KEY). false = the
   * tick was inside the window, so the lane cost nothing at all: read together
   * with `boosts`, `boosts 0` + `boostsDue false` is the gate working while
   * `boosts 0` + `boostsDue true` is a fetch that came back empty or refused.
   */
  boostsDue?: boolean;
  /**
   * Epoch the durable gate was re-armed to after this tick's boosts fetch came
   * back REFUSED, so the lane is due again the moment its own 60s pause
   * expires (see boostsDiscoveryRetryStamp / BOOSTS_429_BACKOFF_MS in
   * src/dexscreener.ts). Absent on a tick that was held back, succeeded, or
   * failed without arming a pause — so `boostsRetryAt` is the reading that
   * says one 429/1015 cost the lane its pause instead of its whole interval.
   */
  boostsRetryAt?: number;
  /** pump.fun discovery feed size this scan (0 when blocked/unconfigured). */
  pump: number;
  /**
   * True when that pump.fun batch came from the GECKO FALLBACK slot (see
   * pumpfunDiscoveryLimit). LEGACY as of 2026-09-28: production runs
   * PUMPFUN_PROFILE_LIMIT=50, i.e. the always-on branch, so this flag is only
   * ever set by a configuration that still routes gecko through the pump
   * fallback (always-on limit 0 + a fallback size > 0).
   */
  pumpFallback?: boolean;
  /**
   * Meteora Data API discovery feed size this scan (METEORA_FALLBACK_LIMIT,
   * 0 when disabled/unconfigured). Since 2026-09-28 this layer is GECKO'S
   * COVER, so a non-zero count is the proof that gecko delivered nothing this
   * tick — either because the cadence gate held it back (see `geoDue`) or
   * because the fetch it was allowed came back empty or refused. See the
   * launch-slot chain in src/scanner.ts.
   */
  meteora: number;
  /**
   * Raydium LaunchLab feed size this scan (RAYDIUM_LAUNCH_LIMIT, 0 when
   * disabled or when the fetch degraded to an empty feed). The FOURTH launch
   * source and an always-on one like pump.fun: one keyless request per tick,
   * newest-first by `createAt`. A 0 here is normal (a quiet window) and not
   * proof of a block — `/debug/raydium-launch` carries the refusal
   * diagnostics (status, 429s, pause). See src/raydiumlaunch.ts.
   */
  raydium: number;
  /**
   * GeckoTerminal new-pools feed size this scan (0 when blocked, held back by
   * the cadence, or unconfigured). Read together with `geoDue`: `geo 0` with
   * `geoDue false` is the cadence doing its job, `geo 0` with `geoDue true` is
   * a fetch that came back with nothing.
   */
  geo: number;
  /**
   * Whether the new-pools cadence gate allowed a fetch on this tick
   * (GECKOTERMINAL_DISCOVERY_INTERVAL_SECONDS + Db.GECKO_DISCOVERY_AT_KEY).
   * false = the tick was inside the window, so the leg cost nothing at all.
   */
  geoDue?: boolean;
  /**
   * Epoch the durable gate was re-armed to after this tick's gecko fetch came
   * back REFUSED, so the leg is due again the moment the host's own pause
   * expires (see geckoDiscoveryRetryStamp). Absent on a tick that was held
   * back, succeeded, or failed without arming a pause — so `geoRetryAt` is the
   * reading that says a 429 cost the feed its pause instead of its interval.
   */
  geoRetryAt?: number;
  /** GeckoTerminal trending-pools feed size this scan (momentum, 0 when disabled). */
  geoTrend: number;
  /** Jupiter recent-launchpad feed size this scan (0 when disabled/blocked). */
  jup: number;
  /** Jupiter trending feed size this scan (0 when disabled/blocked). */
  jupTrend: number;
  /** GMGN trending feed size this scan (0 when disabled/blocked). */
  gmgn: number;
  /** Axiom Trade trending feed size this scan (0 when disabled/not logged in). */
  axiom: number;
  /** Arkham smart-money enrichments this scan (0 when no key configured). */
  arkham: number;
  /** Jupiter organic-score card enrichments this scan (0 = the 🌱 有機度 line
   * had no data). Counted so a line that vanishes from the card is visible in
   * /health instead of only being noticed on the card itself. Read TOGETHER
   * with `organicCards` below, which is what makes it a rate rather than a
   * count. */
  organic: number;
  /**
   * Card reads ATTEMPTED this scan — one per coin that reached the 🌱 有機度
   * slot (see the slot in the candidate chain). Read with `organic`:
   * `organicCards - organic` is "how many cards lost the line this scan", and
   * `organicWhy` names the reason for the last one.
   *
   * WHY IT EXISTS (2026-10-17). The operator reported that many first-push
   * cards had stopped showing 有機度, and NOTHING in the fleet could answer it:
   * the reading is display-only and best-effort, so a card that lost it left no
   * trace anywhere — not in the reject log (the coin was pushed), not in the
   * push audit (token + mcap only), not in a column. Both previous rounds of
   * this exact symptom were diagnosed by manually probing the day's pushed
   * mints against Jupiter from outside (§4.23/§4.24 of docs/round-trips.md).
   * These fields are that probe, run every tick, on the tick itself.
   */
  organicCards: number;
  /**
   * Card reads that came back with NO reading (their card hid the line).
   * Counted from the read's own note, so it also catches a read that answered
   * AFTER the slot's wall (the card was built without it) — `organicMs` then
   * names how late it was. It is NOT `organicCards - organic`, on purpose:
   * those disagree exactly when the tick was the problem.
   */
  organicNoLine: number;
  /** How many of this scan's card reads spent a SECOND attempt. */
  organicRetried: number;
  /**
   * How many of them had to WAIT OUT a 429 window first (see
   * JupCardReadNote.waited). This is the reading that says the tick's own bulk
   * lanes closed the provider's window on the card's read — measured
   * 2026-10-17: lite-api allows 5 requests / ~10s, and a tick with DexScreener's
   * pair lane refused spends five calls on feeds + fallback chunks.
   */
  organicWaited: number;
  /**
   * Cards whose missing 🌱 有機度 line was APPENDED by an edit after the send
   * (attempts), and how many of those edits Telegram accepted — cumulative on
   * the isolate, because the append lands after the tick that sent the card
   * (see appendLateOrganicLine). Read with `organicNoLine`: a card counted in
   * `organicNoLine` that ends in `organicLateLanded` had its line added a few
   * seconds later, and the two counters are what make "the card lacked it" and
   * "the operator never saw it" different readings.
   */
  organicLateEdits: number;
  organicLateLanded: number;
  /**
   * Jupiter BULK calls stood down this scan so the card read keeps its slot
   * (see jupfeeds.JUP_WINDOW_BULK_MAX, `JUP_RESERVE_CARD_SLOT`). The
   * reservation's cost, in one number: a non-zero reading is a bulk request
   * (in practice the pair fallback's last chunk) that this tick did NOT make,
   * traded for the card's line and its gates. Zero on a normal tick.
   */
  jupReserved: number;
  /**
   * The pair-reading reuse THIS TICK (see jupfeeds.JUP_PAIR_CACHE_MAX / the
   * client's pairCacheStats): how many gate readings came from the cache and
   * how many pairs the wire actually returned. Published as a DELTA because
   * the client's counters are per isolate and a lifetime total cannot say
   * whether the tick in front of the reader reused anything.
   *
   * WHY IT EXISTS (2026-10-17): the change's whole claim is "the same coins,
   * fewer requests", and `pairsJup` cannot show it — a cached reading is still
   * counted in the map the gates read. Without this the deploy is unverifiable
   * from /health; `ttlMs` 0 beside `hits` 0 says the knob is off, not that the
   * slice never repeats.
   */
  jupPairCache?: {
    hits: number;
    fetched: number;
    size: number;
    ttlMs: number;
    /**
     * Pair READINGS the colo cache served / did not have (so they went to the
     * wire) this tick — see jupfeeds.jupPairEdgeKey. The per-isolate `hits`
     * above is the local map; these two are the shared layer, i.e. the reading
     * that can stay alive across a recycled isolate — which is why the "did
     * the reuse work" question is answered here and not by `hits`.
     */
    edgeHits?: number;
    edgeMisses?: number;
  } | null;
  /**
   * Jupiter's own HTTP/backoff readings for THIS tick (2027-01-02): HTTP 429
   * answers, other non-2xx answers, and calls not sent because a 429 pause was
   * active — deltas of the client's per-isolate counters (jupfeeds.rateStats).
   * Absent when the tick cut early or the client publishes no counters.
   */
  jupHttp429?: number;
  jupNon2xx?: number;
  jupBackoff?: number;
  /**
   * The last card read's reason (see JupCardReadNote): `ok` | `backoff` (a 429
   * has the client paused — the whole JUP_RATE_LIMIT_BACKOFF_MS window loses
   * every card line, and the Jupiter gates fail open inside it) | `http` (see
   * `organicStatus`) | `body` | `no-entry` (the search answered without this
   * mint) | `empty` (Jupiter has no organic data for it) | `error` (transport:
   * throw / timeout / unparseable body).
   */
  organicWhy?: JupCardReadWhy | null;
  /** Wall ms the last card read took, both attempts included. */
  organicMs?: number | null;
  /** The last card read's HTTP status (0 = nothing reached the wire). */
  organicStatus?: number | null;
  /** Coins whose creator/top-holder wallets matched the crime-wallet list. */
  crime: number;
  /** Coins that got a wallet analysis (creator/holder/cluster enrichment). */
  walletAnalysis: number;
  /** Birdeye periodic backfill: coins seeded into the re-eval pool this run. */
  backfill: number;
  pool: number;
  /** Wall-clock ms spent in the discovery-feed phase (profiles → backfill). */
  feedsMs?: number;
  /**
   * Wall-clock ms from tick start to the start of the feed fan-out. The
   * profiles call only dispatches while the tick's 900ms feed window
   * (FEED_DEADLINE_MS) still has its floor left, so this is the number that
   * decides whether the tick discovers anything: measured live 2026-09-21,
   * the `profiles 0` ticks are exactly the ones where the pre-feed steps (the
   * enabled-chats read plus the cold isolate's crime-wallet load) had already
   * spent past 650ms of that window.
   */
  preFeedMs?: number;
  /**
   * Wall time (ms) each DISCOVERY-FEED leg took, by name (see FeedLeg):
   * measured from the leg's DISPATCH to its SETTLE — whether it delivered or
   * refused — so the phase's long pole is readable instead of inferred.
   *
   * WHY IT EXISTS (2026-10-16). The pair lane's 1.2–1.7s is answered; the feed
   * phase is what is left of a 3,125–3,816ms tick (666–1,343ms), and it is
   * where the next trim has to come from — but a phase-level `feedsMs` cannot
   * say which of its twelve legs to trim. Measured at the legs themselves, so
   * they ride the heartbeat the tick already writes: no new request, no new
   * round trip, no new column.
   *
   * THE LEGS OVERLAP, so this is NOT a partition of feedsMs — each entry is
   * that leg's own cost, and the fan-out runs them together. The phase's SERIAL
   * cost is the `profiles` leg (the tick awaits it before dispatching the rest,
   * so its entry is also the delay the others started behind).
   *
   * An absent leg did not run this tick — disabled, cadence-held, or dropped by
   * the subrequest floor (`subreqSkip` names the drop). "Did not run" and "ran
   * instantly" are different readings, the same distinction poolLegMs keeps.
   */
  feedLegMs?: Partial<Record<FeedLeg, number>>;
  /**
   * Wall-clock ms the tick WAITED at the feed fan-out's join once every leg was
   * dispatched — the residual the join added, read WITH `feedLegMs` and
   * `feedsMs`. The join ends when the LAST leg settles, so a reading near the
   * widest `feedLegMs` entry means the fan-out was fully overlapped, while a
   * small one means the legs had already settled when the join was reached.
   *
   * WHY IT EXISTS: `feedsMs` also carries the serial `profiles` leg in front of
   * the fan-out and the series `backfill` leg behind it, so without this number
   * the fan-out itself cannot be told apart from them.
   */
  feedJoinMs?: number;
  /**
   * Whether the profiles call ANSWERED inside the feed window. False means
   * this tick evaluated the make-up fallback instead (see the profiles call
   * site) — read the two together: `settled: false` with a non-zero
   * `profiles` means that number is the deferred lane, not the feed.
   */
  profilesSettled?: boolean;
  /** Wall-clock ms spent on the post-push tracker pass. */
  trackerMs?: number;
  /** Wall-clock ms for the re-eval pool query + rotation slice. */
  poolMs?: number;
  /**
   * Wall-clock ms the tick WAITED at the pool join for the read that was
   * dispatched with the feed fan-out (2026-09-28). The read no longer runs in
   * series after the feeds, so this is the RESIDUAL cost to the tick; read it
   * together with poolMs (the read's own duration): poolWaitMs ≈ 0 means the
   * overlap absorbed the read while the feeds ran, poolWaitMs ≈ poolMs means
   * the read was still settling when the feeds finished and it remains this
   * tick's long pole.
   */
  poolWaitMs?: number;
  /**
   * Wall time (ms) spent in each of the pool stage's FRONT legs — the four
   * independently-capped steps between the feed fan-out and the eval
   * (`pool-read`, `front-write`, `pairs`, `pairs-jup`; see FrontLeg).
   *
   * WHY IT EXISTS (2026-10-01). That stage's four legs summed to 10_500ms of
   * caps against a 6_400ms front window, and 73 consecutive ticks were cut
   * with `cut in the pool stage (13625ms in)` as the ONLY reading — the leg
   * that spent the time was not recoverable afterwards, because scan_history
   * stores four numbers and the stage reported as one block. The durations are
   * measured from the stage transitions themselves (Scanner.enterStage), so a
   * leg that a cut interrupts still counts, and they ride the heartbeat the
   * tick already writes — no new request, no new round trip, no new column.
   *
   * A leg that never ran (a healthy tick's `pairs-jup` — the Jupiter fallback
   * only fires when DexScreener returns under half the requested pairs) is
   * simply absent rather than 0: "did not run" and "ran instantly" are
   * different readings, which is the same distinction the gates make.
   */
  poolLegMs?: Partial<Record<FrontLeg, number>>;
  /**
   * Edge-cache ledger for the re-eval pool snapshot (see POOL_EDGE_CACHE_URL):
   * hits is work Turso did not do, misses is the read that then seeded the
   * cache, memory is the in-memory query cache answering first (the snapshot
   * was never consulted). available: false means this runtime has no Cache API
   * at all (the Node container entry), not that the cache is broken.
   */
  poolCache?: ReturnType<typeof poolCacheView>;
  /**
   * Rows reused from the last good pool snapshot because this tick's read was
   * abandoned at POOL_FETCH_BUDGET_MS (see poolSliceForTick). Undefined when
   * the tick evaluated its own read's rows — present so a stale slice can
   * never read as a fresh one in /health or the tick-leg ring.
   */
  poolStale?: number;
  /** Wall-clock ms for matching + candidate gate evaluation. */
  evalMs?: number;
  /**
   * Per-DB-method timing the tick probe measured this isolate (calls + total
   * ms; see tickprobe.ts). `getTokenStatsMany` is the registration read, which
   * sits between the pair fetch and the gates; the two writes are the tick's
   * post-gate persistence. Cumulative, so the averages are readable live.
   */
  dbSteps?: Record<string, { calls: number; ms: number }>;
  /**
   * Set only on a tick that applied the scan-side subrequest floor
   * (`SCAN_SUBREQ_FLOOR`): the allowance it refused to spend, so /health can
   * tell "the momentum feeds ran and found nothing" from "they were never
   * asked". The legs themselves are named in `subreqSkip`.
   */
  subreqFloor?: number;
  /**
   * The OPTIONAL legs this tick dropped to protect the tick's tail, by name
   * (`meteora`, `geoTrend`, `boosts`, `gmgn`, `axiom`, `jupTrend`,
   * `raydium`, `backfill`, `crime-refresh`), plus `chain` when the CANDIDATE CHAIN
   * itself stood down (see CHAIN_SUBREQ_FLOOR). Present only alongside
   * `subreqFloor`.
   */
  subreqSkip?: string[];
  /**
   * Set only on a tick whose candidate chain stopped at the subrequest fence
   * (`CHAIN_SUBREQ_FLOOR`): the allowance it refused to START another coin
   * without — `subreqSkip` then names `chain`.
   */
  chainFloor?: number;
  /**
   * Candidates (coins, not per-chat cards) this tick's chain fence deferred to
   * the next scan; absent = every candidate that reached the chain was
   * processed. This is the reading that separates "the fence is buying the
   * flush back" from "the fence is silently eating candidates every tick".
   */
  chainDeferred?: number;
  /**
   * The per-method DB census of this scan's window (see tickprobe.ts:
   * dbTickStepView) — calls + ms per Db method, as a delta of the isolate's
   * cumulative `dbSteps`. This is the reading that says what a tick's ~20
   * Turso round trips are actually made of, since the subrequest host split
   * can only attribute them to `…turso.io` as a total.
   */
  dbTickSteps?: Record<string, { calls: number; ms: number }>;
  /**
   * The write batch the tick probe kept OFF the scan's critical path: how many
   * calls waited, how long the worker's drain took, and the failures it saw
   * (see tickprobe.ts). The scanner's own writes are no longer awaited inside
   * the tick, so this is where their cost and their health are visible.
   */
  writeDrain?: {
    calls: number;
    ms: number;
    at: number;
    failures: number;
    totals: { calls: number; ms: number; failures: number };
    /** CALLS still owed (the queue coalesces per token, so this is 0-2). */
    pending?: number;
    /** Records still owed behind those calls — the backlog (see tickprobe). */
    owedTokens?: number;
    /** Calls held back for the tracker pass behind the drain. */
    heldForTracker?: number;
    /** Subrequests the drain left for the pass — its adaptive yield (tickprobe). */
    reserve?: number;
  } | null;
  /**
   * Wall-clock ms the scan spent in tick-scoped Turso round trips (see
   * Db.enterScanMode / SCAN_DB_TIMEOUT_MS). The ladder's biggest UN-RACED
   * cost: the eval region only has ~3.3s of the 4.2s deadline, so this is
   * the number to read when a tick dies at the race window with candidates
   * it never pushed (2026-09-17 08:38:30Z shape).
   */
  dbMs?: number;
  /**
   * Which tick-critical DB step degraded this tick (`stats-read`), or
   * undefined when all of them answered. Present so a fast-failing round
   * trip is visible in /health instead of only in the console.
   */
  dbDegraded?: string;
  /** Pool coins actually evaluated this tick (rotation slice of `pool`,
   * see RE_EVAL_PER_TICK_MAX). Undefined on pre-fix summaries. */
  poolSliced?: number;
  /**
   * Zone populations the tick's slice saw (see slicePoolZones): the evidenced
   * rows that survived the far-tier gate, split by band (hot / near / far),
   * plus the no-evidence filler lane. Read WITH `poolServed`: the lanes are
   * what the window had to choose from, `poolServed` is what it actually took
   * from each — a zone whose served count is 0 across ticks is starving,
   * while a zone whose served count equals its size is being taken whole (and
   * its cursor reset). The RAW query's zone/evidence composition is on
   * /debug/pool.poolQueryBreakdown; `poolFarFiltered` / `poolFarExplored`
   * account for the difference.
   */
  poolSliceLanes?: {
    hot: number;
    near: number;
    far: number;
    filler: number;
  };
  /**
   * Rows the tick actually took from each zone (see slicePoolZones). Divide
   * `poolSliceLanes[zone]` by this to read the zone's sweep length in ticks;
   * it is the acceptance reading for the 3-min near / 12-min far cadence.
   */
  poolServed?: { hot: number; near: number; far: number; filler: number };
  /**
   * Candidates and pushes attributable to each POOL lane. Feed coins are
   * excluded: the feed has no zone, and mixing the two would make the far
   * lane's yield unreadable. Multiple chats can contribute more than one row
   * per coin, exactly like the existing `candidates` / `pushed` totals.
   */
  poolZoneCandidates?: { hot: number; near: number; far: number; filler: number };
  poolZonePushed?: { hot: number; near: number; far: number; filler: number };
  /**
   * Candidates this tick whose row came from the FEED half of the scan,
   * grouped by the mint's discovery source (`discovered_via`, "legacy" for
   * an unattributed row). Pool candidates are deliberately excluded — they
   * already have poolZoneCandidates — so the two maps add up to `candidates`
   * and a feed's yield can be read without pool noise.
   *
   * WHY (2026-11-13): the feed is ~90% of evaluated rows and the only
   * per-feed reading was a LIFETIME push count on /debug/feed-stats, which
   * cannot say which source produced this window's candidates. The next
   * 240-tick audit needs this map to decide whether a quota cut (Raydium
   * 50→10, Jupiter 30→70) moved yield or just volume.
   */
  feedCandidates?: Record<string, number>;
  /**
   * The same feed-half attribution, deduped by mint for THIS tick. A coin
   * sent to two chats contributes two rows to `feedCandidates` and one here;
   * compare the two when a feed's raw candidate count looks inflated.
   */
  feedCandidatesUnique?: Record<string, number>;
  /**
   * Successful feed-half pushes by discovery source, same keys as
   * `feedCandidates`. Pool pushes are excluded (they already have
   * poolZonePushed), so candidate-to-push conversion can be read per feed
   * instead of inferred from a token_stats join.
   */
  feedPushes?: Record<string, number>;
  /**
   * Candidate-chain drop counters for this tick. Keys are stable stage names:
   * `tokens` (distinct mints), `seen`, `deferred`, `gate`, `sendDeferred`,
   * `claimLost`, `sendFailed`, `outboxed`, `sendAbandoned`, `pushed`, plus
   * `gate.<reason>` for the gate that rejected a candidate group. A zero-push
   * tick with candidates can be localised without guessing from the latest
   * heartbeat's reject sample.
   */
  candidateFunnel?: Record<string, number>;
  /** Far-tier rows removed by the liquidity-evidence gate before pair/eval. */
  poolFarFiltered?: number;
  /** Far-tier rows kept by the deterministic exploration lane. */
  poolFarExplored?: number;
  /**
   * Hot-tier no-evidence rows removed by the same 1/8 exploration gate
   * (2026-11-24). The hot band of the pool query is 50–110 min after launch,
   * which at the live size is mostly pump.fun curve launches: measured on
   * 2026-11-24, 279 of the 282 rows in that band had no market-cap reading at
   * all, and every one of them costs a pair fetch to be told "liquidity $0" à
   * the $10K floor. They now enter the filler lane only on their 1/8 turn,
   * exactly like the far tier's no-evidence tail; `poolFarFiltered`'s
   * reading pattern applies unchanged, only the tier differs.
   */
  poolHotFiltered?: number;
  /** Hot-tier no-evidence rows kept as the exploration sample. */
  poolHotExplored?: number;
  /**
   * Pool coins the sweep asked for and got NO reading back for (2026-10-08 —
   * see poolSweepMisses / db.DEAD_POOL_MISS_MAX). This is the freshness
   * mark's own input, and the reading that separates "the mark is working"
   * from "the pair lane is failing": it can only move on POOL coins, and only
   * on a batch whose coverage stayed above POOL_SWEEP_HEALTHY_COVERAGE, so a
   * refused 429 tick reports 0 however many pairs it lost.
   */
  poolMisses?: number;
  /**
   * Pool coins the sweep ASKED for and got an ENTRY for, but no liquidity
   * level at all (2026-10-29 — see poolSweepNoReading / db.DEAD_POOL_MISS_MAX).
   *
   * Read it as "data the lane could not describe", NOT as a transport fault:
   * `poolMisses` above is the transport half (the answer left the coin out),
   * this is the data half (the answer named the token and no reserve — a
   * pre-graduation coin's normal state). Both advance the same freshness mark
   * under the same coverage guard, which is why a tick can report misses 0 and
   * this number non-zero without anything being wrong with the pair lane.
   */
  poolUnreadable?: number;
  /** Evaluations that passed the age gate (age ≥ min) this scan — proves
   * in-window coins are actually being evaluated, not silently skipped. */
  agedEval: number;
  /**
   * Feed+pool coins whose pair reading this scan REFUSED to judge because its
   * CONTENT was older than SCAN_MAX_READING_AGE_MS (see matchCoins — the DUST
   * stale readings, docs/stale-readings-2026-10-03.md). 0 on a healthy tick:
   * the fetch lane already re-asks over-age cache hits, so this is the
   * decision-point rule that keeps ANY carrier from feeding a minutes-old
   * number to the gates. A coin skipped here is untouched — no rejection, no
   * fail counter, no stale pin — and re-evaluated next rotation with a fresh
   * reading, which is why `agedEval` does not move either: nothing was
   * judged, and the two readings must never be confused.
   */
  staleReadings?: number;
  candidates: number;
  pushed: number;
  /** Post-push tracker pass result: "ok:<checked>/<alerted>" or "err:<msg>". */
  pushWatch?: string;
  /**
   * WHICH step of the candidate chain the tick was inside when its summary
   * was published (see Scanner.markPhase). The chain is the tick's longest
   * serial section — eleven awaited steps, each a live upstream call — and
   * it is what the worker's race actually cuts, but a cut tick used to flush
   * `candidates 1, pushed 0` and nothing else, so the step that ate the
   * budget was invisible (2026-09-18: two candidate ticks raced out at 4.79s
   * and 5.0s with evalMs never written). Values: seen | flow | rugcheck |
   * enrich-dispatch | crime | axiom | enrich-await | wallets | flurry |
   * render | send:claim | send:telegram | send:track | send:autobuy |
   * tracker | done | deferred.
   */
  pushPhase?: string;
  /** Tick-relative ms when pushPhase was STAMPED (i.e. the step started). */
  pushPhaseMs?: number;
  /**
   * Initial cards this tick REFUSED to start because no send slice was left
   * before the race window (see cardSendDeadline). The coin is untouched —
   * no claim, no delivery audit, no failure record — and the re-eval pool
   * re-pushes it on the next tick, so a deferral is a one-minute delay,
   * never a loss. Present so a late tick's "candidates 1, pushed 0" can be
   * told apart from a real gate rejection.
   */
  cardSendDeferred?: number;
  /**
   * Cumulative deferrals since the isolate started (the same shape the
   * worker's dex429Total uses). `cardSendDeferred` above only survives in
   * /health until the next tick publishes its own summary, so a deferral
   * could never be counted across ticks nor correlated with the push that
   * eventually paid it back. See DeferredPushLedger.
   */
  cardSendDeferredTotal?: number;
  /**
   * Initial-card sends this tick whose DELIVERY IS UNKNOWN — the send ran past
   * its slice, so the card may or may not be in the chat (the three-state send
   * in the push path). Counted apart from `cardSendDeferred` (nothing was sent
   * at all there) and from the heartbeat's `cardSend.cut` (which counts the
   * phase shape): this number counts the RECORDS written, which is what the
   * worker's tick-tail settle resolves and what can become a duplicate.
   */
  cardSendAbandoned?: number;
  /**
   * Cross-tick cumulative of `cardSendAbandoned` (isolate-local, the same
   * shape as the deferred pair above).
   */
  cardSendAbandonedTotal?: number;
  /**
   * Deferred cards the re-eval pool has since pushed: when this rises, "a
   * deferred coin really is pushed back on a later tick" is proven live
   * rather than only argued from the code path.
   */
  deferRecovered?: number;
  /** Coins still waiting for that make-up push (deferred and never pushed). */
  deferPending?: number;
  /**
   * Obligations the registry retired as unpayable (see noteDeferredCoin in
   * src/deferredmakeup.ts), cumulative per isolate. Published so the durable
   * row can prove the rule ran fleet-wide and not just on one isolate: the
   * acceptance point is this rising while `deferPending` falls.
   */
  deferPruned?: number;
  /**
   * Owed coins this tick's evaluation JUDGED (see noteDeferredCoin). 0 on a
   * tick whose registry was cold at scan time, or whose evaluation never
   * ran — the number that tells a silent rule from an unfed one.
   */
  deferObserved?: number;
  /**
   * Cumulative tracker cards a pass could not deliver (PushWatcher's
   * `undelivered`): the per-pass note only reports the pass it happened in,
   * so the fleet-wide rate was invisible across ticks.
   */
  pushWatchUndeliveredTotal?: number;
  /** Of those, the ones a later pass re-announced — the tracker's at-least-once proof. */
  pushWatchRecovered?: number;
  /** Pool+feed coins with live DexScreener pair data this scan (vs pool count). */
  pairs?: number;
  /**
   * Pairs the tick's JUPITER FALLBACK contributed to the pair phase — its yield,
   * not a wall time (`poolLegMs["pairs-jup"]` is the time). Set only on a tick
   * that entered the leg, so a healthy tick that never needed it stays ABSENT
   * rather than 0 (same rule as poolLegMs). Read together with `pairs` and
   * `pairsMissing`, it is the reading that says how much of the scan's pair
   * data the keyless Jupiter lane is carrying — live 2026-10-01, with
   * DexScreener's pair lane throttled to ~2 batches/tick by the shared egress's
   * 429s, it carried the MAJORITY of the phase every tick, pinned at its 900ms
   * cap. That is the headroom question this field exists to answer.
   */
  pairsJup?: number;
  /**
   * Pair readings this tick filled from the PREVIOUS tick's resolved map
   * because both pair lanes left them unanswered (see
   * fillPairGapsFromPriorCache). Read beside `pairs` / `pairsMissingPool`: a
   * non-zero value means the tick's coverage was preserved by the bridge, not
   * by a fresh Dex/Jupiter answer. The value counts addresses the bridge
   * actually filled after the Jupiter fallback, so a coin Jupiter refreshed is
   * not double-counted. 0/absent on a healthy tick and on a cold isolate with
   * no previous map.
   */
  pairsReused?: number;
  /**
   * The scan's OWN coins (feed + rotation slice, i.e. `scannedProfiles`) that
   * reached the gates with NO pair data at all — the coins every gate must skip
   * (a coin without a pair cannot be judged on mcap/liquidity/volume). The
   * tracker head fetched alongside them is deliberately excluded: those rows
   * gate nothing on this tick and their own pass fetches them.
   *
   * WHY IT EXISTS: the Jupiter fallback and the Dex pair lane are both budgeted,
   * so "the phase came back short" was previously invisible — `pairs` alone
   * cannot be read without knowing how many were asked for (a healthy tick and
   * a capped tick both report a number). `pairs 96, pairsJup 40, pairsMissing
   * 21` names the capped-tick shape; `pairsMissing 0` says the phase covered
   * everything it needed to, whatever it cost.
   */
  pairsMissing?: number;
  /**
   * Of `pairsMissing`, the FEED coins. A fresh pump.fun launch has no DEX pair
   * until it graduates, so this number is expected to be non-zero on a healthy
   * tick and is NOT by itself a scanning gap. Read it against the pool half
   * below before treating `pairsMissing` as lost coverage.
   */
  pairsMissingFeed?: number;
  /**
   * Of `pairsMissing`, the ROTATION-SLICE coins — coins that had a pair when
   * the pool admitted them and therefore SHOULD have one now. This is the
   * actionable half: a non-zero reading means the pair lanes left a coin the
   * gates could have judged unanswered (see pairFallbackPlan).
   */
  pairsMissingPool?: number;
  /**
   * Coins the Jupiter pair fallback ASKED for this tick: the plan's missing
   * list minus the mints in chunks the call could not start inside the front
   * window (see JupBatchOutcome.skipped). Includes mints answered from the
   * pair cache. Absent when the leg did not enter.
   */
  pairsFallbackAsked?: number;
  /**
   * Of `pairsFallbackAsked`, the coins Jupiter returned NO pair for. Read with
   * `pairsFallbackNoRoom` and the feed/pool split: residual `pairsMissing` is
   * `noPair` + `noRoom` + coins no fallback trigger asked for at all.
   */
  pairsFallbackNoPair?: number;
  /**
   * Missing coins the fallback could not ask because no room was left: on an
   * entered leg, the mints in chunks the call could not start inside the
   * window (0 = every coin was asked); when the trigger was due but the
   * window had less than one chunk's room (see JUP_FALLBACK_MIN_ROOM_MS), the
   * whole ask. Absent when the leg did not enter and lost nothing to room.
   */
  pairsFallbackNoRoom?: number;
  fails: {
    mcap: number;
    chg: number;
    age: number;
    /** Supply-flow (rug/distribution) pattern detected on-chain. */
    flow: number;
    /** Creator / top-holder wallet matched the crime-wallet blocklist. */
    crime: number;
    /** Deploy-slot bundle detected (Flurry forensics, last gate). */
    flurry: number;
    /**
     * LP-heavy shape: mcap/LP below MCAP_LIQ_RATIO_MIN (the pool still holds
     * a quarter or more of the supply). Counted apart from the gate's HIGH
     * side so the floor the operator tunes against has its own reading.
     */
    liqRatio: number;
    /** Jupiter's own suspicion flag (audit.isSus) blocked the push. */
    sus: number;
    /**
     * Jupiter's organic gates rejected the coin — the score floor
     * (ORGANIC_MIN_SCORE) or the 1h-trader ceiling (ORGANIC_MAX_TRADERS_H1).
     * One counter for both: the reject log carries which one (and the number).
     */
    organic: number;
    other: number;
  };
  /** Flurry forensics verdicts produced this scan (0 when disabled). */
  flurryAnalyzed: number;
  /** Flurry Helius RPC calls made (cumulative across scans — spend watch). */
  flurryRpcCalls: number;
  /** Flurry cache hits (verdicts reused without RPC). */
  flurryCacheHits: number;
  /**
   * DexScreener rate-limit telemetry (DexScreenerClient.getStats), the
   * monitor for the DEX_REQUEST_INTERVAL_MS dispatch spacing: `intervalMs`
   * is the live spacing, `http429` the 429 responses this isolate's client
   * has seen since boot (retry attempts included — a batch retries 3×), and
   * `blockedForMs` the cache-only backoff still to run (>0 = the shared
   * egress IP is limiting the endpoint right now, so every tick is serving
   * pair-cache hits only), and `cacheSize` how many fresh pair rows are
   * served for free instead of refetched. Carried
   * on the summary because that is what reaches Turso with the heartbeat —
   * so the numbers are readable from any isolate, not just the one that
   * scanned. Sampling it after a spacing change is the whole 429 check.
   */
  dex?: {
    intervalMs: number;
    /** The configured base the adaptive spacing returns to (2026-09-29). */
    configuredIntervalMs: number;
    /** Raises in force since the last full recovery — 0 = running at base. */
    spacingSteps: number;
    /** The FLEET spacing row as this tick read it, after decay (see
     * DEX_SPACING_STATE_KEY). 0 with a null age means there was no row at all,
     * so the raises in `spacingSteps` are this isolate's own; a non-zero
     * value here is a raise that crossed an isolate boundary. */
    spacingFleetSteps: number;
    /** Age of that row when it was read, or null when there was none. */
    spacingFleetAgeMs: number | null;
    http429: number;
    last429At: number | null;
    blockedForMs: number;
    cacheSize: number;
  };
  /**
   * Whether the MAINTENANCE invocation (see worker.MAINTENANCE_CRON and
   * Scanner.runMaintenanceJobs) owns the interval-gated side-effect legs this
   * tick would otherwise run — the Birdeye backfill and the crime-wallet list
   * refresh. True = the tick deliberately skipped them because a maintenance
   * pass ran inside MAINTENANCE_PASS_FALLBACK_FRESH_MS; false = the tick ran
   * them itself, either because no pass has landed yet or because the trigger
   * has gone quiet. Published so a missing backfill is never read as an
   * upstream outage, and so a DEAD trigger is visible from /health.
   */
  maintFresh?: boolean;
  /** Age of the maintenance pass row in ms, or null when absent/unreadable. */
  maintAgeMs?: number | null;
  /**
   * Which region the LAST maintenance invocation ran in (see PassRelayTag and
   * worker.ts's relay block), read from its stamp: "inner" = the placed fetch
   * invocation a cron relay drove, "failed"/"skipped" = its local fallback.
   * Null = the row carries no reading (never relayed, or an older stamp).
   */
  maintRelay?: PassRelayTag | null;
  /** Per-coin rejection trace for the last scan, EVAL stage (bounded — see
   * REJECT_LOG_MAX). Filled first, so the push-stage reasons are in their own
   * ring below rather than competing with it. */
  rejects: RejectionEntry[];
  /**
   * The PUSH-STAGE rejections (see CHAIN_REJECT_LOG_MAX): the coins that got
   * as far as the push chain — past the per-chat dedupe and the tick's gates —
   * and were stopped there. Separate from `rejects` on purpose, and the reason
   * a gate that now blocks nothing cannot be told apart from a gate that is
   * never reached is exactly what this ring answers.
   */
  chainRejects: RejectionEntry[];
}

/**
 * Cap on per-coin rejection entries kept in the scan summary/heartbeat. It is
 * purely a LOG budget: every coin counted here was already rejected by a gate
 * above, so this changes what /health can explain, never what the scan
 * evaluates — the feed/pool split at the call site only decides WHICH
 * rejections occupy the slots.
 *
 * 2026-09-20: 50 → 20. Measured: 50 entries serialize to 5.0KB, 40% of the
 * 12.4KB completion batch the tick writes twice (claim + flush). The flush has
 * a fixed ~4.5s window inside a tick the cron invocation kills at ~9.6s, so
 * BYTES are the one thing still buyable there, and 20 entries keep the
 * dominant reasons visible (the feed's sub-$10K dust + the pool's gate
 * failures) at ~2KB.
 *
 * 2026-10-11: every entry now also carries the coin's mint (see
 * RejectionEntry.token, ~55B), so the ring is ~3.1KB rather than ~2KB. Kept at
 * 20 on purpose: the mint is what makes an entry ACTABLE (joinable to
 * /debug/token), so buying those bytes back by trimming the count would trade
 * the reading away for its size — and 20 is still the reason-population the
 * cap was chosen for.
 */
const REJECT_LOG_MAX = 20;

/**
 * Slots the HOT zone may occupy in the eval reject ring.
 *
 * WHY A CAP (2026-10-21): with the zone-aware slice the eval order is hot →
 * near → far → filler, and the hot band is mostly no-evidence dust whose first
 * gate (liquidity) rejects it. The ring fills first-come-first-served at 20,
 * so an uncapped hot zone would fill it before any near/far coin was judged —
 * the same blindness that made the old cold-tick log read 70–91min forever.
 * 8 slots leave 12 for near/far/filler, so one /health read shows every band's
 * rejections and the coverage fix is verifiable, not just asserted. Owed coins
 * remain exempt (see logBudget): an obligation is never the coin to hide.
 */
export const POOL_HOT_REJECT_SLOTS = 8;

/**
 * Slots for the PUSH-STAGE rejections, in their OWN ring (ScanSummary.
 * chainRejects). Five, one per chain gate that can block a coin — RugCheck's
 * bot flag, GMGN wash trading, the Jupiter suspicion flag, the brand-new-wallet
 * rule and the top-10 concentration rule — plus flurry; the point is to be able
 * to NAME the coins a gate stopped, and one slot per gate is enough to see
 * which gate is doing the blocking.
 *
 * WHY IT IS NOT THE 20-SLOT RING ABOVE (measured 2026-09-29). That ring is
 * filled by the EVAL phase, which runs first and rejects 100+ coins a tick on
 * the market-cap band alone, so every `addReject` from the chain hit the cap
 * and returned: a coin blocked by the Jupiter audit flag was COUNTED
 * (`fails.sus`) and never named, in every sampled tick. The two phases now
 * have a ring each, so the chain's five slots survive whatever the eval does.
 *
 * SIZE: five entries serialize to ~0.8KB (the reasons differ in length — the
 * flurry line is the long one — plus each entry's mint since 2026-10-11) on a
 * completion batch that is already ~3KB of rejects and ~13.5KB in total, so
 * this is the cheapest reading in the batch.
 */
export const CHAIN_REJECT_LOG_MAX = 5;

/**
 * Market-cap-to-liquidity sanity gate (Nudaeng lesson, 2026-08-22: pushed at
 * $297K mcap over just $16K of LP — an 18x valuation/depth ratio; the price
 * runs on a sliver of liquidity, so it is trivially wickable and positions
 * are nearly un-exitable). Returns a reject reason when mcap exceeds
 * liquidity × ratioMax, else null. ratioMax <= 0 disables the gate; zero or
 * missing liquidity never reaches here (the min-liquidity floor rejects it
 * first).
 *
 * Calibrated on push history (mcap@push ÷ LP): healthy pushes measured
 * 2.3–6.4x (BLC/MAPLE/DOTE/CONK); the failures measured 18x (Nudaeng) and
 * 27.9x (BAOJIN — which then rugged to $2K LP). Default 10 splits the
 * clusters with headroom on both sides.
 */
/**
 * Deploy-slot bundle gate (Flurry forensics, ported from
 * github.com/NerdHerderDani/flurry): a coin is rejected when N distinct
 * wallets acquired >= minSupplyPct of the supply in the exact slot the
 * token was created — the classic Jito-bundle / same-block-spam shape.
 * Fail-open: a null report (non-pump mint, RPC error, budget exceeded)
 * never judges.
 */
export function flurryBlockReason(report: FlurryReport | null): string | null {
  if (!report?.bundled) return null;
  const lineage =
    report.linkedWallets > 0
      ? `, ${report.linkedWallets}個錢包同資金來源`
      : "";
  return `Launch 捆綁: ${report.deploySlotWallets}個錢包在創建同一slot買入 ${report.deploySlotSupplyPct}%供應${lineage}（Jito bundle 特徵）`;
}

/**
 * The LOW side of the mcap/LP band on its own — the LP-heavy shape added
 * 2026-09-28, judged as a per-TOKEN gate in the push chain rather than as a
 * per-chat eval rule.
 *
 * WHY IT IS ITS OWN ENTRY POINT. `mcapRatioBlockReason` below answers "is this
 * pair outside the band" for a caller that owns both ends; the chain gate owns
 * only the low end and has to run by itself, because the eval passes 0 for the
 * low end now (the chain is the only place that knows the coin is about to be
 * delivered). The message is built HERE only, so the card, the log and the
 * reject ring can never describe the same reading two ways.
 */
export function mcapRatioLowBlockReason(
  marketCap: number,
  liquidityUsd: number,
  ratioMin: number,
): string | null {
  if (!(marketCap > 0) || !(liquidityUsd > 0) || !(ratioMin > 0)) return null;
  const ratio = marketCap / liquidityUsd;
  if (ratio >= ratioMin) return null;
  const poolSupplyPct = Math.round(100 / (2 * ratio));
  return (
    "市值/LP 比率 " +
    ratio.toFixed(1) +
    "x < " +
    ratioMin +
    "x（LP/市值 " +
    (1 / ratio).toFixed(2) +
    "：池內仍壓住約 " +
    poolSupplyPct +
    "% 供應，價格只是未賣出的存量）"
  );
}

export function mcapRatioBlockReason(
  marketCap: number,
  liquidityUsd: number,
  ratioMax: number,
  ratioMin = 0,
): string | null {
  if (!(marketCap > 0) || !(liquidityUsd > 0)) return null;
  const ratio = marketCap / liquidityUsd;
  if (ratioMax > 0 && ratio > ratioMax) {
    return `市值/LP 比率 ${ratio.toFixed(1)}x > ${ratioMax}x（估值遠超池深：價格可操縱、難以出場）`;
  }
  // The OTHER side of the band (2026-09-28, MCAP_LIQ_RATIO_MIN) — see
  // mcapRatioLowBlockReason above for the calibrated shape and the message.
  // This branch survives for a caller that hands both ends (the eval passes 0
  // for the low end now). For a constant-product pool the two sides are the
  // same quantity read from opposite ends: LP/mcap = 2 × (tokens in the pool ÷
  // total supply), so a LOW mcap/LP means the supply is still (mostly) unsold
  // INSIDE the pool and its SOL side is the exit one or two wallets can take.
  //
  // Why a LOW ratio is the danger, from the ring that found it: on 2026-09-28
  // the pushed QNT (LP/mcap 0.70 = ~35% of supply still pooled, dev + one
  // wallet holding 45%) had its pool sold empty within 1h34m; across the
  // 48-token push ring the shape separated cleanly — the four pushes below
  // 2.0x all had their liquidity pulled, none of the 35 above 2.9x did. See
  // docs/suspicious-token-gates.md.
  if (ratioMin > 0 && ratio < ratioMin) {
    return mcapRatioLowBlockReason(marketCap, liquidityUsd, ratioMin);
  }
  return null;
}

/**
 * Jupiter suspicion-flag gate (Jupiter Token v2 `audit.isSus`).
 *
 * Presence-only by Jupiter's own documentation ("isSus is only present when a
 * token has been flagged"), so the flag means "flagged"; its absence is NOT a
 * clean bill of health and must never be judged either way. The caller
 * therefore only ever hands this a boolean — a missing reading stays false
 * (fail-open, the same stance every other gate takes on missing data).
 *
 * Calibrated on the 2026-09-28 push ring (48 tokens / 13 liquidity pulls in
 * 6.5h, read from the bot's own audit ring): all 5 flagged coins had their
 * liquidity pulled and NONE of the 35 unflagged did — no false positive was
 * observed, so the gate costs recall (5 of 13 pulls caught), not precision.
 * Worth stating plainly: the flag is Jupiter's and its latency is unknown, so
 * a fast rug can still be pushed before it appears, and the measurement is the
 * flag's value NOW (no snapshot is stored at push time).
 *
 * `devBalancePct` is carried into the reason only — it is not a gate.
 */
export function jupSusBlockReason(
  sus: boolean,
  devBalancePct: number | null,
): string | null {
  if (!sus) return null;
  const dev =
    devBalancePct !== null && Number.isFinite(devBalancePct)
      ? `，dev 持倉 ${devBalancePct.toFixed(1)}%`
      : "";
  return `Jupiter 標記可疑（audit.isSus${dev}）`;
}

/**
 * Jupiter organic-score push gate (ORGANIC_MIN_SCORE).
 *
 * `organicScore` (0–100) is Jupiter's separation of real retail participation
 * from wash/coordinated volume, and this call is FREE: the reading is the same
 * payload the card's 🌱 有機度 line already fetches, so the gate costs no
 * request, no key and no provider — it only changes what a reading means.
 *
 * FAIL-OPEN is the whole contract ("如果沒有有機度就照推送"), in both of the
 * shapes a missing reading takes:
 *   - `score === null` — Jupiter omitted the field. Never judged. A genuine 0
 *     is a NUMBER and DOES judge (fetchOrganicScore distinguishes the two on
 *     purpose), because 0 was 5/5 drained in the calibration ring.
 *   - `minScore <= 0` — the gate is off.
 * A slot that missed its deadline degrades to null and the coin pushes.
 *
 * `label` is decoration for the reject reason only. The floor is the operator's
 * own number, not a calibrated one — see docs/suspicious-token-gates.md §5.
 */
export function organicMinBlockReason(
  score: number | null,
  label: string | null,
  minScore: number,
): string | null {
  if (!(minScore > 0)) return null;
  if (score === null || !Number.isFinite(score)) return null;
  if (score >= minScore) return null;
  const tag = label ? `，Jupiter 標籤 ${label}` : "";
  return `有機度 ${score.toFixed(1)} < ${minScore}${tag}（真散戶參與不足，多為對倒／協同成交量）`;
}

/**
 * Jupiter 1h-trader CEILING (ORGANIC_MAX_TRADERS_H1).
 *
 * The 🌱 有機度 line's other half — `| 1h 交易者 243` — rides the SAME
 * fetchOrganicScore payload the score floor reads, so this gate costs no
 * request, key or provider either: it only changes what a reading means. It is
 * an ANTI-CROWDING ceiling, not a quality floor — the operator wants the coins
 * nobody has piled into yet — so a count AT or ABOVE the ceiling blocks
 * ("少於 1400 才推送": the boundary belongs to the rejection side, exactly like
 * the score floor's `>= minScore` pass side is its mirror image).
 *
 * FAIL-OPEN is the whole contract for missing data ("沒有這項數據才推送"), in
 * every shape one takes:
 *   - `tradersH1 === null` — Jupiter omitted the field. Never judged. (A
 *     genuine 0 is a NUMBER and passes the ceiling anyway.)
 *   - a NON-1h window — fetchOrganicScore falls back to the 6h then 24h count
 *     when the trailing hour has no trades, and a 24h count is STRUCTURALLY
 *     larger than the figure this ceiling is about, so the fallback is treated
 *     as "the 1h figure is missing" rather than judged on the wrong window.
 *     The card keeps PRINTING the window it has; only the gate ignores it.
 *   - `maxTraders <= 0` — the gate is off.
 */
export function organicTradersBlockReason(
  tradersH1: number | null,
  tradersWindow: "1h" | "6h" | "24h" | null,
  maxTraders: number,
): string | null {
  if (!(maxTraders > 0)) return null;
  if (tradersWindow !== "1h") return null;
  if (tradersH1 === null || !Number.isFinite(tradersH1)) return null;
  if (tradersH1 < maxTraders) return null;
  return `1h 交易者 ${tradersH1.toLocaleString("en-US")} ≥ ${maxTraders}（已經太多人參與，唔追呢一浸）`;
}

/**
 * The `push_audit` stamp of one card's 🌱 有機度 line (see
 * db.PushAuditOrganic): the reading the CARD PRINTED, plus the read's own
 * reason.
 *
 * It takes TWO inputs because the card and the read are allowed to disagree
 * (the reading is late-bound, see the organic slot in the candidate chain):
 * the snapshot that was rendered, and the note the read produced. Every
 * disagreement is named instead of smoothed over — a card with no line whose
 * read DID land is `late` (the reading exists, arrived after render, and no
 * gate ever judged it), and a card with no line and no note at all is `null`
 * (the read never answered before the card was built). Without that split the
 * audit would report `ok` for a card that visibly has no line.
 *
 * Pure and exported so the shapes are unit-tested rather than only observed on
 * a live card.
 */
export function cardOrganicAudit(
  reading: {
    score: number | null;
    tradersH1?: number | null;
    tradersWindow?: "1h" | "6h" | "24h" | null;
  } | null,
  note: JupCardReadNote | null,
): PushAuditOrganic {
  const why =
    reading !== null
      ? note?.why ?? "ok"
      : note === null
        ? null
        : note.landed
          ? "late"
          : note.why;
  return {
    score: reading?.score ?? null,
    tradersH1: reading?.tradersH1 ?? null,
    tradersWindow: reading?.tradersWindow ?? null,
    why,
    waited: note?.waited ?? false,
  };
}

/**
 * Verdict of the THREE Jupiter block gates — `audit.isSus` (JUP_SUS_BLOCK),
 * the organic-score floor (ORGANIC_MIN_SCORE) and the 1h-trader ceiling
 * (ORGANIC_MAX_TRADERS_H1) — from ONE reading, so a caller can apply every
 * judgement wherever the reading is read.
 *
 * WHY IT IS A SEPARATE CALLABLE (2026-10-01). The reading is fetched by the
 * 🌱 有機度 card slot, which is LATE-BOUND: the chain judges it once before the
 * wallet/Flurry legs (to save them), but that wait is clamped to
 * chainDeadline while the slot's own wall is the LATER tickDeadline, and the
 * card is rendered seconds later from the same box. A reading that lands
 * after the early wait therefore still reaches the CARD — with no gate
 * looking at it. Live 2026-10-01 16:35Z: JANE pushed on a 7_458ms tick with
 * `🌱 有機度: 0.0（low）` on the card and no organic reject anywhere — the
 * number existed (the worker's own probe reads score 0 from its egress), the
 * gate just never saw it. The scanner now judges this SAME reading again at
 * the render (see Scanner.jupiterGatesBlocked), and both moments call HERE so
 * the two gates can never drift apart.
 *
 * Sus is judged FIRST: a flagged token reports the flag, not its score. Its
 * knob is honoured (JUP_SUS_BLOCK=false disarms the flag and leaves the
 * organic floor to judge alone) — the docs' table names this helper for both.
 *
 * Fail-open is unchanged in both shapes a missing reading takes: `reading ===
 * null` (the slot never landed) and `score === null` (Jupiter omitted the
 * field) never judge. A genuine 0 is a NUMBER and DOES judge.
 */
export function jupiterGateVerdict(
  reading: {
    score: number | null;
    label: string | null;
    sus: boolean;
    devBalancePct: number | null;
    /** The 🌱 line's other half (see organicTradersBlockReason). */
    tradersH1?: number | null;
    tradersWindow?: "1h" | "6h" | "24h" | null;
  } | null,
  config: {
    jupSusBlock: boolean;
    organicMinScore: number;
    /** Absent = off (fail-open): the default lives in loadConfig. */
    organicMaxTradersH1?: number;
  },
): { gate: "sus" | "organic"; reason: string } | null {
  if (config.jupSusBlock) {
    const reason = jupSusBlockReason(
      reading?.sus ?? false,
      reading?.devBalancePct ?? null,
    );
    if (reason) return { gate: "sus", reason };
  }
  const reason = organicMinBlockReason(
    reading?.score ?? null,
    reading?.label ?? null,
    config.organicMinScore,
  );
  if (reason) return { gate: "organic", reason };
  const tradersReason = organicTradersBlockReason(
    reading?.tradersH1 ?? null,
    reading?.tradersWindow ?? null,
    config.organicMaxTradersH1 ?? 0,
  );
  return tradersReason ? { gate: "organic", reason: tradersReason } : null;
}

/**
 * The liquidity reading a USD-level rule HERE may judge, or null when the pair
 * did not come from the leg those rules are calibrated on.
 *
 * `liquidity.usd` is DexScreener's POOL reserve, but a pair answered by the
 * Jupiter or GeckoTerminal leg carries a different metric of the same pool —
 * roughly half for Jupiter (measured 2026-09-20: 10 of 14 tracked rows matched
 * Jupiter's own number to within 2% while sitting at 0.46–0.58x DexScreener's;
 * see docs/liquidity-provenance.md). The push gate's floor and the mcap/LP
 * ratio below are ABSOLUTE USD rules, so judging them with another leg's
 * number makes this gate about twice as strict on that leg's tick and holds a
 * healthy coin out of its age window.
 *
 * null = UNJUDGED, not $0: the same fail-open discipline every other gate
 * uses for missing data. The coin keeps its place in the re-eval pool and the
 * next DexScreener-served tick judges it normally, so the cost is a delayed
 * push, never a wrong one. A COMPARABLE leg with no reading still counts as
 * $0 depth — a drained pool reports 0 and must keep failing the floor.
 *
 * THE ONE EXCEPTION (2026-10-17): a NON-COMPARABLE leg reporting a pool that
 * is essentially empty. The scale argument above is about LEVELS — "half of
 * DexScreener's" is only meaningful when there is something to halve. A
 * reading at or under DRAINED_POOL_LIQUIDITY_USD is the same fact on any
 * scale, so it is judged like a DexScreener 0 instead of being waved through.
 *
 * WHY IT MATTERED ENOUGH TO CHANGE THE RULE. The DexScreener pair lane is
 * refused fleet-wide (measured 2026-10-17: 28,657 429s, ~1/min; every pair of
 * that tick came from the Jupiter fallback, `pairs 199 pairsJup 199`), so for
 * those ticks the liquidity floor was not executing AT ALL — the market-cap
 * band was the only size test. Live evidence from the same day: 55 of the 83
 * coins the reject ring named carried "市值 —" (no valuation), and Jupiter's
 * own answer for all 55 was `mcap/fdv/usdPrice: null`, `liquidity` 4e-7-12.9
 * USD — drained pools, i.e. exactly what a $500 floor is for. They were being
 * rejected on the missing mcap by luck, not by the floor; a drained coin whose
 * Jupiter entry still carried a price would have passed both. The floor now
 * judges that shape on the leg that answered.
 *
 * WHY THE THRESHOLD CANNOT BITE A LIVE COIN: Jupiter reads 0.46-0.58x of
 * DexScreener's reserve, so $500 here is at most ~$1,100 there — under the
 * chat floor (DEFAULT_SETTINGS.minLiquidityUsd = $10,000; the live reject ring
 * prints that same `$10K`) and far under the pool's own prune (0.8 x 8,000 =
 * $6,400, see POOL_LIQUIDITY_PRUNE_RATIO). A reading this small therefore
 * cannot promote a coin the calibrated leg would have kept; it only names a
 * pool that holds nothing.
 */
export const DRAINED_POOL_LIQUIDITY_USD = 500;

export function gateLiquidityUsd(pair: {
  liquidity: { usd: number | null };
  feedSource?: "dexscreener" | "jupiter" | "gecko";
}): number | null {
  if (liquidityIsComparable(pair)) return pair.liquidity.usd ?? 0;
  // Another leg's level is unjudged — unless there is effectively no pool.
  // null (no reading at all) stays unjudged: "no number" is not "no pool".
  const usd = pair.liquidity.usd;
  if (usd !== null && usd <= DRAINED_POOL_LIQUIDITY_USD) return usd;
  return null;
}

/**
 * Insider self-pump detector: when nearly all profiled top holders are
 * brand-new wallets (first on-chain activity younger than the analyzer's
 * new-wallet threshold), the float is concentrated in one syndicate that
 * will distribute onto followers. Needs enough wallets profiled for a
 * verdict; ratioMax 0 disables.
 */
export function newWalletBlockReason(
  checked: number,
  newWallets: number,
  ratioMax: number,
  minChecked: number,
): string | null {
  if (!(ratioMax > 0)) return null;
  if (checked < minChecked) return null;
  const ratio = newWallets / checked;
  return ratio > ratioMax
    ? `新錢包集中 ${newWallets}/${checked} > ${Math.round(ratioMax * 100)}%（top holders 幾乎全是新錢包：關聯盤自拉形態）`
    : null;
}

/**
 * Top-10 holder concentration gate (LP-excluded, RugCheck). Two-sided:
 * below pctMin (the MCGA shape — 2.2%) there is no committed holder base
 * and price is pure churn; above pctMax the supply is cartel-locked and
 * retail only provides exit liquidity. null top10 (data missing) never
 * judges; pctMin/pctMax 0 disables that side.
 */
export function top10MinBlockReason(
  top10Pct: number | null,
  pctMin: number,
  pctMax = 0,
): string | null {
  if (top10Pct === null || !Number.isFinite(top10Pct)) return null;
  if (pctMin > 0 && top10Pct < pctMin) {
    return `Top10 持倉僅 ${top10Pct.toFixed(1)}% < ${pctMin}%（籌碼過度分散：無堅定持倉基礎，純粹擊鼓傳花）`;
  }
  if (pctMax > 0 && top10Pct > pctMax) {
    return `Top10 持倉高達 ${top10Pct.toFixed(1)}% > ${pctMax}%（籌碼過度集中：供應鎖死在少數錢包，散戶只當出貨對象）`;
  }
  return null;
}

/**
 * Axiom bot-users gate: coins traded by fewer than `min` distinct Axiom bot
 * users are dead/shill pools with no real trader interest (calibrated on
 * live samples — every coin the operator liked had 140+; junk sat below 90).
 * null (endpoint failure, session down, or no pair address) never judges;
 * min 0 disables. One API call per final candidate only.
 */
export function botUsersBlockReason(
  numBotUsers: number | null,
  min: number,
): string | null {
  if (!(min > 0)) return null;
  if (numBotUsers === null || !Number.isFinite(numBotUsers)) return null;
  return numBotUsers < min
    ? `Axiom bot用戶僅 ${Math.round(numBotUsers)} < ${Math.round(min)}（真實交易者太少：殭屍盤/自拉盤）`
    : null;
}

/**
 * Normalized description of a Telegram push failure (grammY ApiError or
 * network error) — code + description for the logs and worker_state, plus
 * whether a same-tick retry is worth it. Transient = 429 (rate limit),
 * 5xx, or a non-HTTP network error (no error_code); permanent 4xx (e.g.
 * 403 bot not a member / 400 bad chat) won't fix themselves within a
 * second, so those are surfaced but not retried in-tick — the chat-aware
 * re-eval pool still re-attempts them on later scans.
 */
interface PushErrorInfo {
  code: number | null;
  description: string;
  transient: boolean;
  line: string;
}

function describePushError(err: unknown): PushErrorInfo {
  const e = err as {
    error_code?: number;
    description?: string;
    message?: string;
  } | null;
  const code = typeof e?.error_code === "number" ? e.error_code : null;
  const description =
    e?.description ?? e?.message ?? (typeof err === "string" ? err : String(err));
  const transient = code === null || code === 429 || code >= 500;
  return {
    code,
    description,
    transient,
    line: code !== null ? `Telegram ${code}: ${description}` : description,
  };
}

/**
 * Where the invocation that ran a pass actually ran — the relay's durable
 * reading (see worker.ts's relay block). "inner" = the placed fetch
 * invocation a cron relay drove (next to the database); "failed" / "skipped"
 * = the cron ran the pass in its own region because the relay could not (or
 * was not configured to). Carried into the pass row and the maintenance
 * stamp only when a caller provides it.
 */
export type PassRelayTag = "inner" | "failed" | "skipped";

/**
 * The oldest pair CONTENT the scan's front gates may judge, in ms — the same
 * bound the tracker uses (PAIR_CONTENT_MAX_AGE_MS in dexscreener.ts: one
 * constant for every module that judges a pair reading, so the scan and the
 * cards can never disagree about what "stale" means).
 *
 * WHY IT EXISTS (2026-10-04, follow-up to the DUST stale readings —
 * docs/stale-readings-2026-10-03.md): matchCoins decides liquidity, 24h
 * volume, market cap, age, momentum and valuation from ONE pair reading, and
 * the rejection it hands out is binding for a rotation — a healthy coin held
 * out of its window (or a dead one qualified off a pump that already
 * reversed) is the same damage the stale DUST cards did to the push-watch
 * rules, one decision earlier. The fetch lane already re-asks an over-age
 * in-memory hit (see fetchPairsForTokens), but that is a property of ONE
 * carrier; this is the DECISION POINT, so the rule is enforced here too — on
 * the reading actually being judged, whatever carried it.
 *
 * A reading past the bound is NOT judged: no gate runs, no rejection is
 * logged, the counters stay put, and the coin keeps its pool slot for the
 * next rotation (fail-quiet — a delay, never a wrong rejection; a wrong
 * rejection is the one outcome a scan cannot undo before the next tick).
 * Undated readings (no contentAt: the Jupiter/Gecko legs, fixtures) are never
 * refused — only a reading we can actually date is ever refused for its age.
 */
export const SCAN_MAX_READING_AGE_MS = PAIR_CONTENT_MAX_AGE_MS;

/**
 * How a tracker pass was started (see Scanner.runTrackerPass, and
 * worker.TRACKER_CRON for the two owners).
 */
export interface TrackerPassRunOptions {
  /**
   * The ownership window, in ms: a caller that SHARES the minute with the
   * pass's own cron delivery passes it here, and then stands down when the
   * durable pass row (captured from this tick's scan front, see peerPassRow)
   * is younger than it. The pass's own delivery passes nothing and owns the
   * minute outright.
   */
  peerPassFreshMs?: number;
  /**
   * Where this pass came from, recorded in the row. Omitted by a caller that
   * does not say (every test), which keeps the row's shape unchanged.
   */
  via?: "cron-pass" | "tick";
  /**
   * Which region this pass's invocation ran in (see PassRelayTag and
   * worker.ts's relay block), recorded in the row for the same reason `via`
   * is. Omitted by a caller that cannot say.
   */
  relay?: PassRelayTag;
}

export class Scanner {
  /**
   * Hydrate durable deferred-card obligations when an isolate is recycled
   * (see hydrateDeferredTokens). This is also what makes the registry fit
   * to stand in for the row it was read from — EMPTY ROW INCLUDED, which
   * is the answer the write path needs on the tick that retires the last
   * obligation.
   */
  seedDeferredTokens(tokens: string[]): void {
    hydrateDeferredTokens(tokens, Date.now());
  }

  /** Current deferred-card identities for the durable post-flush ledger. */
  deferredTokens(): string[] {
    return this.deferredPushes.pendingTokens();
  }

  private running = false;
  /** When the current scan started — lets a stale lock be broken by age. */
  private runningSince = 0;
  /**
   * Set by the worker (Scanner.abort) when the tick's race budget trips in
   * runScan. runOnce checks it at every phase boundary and returns early, so
   * a timed-out scan stops issuing new upstream/DB work the moment the
   * completion flush is about to run instead of grinding on as a zombie
   * until Cloudflare kills the isolate (burning quota and competing with
   * the flush). Reset at the start of every runOnce.
   */
  private abortRequested = false;
  /** Monotonic scan id: a timed-out scan must not clobber a newer scan's state. */
  private scanSeq = 0;
  /** Summary of the last completed scan, persisted into the heartbeat. */
  lastSummary: ScanSummary | null = null;
  /**
   * Reference to the runOnce-local diag object while a scan is in flight.
   * Lets abort() publish the partial summary the moment the tick's race
   * budget trips — runOnce only publishes diag in its finally (after it
   * settles), so before this a timed-out scan flushed summary:null and
   * every budget trip was blind: no feedsMs, no pool, no phase timings
   * (2026-09-12: the recurring 12.1–12.2s trip band carried zero
   * diagnostics). Overwritten at every runOnce start, so a stale reference
   * can never be published for the wrong scan; republishing an
   * already-published diag via a late abort() is content-idempotent.
   */
  private inflightSummary: ScanSummary | null = null;
  /**
   * The scan's IN-FLIGHT stage (see stageSnapshot) and when it began. One
   * reading, moved at each phase boundary of runOnce: `feeds` (the front read
   * and the feed fan-out, until the ladder's `front` stamp), `pool` (the pool
   * join and the pair fetch, until `pair`), `stats` (the token-stats read,
   * until `gate`), `gate` (the candidate chain: registration, eval, the
   * per-chat gates, the push). Written ONLY by the current scan (see
   * enterStage) and cleared when it settles, so a reading can never describe
   * a finished or superseded scan.
   *
   * WHY THIS EXISTS (live 2026-09-30: a 110-tick cut streak, 21:42-23:31Z).
   * Every row of that stall read the same shape — the race window at
   * `ms 15500`, `profiles 0` — and CF analytics could only prove the
   * invocations stayed alive, never which awaited dependency held them: an
   * isolate-local stage was the one reading nobody persisted. The worker
   * snapshots this pair in its race timeout and appends it to the err string
   * the completion flush writes into scan_history (see cutStage there), so
   * the next recurrence names its stage on the row an operator already
   * opens.
   */
  private scanStage = "";
  /** When `scanStage` began (epoch ms); 0 when no stage has been entered. */
  private scanStageAt = 0;
  /**
   * Accumulate the leg that is CLOSING into the summary's poolLegMs (see the
   * field's note). Only the four FRONT legs are kept: the other stages
   * (`feeds`, `pool` itself, `stats`, `gate`) already have their own reading
   * in the summary (feedsMs / poolMs / poolWaitMs / evalMs), so re-reporting
   * them here would be a second number for one quantity.
   */
  private closeFrontLeg(): void {
    const stage = this.scanStage;
    const at = this.scanStageAt;
    if (stage === "" || at === 0) return;
    if (!FRONT_LEG_STAGES.has(stage)) return;
    const diag = this.inflightSummary;
    if (!diag) return;
    const legs = (diag.poolLegMs ??= {});
    const leg = stage as FrontLeg;
    legs[leg] = (legs[leg] ?? 0) + Math.max(0, Date.now() - at);
  }
  /**
   * Bank one feed leg's own wall time (see ScanSummary.feedLegMs). Called by
   * the wrapper below at SETTLE, so a leg needs no timer of its own and cannot
   * forget to stop one — the same rule closeFrontLeg follows for the front's
   * legs.
   */
  private feedLegDone(
    diag: ScanSummary,
    leg: FeedLeg,
    dispatchedAt: number,
  ): void {
    const legs = (diag.feedLegMs ??= {});
    legs[leg] = (legs[leg] ?? 0) + Math.max(0, Date.now() - dispatchedAt);
  }
  /**
   * Wrap one feed leg so its DISPATCH-to-SETTLE wall time lands in feedLegMs
   * (see the field's note).
   *
   * The clock starts when the leg's promise is CREATED, not when it first
   * reaches the wire: for the gated legs (gecko, boosts) and the chained one
   * (meteora awaits gecko's job before deciding) the wait for that decision IS
   * part of what the tick pays for the leg.
   *
   * BOTH outcomes bank the reading. A refusal that burns the whole feed window
   * is exactly the shape an operator is looking for, and it is the one a
   * success-only reading would hide.
   */
  private feedLeg<T>(
    diag: ScanSummary,
    leg: FeedLeg,
    call: Promise<T>,
  ): Promise<T> {
    const dispatchedAt = Date.now();
    return call.then(
      (value) => {
        this.feedLegDone(diag, leg, dispatchedAt);
        return value;
      },
      (err: unknown) => {
        this.feedLegDone(diag, leg, dispatchedAt);
        throw err;
      },
    );
  }
  /**
   * Pair data THIS tick's pair phase already paid for (the DexScreener
   * batch plus its Jupiter fallback). Kept for the post-push tracker pass:
   * the tracked coins are PUSHED coins, which the re-eval pool query
   * excludes, so the tracker's own batch is a second request — and while
   * DexScreener is 429-blocked that request returns an empty map and the
   * whole pass checks zero rows (live 2026-09-18 02:18:20: `rows 0/30
   * pairs 0/6 miss 6 trips 5` in 36ms). Reusing this map costs nothing.
   */
  private lastPairs = new Map<string, PairInfo>();
  /**
   * When `lastPairs` was replaced by a completed pair phase, epoch ms. 0 means
   * this isolate has never completed one. Read only by the cache bridge (see
   * PAIR_CACHE_FALLBACK_MAX_AGE_MS), never by a gate.
   */
  private lastPairsAt = 0;
  /**
   * Addresses in `lastPairs` that were filled by the cache bridge rather than
   * answered by a lane this tick. The next tick refuses to reuse them, which is
   * what stops one stale bridge from becoming an indefinite cache.
   */
  private lastPairsFallback = new Set<string>();
  /**
   * The pin lane's last-ANSWERED memory (see poolPairsForTracker): each
   * pinned pool mapped to the pair info of the last BY-ADDRESS answer that
   * actually contained it, and when that answer arrived. Served only on the
   * UNANSWERED path — an answered absence still counts as the confirmed
   * switch that re-pins (and clears the entry) — so it can never become repin
   * evidence or resurrect a pool DexScreener has dropped. Per-isolate, plain
   * memory: a deploy or an isolate recycle starts it empty and rows skip
   * exactly as they did before (see rule 4).
   */
  private pinSnapshots = new Map<string, { pair: PairInfo; at: number }>();
  /**
   * When this isolate last DISPATCHED a by-address lookup, or 0 for never
   * (see PIN_REFRESH_MS). Stamped on the attempt, not on an answer: a refusal
   * is evidence the lane may not spend, and re-asking one pass later is the
   * shape the cadence exists to remove.
   */
  private lastPinFetchAt = 0;
  /**
   * Cross-tick bookkeeping for deferred initial cards (see
   * DeferredPushLedger): the deferral writes nothing, so this is the only
   * place that can say whether the deferred coin ever came back.
   */
  private readonly deferredPushes = new DeferredPushLedger();
  /** Cumulative initial-card deferrals this isolate has refused. */
  private cardSendDeferredTotal = 0;
  /**
   * Late 有機度 appends (see appendLateOrganicLine): attempts, and the ones
   * whose edit Telegram accepted. Cumulative on the instance, not per tick,
   * because the append lands AFTER the tick that sent the card — a per-tick
   * counter would be re-zeroed before anyone could read it.
   */
  private organicLateEditsTotal = 0;
  private organicLateLandedTotal = 0;
  /**
   * The tick's waitUntil hand-off (see runOnce's keepAlive): the only thing
   * that keeps the late-line append alive past the handler. Null on a caller
   * without one (the Node container, a test), where the append is simply
   * best-effort within the invocation.
   */
  private scanHoldForTick: ((promise: Promise<unknown>) => void) | null = null;
  /** Cumulative abandoned (unknown-delivery) card sends this isolate recorded. */
  private cardSendAbandonedTotal = 0;
  /** Cumulative tracker cards this isolate failed to deliver (from PushWatcher). */
  private pushWatchUndeliveredTotal = 0;
  /**
   * The last tracker pass's note (see runTrackerPass), carried into the NEXT
   * scan's summary: each scan builds a fresh summary object, and the pass runs
   * after the flush, so mutating the finished one published nothing (the live
   * symptom: a pass clearly ran — the row writes followed — while /health kept
   * showing an empty pushWatch).
   */
  private pushWatchNote: string | null = null;
  /** Cards the last pass recovered (its own counter, see runTrackerPass). */
  private pushWatchRecovered = 0;
  /**
   * How far past the pass's own deadline the watchdog waits before abandoning
   * it (see racePassWatchdog and TRACKER_PASS_OVERRUN_MS). An instance field so
   * a unit test can pin the abandonment without waiting out the real bound; the
   * default is the audited worst case of one row's bounded chain.
   */
  trackerPassOverrunMs = TRACKER_PASS_OVERRUN_MS;
  /**
   * The tick's phase stamp hook (see the worker's tickPhaseLadder /
   * TICK_PROGRESS_KEY). The worker wires it for the duration of a tick and
   * unwires it after the scan: the front phases (feeds, pool read, pair fetch)
   * and the gate all run INSIDE this class, so without the hook the tick's
   * durable whereabouts would stop at "the scan started" — which is where
   * four of four captured deaths stopped.
   *
   * null = no stamp wanted (a standalone Scanner, or a tick that already
   * ended). Telemetry only: a stamp may never cost or break the scan.
   */
  onTickPhase: ((phase: string) => void) | null = null;

  /** One phase stamp, never thrown into the scan (see onTickPhase). */
  private stampPhase(phase: string): void {
    const hook = this.onTickPhase;
    if (!hook) return;
    try {
      hook(phase);
    } catch {
      /* a stamp is telemetry */
    }
  }

  /**
   * Every pair map a pass RESOLVED, after its Jupiter/Gecko fallbacks have been
   * merged in — i.e. exactly the map the gates judge.
   *
   * WHY THE MERGED MAP, NOT THE CLIENT'S (2026-10-25). The worker owns the only
   * durable copy of a pair's liquidity (`last_liquidity_usd`, the column
   * db.DEAD_POOL_CLAUSE evicts corpses on), and it used to observe the pair map
   * by wrapping DexScreenerClient.fetchPairsForTokens. That map is only one
   * leg: the Jupiter fallback lives HERE (the front phase's
   * `pairsByToken.set` loop and pairsForTracker's own Jup/Gecko legs), so on a
   * 429 episode — when `pairsJup` is ~98% of the map — the observed map was
   * nearly empty. Live 2026-10-25 it was empty enough that 62k of 64k rows kept
   * a NULL reading, deadMarked stayed at 314 and the band filled with corpses.
   * Handing over the merged map is what makes the reading cover the legs that
   * actually answered.
   *
   * null = nobody is observing (a standalone Scanner, the Node container).
   * Telemetry only: an observation may never cost or break a pass.
   */
  onPairs: ((pairs: Map<string, PairInfo>) => void) | null = null;

  /** One pair-map hand-off, never thrown into the pass (see onPairs). */
  private observePairs(pairs: Map<string, PairInfo>): void {
    const hook = this.onPairs;
    if (!hook) return;
    try {
      hook(pairs);
    } catch {
      /* an observation is telemetry */
    }
  }

  /**
   * Land the front's queued bookkeeping in ONE write request (see
   * Db.writeScanFront). Idempotent: an empty buffer is a no-op, so the normal
   * path (after the pool phase) and the scan's `finally` (every early return)
   * can both call it and only ever pay for one batch. A rejected batch is logged
   * and swallowed — each row answers "when did this maintenance job last run",
   * which the next tick re-derives, and the scan must never fail over
   * bookkeeping.
   */
  private async flushScanFront(): Promise<void> {
    const front = this.scanFront;
    if (!front || front.writes.length === 0) return;
    // Emptied BEFORE the write: a rejected batch must not be re-offered, or the
    // prune's counter would be added twice.
    const writes = front.writes;
    front.writes = [];
    try {
      await this.db.writeScanFront(writes);
    } catch (err) {
      console.error(
        "[scanner] scan-front bookkeeping write failed:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Queue one front bookkeeping row on the tick's single write, or write it on
   * its own when there is no front (a standalone Scanner).
   *
   * `add` is the counter shape (see ScanFrontWrite.add): the row is
   * INCREMENTED instead of replaced. A counted zero is a no-op on both paths,
   * exactly as Db.frontStamp treats it, so the caller does not have to know.
   */
  private async stampFront(
    key: string,
    value: string,
    add = false,
  ): Promise<void> {
    if (add && Number(value) === 0) return;
    const front = this.scanFront;
    if (front) {
      front.writes.push({ key, value, add });
      return;
    }
    if (add) {
      await this.db.bumpTelemetryCounter(key, Number(value));
      return;
    }
    await this.db.setWorkerState(key, value);
  }
  /**
   * Re-arm the durable gate after a REFUSED gecko fetch (see
   * geckoDiscoveryRetryStamp). Rides the front's ONE write, exactly like the
   * dispatch stamp it replaces, so the retry costs no round trip of its own.
   * Returns the epoch it aimed at, or null when it left the dispatch stamp
   * alone.
   *
   * A no-op whenever the client is not paused — a success, an empty page, a
   * hard refusal — which is what keeps every non-429 path on the cadence it
   * already had. Best-effort by construction: the dispatch stamp is already
   * queued, so anything that goes wrong here degrades to the old
   * full-interval behaviour.
   */
  private async rearmGeckoDiscovery(now: number): Promise<number | null> {
    if (!this.gecko) return null;
    const pauseEnd = this.gecko.pauseEndsAt(now);
    const stamp = geckoDiscoveryRetryStamp(
      pauseEnd,
      now,
      this.config.geckoterminalDiscoveryIntervalMs,
    );
    if (stamp === null) return null;
    await this.stampFront(GECKO_DISCOVERY_AT_KEY, String(stamp));
    return Math.min(pauseEnd, now + this.config.geckoterminalDiscoveryIntervalMs);
  }

  /**
   * Re-arm the durable gate after a REFUSED boosts fetch (see
   * boostsDiscoveryRetryStamp). Rides the front's ONE write, exactly like the
   * dispatch stamp it replaces, so the retry costs no round trip of its own.
   * Returns the epoch it aimed at, or null when it left the dispatch stamp
   * alone.
   *
   * A no-op whenever the lane is not paused — a success, an empty 200 list, a
   * hard refusal — which is what keeps every non-429 path on the cadence it
   * already had. Best-effort by construction: the dispatch stamp is already
   * queued, so anything that goes wrong here degrades to the old
   * full-interval behaviour.
   */
  private async rearmBoostsDiscovery(now: number): Promise<number | null> {
    if (!this.dex) return null;
    const pauseEnd = this.dex.boostsPauseEndsAt(now);
    const stamp = boostsDiscoveryRetryStamp(
      pauseEnd,
      now,
      this.config.dexscreenerBoostsIntervalMs,
    );
    if (stamp === null) return null;
    await this.stampFront(DEX_BOOSTS_AT_KEY, String(stamp));
    return Math.min(pauseEnd, now + this.config.dexscreenerBoostsIntervalMs);
  }

  /**
   * Journal the list-feed edge cache (see src/dexscreener.ts). Called once per
   * scan, after this tick's own list fetches and just before the front's
   * write (see the call site), so the window is the one the tick produced and
   * the rows cost no request of their own. The summary's `dex:` snapshot is a
   * separate reading and stays where it was: it is the isolate's own view and
   * carries the previous tick's fetches by design.
   *
   * Each part is committed only after its own write landed (see
   * consumeListCacheDelta): a row that failed is re-offered by the next tick,
   * and a row that landed is never written twice. The loss that remains is the
   * QUEUED front write itself — flushScanFront empties its buffer before the
   * batch and does not re-offer a rejected one (see the note there) — i.e. the
   * tick whose summary was lost with it, which leaves the ratio unbiased.
   *
   * Telemetry only: a counter may never cost or break the scan.
   */
  async stampListCacheDelta(): Promise<void> {
    const delta = peekListCacheDelta();
    if (
      delta.hits === 0 &&
      delta.misses === 0 &&
      delta.refused === 0 &&
      delta.status === null
    ) {
      return;
    }
    const landed = { hits: false, misses: false, refused: false, status: false };
    const stamp = async (
      key: string,
      value: string,
      add: boolean,
      part: keyof typeof landed,
    ): Promise<void> => {
      try {
        await this.stampFront(key, value, add);
        landed[part] = true;
      } catch (err) {
        console.warn("[scanner] list-cache counter write failed:", err);
      }
    };
    if (delta.hits > 0) {
      await stamp(DEX_LIST_CACHE_HITS_KEY, String(delta.hits), true, "hits");
    }
    if (delta.misses > 0) {
      await stamp(DEX_LIST_CACHE_MISSES_KEY, String(delta.misses), true, "misses");
    }
    if (delta.refused > 0) {
      await stamp(DEX_LIST_CACHE_REFUSED_KEY, String(delta.refused), true, "refused");
    }
    if (delta.status !== null) {
      await stamp(DEX_LIST_CACHE_LAST_KEY, delta.status, false, "status");
    }
    consumeListCacheDelta(delta, landed);
  }

  /**
   * Journal the last-good PROFILE LIST (see DEX_PROFILES_LAST_KEY), so the
   * reuse lane survives the isolate that fetched it: the tick that reads it
   * back is usually a different isolate, and the 429 ring runs at 17-20 an
   * hour. A REPLACE, not an accumulator — the row is a snapshot — and the
   * write only goes out when this tick's list is NEWER than the stamp the
   * front read carried, so a reused list does not re-write itself.
   *
   * Best-effort like the ledger journal: a failed write is superseded by the
   * next successful fetch, and telemetry may never break the scan.
   */
  async stampProfileFeedSnapshot(): Promise<void> {
    const snap = this.dex.lastGoodProfilesSnapshot();
    if (snap === null || snap.at === this.profileFeedStampedAt) return;
    try {
      await this.stampFront(DEX_PROFILES_LAST_KEY, JSON.stringify(snap), false);
      this.profileFeedStampedAt = snap.at;
    } catch (err) {
      console.warn("[scanner] profile-feed snapshot write failed:", err);
    }
  }

  /**
   * Why the last runOnce returned without a summary (early-return reason),
   * surfaced via /health so a silently-skipping scanner is diagnosable
   * without Cloudflare log access: "previous-scan-still-running",
   * "no-chats-enabled", "empty-feed-and-pool", or null after a real scan.
   */
  lastSkip: string | null = null;
  /** When each token's RugCheck report was last fetched (in-memory TTL). */
  private readonly rugcheckFetchedAt = new Map<string, number>();
  /** Creator wallet learned from RugCheck reports (static per token). */
  private readonly rugcheckCreator = new Map<string, string>();
  /**
   * When Helius/Birdeye last returned empty/failed for a token, so we can
   * skip re-querying it for a while (in-memory negative cache).
   */
  private readonly dataFailedAt = new Map<string, number>();
  /**
   * Whether the one-time launch_ms backfill migration is complete (see
   * Db.resumeLaunchBackfill). Cached so the per-tick resume call stops as
   * soon as the flag is set — no extra DB reads forever after.
   */
  private launchBackfillDone = false;
  /**
   * The tick's front read (see Db.readScanFront): the enabled chats and the
   * three maintenance gate rows, in ONE request, plus the write buffer the
   * front's legs queue their bookkeeping on (Db.writeScanFront). Null outside a
   * tick — a standalone Scanner — where each leg falls back to its own
   * single-row read, exactly as it did before this existed.
   */
  private scanFront: ScanFront | null = null;
  /**
   * The tracker pass's row as THIS tick's front read it (see
   * SCAN_FRONT_GATE_KEYS, which carries it for free — one IN-list either way).
   *
   * WHY ITS OWN FIELD, and not scanFront: the front is cleared at the end of
   * the scan on purpose ("a later tick must never read a stale gate"), and the
   * pass runs AFTER the scan. This one outlives that clear for exactly as long
   * as the pass needs — it is overwritten by the next tick's front read, and it
   * is the ONLY thing the fallback pass consults, so a tick that never scanned
   * (standalone Scanner, a test) reads null and runs the pass, which is the
   * pre-split behaviour.
   */
  private peerPassRow: string | null = null;
  /**
   * The `at` stamp the durable journal already carries for the last-good
   * profile list (see DEX_PROFILES_LAST_KEY /
   * DexScreenerClient.lastGoodProfilesSnapshot). A REUSED list keeps that same
   * stamp, so it never re-writes itself, while a fetch that produced a newer
   * list does. It is the ROW's stamp, never the client's live list: the
   * profiles fetch is dispatched BEFORE the front read that carries the row, so
   * a fast answer — an edge-cache HIT, and every 200 that beats Turso's ~100ms
   * — is already in the client here, and reading the stamp off it marked this
   * tick's own fresh list as journaled (see the seed's call site).
   */
  private profileFeedStampedAt: number | null = null;
  /**
   * Start offsets of the per-tick pool rotation windows (see
   * RE_EVAL_PER_TICK_MAX / slicePoolZones): one per evidenced zone (hot / near
   * / far) plus the no-evidence filler lane. Each advances by its own take
   * every tick and wraps, so every row of a zone is covered once per zone
   * sweep. Cursors > list length self-normalize via the modulo at use.
   *
   * THE DURABLE COPY IS THE ONE THAT COUNTS: this field is only the fallback
   * for a Scanner with no front (offline/standalone). In the Worker the tick
   * reads db.POOL_SLICE_CURSOR_KEY off the front and writes the next cursors
   * back on the front's ONE write, because most ticks land on a cold isolate
   * and an isolate-local cursor restarts every zone at 0.
   */
  private poolSliceCursors: PoolSliceCursors = {
    hot: 0,
    near: [],
    far: [],
    filler: 0,
  };
  /**
   * Pool coins the LAST sweep asked for and got no reading back for (see
   * poolSweepMisses). CLEARED at the start of every scan and filled by its
   * pair phase; drained by the worker's end-of-tick flush
   * (takePoolSweepMisses), which turns them into the freshness mark
   * (db.DEAD_POOL_MISS_MAX). Kept on the instance because the rule needs the
   * pool slice and the pair answer — both of which exist only inside runScan —
   * while the WRITE belongs to the tick's tail, where an un-awaited promise is
   * held by the handler's waitUntil. Never append to it: a scan that returns
   * before its pair phase (an empty feed AND pool, an early abort) must report
   * NOTHING — the previous scan's list may still be here when its flush never
   * ran (the isolate died without a waitUntil), and advancing those coins a
   * second time would count one empty sweep as two.
   */
  private pendingPoolSweepMisses: string[] = [];
  /**
   * Pool coins the LAST sweep answered WITHOUT a liquidity level (see
   * poolSweepNoReading). Same lifetime as the miss list: set by the pair
   * phase, taken ONCE by the tick's tail, and cleared at the start of every
   * scan so a scan that returns early reports nothing.
   */
  private pendingPoolUnreadable: string[] = [];
  /** Post-push tracker (null when disabled or no bot/db — see pushwatch.ts). */
  private readonly pushWatcher: import("./pushwatch").PushWatcher | null;

  constructor(
    private readonly db: Db,
    private readonly bot: Bot,
    private readonly dex: DexScreenerClient,
    private readonly config: AppConfig,
    private readonly birdeye: BirdeyeClient | null,
    private readonly rugcheck: RugcheckClient | null,
    private readonly helius: HeliusClient | null,
    /** Trojan trading (null = trading disabled — no key configured). */
    private readonly trade: TradeService | null = null,
    /**
     * pump.fun discovery (null = disabled) — widens coverage beyond the
     * DexScreener profiles feed, which only lists ~24 Solana coins per scan.
     * Best-effort: failures degrade to the DexScreener-only path.
     */
    private readonly pumpfun: PumpFunClient | null = null,
    /**
     * GeckoTerminal new-pools discovery (null = disabled) — free (no key),
     * datacenter-reachable, covers every Solana DEX incl. pump.fun graduates.
     * Best-effort: failures degrade to the other feeds.
     */
    private readonly gecko: GeckoTerminalClient | null = null,
    /**
     * Jupiter Token v2 discovery (null = disabled) — free no-key feed pair:
     * recent launchpad launches (the pump.fun frontend-api replacement) and
     * 24h trending. Best-effort: failures degrade to the other feeds.
     */
    private readonly jupiter: JupTokensClient | null = null,
    /**
     * GMGN OpenAPI (null = disabled — no key). Two uses: (a) candidate
     * enrichment — smart-money count, wash-trading flag and holders fetched
     * before each push and shown on the card (wash-trading optionally
     * blocks); (b) trending discovery feed (GMGN_TRENDING_LIMIT > 0).
     * Best-effort: failures degrade to the other feeds.
     */
    private readonly gmgn: GmgnClient | null = null,
    /**
     * Axiom Trade trending (null = disabled — no credentials). Momentum
     * feed with sniper/insider/bundle/top10-holder signals in the row data.
     * Login is interactive (OTP email) so the access token is persisted in
     * worker_state by the /debug/axiom-login endpoint; the scanner only
     * refreshes it when expired. Best-effort: failures degrade to the other
     * feeds.
     */
    private readonly axiom: AxiomClient | null = null,
    /**
     * Arkham Intelligence (null = disabled — no key). Card-only enrichment:
     * top-100 holder entity attribution → smart-money count + names shown on
     * the push card. Best-effort: failures degrade to no enrichment.
     */
    private readonly arkham: ArkhamClient | null = null,
    /**
     * Crime-wallet blocklist (null = disabled). Each pushed coin's creator
     * (RugCheck) and top holder owner wallets are checked against the list;
     * a hit is flagged on the card (and optionally blocks the push — see
     * CRIME_WALLETS_BLOCK). Best-effort: an unloaded list degrades to no
     * check, never a blocked scan.
     */
    private readonly crimeWallets: CrimeWalletClient | null = null,
    /**
     * Wallet analysis (null = disabled): creator profile (age + serial-
     * launcher create count), top-holder wallet ages, and cross-coin holder
     * clustering for each pushed coin. Reuses the crime check's resolved
     * holders (no extra RPC for the holder list); each unique wallet costs
     * one cached Helius call. Best-effort with a hard budget — a slow RPC
     * truncates the card enrichment, never the push.
     */
    private readonly walletAnalyzer: WalletAnalyzer | null = null,
    /**
     * Flurry launch forensics (null = disabled): deploy-slot bundle
     * detection + one-hop funding lineage, ported from the Flurry terminal
     * (Apache-2.0). The LAST gate before a push — only coins that passed
     * every other gate are checked, so its Helius spend tracks coins about
     * to be pushed. Fail-open: non-pump mints, RPC errors and budget
     * exhaustion pass without blocking; verdicts cached per mint.
     */
    private readonly flurry: FlurryAnalyzer | null = null,
    /**
     * Meteora Data API newest-pools discovery (null = disabled) — the launch
     * slot's third and last keyless source, behind gecko's new_pools and
     * pump.fun. Best-effort: failures degrade to the feeds ahead of it.
     */
    private readonly meteora: MeteoraClient | null = null,
    /**
     * Raydium LaunchLab newest-launch discovery (null = disabled) — the
     * FOURTH keyless launch feed and an always-on one like pump.fun: one
     * request per tick while RAYDIUM_LAUNCH_LIMIT > 0. LaunchLab is Raydium's
     * own launchpad plus its tenant frontends (StonkFun, letsbonk.fun, …).
     * Best-effort: failures degrade to an empty feed (see
     * src/raydiumlaunch.ts), never a broken tick.
     */
    private readonly raydiumLaunch: RaydiumLaunchClient | null = null,
  ) {
    this.pushWatcher = config.pushWatch.enabled
      ? new PushWatcher(
          this.db,
          this.bot,
          this.birdeye,
          config,
          // The third parameter is the tracker's bounded() cap (see its
          // signal): WITHOUT it here a two-argument arrow is still assignable
          // to the dep type, so the compiler cannot catch the drop — and the
          // cap's abort would reach a signal nobody downstream ever got.
          (addresses: string[], deadlineMs?: number, signal?: AbortSignal) =>
            this.pairsForTracker(addresses, deadlineMs, signal),
          // Trade service for the heal-resend card's buy/sell/mode buttons
          // (null = trading unconfigured → link + unwatch only).
          this.trade,
          // The pinned-pool lookup (see pushwatch's pool-pinning note): the
          // rows' own pools, answered by address — same signal, same rule.
          (
            addresses: string[],
            deadlineMs?: number,
            signal?: AbortSignal,
            opts?: { fresh?: boolean },
          ) => this.poolPairsForTracker(addresses, deadlineMs, signal, opts),
        )
      : null;
  }

  /**
   * Race ONE step of the candidate chain against the chain deadline (see
   * CANDIDATE_PUSH_RESERVE_MS). `make` is only invoked when there is time
   * left, so a step that cannot possibly finish never fires its network
   * call, and a step that starts can never hold the chain past the deadline:
   * the race resolves with `fallback` — the exact value its resolver returns
   * on an upstream failure — and the caller renders the same "未分析 / —" it
   * would have shown for missing data. The work itself is not cancelled
   * (every client owns its own timeout); a late settle/rejection is
   * discarded by the race.
   *
   * Without this the chain was serial and unclamped, which is why a tick that
   * found a candidate never pushed one (2026-09-16: `candidates: 1,
   * pushed: 0`, frozen at the worker's ~4.8s race on every such tick).
   */
  private async bestEffort<T>(
    make: (() => Promise<T>) | null,
    deadline: number,
    fallback: T,
  ): Promise<T> {
    if (!make) return fallback;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return fallback;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        make(),
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), remaining);
        }),
      ]);
    } catch {
      // A resolver that THREW degrades exactly like one that ran out of
      // time: the caller renders its own fallback. Swallowing it here is
      // what lets the display batch be dispatched as one Promise.all — a
      // rejection would otherwise fail every line of the card over one
      // flaky upstream, and one raised while the caller is still awaiting
      // another step would surface as an unhandled rejection.
      return fallback;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Full /token-info payload for one candidate pair (?pairAddress=) — the
   * bot-users count AND the nine other fields shown on the push card
   * summary line. Best-effort: null on any failure so the gate never
   * judges and the card falls back to the legacy lines. On an auth error,
   * does ONE cooldown-guarded refresh then retries once — same discipline
   * as the trending feed (unconditional refreshes rotate and burn the
   * session). NOTE: supersedes resolveAxiomBotUsers further below, which
   * is now dead code kept only because the file-sync layer cannot edit
   * that region of this file.
   */
  private async resolveAxiomTokenInfo(
    pairAddress: string,
  ): Promise<AxiomTokenInfo | null> {
    if (!this.axiom) return null;
    const call = (accessToken: string, refreshToken?: string) =>
      this.axiom!.fetchTokenInfo(
        accessToken,
        pairAddress,
        "/token-info-v2",
        "pairAddress",
        "",
        undefined,
        refreshToken,
      );
    const storedToken = await this.db.getWorkerState("axiom_access_token");
    if (!storedToken) return null;
    // Send both session cookies like the browser does — some Axiom endpoints
    // validate the full session, not just the access token.
    const sessionRefresh = await this.db.getWorkerState("axiom_refresh_token");
    try {
      const out = await call(storedToken, sessionRefresh ?? undefined);
      this.axiomSessionFailStreak = 0; // session alive — reset the alert latch
      return parseAxiomTokenInfo(out.data);
    } catch (err) {
      // Only a rejected session is worth a refresh; everything else
      // (network blip, 404, parse) just degrades to "no data".
      const msg = err instanceof Error ? err.message : String(err);
      if (!/auth/.test(msg)) return null;
      // Single-writer rule: Axiom rotates the refresh token on every call.
      // In external-refresher mode the GitHub Action is the ONLY writer —
      // a Worker-side refresh here would rotate underneath it and kill
      // both sessions. Just report and wait for the next Action run.
      if (this.config.axiomExternalRefresh) {
        void this.alertAxiomSessionDead();
        return null;
      }
      const now = Date.now();
      if (now - this.lastAxiomRefreshAt < AXIOM_REFRESH_COOLDOWN_MS) {
        return null;
      }
      this.lastAxiomRefreshAt = now;
      const refreshToken = await this.db.getWorkerState("axiom_refresh_token");
      if (!refreshToken) return null;
      try {
        const fresh = await this.axiom!.refreshAccessToken(refreshToken);
        if (!fresh || !fresh.accessToken) {
          void this.alertAxiomSessionDead();
          return null;
        }
        await this.db.setWorkerState("axiom_access_token", fresh.accessToken);
        if (fresh.refreshToken) {
          await this.db.setWorkerState("axiom_refresh_token", fresh.refreshToken);
        }
        const out = await call(fresh.accessToken, fresh.refreshToken ?? refreshToken);
        this.axiomSessionFailStreak = 0;
        return parseAxiomTokenInfo(out.data);
      } catch {
        void this.alertAxiomSessionDead();
        return null;
      }
    }
  }

  /** Consecutive auth+refresh failures — drives the one-shot admin alert. */
  private axiomSessionFailStreak = 0;
  private axiomSessionAlertAt = 0;

  /**
   * When the refresh host-cycling still can't renew the session, the bot
   * degrades to legacy cards silently — the operator would only notice
   * days later. Ping the first admin once per AXIOM_SESSION_ALERT_GAP
   * instead so re-pasting tokens via /debug/axiom-tokens happens same-day.
   */
  private async alertAxiomSessionDead(): Promise<void> {
    this.axiomSessionFailStreak++;
    if (this.axiomSessionFailStreak < 3) return;
    const now = Date.now();
    if (now - this.axiomSessionAlertAt < AXIOM_SESSION_ALERT_GAP_MS) return;
    this.axiomSessionAlertAt = now;
    const admin = this.config.adminIds[0];
    if (!admin || !this.bot) return;
    try {
      await this.bot.api.sendMessage(
        String(admin),
        `⚠️ Axiom session 已死（refresh 被擋）— 推送照常但卡片用緊舊格式、bot-users 閘門暫停。\n修復：瀏覽器登入 axiom.trade → 複製 auth-access-token + auth-refresh-token cookies → 開 /debug/axiom-tokens?access=...&refresh=...`,
      );
    } catch {
      /* best-effort */
    }
  }

  /**
   * TTL-cached trending fetch — the discovery loop calls this every scan
   * tick, but upstream only sees a request at most once per 3 minutes.
   */
  private async fetchTrendingCached(): Promise<AxiomTrendingToken[]> {
    if (axiomTrendCache && Date.now() - axiomTrendCache.at < AXIOM_TREND_CACHE_TTL_MS) {
      return axiomTrendCache.items;
    }
    const items = await this.fetchAxiomTrending();
    if (items.length > 0) {
      axiomTrendCache = { at: Date.now(), items };
    }
    return items;
  }

  /** True while an on-chain/Birdeye retry for this token should be skipped. */
  private dataNegativeCached(token: string): boolean {
    const at = this.dataFailedAt.get(token);
    if (at === undefined) return false;
    if (Date.now() - at < DATA_NEGATIVE_CACHE_MS) return true;
    this.dataFailedAt.delete(token); // prune stale entries
    return false;
  }

  /**
   * Persist a per-chat push failure (worker_state `push_fail_<chatId>`,
   * JSON) so the operator can see exactly why a chat missed pushes without
   * Cloudflare log access — surfaced by /debug/chats. Keeps only the latest
   * failure plus a running count.
   */
  private async recordPushFailure(
    chatId: string,
    token: string,
    info: PushErrorInfo,
  ): Promise<void> {
    try {
      const key = `push_fail_${chatId}`;
      const raw = await this.db.getWorkerState(key);
      let count = 0;
      if (raw) {
        try {
          count = (JSON.parse(raw) as { count?: number }).count ?? 0;
        } catch {
          // corrupt state — start fresh
        }
      }
      await this.db.setWorkerState(
        key,
        JSON.stringify({
          at: Date.now(),
          code: info.code,
          description: info.description.slice(0, 200),
          token: token.slice(0, 12),
          count: count + 1,
        }),
      );
    } catch (err) {
      console.error(
        "[scanner] push-failure record failed:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Stamp the candidate-chain progress marker (see ScanSummary.pushPhase).
   * diag IS the live inflightSummary object, so whatever step is stamped is
   * exactly what a race-out tick's flushed row reports — the tick's abort()
   * republishes this same object.
   */
  private markPhase(diag: ScanSummary, name: string, startedAt: number): void {
    diag.pushPhase = name;
    diag.pushPhaseMs = Date.now() - startedAt;
  }

  /**
   * ONE post-push tracker pass, run from the WORKER's tick tail rather than
   * inside the scan (see worker.TRACKER_PASS_BUDGET_MS for why it moved).
   *
   * The pass advances the tracked-coin rotation least-recently-checked first,
   * so calling it once per tick with a real allowance is the whole fix for a
   * sweep that took hours: the scan's own leftover was 400-1200ms (one or two
   * rows), while the tick leaves ~4s of its 9.5s budget unused once the
   * completion flush has landed.
   *
   * Best-effort by construction: every stage inside the pass is bounded, the
   * caller only has to bound the wall clock, and the note is published on the
   * LAST summary — /health shows it on the next heartbeat, the same one-tick
   * carry the deferral counters already use.
   *
   * `keepAlive` is the worker's tick-level waitUntil hand-off, passed straight
   * through to the pass so a CUT card's delivery proof — an un-awaited promise
   * created at the pass's tail — is held rather than cancelled with the handler
   * (see pushwatch.holdForTick).
   */
  /**
   * The pass's row age when the row says a pass ran inside `windowMs`, or
   * null when it does not — ONE reading behind both decisions about this
   * minute: the scan's slice (trackerPassSlice) and the pass stage's own
   * stand-down (below).
   *
   * `at` is WHEN the answer is needed, and callers differ on purpose: the
   * pass stage asks at its own start, while the scan asks at the END of the
   * tick's envelope, because the slice it releases must still be free when
   * the pass stage runs. Both read the same row, so a row crossing the window
   * between the two cannot make the scan release a slice the pass then needs.
   */
  private peerPassAgeMs(at: number, windowMs: number): number | null {
    if (!(windowMs > 0)) return null;
    const ageMs = passRowAgeMs(this.peerPassRow, at);
    return ageMs !== null && ageMs < windowMs ? ageMs : null;
  }

  /**
   * The subrequest slice this tick's pass stage still needs — what the scan's
   * low-water gate takes off its allowance (see worker.scanSubreqLeft /
   * TRACKER_PASS_SUBREQ_RESERVE).
   *
   * ZERO when the pass's own cron delivery owns this minute: the slice exists
   * for a pass THIS invocation might run, and the pass stage will stand down,
   * so holding it back would starve the scan's optional legs for nothing
   * (measured: they stood down after ~14 of the 38 usable subrequests while
   * every durable pass row read `via:"cron-pass"`).
   */
  trackerPassSlice(windowMs: number, slice: number, atMs: number): number {
    return this.peerPassAgeMs(atMs, windowMs) !== null ? 0 : slice;
  }

  /**
   * The maintenance invocation's whole job (see worker.MAINTENANCE_CRON):
   * the interval-gated, SIDE-EFFECT-ONLY legs the scan tick used to carry.
   *
   * WHY THESE TWO AND NOTHING ELSE. The three legs the tick's old
   * `subreqSkip` list named were the Birdeye backfill, the crime-wallet
   * refresh and the GeckoTerminal discovery fetch. The gecko leg STAYS in the
   * tick on purpose: its pools are not a side effect, they are the tick's
   * candidate list for that minute, and moving the fetch would either lose
   * them or need a durable feed channel the tick then has to read — a bigger
   * change than this one, with its own measurement. The two here are pure
   * writes: the backfill seeds unseen coins into token_stats (INSERT OR
   * IGNORE) and the crime refresh persists the blocklist for the whole fleet to
   * hydrate (see CrimeWalletClient.hydrateFromPersisted). Neither result is
   * consumed by the invocation that produced it, so running them anywhere is
   * equivalent — except that running them HERE stops the tick paying their wall
   * clock inside a front phase that the gates and the push need.
   *
   * THE THIRD LEG IS NOT A MOVE (2026-09-30): the telemetry-count reconcile
   * (Db.reconcileTelemetryCounts) was never a tick leg at all — it is new here
   * because this invocation is the only one in the fleet whose clock is coarser
   * than the tick and which nobody waits on, and because it is the only place a
   * full-table COUNT(*) can be paid without spending the tick's subrequests.
   * Its hour-long gate rides the same row discipline as the two above, and its
   * failure mode (a logged warning, no throw) matches theirs.
   *
   * All three legs keep their own interval gates, which is what makes moving
   * them safe: this method is called every 5 minutes and almost always does
   * nothing at all (the backfill is hourly, the crime TTL is longer, the
   * reconcile is hourly). It still stamps —
   * a no-op pass is exactly the reading `maintFresh` needs, and a stamp only
   * on the passes that did work would make a healthy fleet look dead.
   *
   * Bounded by `deadlineMs` (the caller's), failures logged never thrown: a
   * failed backfill must not stop the stamp from landing, or a permanently
   * broken upstream would drag the tick's copy of the work back with it.
   */
  async runMaintenanceJobs(
    deadlineMs: number,
    /**
     * Where the invoking delivery ran (see PassRelayTag and worker.ts's relay
     * block): "inner" = the placed fetch invocation a cron relay drove. The
     * stamp carries it when provided; omitted for callers that cannot say.
     */
    relay?: PassRelayTag,
  ): Promise<MaintenancePassStamp | null> {
    const startedAt = Date.now();
    const left = (): number => deadlineMs - Date.now();
    let backfill = 0;
    let crime = false;
    // 1. The telemetry-count reconcile. A pure side effect with no network
    // cost (two COUNT(*)s and three worker_state rows) and its own hour-long
    // gate, so on 11 passes out of 12 it is a single row read. It exists
    // because the two /health table counters are maintained incrementally
    // and only a NEGATIVE value self-heals, so a positive drift was permanent
    // (measured: tokenStatsCount 6,884 under the live COUNT(*)); being an hour
    // behind a drift of a few dozen rows is nothing next to never repairing a
    // hole. FIRST because it is the cheapest leg here and a leg that yields
    // its budget must never be the minute-long Birdeye walk: see
    // Db.reconcileTelemetryCounts.
    let telemetry: { tokens: number; seen: number } | null = null;
    if (left() > 250) {
      try {
        telemetry = await this.db.reconcileTelemetryCounts(Date.now());
      } catch (err) {
        console.error(
          "[scanner] maintenance telemetry reconcile failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 2. Birdeye periodic backfill. Same shape the tick used: the interval gate
    // rides the leg (runPeriodicBackfill), so this is a cheap no-op on almost
    // every pass. `fetchFeedCapped` converts a hung upstream into a 0 instead
    // of a wedged invocation, which matters more here than in the tick: nobody
    // is waiting on this invocation's result.
    if (this.birdeye !== null && this.config.birdeyeBackfillEnabled && left() > 250) {
      try {
        backfill = await this.fetchFeedCapped(
          () => this.runPeriodicBackfill(),
          0,
          deadlineMs,
        );
      } catch (err) {
        console.error(
          "[scanner] maintenance backfill failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 3. Crime-wallet blocklist. This is the leg that gains the most from
    // moving: the network fetch persists the parsed list, and every SCAN
    // isolate then hydrates that copy with one read instead of downloading
    // ~4.8K addresses (see CrimeWalletClient.hydrateFromPersisted). One pass
    // every 5 minutes keeps the persisted copy inside its TTL, so the scan's
    // own refresh becomes a cache hit.
    if (this.crimeWallets && left() > 250) {
      try {
        const res = await this.crimeWallets.refreshIfStale();
        crime = res.ok;
      } catch (err) {
        console.error(
          "[scanner] maintenance crime refresh failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    const stamp: MaintenancePassStamp = {
      at: Date.now(),
      backfill,
      crime,
      ...(relay ? { relay } : {}),
    };
    try {
      // No scanFront in this invocation (runScan never ran), so stampFront
      // writes the row directly — awaited, so the window the tick checks opens
      // the moment this returns.
      await this.stampFront(MAINTENANCE_PASS_STATE_KEY, JSON.stringify(stamp));
    } catch (err) {
      console.error(
        "[scanner] maintenance stamp failed:",
        err instanceof Error ? err.message : err,
      );
      return null;
    }
    console.log(
      `[scanner] maintenance pass: telemetry ${
        telemetry === null
          ? "not-due"
          : `${telemetry.tokens} tokens / ${telemetry.seen} seen`
      } backfill ${backfill} crime ${
        crime ? "ok" : "skipped"
      } ${Date.now() - startedAt}ms`,
    );
    return stamp;
  }

  async runTrackerPass(
    deadlineMs: number,
    keepAlive?: (promise: Promise<unknown>) => void,
    subreqLeft?: () => number,
    options?: TrackerPassRunOptions,
  ): Promise<string | null> {
    if (!this.pushWatcher) return null;
    const startedAt = Date.now();
    // THE OWNERSHIP WINDOW (see worker.TRACKER_CRON and its
    // TRACKER_PASS_FALLBACK_FRESH_MS): the pass has its own cron delivery now,
    // and a scan tick that shares the minute with it stands down when a pass
    // ran inside the window. The reading is THIS tick's front row, so the
    // decision costs no round trip — and, in the healthy shape, halting here is
    // what lets the tick spend its whole subrequest budget on the scan the way
    // it did before the pass existed.
    const peerPassFreshMs = options?.peerPassFreshMs ?? 0;
    // The reading is SHARED (see peerPassAgeMs): the scan's slice was released
    // against this very row earlier in the tick — asked at the last moment a
    // pass could start — so this stage and that one agree by construction, not
    // by both happening to look at the same row.
    const ageMs = this.peerPassAgeMs(startedAt, peerPassFreshMs);
    if (peerPassFreshMs > 0) {
      if (ageMs !== null) {
        const note = `yield:peer-pass ${Math.round(ageMs / 1000)}s`;
        // Published, never persisted: the pass row's stamp IS the ownership
        // clock, so a yield that re-wrote it would keep the fallback asleep
        // forever — a dead trigger could then never be noticed, which is the
        // one failure the split must not introduce (see passRowAgeMs, which
        // also refuses to count a "skip" row for the same reason).
        this.pushWatchNote = note;
        if (this.lastSummary) {
          this.lastSummary.pushWatch = note;
          this.lastSummary.trackerMs = Date.now() - startedAt;
        }
        notePeerPassYield(startedAt, ageMs);
        return note;
      }
    }
    // The RUNNING stamp is no longer written here: it rides the pass's ONE
    // entry request (Db.beginTrackerPass, 2026-09-26), which the pass issues
    // before it touches a row — the guarantee this call existed for (a pass
    // that starts moves the durable row) for one fewer round trip per tick.    // The pass runs on the TICK's DB leash, not the default one (see
    // Db.enterScanMode). The scanner's own exitScanMode() happens at the end of
    // runOnce — i.e. BEFORE this pass, even though the pass is part of the same
    // tick — so a degraded Turso handed every round trip in here the 3s window
    // instead of 1.4s, and ONE row's chain (claim, alert reservation, send,
    // audit, final check write) could spend fifteen seconds of a five-second
    // pass. That is the shape measured 2026-09-23 03:10Z: one row checked, note
    // stuck at `running` for 55s (docs/duplicate-cards.md 14.1/14.6).
    this.enterTickDbLeash();
    try {
      // WATCHDOG (see racePassWatchdog / TRACKER_PASS_OVERRUN_MS): the pass
      // MUST return. Every stage inside runTick is bounded — the DB calls by
      // the tick leash below, the sends and probes by bounded() — so reaching
      // this outer bound means an await nothing covers, which is exactly what
      // held a pass open for 61s on 2026-09-23 and cost two ticks (78014ms,
      // 62197ms).
      const pw = await this.racePassWatchdog(
        this.pushWatcher.runTick(deadlineMs, keepAlive, subreqLeft),
        deadlineMs,
      );
      if (pw === null) {
        // Abandoned, not cancelled (see racePassWatchdog). Publish it: without
        // this the row would stay at `phase:"running"` for the abandoned pass
        // and a reader could not tell a watchdog cut from a pass still in
        // flight.
        const cutNote = `cut:watchdog ${Date.now() - startedAt}ms db ${this.exitTickDbLeash()}ms`;
        this.pushWatchNote = cutNote;
        if (this.lastSummary) {
          this.lastSummary.pushWatch = cutNote;
          this.lastSummary.trackerMs = Date.now() - startedAt;
        }
        await this.persistPassNote(
          cutNote,
          startedAt,
          "cut",
          options?.via,
          options?.relay,
        );
        return cutNote;
      }
      const passDbMs = this.exitTickDbLeash();
      // `db Nms` rides the note: the pass's round trips are its real cost
      // driver on a degraded Turso, and without a per-pass number the only
      // reading was the stage split (which cannot see a stalled call).
      const note = `ok:${pw.checked}/${pw.alerted}${pw.note ? ` ${pw.note}` : ""} db ${passDbMs}ms`;
      this.pushWatchNote = note;
      this.pushWatchRecovered = Number(pw.recoveredUndelivered ?? 0);
      // Cumulative tracker telemetry (the pass note itself only reports the
      // pass it happened in — /health shows the latest summary, so a loss
      // vanished with the next tick).
      this.pushWatchUndeliveredTotal = Number(
        pw.undeliveredTotal ?? this.pushWatchUndeliveredTotal,
      );
      if (this.lastSummary) {
        this.lastSummary.pushWatch = note;
        this.lastSummary.pushWatchUndeliveredTotal =
          this.pushWatchUndeliveredTotal;
        this.lastSummary.pushWatchRecovered = Number(
          pw.recoveredUndelivered ?? 0,
        );
        this.lastSummary.trackerMs = Date.now() - startedAt;
      }
      // The counters ride the SAME row (see the counters parameter): they are
      // the reading /health's lane field publishes from ANY isolate, and this
      // function is the last place they are still in hand — the pulse that
      // holds them is this isolate's memory and nothing else.
      await this.persistPassNote(
        note,
        startedAt,
        "done",
        options?.via,
        options?.relay,
        {
          stage: typeof pw.stage === "string" ? pw.stage : null,
          checked: pw.checked,
          alerted: pw.alerted,
          claimLost: typeof pw.claimLost === "number" ? pw.claimLost : null,
        },
      );
      return note;
    } catch (err) {
      this.exitTickDbLeash();
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[scanner] push-watch tick failed:", msg);
      // WHY the stage and the counter ride the note (2026-09-24): a throw
      // skips every stage boundary, so the note used to carry the message
      // and nothing else. Two live `err:Too many subrequests` readings then
      // sat on invocations whose own counter read 18-27 — which cannot exhaust
      // 50 — and /health could not say whether the gates were mistuned or the
      // counter was blind to the spend. `stage` answers where; `subreq N`
      // answers which: small N means the counter agreed the invocation was
      // full, large N means it saw room while the runtime refused, and no
      // gate placement fixes the second case.
      const diag = this.pushWatcher.passDiag?.() ?? null;
      const errNote = `err:${msg.slice(0, 120)}${diag ? ` [${diag}]` : ""}`;
      // PUBLISH TO MEMORY FIRST, then try the row. Why (2026-09-24, measured):
      // the 14:54:56Z occurrence surfaced in /debug/tick's summary while
      // /health's durable `pushWatchPass` row still read `running` — not a bug
      // in the write, but the write being unaffordable: persistPassNote swallows
      // its own failure by design, and at the wall the note's own `fetch` is
      // the call that gets refused. So the best diagnostic the system produced
      // was the one it could not keep, and only on the isolate that served the
      // request that happened to ask.
      //
      // `pushWatchNote` is the field the NEXT scan copies into its own summary,
      // and the scan's heartbeat write is one the tick makes anyway — so the
      // note becomes durable one tick later from a write that was always going
      // to happen, instead of depending on one that cannot. The row write is
      // still attempted, so the common case stays immediate.
      this.pushWatchNote = errNote;
      if (this.lastSummary) {
        this.lastSummary.pushWatch = errNote;
      }
      // Persisted like the success path, because "the note stopped moving" is
      // exactly the signal this row exists to carry: a pass that threw leaves
      // no stage split and no rows, and from /health alone that is
      // indistinguishable from a tick that never reached the pass at all
      // (2026-09-21 04:03-04:05Z: fast ticks, no note, no way to tell the two
      // apart without the Cloudflare log the operator cannot read).
      await this.persistPassNote(
        errNote,
        startedAt,
        "done",
        options?.via,
        options?.relay,
      );
      return null;
    }
  }

  /**
   * Wall-clock watchdog for the WHOLE pass (see runTrackerPass).
   *
   * WHY: every stage inside the pass is bounded and the row loop re-checks its
   * budget BETWEEN rows, but that still leaves one way for a pass never to
   * return — an await that NO bound covers. Live shape (2026-09-23): a pass
   * started 04:01:51Z, its durable note sat at `phase:"running"` for 61
   * seconds, and the two ticks around it died at 78014ms and 62197ms
   * (`previous tick died before its completion flush`) against a healthy 3-4s.
   * The DB leash cannot help there because every DB call is already inside it;
   * the offender was the case-closed recap send, now bounded too (see its call
   * site).
   *
   * The bound is deliberately OUTSIDE every bound the pass enforces, never
   * inside one — see TRACKER_PASS_OVERRUN_MS for the audit and the reason (a
   * pass cut between its alert reservation and its final check write would drop
   * a card silently, the one outcome this subsystem must not have).
   *
   * The abandoned pass is NOT cancelled: the caller stops waiting and a late
   * settle is dropped by the race, exactly like the per-stage bounded() inside
   * the pass. Its row writes still land, and any CUT card's delivery proof was
   * already handed to the tick's waitUntil (see pushwatch.holdForTick), so it
   * outlives this promise independently.
   */
  private async racePassWatchdog<T>(
    pass: Promise<T>,
    deadlineMs: number,
  ): Promise<T | null> {
    // A stale deadline still gets a full overrun rather than an instant fire:
    // the worker only calls the pass with a future deadline (its trackerBudgetMs
    // is > 0), but a test may hand it anything.
    const overrunMs = Math.max(
      deadlineMs + this.trackerPassOverrunMs - Date.now(),
      this.trackerPassOverrunMs,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pass,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), overrunMs);
        }),
      ]);
    } finally {
      // Release the timer as soon as the pass settles (same discipline as the
      // DB hard wall) so a busy isolate holds no idle timers.
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * The tracker pass's coverage line, in ONE worker_state row — the durable
   * copy the in-memory carries above cannot give. Since 2026-10-11 the row
   * ALSO carries the pass's counters (`stage`, `checked`, `alerted`,
   * `claimLost`), which is what makes /health's `pushWatchLane` readable from
   * any isolate (see trackerLaneStatus in src/pushwatch.ts). The in-memory path only
   * reaches /health when the next tick's flush happens to run on THIS isolate,
   * and on 2026-09-21 that was the exception, not the rule: four consecutive
   * /health polls showed no note at all while the pass was demonstrably
   * running, so the stage split that explained the whole rotation stall was
   * unreadable exactly when it mattered (/health.pushWatchPass,
   * /debug/scan-history.pushWatchPass). Awaited and best-effort, never raced:
   * see persistPassNote.
   */
  private async persistPassNote(
    note: string,
    startedAt: number,
    /**
     * "done" = a completed pass; "skip" = a tick that never got one (see
     * noteTrackerSkipped); "cut" = a pass the watchdog abandoned before it
     * returned (see racePassWatchdog). Written to the row so a reader can tell
     * a pass in flight from a pass that is stuck (see Db.beginTrackerPass).
     */
    phase: "done" | "skip" | "cut" = "done",
    /**
     * Which invocation this pass came from (see worker.TRACKER_CRON): the
     * tracker's own cron delivery ("cron-pass") or a scan tick ("tick", the
     * fallback). Recorded ONLY when the caller says, so the row of a caller
     * that does not (every test, and any older caller) keeps its exact shape.
     */
    via?: "cron-pass" | "tick",
    /**
     * Which region this pass's invocation ran in (see PassRelayTag and
     * worker.ts's relay block). Same caller-says-it rule as `via`.
     */
    relay?: PassRelayTag,
    /**
     * The pass's own counters, from the pass's RESULT — never from the pulse:
     * `trackerLaneStatus` reads this row from any isolate, so these have to be
     * on the row itself (the pulse is module memory, the exact blind spot the
     * lane field exists to remove). Omitted by every caller that has no pass
     * result in hand (the skip, cut and err paths), which leaves their rows
     * byte-for-byte as they were.
     */
    counters?: {
      stage: string | null;
      checked: number | null;
      alerted: number | null;
      claimLost: number | null;
    },
  ): Promise<void> {
    // AWAITED, not raced. The race this replaces resolved at its bound while the
    // write was still in flight, and an abandoned promise is CANCELLED the
    // moment the invocation ends — so on a slow-Turso stretch every pass lost
    // its note while the pass itself kept checking rows (live 2026-09-22
    // 18:09-18:28Z: rows kept moving, `at` froze for 19 minutes, and `dup-skip`
    // was unverifiable exactly when it mattered). Awaiting is what keeps the
    // invocation open for the write, and the Db call already runs under
    // wrapClientWithHardWall, so this cannot hang the tick — the same contract
    // the deferral-counter sync at the tick's tail relies on.
    try {
      await this.db.setWorkerState(
        "push_watch_pass",
        JSON.stringify({
          at: Date.now(),
          note,
          trackerMs: phase === "skip" ? 0 : Date.now() - startedAt,
          phase,
          // Omitted unless the caller says where the pass came from, so the
          // ownership clock (see passRowAgeMs) never has to parse a field it
          // does not use and the row a test writes stays byte-for-byte the same.
          ...(via ? { via } : {}),
          // Same rule for the relay reading: a caller that cannot say leaves
          // no field, and a reader that does not care never sees one.
          ...(relay ? { relay } : {}),
          // ...and the same rule once more for the pass's counters: the lane
          // reading carries `stage`/`checked`/`alerted`/`claimLost` from this
          // row (see trackerLaneStatus), and only a caller holding a pass
          // result writes them. A null stage stays a PRESENT field (the pass
          // ran and named none) — the reader tells that from a row that never
          // carried the field at all.
          ...(counters
            ? {
                stage: counters.stage,
                checked: counters.checked,
                alerted: counters.alerted,
                claimLost: counters.claimLost,
              }
            : {}),
        }),
      );
    } catch {
      /* telemetry only */
    }
  }

  /**
   * Public: publish the tick's tracker status for a tick that had NO budget
   * for a pass (see worker.ts — a cut tick spends its whole envelope before
   * the pass, so the pass never starts).
   *
   * Without this the row simply stopped moving on those ticks (live
   * 2026-09-23 02:37-02:41Z: five consecutive cut ticks of 11500ms each, note
   * frozen at 02:36:26Z, indistinguishable from a lost write). A skipped tick
   * is a real reading, so it is published as one.
   */
  async noteTrackerSkipped(reason: string): Promise<void> {
    await this.persistPassNote(`skip:${reason}`, Date.now(), "skip", "tick");
  }

  /**
   * Enter the tick's DB leash for work the scanner does outside runOnce (see
   * Db.enterScanMode): every round trip then fails at 1.4s instead of 3s.
   * Guarded because unit tests hand the Scanner a stub database.
   */
  private enterTickDbLeash(): void {
    const db = this.db as { enterScanMode?: () => void };
    if (typeof db.enterScanMode === "function") db.enterScanMode();
  }

  /**
   * Leave it and report the wall time the tick-scoped round trips took. Zero
   * when the caller's database has no leash (a stub) or when the pass threw
   * before leaving it.
   */
  private exitTickDbLeash(): number {
    const db = this.db as { exitScanMode?: () => number };
    return typeof db.exitScanMode === "function"
      ? Number(db.exitScanMode() ?? 0)
      : 0;
  }

  /**
   * Take the pool coins the last sweep got no reading for (see
   * poolSweepMisses), clearing the list. Called ONCE per tick by
   * worker.flushObservedLiquidity — the take-once shape is what makes "the
   * flush failed" cost one sweep of freshness instead of re-sending the same
   * coins on the next tick's flush (which would double-count them).
   */
  takePoolSweepMisses(): string[] {
    const out = this.pendingPoolSweepMisses;
    this.pendingPoolSweepMisses = [];
    return out;
  }

  /**
   * Take the pool coins the last sweep answered without a liquidity level (see
   * poolSweepNoReading), clearing the list. Same take-once contract as
   * takePoolSweepMisses: a failed flush costs one sweep, never a double count.
   */
  takePoolUnreadable(): string[] {
    const out = this.pendingPoolUnreadable;
    this.pendingPoolUnreadable = [];
    return out;
  }

  /**
   * Pair lookup for the post-push tracker pass (see lastPairs): serve what
   * this tick already fetched, ask DexScreener for the rest, then fall back
   * to Jupiter exactly like the front pair phase does — the same rescue for
   * the same 429 episode, which otherwise leaves the pass with no pair data
   * at all and zero rows evaluated.
   *
   * The Jupiter leg is raced against the CALLER's deadline (the tracker's
   * own pair budget), so a slow fallback can never become the unbounded
   * await this pass was rebuilt to eliminate.
   */
  private async pairsForTracker(
    addresses: string[],
    deadlineMs?: number,
    /**
     * The tracker's bounded() cap (see PushWatcher.bounded): the DexScreener
     * lookup rides it, and once it fires no FALLBACK leg is started either —
     * a request opened for a result nobody will read is exactly what the
     * signal exists to prevent. Optional, so every existing caller and test
     * double keeps its shape.
     */
    signal?: AbortSignal,
  ): Promise<Map<string, PairInfo>> {
    const out = new Map<string, PairInfo>();
    const missing: string[] = [];
    for (const a of addresses) {
      const hit = this.lastPairs.get(a);
      if (hit) out.set(a, hit);
      else missing.push(a);
    }
    if (missing.length === 0 || signal?.aborted) return out;
    try {
      for (const [k, v] of await this.dex.fetchPairsForTokens(
        missing,
        deadlineMs,
        signal,
      )) {
        out.set(k, v);
      }
    } catch {
      /* transient — the Jupiter fallback below may still answer */
    }
    const still = missing.filter((a) => !out.has(a));
    if (
      still.length > 0 &&
      this.jupiter &&
      typeof deadlineMs === "number" &&
      !signal?.aborted
    ) {
      const jup = await this.bestEffort(
        // The caller's window AND its abort ride along: the leg's own 900ms
        // no longer outlives the pass's deadline, and once the cap gives up
        // the leg's fetch is cancelled instead of running on for nobody
        // (see JupTokensClient.fetchTokenDataBatch).
        () => this.jupiter!.fetchTokenDataBatch(still, deadlineMs, signal),
        deadlineMs,
        new Map<string, PairInfo>(),
      );
      for (const [k, v] of jup) out.set(k, v);
    }
    // THIRD source: GeckoTerminal's per-token snapshot (free, keyless).
    // Reached only when DexScreener AND Jupiter both came back empty for a
    // token — the shape of a DexScreener 429 episode on a pushed memecoin
    // Jupiter does not index, which left the pass evaluating zero rows for
    // the whole backoff window (live 2026-09-18: `rows 0/30 pairs 0/6 miss 1`
    // while the front phase resolved 130/130 through its own fallback).
    //
    // GeckoTerminal reports FDV and summed reserve — the market cap and
    // liquidity every follow-up rule is built on. The intraday fields
    // DexScreener carries (5m volume/change, 1h buy/sell counts) are NOT in
    // this payload, so they are left at zero: the rules that need them
    // (🔥 ignition, 🩸 sell-pressure) then stay quiet on a Gecko-sourced
    // tick instead of judging off fabricated numbers. One caveat is
    // deliberate: the check writes `last_vol_5m` back from the pair, so such
    // a tick lowers that row's ignition baseline — the next DexScreener
    // check can then fire 🔥 one window earlier. That is a card the coin has
    // earned anyway (its 5m volume is genuinely above the threshold).
    //
    // Bounded like the other two legs: at most TRACKER_GECKO_LOOKUPS tokens
    // (the client's own throttle, geckoterminalRequestIntervalMs = 1s by
    // default, can eat the whole tracker budget by itself), each raced
    // against the caller's deadline.
    const geckoMissing = missing.filter((a) => !out.has(a));
    if (
      geckoMissing.length > 0 &&
      this.gecko &&
      typeof deadlineMs === "number" &&
      !signal?.aborted
    ) {
      for (const mint of geckoMissing.slice(0, TRACKER_GECKO_LOOKUPS)) {
        const snap = await this.bestEffort(
          // The cap's signal rides along here too (see fetchTokenSnapshot):
          // once a snapshot is out, a pass that gives up cancels it rather
          // than leaving it in flight (2026-10-10).
          () => this.gecko!.fetchTokenSnapshot(mint, signal),
          deadlineMs,
          null,
        );
        if (!snap || (snap.fdvUsd === null && snap.reserveUsd === null)) continue;
        out.set(mint, {
          chainId: "solana",
          url: "",
          pairAddress: mint,
          baseToken: { address: mint, name: "", symbol: "" },
          priceUsd: String(snap.priceUsd ?? ""),
          // THE FDV BASIS, deliberately — `fdvOnlyUsd` first, never the
          // `fdvUsd` substitution.
          //
          // This leg is the ONLY one whose "market cap" can be a CIRCULATING
          // figure: `fdvUsd` is `market_cap_usd ?? fdv_usd`, and Gecko's
          // `market_cap_usd` is CoinGecko's circulating-supply valuation. The
          // other two legs and the whole recorded series are on the FDV/
          // total-supply basis (DexScreener's `marketCap` == its `fdv` for
          // these tokens, and Jupiter's `mcap` == its `fdv`), so a single
          // leg that silently prefers the circulating number puts TWO
          // valuations of the same coin into ONE row's history — and the
          // tracker's peak/drawdown math reads that as a real move.
          //
          // Live 2026-10-02 20:11 HKT (Agency): the 💀 card quoted 現價
          // $1.53M — EXACTLY 0.50× the $3.06M its own pool traded at in that
          // same minute, which is what the operator read ($3.04M). The card
          // then armed a resurrection target off a trough the coin never made
          // (its dead-watch min, $601,816.84). A ~2× basis switch is exactly
          // what circulating-vs-FDV looks like, and this leg is where it can
          // enter; the same-pass peak of $3.34M and the later $2.99M re-entry
          // were both read off the pool, i.e. the series was flipping bases.
          //
          // The flag rides along for the ledger (see PairInfo.mcapFromFdv):
          // the number IS an FDV standing in for a market cap, exactly the
          // case that field exists to record.
          marketCap: snap.fdvOnlyUsd ?? snap.fdvUsd ?? 0,
          mcapFromFdv: snap.fdvOnlyUsd !== null,
          volume: { h24: 0, h1: 0, m5: 0 },
          priceChange: { m5: 0, h1: 0 },
          txns: { m5Buys: 0, m5Sells: 0, h1Buys: 0, h1Sells: 0 },
          liquidity: { usd: snap.reserveUsd },
          // GeckoTerminal reserve is a THIRD liquidity metric (it sums only
          // the pools it indexes, so it under-reports next to DexScreener too):
          // never let a DexScreener-calibrated USD level judge it.
          feedSource: "gecko",
          pairCreatedAt: 0,
        });
      }
    }
    // The tracker pass's resolved map, all three legs merged (see onPairs):
    // these are pool coins the tick's re-eval band reads next, so their
    // `last_liquidity_usd` is the reading DEAD_POOL_CLAUSE evicts them on.
    this.observePairs(out);
    return out;
  }

  /**
   * The tracker's PINNED-POOL lookup (see the pool-pinning note in
   * src/pushwatch.ts): the DexScreener answer for rows' own pool addresses,
   * keyed by pool address. `null` = the endpoint ANSWERED and did not return
   * that pool (a confirmed switch); a missing key = the lookup did not answer
   * (a refusal or a spent window), which is evidence of nothing.
   *
   * Four rules, in order:
   *  1. What this tick already fetched is served first — the scan front's own
   *     pair phase carries the tracker's coins (see lastPairs), and when a
   *     row's pool IS the token's representative pool, the front has already
   *     answered for it, for free. Only DexScreener-sourced entries count:
   *     the Jupiter/Gecko legs put the TOKEN MINT in `pairAddress`, and "the
   *     mint happens to equal the pool" is not a confirmation.
   *  2. The rest goes to the client's by-address endpoint
   *     (fetchPairsByAddresses) — one request for ≤30 pools.
   *  3. NO Jupiter/Gecko fallback, unlike pairsForTracker: those legs cannot
   *     answer "is this POOL still in DexScreener's response" — they answer
   *     per token and may name a different pool entirely.
   *  4. An UNANSWERED lookup (a 429 refusal or a spent window — the common
   *     shape of an episode) serves each pool from its last ANSWERED
   *     snapshot, up to PIN_SNAPSHOT_TTL_MS old, instead of leaving every
   *     pinned row to skip: live 2026-10-03 the token lane rode the edge
   *     cache (`pairs 23/23`) while the pin lane's real request was refused
   *     pass after pass, and the whole pin set skipped (`pins 0/23 pin-skip
   *     23`). The snapshot is memory, never evidence: it is read ONLY on the
   *     unanswered path, an ANSWERED absence still returns `null` (and drops
   *     the entry), so the only thing it can do is keep a row JUDGED off its
   *     own pool's last numbers. Its cost is bounded: a confirmed switch that
   *     the wire would have exposed is discovered up to PIN_SNAPSHOT_TTL_MS
   *     later — and only when every lookup inside that window was refused.
   *
   * Returns the map plus how many of its entries came from a snapshot and how
   * old the OLDEST of those was, so the pass note can name them (`pin-snap N
   * (oldest Xs)`, see pushwatch.ts) — an answered pass, a snapshot-served one
   * and one riding the TTL boundary must not read alike.
   */
  private async poolPairsForTracker(
    addresses: string[],
    deadlineMs?: number,
    /**
     * The tracker's bounded() cap (see pairsForTracker's signal): the
     * by-address lookup rides it, so a pool lookup the pass has given up on is
     * cancelled instead of held in the queue.
     */
    signal?: AbortSignal,
    /**
     * A card is about to quote this pool's 現價. Bypass lastPairs, the pin
     * cadence and the snapshot chain, and ask the wire for a cache-busted
     * reading instead (see DexScreenerClient.fetchPairsByAddresses `fresh`).
     * Ordinary passes leave this absent and keep every cache in the chain.
     */
    opts?: { fresh?: boolean },
  ): Promise<{
    pairs: Map<string, PairInfo | null>;
    snapshots: number;
    /** Age (ms) of the OLDEST snapshot served this pass; 0 = none served. */
    snapshotOldestMs: number;
    /**
     * The pass served its pools from the snapshot chain WITHOUT asking the
     * origin, because the cadence (PIN_REFRESH_MS) said this pass is not the
     * lane's turn. Named apart from `snapshots` so the note can tell a
     * DEFERRAL from a REFUSAL — "we chose not to ask" and "we asked and were
     * told no" are different readings, and only the second is a 429 episode.
     */
    deferred: boolean;
  }> {
    const out = new Map<string, PairInfo | null>();
    // THE CARD REFRESH (see pushwatch PUSH_WATCH_CARD_FRESH_MS): nothing from
    // lastPairs, the cadence or the snapshot chain may answer this read — a
    // card about to be sent needs the market as it is now, not the copy that
    // made it a minute late. The query is cache-busted in the client. No
    // absence is recorded here: a pool missing from a one-pool refresh is not
    // evidence of a switch, so only hits are returned.
    if (opts?.fresh) {
      try {
        const res = await this.dex.fetchPairsByAddresses(
          addresses,
          deadlineMs,
          signal,
          true,
        );
        for (const a of addresses) {
          const hit = res.pairs.get(a);
          if (hit) {
            out.set(a, hit);
            // Keep this isolate's snapshot warm for the next ordinary pass;
            // deliberately not the colo carrier (no extra write on a card).
            this.rememberPinAnswer(a, hit);
          }
        }
      } catch {
        /* unresolved — the caller defers rather than quoting a stale card */
      }
      this.trimPinSnapshots();
      return {
        pairs: out,
        snapshots: 0,
        snapshotOldestMs: 0,
        deferred: false,
      };
    }
    const missing: string[] = [];
    const byPool = new Map<string, PairInfo>();
    for (const p of this.lastPairs.values()) {
      if (!p || typeof p.pairAddress !== "string" || p.pairAddress.length === 0) {
        continue;
      }
      if (p.feedSource !== undefined && p.feedSource !== "dexscreener") continue;
      byPool.set(p.pairAddress, p);
    }
    for (const a of addresses) {
      const hit = byPool.get(a);
      if (hit) out.set(a, hit);
      else missing.push(a);
    }
    if (missing.length === 0)
      return { pairs: out, snapshots: 0, snapshotOldestMs: 0, deferred: false };
    /**
     * Pools this pass CONFIRMED absent. They stay out of every carrier merge
     * (see mergePinSnapshotsFromEdge): an answered absence is the one thing a
     * snapshot must never undo, and another isolate's stale carrier entry is
     * exactly how it could come back.
     */
    const absent: string[] = [];
    // THE CADENCE (see PIN_REFRESH_MS): a pass inside the window asks nothing
    // — but only for pools the snapshot chain can already answer. The serve
    // below is the same one the refusal path uses (local map, then the colo
    // carrier), so nothing here can invent a pool: a pool with no snapshot is
    // asked about right away and a NEW row never waits for the clock.
    let deferred = false;
    if (
      this.lastPinFetchAt > 0 &&
      Date.now() - this.lastPinFetchAt < PIN_REFRESH_MS
    ) {
      const served = await this.serveSnapshotsFor(out, missing, absent);
      // Every requested pool covered → the pass is done, and no origin
      // request was spent on it.
      if (missing.every((a) => out.has(a))) {
        this.trimPinSnapshots();
        deferred = true;
        return {
          pairs: out,
          snapshots: served.served,
          snapshotOldestMs: served.oldestMs,
          deferred,
        };
      }
    }
    let snapshots = 0;
    /** Age (ms) of the OLDEST snapshot served this pass (0 = none). */
    let snapshotOldestMs = 0;
    /**
     * The pass moved the map (recorded an answer, or dropped a confirmed
     * absence): the colo carrier is republished so other isolates see it.
     */
    let dirty = false;
    try {
      // The attempt — not its answer — arms the cadence: a refusal is
      // evidence the lane may not spend, so the next pass serves snapshots
      // instead of paying a second request for another 429.
      this.lastPinFetchAt = Date.now();
      const res = await this.dex.fetchPairsByAddresses(
        missing,
        deadlineMs,
        signal,
      );
      for (const a of missing) {
        const hit = res.pairs.get(a);
        if (hit) {
          out.set(a, hit);
          this.rememberPinAnswer(a, hit);
          dirty = true;
        } else if (res.answered) {
          out.set(a, null); // asked & absent — a switch
          // ...and the pool's snapshot dies with it: a later refusal must
          // never resurrect a pool an answered response has dropped.
          this.pinSnapshots.delete(a);
          absent.push(a);
          dirty = true;
        }
      }
      // Partial answers (a multi-batch call that broke midway reports
      // answered:false) still count the hits above as answers; only the pools
      // NOTHING came back for get the snapshot.
      if (!res.answered) {
        const served = await this.serveSnapshotsFor(out, missing, absent);
        snapshots = served.served;
        snapshotOldestMs = served.oldestMs;
      }
    } catch {
      /* refused — serve the pools' last ANSWERED state (rule 4) */
      const served = await this.serveSnapshotsFor(out, missing, absent);
      snapshots = served.served;
      snapshotOldestMs = served.oldestMs;
    }
    this.trimPinSnapshots();
    if (dirty) {
      // Publish the UNION: fold the carrier in first so one isolate's few
      // answers cannot erase another's entries, minus the pools this pass
      // confirmed absent. Both calls are AWAITED, unlike the pool snapshot's
      // write: this one sits at the very tail of the tick, where an un-awaited
      // put can be cancelled with the invocation before it lands — which
      // would leave the carrier permanently stale. A colo-local put costs
      // milliseconds, well inside the pass's own budget.
      await this.mergePinSnapshotsFromEdge(absent);
      await this.writePinSnapshotsToEdge();
    }
    return { pairs: out, snapshots, snapshotOldestMs, deferred };
  }

  /**
   * The unanswered path's serve, in two layers (rule 4): the local map first,
   * then — only for pools it could not cover — the colo carrier, so a cold
   * isolate answers a refusal with another isolate's recent answers. One
   * cache read on the refusal path only; resolutions already in `out` are
   * never second-guessed. Returns how many pins were served and the age of
   * the OLDEST one (the note's `(oldest Xs)`).
   */
  private async serveSnapshotsFor(
    out: Map<string, PairInfo | null>,
    addresses: string[],
    absent: string[],
  ): Promise<{ served: number; oldestMs: number }> {
    if (addresses.some((a) => !out.has(a))) {
      await this.mergePinSnapshotsFromEdge(absent);
    }
    return this.servePinSnapshots(out, addresses);
  }

  /**
   * Fold the colo carrier's entries into this isolate's map (see
   * PIN_SNAPSHOT_CACHE_URL). Entries are age-filtered HERE as well as at
   * serve time — the carrier's own TTL only decides how long it lingers — and
   * a local entry that is at least as fresh always wins. `skip` names the
   * pools this pass CONFIRMED absent: their entries must not come back, not
   * even from another isolate's older carrier. Never throws.
   */
  private async mergePinSnapshotsFromEdge(skip: string[] = []): Promise<void> {
    const cache = poolEdgeCache();
    if (!cache) return;
    const skipSet = skip.length > 0 ? new Set(skip) : null;
    try {
      const hit = await cache.match(new Request(PIN_SNAPSHOT_CACHE_URL));
      if (!hit) return;
      const body = (await hit.json()) as { items?: unknown } | null;
      const items = body && typeof body === "object" ? body.items : null;
      if (!items || typeof items !== "object") return;
      const now = Date.now();
      for (const [pool, raw] of Object.entries(items as Record<string, unknown>)) {
        if (pool.length === 0) continue;
        if (skipSet && skipSet.has(pool)) continue;
        const entry = raw as { at?: unknown; pair?: unknown } | null;
        const at = entry && typeof entry.at === "number" ? entry.at : NaN;
        const pair = entry ? entry.pair : null;
        if (!Number.isFinite(at) || now - at > PIN_SNAPSHOT_TTL_MS) continue;
        if (!pair || typeof pair !== "object") continue;
        if (typeof (pair as PairInfo).pairAddress !== "string") continue;
        const mine = this.pinSnapshots.get(pool);
        if (mine && mine.at >= at) continue;
        this.pinSnapshots.set(pool, { pair: pair as PairInfo, at });
      }
      this.trimPinSnapshots();
    } catch (err) {
      console.error(
        "[scanner] pin snapshot cache read failed:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Publish the map so the OTHER isolates can serve the next refusal (see
   * PIN_SNAPSHOT_CACHE_URL). Called only when a pass actually moved the map
   * — a recorded answer or a confirmed absence. AWAITED by the caller (see
   * there): a failed put costs one cold refusal, and never throws here.
   */
  private async writePinSnapshotsToEdge(): Promise<void> {
    const cache = poolEdgeCache();
    if (!cache) return;
    const now = Date.now();
    const fresh = [...this.pinSnapshots.entries()]
      .filter(([, s]) => now - s.at <= PIN_SNAPSHOT_TTL_MS)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, PIN_SNAPSHOT_EDGE_MAX);
    if (fresh.length === 0) return;
    const items: Record<string, { at: number; pair: PairInfo }> = {};
    for (const [pool, s] of fresh) items[pool] = { at: s.at, pair: s.pair };
    const ttlS = Math.max(
      POOL_EDGE_CACHE_MIN_TTL_S,
      Math.round(PIN_SNAPSHOT_TTL_MS / 1000),
    );
    const fail = (err: unknown) => {
      console.error(
        "[scanner] pin snapshot cache write failed:",
        err instanceof Error ? err.message : err,
      );
    };
    try {
      await cache.put(
        new Request(PIN_SNAPSHOT_CACHE_URL),
        new Response(JSON.stringify({ v: 1, items }), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "max-age=" + ttlS,
          },
        }),
      );
    } catch (err) {
      fail(err);
    }
  }

  /** Record a pool's by-address answer as its last stand-in for a refusal. */
  private rememberPinAnswer(pool: string, pair: PairInfo): void {
    // Re-insert so the cap's oldest-first eviction sees the freshest write
    // last (Map order), the same discipline as the client's pair cache.
    this.pinSnapshots.delete(pool);
    this.pinSnapshots.set(pool, { pair, at: Date.now() });
  }

  /**
   * Fill still-unresolved pins from their snapshots (rule 4), dropping any
   * entry past PIN_SNAPSHOT_TTL_MS on sight. Only pools with NO answer at all
   * are touched, so a hit or an answered absence always wins. Returns the
   * count served and the age of the OLDEST one, so the pass note can print
   * `pin-snap N (oldest Xs)` and a boundary ride is visible.
   */
  private servePinSnapshots(
    out: Map<string, PairInfo | null>,
    addresses: string[],
  ): { served: number; oldestMs: number } {
    const now = Date.now();
    let served = 0;
    let oldestMs = 0;
    for (const a of addresses) {
      if (out.has(a)) continue;
      const snap = this.pinSnapshots.get(a);
      if (!snap) continue;
      const ageMs = now - snap.at;
      if (ageMs > PIN_SNAPSHOT_TTL_MS) {
        this.pinSnapshots.delete(a);
        continue;
      }
      out.set(a, snap.pair);
      served += 1;
      if (ageMs > oldestMs) oldestMs = ageMs;
    }
    return { served, oldestMs };
  }

  /** Bound the snapshot map, oldest first (see PIN_SNAPSHOT_MAX). */
  private trimPinSnapshots(): void {
    if (this.pinSnapshots.size <= PIN_SNAPSHOT_MAX) return;
    for (const k of this.pinSnapshots.keys()) {
      if (this.pinSnapshots.size <= PIN_SNAPSHOT_MAX) break;
      this.pinSnapshots.delete(k);
    }
  }

  /**
   * Move the in-flight stage reading (see scanStage). Called at each phase
   * boundary of runOnce, with the scan's own seq: the guard is the same rule
   * the finally's summary publish uses — a straggler that settles late must
   * never write a reading for a scan that superseded it.
   */
  private enterStage(stage: string, seq: number): void {
    if (seq !== this.scanSeq) return;
    // The leg that is closing banks its wall time here — the transition IS the
    // measurement, so a leg needs no timer of its own and cannot forget to
    // stop one. `scanStageAt` is left alone on purpose: stageSnapshot() reads
    // it for the worker's cut clause while the stage is open.
    this.closeFrontLeg();
    this.scanStage = stage;
    this.scanStageAt = Date.now();
  }

  /**
   * The stage in flight RIGHT NOW (see scanStage): its name plus how long the
   * scan has been inside it, or null when no scan is running — nothing
   * entered yet, or the last one settled. The worker reads this in its race
   * timeout and writes it to the completion row, so a cut tick says WHAT held
   * the scan and for how long, instead of only that it was held.
   */
  stageSnapshot(): { stage: string; ms: number } | null {
    if (this.scanStage === "") return null;
    return {
      stage: this.scanStage,
      ms: Math.max(0, Date.now() - this.scanStageAt),
    };
  }

  /** Worker hook: flag the running scan to stop at its next phase boundary. */
  abort(): void {
    this.abortRequested = true;
    // Publish the in-flight diag snapshot so the tick's completion flush
    // carries phase timings (see inflightSummary). The seq guard in
    // runOnce's finally still rules: a straggler that settles late can
    // never clobber a newer scan's published summary.
    if (this.inflightSummary) this.lastSummary = this.inflightSummary;
  }

  /** True when the worker's race budget tripped; logs once and returns. */
  private shouldStopEarly(): boolean {
    if (!this.abortRequested) return false;
    console.log("[scanner] tick budget tripped — ending scan early");
    return true;
  }

  /**
   * Run one feed fetch capped by the feed deadline (see FEED_DEADLINE_MS).
   * Otherwise races the fetch against the remaining feed budget so a hanging
   * upstream call resolves empty at the deadline instead of starving the core
   * scan. The abandoned promise keeps its race handlers attached, so a late
   * settlement (or rejection) is swallowed — no unhandled-rejection crash.
   *
   * `inFlight` marks a feed whose call was ALREADY started by the caller (the
   * profiles fetch, dispatched at tick start — see FEED_DEADLINE_MS). The
   * 250ms floor below exists to stop the scanner DISPATCHING a request it can
   * no longer use; for a call that is already in flight there is nothing left
   * to save, and the floor would be actively wrong: measured 2026-09-21, the
   * cold-isolate crime-wallet load held the tick for 800ms of the 900ms
   * window, so the floor short-circuited a call that was already 800ms into
   * its own answer — the exact `profiles 0` tick this change removes. With
   * `inFlight`, only the deadline decides: a window already past resolves
   * `empty` (through the same race, so the call keeps running and its
   * bookkeeping still lands) while a window with time left is awaited.
   */
  private async fetchFeedCapped<T>(
    feed: () => Promise<T>,
    empty: T,
    feedDeadline: number,
    inFlight = false,
  ): Promise<T> {
    const remaining = feedDeadline - Date.now();
    if (!inFlight && remaining <= 250) return empty;
    return Promise.race([
      feed(),
      new Promise<T>((resolve) =>
        setTimeout(() => resolve(empty), Math.max(0, remaining)),
      ),
    ]);
  }

  /**
   * Runs one full scan. Safe to call concurrently (overlapping runs are skipped).
   *
   * `keepAlive` is the invocation's waitUntil, when the caller has one — the
   * same hand-off the tracker pass already takes (see runTrackerPass): work
   * created at the tail of the tick but finishing after it must be held, or it
   * is cancelled with the handler. The scan uses it for ONE thing, the late
   * 有機度 line (see appendLateOrganicLine).
   */
  async runOnce(
    subreqLeft: () => number = subreqRemaining,
    keepAlive?: (promise: Promise<unknown>) => void,
  ): Promise<void> {
    this.scanHoldForTick = keepAlive ?? null;
    if (this.running) {
      // A scan held longer than the budget is wedged: on Workers, the
      // watchdog timer below never fires while the isolate is frozen (it
      // freezes right after the response, before the timer queue runs), so a
      // scan that got frozen mid-await would otherwise block every later
      // tick forever. Break the lock by age so the next wake retries.
      const heldMs = Date.now() - this.runningSince;
      if (heldMs > SCAN_TIMEOUT_MS) {
        console.warn(
          `[scanner] releasing stale scan lock (held ${heldMs}ms) — retrying this tick`,
        );
        this.running = false;
      } else {
        console.log("[scanner] previous scan still running, skipping this tick");
        this.lastSkip = "previous-scan-still-running";
        return;
      }
    }
    const seq = ++this.scanSeq;
    this.running = true;
    this.runningSince = Date.now();
    this.abortRequested = false;
    const startedAt = Date.now();
    // The window reservation's cumulative counter as this tick found it (see
    // jupReserved): the delta published with the summary is what THIS tick
    // traded, not the isolate's lifetime total.
    // `?.()` on the METHOD, not just the client: the scanner's test doubles
    // are plain feed objects with no ledger, and a missing counter reads as
    // "nothing stood down" rather than as a tick that throws.
    const jupBulkBefore = this.jupiter?.bulkStoodDownCount?.() ?? 0;
    // Same shape for the pair-reading reuse (see jupPairCache): the tick
    // publishes a delta, so a reader never has to subtract two snapshots it
    // did not take.
    const jupPairCacheBefore = this.jupiter?.pairCacheStats?.() ?? null;
    // Same shape for Jupiter's 429 / non-2xx / backoff counters (see
    // ScanSummary.jupHttp429): the tick publishes their delta.
    const jupRateBefore = this.jupiter?.rateStats?.() ?? null;
    const tickDeadline = startedAt + SCAN_TICK_DEADLINE_MS;
    // The front phases (feeds + pool read + pair fetch) must ALL be done by
    // here, so the gate/push phase below always keeps its reserved slice of
    // the tick (see SCAN_GATE_RESERVE_MS). Every front-phase budget is
    // clamped to this, so no combination of them can consume the tick.
    const frontDeadline = startedAt + FRONT_PHASE_WINDOW_MS;
    const feedDeadline = Math.min(startedAt + FEED_DEADLINE_MS, frontDeadline);
    // The profiles fetch is dispatched further down, together with the front
    // read whose row it takes as its seed (see the dispatch): the point of
    // starting it early is unchanged — it is already in flight while the
    // pre-feed steps run, because those used to run FIRST and on a cold
    // isolate spent 2.8-3.6s of the 900ms window, so `fetchFeedCapped`
    // short-circuited and this call was never even dispatched (2026-09-21,
    // see FEED_DEADLINE_MS).
    const diag: ScanSummary = {
      // Carried from the previous tick's tracker pass, which runs AFTER this
      // scan's flush (see runTrackerPass / worker.TRACKER_PASS_BUDGET_MS).
      // /health therefore reads the pass that produced the note one tick
      // behind it — the same one-tick carry the deferral counters use.
      pushWatch: this.pushWatchNote ?? undefined,
      pushWatchUndeliveredTotal: this.pushWatchUndeliveredTotal,
      pushWatchRecovered: this.pushWatchRecovered,
      profiles: 0,
      boosts: 0,
      pump: 0,
      meteora: 0,
      raydium: 0,
      geo: 0,
      geoTrend: 0,
      jup: 0,
      jupTrend: 0,
      gmgn: 0,
      axiom: 0,
      arkham: 0,
      organic: 0,
      organicCards: 0,
      organicNoLine: 0,
      organicRetried: 0,
      organicWaited: 0,
      // Cumulative, not per tick (see organicLateEditsTotal): the append lands
      // after the tick that sent the card.
      organicLateEdits: this.organicLateEditsTotal,
      organicLateLanded: this.organicLateLandedTotal,
      jupReserved: 0,
      organicWhy: null,
      organicMs: null,
      organicStatus: null,
      crime: 0,
      walletAnalysis: 0,
      backfill: 0,
      pool: 0,
      feedCandidates: {},
      feedCandidatesUnique: {},
      feedPushes: {},
      candidateFunnel: {
        tokens: 0,
        seen: 0,
        deferred: 0,
        gate: 0,
        sendDeferred: 0,
        claimLost: 0,
        sendFailed: 0,
        outboxed: 0,
        sendAbandoned: 0,
        pushed: 0,
      },
      agedEval: 0,
      staleReadings: 0,
      poolMisses: 0,
      poolUnreadable: 0,
      candidates: 0,
      pushed: 0,
      fails: {
        mcap: 0,
        chg: 0,
        age: 0,
        flow: 0,
        crime: 0,
        flurry: 0,
        liqRatio: 0,
        sus: 0,
        organic: 0,
        other: 0,
      },
      flurryAnalyzed: 0,
      flurryRpcCalls: 0,
      flurryCacheHits: 0,
      dex: this.dex.getStats(),
      // Per-tick deferral count plus the cumulative ledger: the per-tick
      // value is overwritten by the next tick's summary, the cumulative
      // one is what makes "how often does the tick refuse a card?"
      // answerable across ticks (and deferRecovered rising is the live
      // proof that a deferred coin really is pushed back later).
      cardSendDeferred: 0,
      cardSendDeferredTotal: this.cardSendDeferredTotal,
      cardSendAbandoned: 0,
      cardSendAbandonedTotal: this.cardSendAbandonedTotal,
      deferRecovered: this.deferredPushes.recovered,
      deferPending: this.deferredPushes.pendingCount,
      deferPruned: this.deferredPushes.pruned,
      deferObserved: 0,
      rejects: [],
      chainRejects: [],
    };
    // Per-tick hand-off to the tick's tail: a scan that returns before its
    // pair phase must report NO sweep misses, not the previous scan's (see
    // pendingPoolSweepMisses).
    this.pendingPoolSweepMisses = [];
    this.pendingPoolUnreadable = [];
    // LOW-WATER GATE (see SCAN_SUBREQ_FLOOR). The invocation's allowance is
    // shared with the tick's tail, and the scan is the only phase whose work is
    // optional — so the optional legs below ask this first. A dropped leg is
    // NAMED in the summary, so a quiet feed is never read as an outage.
    //
    // `subreqLeft` is injectable for the same reason the tracker pass takes
    // one: a caller that owns a different window — and every test — can say
    // what "no room left" means. No probe = unbounded, i.e. a scanner driven
    // without the worker behaves exactly as it did before this floor existed.
    const subreqsLeft = (): number => {
      const left = subreqLeft();
      return Number.isFinite(left) ? left : Number.POSITIVE_INFINITY;
    };
    const dropOptionalLeg = (leg: string): boolean => {
      if (subreqsLeft() > SCAN_SUBREQ_FLOOR) return false;
      diag.subreqFloor = SCAN_SUBREQ_FLOOR;
      diag.subreqSkip = [...(diag.subreqSkip ?? []), leg];
      return true;
    };
    // abort() publishes this snapshot if the tick's race trips mid-scan
    // (see inflightSummary — timeout rows otherwise flush summary:null).
    this.inflightSummary = diag;
    // Tick-scoped DB cap (see Db.enterScanMode / SCAN_DB_TIMEOUT_MS): every
    // round trip this scan makes — front phases, candidate chain, delivery,
    // and the post-push tracker pass, which all live inside the tick — gets
    // SCAN_DB_TIMEOUT_MS instead of the 6s the flush and command handlers
    // need. The scan's own work is fully deadline-budgeted everywhere else;
    // the round trips were the last unbounded await in it, and one stalled
    // call was worth more than the whole tick (they cannot be started from
    // outside the scan: get() gates on this flag).
    this.db.enterScanMode();
    // The scan's first stage runs from here to the front stamp: the front
    // read, the pool/prune dispatch, the feed fan-out and the backfill (see
    // stageSnapshot).
    this.enterStage("feeds", seq);
    // Watchdog: if the scan outlives its budget, release the lock so the next
    // tick can retry instead of the isolate wedging in a permanent skip loop.
    const watchdog = setTimeout(() => {
      if (seq === this.scanSeq) {
        console.error(
          `[scanner] scan exceeded ${SCAN_TIMEOUT_MS}ms — releasing lock; next tick will retry`,
        );
        this.running = false;
      }
    }, SCAN_TIMEOUT_MS);
    // THE FRONT'S ONE READ starts HERE, and the profiles fetch is dispatched
    // with the row that read carries as its seed (see
    // DexScreenerClient.fetchLatestSolanaProfiles). The read goes first so the
    // seed exists at all, and it goes AFTER enterScanMode above on purpose: it
    // is a round trip of this scan, and the scan client is the one that
    // carries the tick's 1.2s leash (a read started earlier would ride the 6s
    // command-handler budget instead).
    //
    // Nothing but synchronous bookkeeping sits between the old dispatch site
    // and this one, so the fetch is still in flight before the tick's first
    // await, still bounded by `feedDeadline`, and both handlers still ride the
    // promise so every early return below — no enabled chats, the stop checks
    // — can abandon it without an unhandled rejection.
    //
    // WHY THE PROMISE (live 2026-09-26T23:10:10Z, 23:11:15Z): with the fetch
    // dispatched above the read, a refusal that landed first — and this
    // client's own 90s cache-only backoff makes those refusals INSTANT —
    // settled before the seed existed, so those ticks read `profiles 3` (the
    // make-up lane alone) while the durable row was two minutes old. Handing
    // the row over as a promise moves that decision inside the client, after
    // the row is known.
    const frontRead = this.db.readScanFront(SCAN_FRONT_GATE_KEYS);
    const profileFeedSeed = frontRead.then(
      (front) =>
        parseProfileFeedSnapshot(front.gates.get(DEX_PROFILES_LAST_KEY) ?? null),
      () => null,
    );
    const profilesCall = this.feedLeg(
      diag,
      "profiles",
      this.dex.fetchLatestSolanaProfiles(profileFeedSeed),
    ).then(
      (list) => ({ list, settled: true }),
      (err: unknown) => {
        console.error(
          "[scanner] dexscreener profile feed failed:",
          err instanceof Error ? err.message : err,
        );
        return { list: [] as TokenProfile[], settled: true };
      },
    );
    try {
      // THE FRONT'S ONE READ (see Db.readScanFront): the enabled chats and the
      // three `worker_state` gate rows the front's maintenance legs consult
      // (schema_alter_v2_done / token_stats_last_prune / birdeye_backfill_at),
      // in ONE request. Each of those legs used to pay its own single-row lookup
      // on EVERY tick — four subrequests out of the invocation's 50 for what is
      // one `worker_state` lookup with a chat row beside it (docs/round-trips.md
      // §4.13). The projection and ordering of the chats half are unchanged
      // (Db.readScanFront issues the same SELECT listEnabledChats does).
      const front = await frontRead;
      this.scanFront = front;
      // The pass's row, for the tick's fallback decision after this scan (see
      // peerPassRow): read from the SAME statement the front's gates ride, so
      // the fallback costs no round trip of its own.
      this.peerPassRow = front.gates.get(TRACKER_PASS_STATE_KEY) ?? null;
      // THE FLEET'S 429 MEMORY (see DEX_SPACING_STATE_KEY): the raises an
      // earlier isolate already earned from the shared egress IP's refusals,
      // adopted onto this isolate's spacing. Same slot as the row above and for
      // the same reason — it rides the front's ONE read, so it costs no round
      // trip — and RAISE-ONLY, because the profiles fetch was dispatched above
      // this await, so a refusal that landed in the meantime is this isolate's
      // own and fresher evidence (see AdaptiveSpacing.adoptSteps). Written back
      // on the front's ONE write, from the scan's `finally` below.
      // The return value is deliberately dropped: what the row carried is
      // published by the getStats() refresh just below, and a second copy of it
      // here is the drift that refresh exists to prevent.
      this.dex.adoptDurableSpacing(front.gates.get(DEX_SPACING_STATE_KEY) ?? null);
      // Refreshed WHOLE, not just the two fleet fields: the adoption moves
      // `intervalMs`/`spacingSteps` as well, and the page's `dex:` snapshot is
      // built above the front read — so writing the fleet reading into it alone
      // left a block whose halves came from different moments. The live sample
      // right after this shipped read `spacingFleetSteps 3` beside
      // `intervalMs 250 / spacingSteps 0` on a tick that had just inherited
      // three raises: both halves true, together uncheckable. getStats() is a
      // read of local state, so the refresh costs nothing.
      diag.dex = this.dex.getStats();
      // The last-good profile list rides that same read (see
      // DEX_PROFILES_LAST_KEY): its row is what a refused fetch evaluates
      // instead of the make-up coins alone — the client is handed this very
      // promise (see the dispatch) — and it is also where this tick's skip
      // stamp comes from, so a reused list never re-writes itself.
      //
      // The caveat that used to live here is gone: the fetch is dispatched with
      // this read's row as a promise, so a refusal that lands first no longer
      // falls back to the make-up lane (live 2026-09-26T23:10-23:11Z: two
      // instant refusals read `profiles 3` under the old shape while the row
      // was two minutes old).
      // The stamp comes from the ROW, never from the client's live list (live
      // bug, 2026-09-26T22:44-22:50Z): because the profiles fetch is dispatched
      // above this read, a fetch that answers EARLY has already written
      // lastGoodProfiles by the time this line runs, so taking the stamp from
      // the client looked exactly like "this list is already journaled" and
      // stampProfileFeedSnapshot skipped the write. Four successful ticks and
      // nine minutes after the deploy, `dex_profiles_last` was still absent
      // while the scan rows read `profiles 28` — the list crossed no isolate
      // boundary, so the ~43% of ticks whose fetch is refused kept falling back
      // to the make-up lane alone. From the ROW the rule holds on both sides of
      // the race: an absent row journals, and a row this tick merely reuses is
      // skipped by stamp instead of re-written.
      // The row is the SAME promise the fetch was handed (see the dispatch),
      // so the client's reuse seed and this tick's stamp can never disagree
      // about what the row said.
      const profileFeedRow = await profileFeedSeed;
      this.dex.seedLastGoodProfiles(profileFeedRow);
      this.profileFeedStampedAt = profileFeedRow?.at ?? null;

      const chats = front.chats;
      if (chats.length === 0) {
        console.log("[scanner] no chats with push enabled, skipping");
        this.lastSkip = "no-chats-enabled";
        return;
      }

      // MAINTENANCE OWNERSHIP (see worker.MAINTENANCE_CRON): the two
      // interval-gated side-effect legs below belong to the maintenance
      // invocation while its row is fresh, and come back to this tick the
      // moment it is not. The row rides the front's ONE read (see
      // db.SCAN_FRONT_GATE_KEYS), so the check costs no round trip — and the
      // reading is published, so "the backfill did not run this hour" can be
      // told apart from "the maintenance trigger stopped firing".
      const maintRaw = front.gates.get(MAINTENANCE_PASS_STATE_KEY) ?? null;
      const maintFresh = maintenancePassFresh(
        maintRaw,
        Date.now(),
        MAINTENANCE_PASS_FALLBACK_FRESH_MS,
      );
      diag.maintFresh = maintFresh;
      diag.maintAgeMs = maintenancePassAgeMs(maintRaw, Date.now());
      // WHICH REGION THE LAST MAINTENANCE DELIVERY RAN IN (see worker.ts's
      // relay block): the stamp carries the reading, and this one line
      // republishes it on the tick's summary so the relay is verifiable from
      // /health without a Cloudflare log.
      diag.maintRelay = parseMaintenanceStamp(maintRaw)?.relay ?? null;

      // Re-eval pool read + token_stats prune, dispatched HERE — with the feed
      // fan-out rather than after it. The read depends on `chats` (read from
      // the front above) and on nothing the feeds produce, yet it used to be
      // awaited once the feed phase had already spent 700–900ms, so the tick
      // paid its 300–900ms Turso round trip in series — and the prune paid
      // another one right behind it. Both are in flight across the feeds now;
      // the tick pays only the RESIDUAL wait at the join below (poolWaitMs).
      //
      // Re-evaluation pool: tokens never pushed that are nearing or inside
      // the qualifying age window. The profiles feed only ever contains young
      // tokens, so without this pool a coin would rotate out of the feed
      // before reaching the minimum age (5h) and be lost forever. Bounds use
      // the widest age window across enabled chats plus a margin, so coins
      // are picked up shortly before they qualify and pushed the moment they
      // do.
      const poolNow = Date.now();
      // Clamped to the FRONT's shared window (see frontDeadline), like every
      // other front-phase cap: the pool read and the prune are front phases,
      // and their 2400ms is one of the terms that window has to hold. Healthy
      // ticks are unchanged (2400 < 8000); the clamp only bites on a tick that
      // is already late, which is exactly the tick that used to lose the race.
      const poolDeadline = Math.min(poolNow + POOL_FETCH_BUDGET_MS, frontDeadline);
      const poolMinAgeMin = Math.min(...chats.map((c) => c.minAgeMinutes));
      const poolMaxAgeMin = Math.max(...chats.map((c) => c.maxAgeMinutes));
      const poolMinMcapUsd = Math.min(...chats.map((c) => c.minMarketCapUsd));
      const poolMaxMcapUsd = Math.max(...chats.map((c) => c.maxMarketCapUsd));
      const poolMinLiquidityUsd = Math.min(
        ...chats.map((c) => c.minLiquidityUsd),
      );
      const poolReadStartedAt = Date.now();
      let poolReadMs = 0;
      // The market-cap floor's partial index (see Db.ensurePoolBandIndex,
      // 2026-10-07): fired OFF the read's critical path and memoized per
      // isolate, so a cold start's first sweep keeps the old full-range walk
      // and a slot later the band skips the ~14k rows the floor rejects.
      // Best-effort by construction: this is an optimization, never a gate.
      void this.db
        .ensurePoolBandIndex(poolMinMcapUsd * POOL_MCAP_PRUNE_RATIO)
        .catch(() => undefined);
      const poolRead = this.fetchFeedCapped(
        () =>
          // Dead-tick fix 2026-09-13: a budget-tripped tick used to keep
          // spending its full pool race as zombie work after abort() —
          // starting the completion flush that much later against the
          // wall-clock kill. Skip the read when the tick is already over.
          this.shouldStopEarly()
            ? Promise.resolve([])
            : this.getReevalPoolCached(poolNow, {
        // Pinned so the query's rotation slot IS the key's slot: the DB
        // defaults to Date.now(), and a tick landing on a slot boundary could
        // otherwise key a slot-N entry with slot-N+1's rows.
        now: poolNow,
        sinceMs: poolNow - RE_EVAL_WINDOW_MS,
        minLaunchMs: poolNow - (poolMaxAgeMin + RE_EVAL_AGE_MARGIN_MIN) * 60_000,
        maxLaunchMs: poolNow - (poolMinAgeMin - RE_EVAL_AGE_MARGIN_MIN) * 60_000,
        windowEntryLaunchMs: poolNow - poolMinAgeMin * 60_000,
        limit: this.config.reevalPoolSize,
        // Graduated rotation (see Db.getReevalPool): near slots swept every
        // ~REEVAL_NEAR_SWEEP_MIN, far slots every ~REEVAL_FAR_SWEEP_MIN, hot
        // zone every scan. Bands order by qualification signal and coins
        // repeatedly seen below POOL_MCAP_PRUNE_RATIO of the market-cap gate
        // are dropped, so the sweep budget concentrates on coins that can
        // actually qualify.
        // 2026-09-09: 0.5 → 0.6 (half-floor $20K → $24K) — prunes the
        // "$20K–$24K lifelong peak" slice from every band, shortening the
        // full sweep ~5–15% at the same tick budget. Accepted trade-off: a
        // pruned coin stops updating max_mcap_observed, so a $23K-peak coin
        // that later gaps straight past the gate is missed (the lenient 0.5
        // was kept until the pool's growth made sweep latency the binding
        // constraint).
        nearSlots: this.config.reevalNearSlots,
        farSlots: this.config.reevalFarSlots,
        // Rotation period must equal the cache TTL so each expiry advances
        // the slot (see Db.getReevalPool rotationPeriodMs).
        rotationPeriodMs: this.config.reevalPoolCacheMs,
        // 2026-09-28: 0.6 → 0.8 ($24K → $32K at the default $40K gate, $36K
        // → $48K on the live $60K gate) — the same raise the liquidity floor
        // above got, measured at 4-8 rows per sweep (0.5-1% of the pool).
        // POOL_MCAP_PRUNE_RATIO carries the full reading, including why the
        // ratio is the wrong lever for what actually spreads this sweep thin.
        minQualifyMcap: poolMinMcapUsd * POOL_MCAP_PRUNE_RATIO,
        // Ceiling prune: drop coins whose historical peak already exceeded
        // 2× the widest max-mcap gate. Under the signal ordering their huge
        // max_mcap_observed ranks them first in every band, so pump-and-dump
        // corpses starved live mid-cap coins out of the sweep (2026-09-10
        // audit). Same permanent-exclusion trade-off as the floor prune.
        maxQualifyMcap: poolMaxMcapUsd * 2,
        // No-evidence prune (2026-10-09, DB-owned): a row with NO mcap
        // reading at all is carried only inside Db.POOL_MCAP_EVIDENCE_GRACE_MS
        // of its first sighting. Inside the grace NULL keeps the fail-open
        // (nobody has measured it yet); past it, every served leg has already
        // read non-positive and the row cannot qualify (see the constant's
        // note for the live measurement — 55% of one sweep's rows). The
        // cutoff derives from the query's own `now`, so nothing here passes
        // it.
        // Liquidity floor prune: drop coins whose peak liquidity never
        // reached POOL_LIQUIDITY_PRUNE_RATIO (0.8 since 2026-09-28, up from
        // 0.6) × the widest chat's liquidity gate. Dead-liquidity
        // corpses (mcap $100K+ over $0–$15 LP) survive the mcap floor/ceiling
        // prunes and rank FIRST in every band under the signal ordering —
        // live evidence 2026-09-10 13:xxZ: ~215 of ~330 evaluated coins/tick
        // failed the liquidity gate (LAPTOP/NEMOTRON/Ggwiz/ZenoCoin…), so
        // the 300-coin slice re-checked the same dead tape every sweep while
        // nothing pushed since 2026-09-06. NULL max_liquidity_observed (not
        // yet seen with pair data) is kept, exactly like the mcap prunes.
        minQualifyLiquidity:
          poolMinLiquidityUsd * POOL_LIQUIDITY_PRUNE_RATIO,
        // Chat-aware seen exclusion: a token is dropped from the pool only
        // when EVERY enabled chat has already received it. Without this a
        // coin pushed to one chat (and marked seen there) vanished from the
        // pool even when another chat's push had just failed, so the missed
        // chat NEVER got a retry — the cross-chat push inconsistency
        // observed between the private chat and the channel.
          }),
        [],
        poolDeadline,
      ).then((stats) => {
        // Time the PROMISE, not the await: by the time the tick joins, the
        // read has usually settled already, so reading the clock at the join
        // would measure the whole dispatch → join window (the feed phase)
        // under the pool's name.
        poolReadMs = Date.now() - poolReadStartedAt;
        return stats;
      });
      // token_stats grows with pump.fun discovery (100+ new coins per scan):
      // prune rows older than the re-eval window that were never pushed —
      // unreachable by the pool query and only wasting storage. Pushed coins
      // keep their rows so /flow and cached verdicts still work. Dispatched
      // beside the read (independent DB calls) so the tick stops paying its
      // round trip in series too.
      const pruneRun = this.fetchFeedCapped(
        () =>
          this.db.pruneOldTokenStats(poolNow - RE_EVAL_WINDOW_MS, this.scanFront),
        undefined,
        poolDeadline,
      );
      // Both are awaited at the join, which not every early return in between
      // reaches; an unhandled rejection from a promise nobody awaits is a
      // worker-level error, so each gets a no-op handler. This does NOT change
      // what `await poolRead` sees — a failed read still throws there.
      poolRead.catch(() => undefined);
      pruneRun.catch(() => undefined);

      // Crime-wallet blocklist refresh (bounded by an in-memory TTL — a
      // no-op on most ticks; the first scan after a deploy fetches the
      // ~4.8K-address list once). Best-effort: a fetch failure keeps the
      // previous list and records lastError; the scan never waits more than
      // the client's fetch timeout on the very first load.
      if (this.shouldStopEarly()) return;
      if (!maintFresh && this.crimeWallets && !dropOptionalLeg("crime-refresh")) {
        try {
          await this.crimeWallets.refreshIfStale();
        } catch (err) {
          console.error(
            "[scanner] crime-wallet refresh failed:",
            err instanceof Error ? err.message : err,
          );
        }
      }

      // DexScreener profile feed. Same best-effort guard as pump.fun and
      // GeckoTerminal below: a rate-limited/5xx feed (shared worker egress
      // IPs get 429'd regularly) must degrade the scan to the re-eval pool
      // instead of aborting it — an unguarded throw here produced ~6s
      // all-zero scans (3 attempts × 2/4s backoff) that skipped the entire
      // pool evaluation (observed 2026-08-16).
      //
      // 2026-09-12: the feeds now fan out CONCURRENTLY. The sequential
      // chain (dex → gecko ×2 → gmgn → axiom → jup ×2 → backfill) rode the
      // FEED_DEADLINE cap on every observed tick (feedsMs 3846-4394ms over
      // 15+ live samples, vs the 4500ms cap) — each feed's throttle spacing
      // (gecko 1000ms, jupiter 500ms) + latency stacked, so the phase
      // consumed its whole budget and left nothing for the eval phase even
      // when every upstream was healthy. Per-feed deadline races are kept
      // (each feed still resolves empty at the shared feedDeadline, so
      // upstream hangs cannot starve the core scan); only the ORDER is
      // changed — worst case is now max(feed) instead of sum(feed),
      // returning ~3s per tick to pool evaluation + candidates. The
      // Birdeye backfill (interval-gated, writes to the DB) is excluded
      // from the fan-out and runs after it so its DB writes never race the
      // feeds.
      if (this.shouldStopEarly()) return;
      const feedsStart = Date.now();
      diag.preFeedMs = feedsStart - startedAt;
      const feedJobs: Array<Promise<void>> = [];
      // The fallback is the make-up lane, not `[]`: the deferred coins are
      // what the feed request exists to carry back into the tick, so a tick
      // that cannot get an answer must not also lose them (see
      // FEED_DEADLINE_MS, and docs/push-baseline-ledger.md for the ticks this
      // used to cost). `settled` keeps the reading honest — a fallback count
      // can never be mistaken for the upstream's answer.
      const profilesOutcome = await this.fetchFeedCapped(
        () => profilesCall,
        {
          list: missingDeferredTokens([]).map((tokenAddress) => ({ tokenAddress })),
          settled: false,
        },
        feedDeadline,
        true,
      );
      const profiles = profilesOutcome.list;
      diag.profilesSettled = profilesOutcome.settled;
      diag.profiles = profiles.length;
      // Meteora's decision reads the gecko JOB, so the gecko job has to be
      // declared BEFORE its producer — and that placement is load-bearing: an
      // async IIFE runs synchronously up to its first await, so `if (geckoJob
      // !== null) await geckoJob` in a block that precedes the gecko job is
      // ALWAYS false. Measured 2026-09-21: that is how the previous "gecko
      // fallback" silently became an always-on feed (`pump 20` + `pumpFallback
      // true` on ticks where gecko was healthy too, and gecko's own `geo 0`
      // never gated anything). geckoJob lives here only so the gecko block
      // below can hand its promise over, and stays NULL on a tick the cadence
      // gate skips — which is how Meteora learns it may dispatch immediately.
      let geckoJob: Promise<void> | null = null;
      // GeckoTerminal new-pools feed — the discovery source covering every
      // Solana DEX incl. pump.fun graduates, replacing the CU-expensive
      // Birdeye new_listing for live discovery. Pools are registered by their
      // pool_created_at (≈ graduation time, matching how DexScreener pairs age
      // coins), so they enter the re-eval pool and are evaluated once they
      // reach the qualifying age window. Since 2026-09-28 it is a KEYED leg
      // (CoinGecko key) and therefore a 5-MINUTE one — see the cadence gate
      // below — and both halves of what it does are idempotent (the mint
      // dedupe and the pool registration), so registering a coin minutes late
      // costs it nothing.
      let geckoProfiles: TokenProfile[] = [];
      if (this.shouldStopEarly()) {
        await Promise.all(feedJobs);
        return;
      }
      // The CADENCE GATE (see geckoterminalDiscoveryIntervalMs and
      // Db.GECKO_DISCOVERY_AT_KEY): a keyed new-pools leg is quota-bound, so it
      // is fetched at most once per window across the WHOLE fleet. The row rides
      // the front's single read above and its single write below, so the gate
      // costs no round trip of its own. A skipped tick deliberately leaves
      // `geckoJob` null and `diag.geo` 0 — exactly the reading the Meteora
      // layer below is built to cover.
      const geckoLastAt = Number(front.gates.get(GECKO_DISCOVERY_AT_KEY) ?? 0);
      const geckoDue =
        this.gecko !== null &&
        geckoDiscoveryDue(
          geckoLastAt,
          Date.now(),
          this.config.geckoterminalDiscoveryIntervalMs,
        );
      diag.geoDue = geckoDue;
      if (this.gecko && geckoDue) {
        const geckoPromise = this.fetchFeedCapped(
            async () => {
              // Stamped HERE rather than at the gate above: fetchFeedCapped
              // refuses to call this closure when the feed window has nothing
              // left, and a tick that never reached the network must not burn
              // the window — that would cost five minutes of discovery for a
              // request nobody made. Stamped at DISPATCH rather than on success
              // for the opposite reason: an attempt that fails (429, a refusal)
              // may still have been billed, and retrying it every tick until
              // one succeeds is exactly the spend the window exists to stop.
              // The ticks it is not retried on are covered by pump.fun and
              // Meteora.
              await this.stampFront(GECKO_DISCOVERY_AT_KEY, String(Date.now()));
              const pools = [];
              for (
                let page = 1;
                page <= this.config.geckoterminalPoolPages;
                page++
              ) {
                const got = await this.gecko!.fetchNewPools(page);
                pools.push(...got);
                if (got.length === 0) break;
              }
              return pools
                .filter((p) => p.createdAtMs !== null)
                .map((p) => ({
                  tokenAddress: p.tokenAddress,
                  openTimestamp: p.createdAtMs ?? undefined,
                }));
            },
            [],
            feedDeadline,
          )
            .then(async (p) => {
              geckoProfiles = p;
              diag.geo = p.length;
              // A REFUSAL MUST NOT BURN THE WHOLE WINDOW (see
              // geckoDiscoveryRetryStamp): the dispatch stamp above is right
              // for a success and too expensive for a refusal — the client has
              // already armed its own pause, and a keyed feed resumes in 60s,
              // not 5 min. Re-armed HERE, with the pools already in hand, so
              // nothing this can do is able to discard a delivery; and AWAITED,
              // so the retry rides this tick's ONE front write instead of
              // landing after it.
              //
              // ONLY A TICK THAT CAME BACK EMPTY RE-ARMS (2026-10-04). Since
              // the client falls through to the mirror in the refusal's own
              // call (see GeckoTerminalClient.get), a DELIVERY can coexist
              // with a PAUSED primary — and re-arming onto that pause's 60s
              // end would turn every delivered window into a per-minute fetch,
              // 5x the key's paid cadence (~43K calls/month against the demo
              // plan's 10K quota). The short wait exists for refusals; a
              // delivery already has its answer, so the gate keeps the full
              // interval. An empty 200 page leaves the client unpaused and is
              // a no-op here either way (see rearmGeckoDiscovery).
              if (p.length === 0) {
                const geckoRetryAt = await this.rearmGeckoDiscovery(Date.now());
                if (geckoRetryAt !== null) diag.geoRetryAt = geckoRetryAt;
              }
            })
            .catch((err: unknown) => {
              console.error(
                "[scanner] geckoterminal discovery failed:",
                err instanceof Error ? err.message : err,
              );
            });
        geckoJob = geckoPromise;
        feedJobs.push(this.feedLeg(diag, "gecko", geckoPromise));
      }
      // THE LAUNCH SLOT (2026-09-28): three keyless non-DexScreener sources, and
      // the shape BETWEEN them changed the day gecko got a key. Before, gecko's
      // new_pools was the primary and the other two stood behind it as
      // fallbacks, because that leg was called every tick and was usually
      // 429ed. A key moves the limiter off the shared egress IP and onto the
      // key — QUOTA-bound (10K calls/month on the demo plan) rather than
      // rate-bound — so gecko became a 5-MINUTE leg behind
      // Db.GECKO_DISCOVERY_AT_KEY, and the other two are no longer a fallback
      // chain behind it:
      //
      //   pump.fun v3 /coins      ALWAYS ON (PUMPFUN_PROFILE_LIMIT = 50):
      //                           three 20-row pages per tick, newest coin
      //                           ~2s old. The one source whose freshness
      //                           makes a per-tick cadence worth its cost.
      //   gecko new_pools         ONE FETCH PER DISCOVERY INTERVAL (~5 min).
      //                           Quota-bound, and freshness does not matter to
      //                           it: a launch pool is only judged once it ages
      //                           into the 30h qualifying window, so a coin
      //                           registered 5 minutes late is judged on the
      //                           same tick.
      //   Meteora DAMM v2 /pools  GECKO'S COVER: fetched on every tick gecko
      //                           delivered nothing — the four in five its
      //                           cadence holds back, plus a due tick whose
      //                           fetch came back empty or refused. Newest pool
      //                           ~32s old, sorted server-side by
      //                           pool_created_at (see src/meteora.ts — Raydium
      //                           and Orca cannot answer "newest pools" at all:
      //                           neither exposes a creation order).
      //
      // All three ride the same feed fan-out and are bounded by the feed window
      // (fetchFeedCapped's floor): a leg that starts with no window left
      // returns [] without dispatching, so a hung upstream cannot drag the
      // phase past the deadline. Meteora awaits the gecko JOB before deciding,
      // and a SKIPPED gecko tick leaves that job null — i.e. it dispatches
      // immediately instead of waiting for a request nobody made.
      let pumpProfiles: TokenProfile[] = [];
      const pumpAlwaysLimit = this.config.pumpfunProfileLimit;
      const pumpFallbackLimit = this.config.pumpfunFallbackLimit;
      if (this.pumpfun && (pumpAlwaysLimit > 0 || pumpFallbackLimit > 0)) {
        const pumpPromise = (async () => {
          // The legacy shape, kept for a configuration that leaves the
          // always-on limit at 0: only then is pump.fun a fallback for gecko,
          // and only then does a chain order exist at all. Production
          // (PUMPFUN_PROFILE_LIMIT = 50) never enters this branch — it fetches
          // on every tick, in parallel with every other feed.
          if (pumpAlwaysLimit <= 0) {
            if (geckoJob !== null) await geckoJob;
            if (diag.geo > 0) return; // gecko delivered — nothing to fill
            diag.pumpFallback = true;
          }
          pumpProfiles = await this.fetchFeedCapped(
            () =>
              this.pumpfun!.fetchNewestCoins(
                pumpfunDiscoveryLimit(this.config, diag.geo > 0),
              ),
            [],
            feedDeadline,
          );
          diag.pump = pumpProfiles.length;
        })().catch((err: unknown) => {
          console.error(
            "[scanner] pump.fun discovery failed:",
            err instanceof Error ? err.message : err,
          );
        });
        // Pushed straight onto the fan-out: nothing downstream waits on a
        // pump job any more (Meteora waits on the GECKO job — see below).
        feedJobs.push(this.feedLeg(diag, "pump", pumpPromise));
      }
      // Raydium LaunchLab — the FOURTH launch feed (see src/raydiumlaunch.ts),
      // and an ALWAYS-ON one like pump.fun: the LaunchLab mint API's
      // `sort=new` page is strictly newest-first by `createAt` (100 rows ≈
      // 1.4h of launches ≈ 70/hour across Raydium's own launchpad and its
      // tenant frontends), so one keyless request per tick can never miss a
      // row, and the tick's slice is always the freshest cohort. It neither
      // gates nor is gated by gecko/pump/Meteora — it is an independent
      // provider, not another fallback layer. Sized by RAYDIUM_LAUNCH_LIMIT
      // (0 = off); best-effort — a refusal/bad body degrades to [] and the
      // scan continues on the other three launch feeds.
      let raydiumLaunchProfiles: TokenProfile[] = [];
      if (this.raydiumLaunch && this.config.raydiumLaunchLimit > 0 && !dropOptionalLeg("raydium")) {
        feedJobs.push(
          this.feedLeg(diag, "raydium", this.fetchFeedCapped(
            () =>
              this.raydiumLaunch!.fetchNewLaunches(
                this.config.raydiumLaunchLimit,
              ),
            [],
            feedDeadline,
          )
            .then((p) => {
              raydiumLaunchProfiles = p;
              diag.raydium = p.length;
            })
            .catch((err: unknown) => {
              console.error(
                "[scanner] raydium launchlab discovery failed:",
                err instanceof Error ? err.message : err,
              );
            }),
          ),
        );
      }
      // Meteora DAMM v2 — GECKO'S COVER (see src/meteora.ts). It is an
      // independent provider precisely for the ticks gecko's 5-minute cadence
      // holds back, and for a due tick whose fetch came back empty or refused:
      // the DEX-side launch slot stays filled either way, while pump.fun covers
      // pump.fun launches of its own accord (it is an ALWAYS-ON feed now, so it
      // neither gates nor is gated by this layer — see the chain comment above).
      // Sized by METEORA_FALLBACK_LIMIT (0 = off).
      let meteoraProfiles: TokenProfile[] = [];
      if (this.meteora && this.config.meteoraFallbackLimit > 0 && !dropOptionalLeg("meteora")) {
        feedJobs.push(
          this.feedLeg(diag, "meteora", (async () => {
            if (geckoJob !== null) await geckoJob;
            // A gecko tick that DELIVERED stops the chain — no reason to pay
            // for a second DEX launch list. Do not read `diag.geo` before the
            // await above: on a tick whose gecko fetch is still in flight it is
            // the not-yet-decided 0.
            if (diag.geo > 0) return;
            meteoraProfiles = await this.fetchFeedCapped(
              () =>
                this.meteora!.fetchNewestPools(this.config.meteoraFallbackLimit),
              [],
              feedDeadline,
            );
            diag.meteora = meteoraProfiles.length;
          })().catch((err: unknown) => {
            console.error(
              "[scanner] meteora discovery failed:",
              err instanceof Error ? err.message : err,
            );
          })),
        );
      }
      // GeckoTerminal trending-pools — momentum feed (free, no key), the
      // replacement for GMGN trending (GMGN's edge blocks Cloudflare Worker
      // egress with 429). Sized by GECKOTERMINAL_TRENDING_LIMIT (0 =
      // disabled); best-effort — failures return [] and the scan continues.
      let geoTrendProfiles: TokenProfile[] = [];
      if (this.gecko && this.config.geckoterminalTrendingLimit > 0 && !dropOptionalLeg("geoTrend")) {
        feedJobs.push(
          this.feedLeg(diag, "geoTrend", this.fetchFeedCapped(
            async () => {
              const trending = await this.gecko!.fetchTrendingPools(
                this.config.geckoterminalTrendingLimit,
              );
              return trending
                .filter((p) => p.createdAtMs !== null)
                .map((p) => ({
                  tokenAddress: p.tokenAddress,
                  openTimestamp: p.createdAtMs ?? undefined,
                }));
            },
            [],
            feedDeadline,
          )
            .then((p) => {
              geoTrendProfiles = p;
              diag.geoTrend = p.length;
            })
            .catch((err: unknown) => {
              console.error(
                "[scanner] geckoterminal trending discovery failed:",
                err instanceof Error ? err.message : err,
              );
            }),
          ),
        );
      }
      // DexScreener boosted tokens — the newest PAID promotion slots. The
      // one discovery list that is keyless AND disjoint from the profiles
      // feed (2026-09-25: 19 Solana rows, zero overlap with the profiles
      // feed's 16 in the same minute), on the same host so it shares that
      // rate-limit bucket instead of opening a new one. Rows carry no
      // metrics and no timestamps: the age comes from the pair.
      // Sized by DEXSCREENER_BOOSTS_LIMIT (0 = disabled); best-effort — a
      // failure is [] and the tick continues.
      //
      // This leg gets its OWN window, not the shared `feedDeadline` (see
      // BOOST_FEED_WINDOW_MS): its worst case is the throttle's CEILING plus an
      // attempt, which does NOT fit the shared feed window — so the shared
      // window dropped it on every ceiling tick, before sending it. The window
      // is passed INTO the fetch as well as used as this job's race, so a gap
      // it cannot hold still reads as `dropsByLeg.boosts` instead of as an
      // empty list (see BOOST_FEED_SELF_BUDGET_MS).
      let boostProfiles: TokenProfile[] = [];
      // THE CADENCE GATE (see dexscreenerBoostsIntervalMs and
      // Db.DEX_BOOSTS_AT_KEY): boosts is the tick's SECOND request to
      // api.dexscreener.com, whose limiter is charged per SOURCE IP — an
      // address this Worker shares with the whole fleet — so the lane is spent
      // at most once per window across every isolate. The row rides the front's
      // single read above and its single write below, so the question costs no
      // round trip of its own. A held-back tick deliberately makes NO request
      // and reads `diag.boostsDue` false: that is what tells the gate working
      // apart from an upstream that answered nothing.
      const boostsLastAt = Number(front.gates.get(DEX_BOOSTS_AT_KEY) ?? 0);
      const boostsDue =
        this.dex !== null &&
        this.config.dexscreenerBoostsLimit > 0 &&
        boostsDiscoveryDue(
          boostsLastAt,
          Date.now(),
          this.config.dexscreenerBoostsIntervalMs,
        );
      diag.boostsDue = boostsDue;
      if (boostsDue && !dropOptionalLeg("boosts")) {
        const boostsDeadline = Math.min(
          startedAt + BOOST_FEED_WINDOW_MS,
          frontDeadline,
        );
        feedJobs.push(
          this.feedLeg(diag, "boosts", this.fetchFeedCapped(
            async () => {
              // Stamped at DISPATCH, inside the closure, for the reasons the
              // gecko gate above documents: fetchFeedCapped refuses to call
              // this when the feed window has nothing left, and a tick that
              // never reached the network must not burn the window — while an
              // attempt that DOES reach it may still have been billed (the
              // adaptive spacing exists precisely because 429s are routine on
              // this host), so the stamp is spent at dispatch, not on success.
              // A REFUSAL IS NOT CHARGED THE WHOLE WINDOW (2026-10-12): the
              // result handler below re-arms this row to the boosts lane's own
              // pause end when the fetch came back empty with a pause armed,
              // so one 429/1015 costs a tick instead of five minutes.
              await this.stampFront(DEX_BOOSTS_AT_KEY, String(Date.now()));
              return this.dex!.fetchBoostedTokens(
                this.config.dexscreenerBoostsLimit,
                boostsDeadline,
              );
            },
            [],
            boostsDeadline,
          )
            .then(async (p) => {
              boostProfiles = p;
              diag.boosts = p.length;
              // A REFUSAL MUST NOT BURN THE WHOLE WINDOW (see
              // boostsDiscoveryRetryStamp): the dispatch stamp above is right
              // for a delivery and for a lane with nothing to say, while the
              // client's own 60s pause is what decides whether this was a
              // refusal — re-arming to its end turns one 1015 into a one-tick
              // loss instead of five minutes of it. Mirrors the gecko block
              // above; a delivered window stops here and keeps the interval.
              if (p.length === 0) {
                const boostsRetryAt = await this.rearmBoostsDiscovery(Date.now());
                if (boostsRetryAt !== null) diag.boostsRetryAt = boostsRetryAt;
              }
            })
            .catch((err: unknown) => {
              console.error(
                "[scanner] dexscreener boosts feed failed:",
                err instanceof Error ? err.message : err,
              );
            }),
          ),
        );
      }
      // GMGN trending discovery — momentum-ranked candidates with GMGN's
      // smart-money/wash-trading-aware filters already applied server-side
      // (best-effort — failures return [] and the scan continues). Sized by
      // GMGN_TRENDING_LIMIT (0 = disabled).
      let gmgnProfiles: TokenProfile[] = [];
      if (this.gmgn && this.config.gmgnTrendingLimit > 0 && !dropOptionalLeg("gmgn")) {
        feedJobs.push(
          this.feedLeg(diag, "gmgn", this.fetchFeedCapped(
            async () => {
              const trending = await this.gmgn!.fetchTrending(
                this.config.gmgnTrendingLimit,
              );
              return trending
                .filter((t) => !t.isWashTrading)
                .map((t) => ({
                  tokenAddress: t.address,
                  openTimestamp: t.createdAtMs ?? undefined,
                }));
            },
            [],
            feedDeadline,
          )
            .then((p) => {
              gmgnProfiles = p;
              diag.gmgn = p.length;
            })
            .catch((err: unknown) => {
              console.error(
                "[scanner] gmgn trending discovery failed:",
                err instanceof Error ? err.message : err,
              );
            }),
          ),
        );
      }
      // Axiom Trade trending — momentum feed with sniper/insider/bundle/
      // top10-holder signals Axiom computes server-side (no other free feed
      // has them). Needs a logged-in access token (see /debug/axiom-login);
      // the scanner refreshes a stale token via the stored refresh token and
      // silently skips when not logged in. Sized by AXIOM_TRENDING_LIMIT
      // (0 = disabled); best-effort — failures return [] and the scan
      // continues.
      let axiomProfiles: TokenProfile[] = [];
      if (this.axiom && this.config.axiomTrendingLimit > 0 && !dropOptionalLeg("axiom")) {
        feedJobs.push(
          this.feedLeg(diag, "axiom", this.fetchFeedCapped(
            async () => {
              const trending = await this.fetchTrendingCached();
              return trending
                .filter((t) => t.createdAtMs !== null)
                .map((t) => ({
                  tokenAddress: t.address,
                  openTimestamp: t.createdAtMs ?? undefined,
                }));
            },
            [],
            feedDeadline,
          )
            .then((p) => {
              axiomProfiles = p;
              diag.axiom = p.length;
            })
            .catch((err: unknown) => {
              console.error(
                "[scanner] axiom trending discovery failed:",
                err instanceof Error ? err.message : err,
              );
            }),
          ),
        );
      }
      // Jupiter Token v2 recent-launches — seconds-old launchpad launches
      // (pump.fun & co.), the free no-key replacement for the blocked
      // pump.fun frontend-api feed (HTTP 530 from Worker egress). Carries
      // createdAt so coins enter the re-eval pool with their true birth
      // time. Sized by JUPITER_RECENT_LIMIT (0 = disabled); best-effort —
      // failures return [] and the scan continues.
      //
      // FETCHED AFTER THE PAIR FALLBACK, NOT IN THIS FAN-OUT (2026-12-31).
      // The Jupiter client is SHARED with the pair fallback: at
      // JUPITER_REQUEST_INTERVAL_MS=500 and 5 requests per ~10s window, a
      // /recent call dispatched here took the first bulk slot and, on a 429,
      // armed the pause that then blocked the SAME tick's pair fallback — the
      // one leg whose answer the gates need now. The request now runs right
      // after the fallback (see the `diag.pairsJup` block below) and its rows
      // are merged into the registration list there. Declared here so the
      // dedupe and attribution tables below keep their shape and order (jup
      // still ranks above meteora in `discoveredVia`).
      let jupProfiles: TokenProfile[] = [];
      // Jupiter Token v2 trending — momentum feed (free, no key). Mostly
      // older than the qualifying window; kept for early catch of
      // resurging mints. Sized by JUPITER_TRENDING_LIMIT (0 = disabled);
      // best-effort — failures return [] and the scan continues.
      //
      // FETCHED AFTER THE PAIR FALLBACK, NOT IN THIS FAN-OUT (2027-01-01).
      // The same shared-client rule as /recent above: a trending call
      // dispatched here could take a bulk slot and, on a 429, arm the pause
      // that blocked the same tick's pair fallback. The request now runs
      // right after /recent (see the `diag.pairsJup` block below) within
      // frontDeadline, and its rows are merged into the registration list.
      let jupTrendProfiles: TokenProfile[] = [];
      // Await the fan-out (each job is individually deadline-raced and
      // error-swallowed, so Promise.all here cannot reject and is bounded
      // by the feed deadline). A tripped tick budget lands at the next
      // phase boundary (below) instead of inside the fan-out.
      //
      // The join's own reading (see ScanSummary.feedJoinMs): every leg is in
      // flight by this line, so the wait here is the residual the fan-out cost
      // the tick AFTER the last dispatch — read it against feedLegMs, whose
      // widest entry is what a fully overlapped join waits for.
      const fanDispatchedAt = Date.now();
      await Promise.all(feedJobs);
      diag.feedJoinMs = Math.max(0, Date.now() - fanDispatchedAt);
      // Periodic Birdeye backfill — safety net for discovery gaps. Every
      // BIRDEYE_BACKFILL_INTERVAL_MIN the scanner walks back the lookback
      // window of Birdeye's new_listing feed (which includes pump.fun
      // launches) and seeds unseen coins into token_stats. This catches
      // coins created while the monitor paused (GeckoTerminal's newest-pools
      // pages roll past them and they'd never be seen again). CU-bounded: 1
      // request per run. Idempotent (INSERT OR IGNORE); last-run persisted
      // in worker_state so isolates don't re-run it on every recycle.
      if (this.shouldStopEarly()) return;
      // The backfill is the safety net for discovery GAPS (it re-seeds coins
      // the feeds rolled past), and it pays a Birdeye call AND a DB write — so
      // it is the first thing to yield when the invocation is low (see
      // SCAN_SUBREQ_FLOOR). Its interval gate is unchanged: the next tick with
      // room runs it.
      // Only an ARMED backfill can be *dropped*: with no Birdeye client, or
      // with the interval gate disabled, the leg was never going to run — and
      // a skip name in the summary must never report a decision the floor did
      // not actually make (see dropOptionalLeg).
      const backfillArmed =
        this.birdeye !== null && this.config.birdeyeBackfillEnabled;
      if (!maintFresh && !(backfillArmed && dropOptionalLeg("backfill"))) {
        try {
          // Wrapped like a fan-out leg even though it runs in SERIES after the
          // join: it is inside feedsMs, so "which feed leg costs what" would be
          // wrong without it (see FeedLeg's note on this one).
          //
          // Only a tick that COULD have fetched reports it (see backfillArmed):
          // with no Birdeye client — or with the leg disabled — this step is a
          // no-op that returns 0, and a 0ms entry would read as "the leg ran and
          // was instant". An absent leg did not run, which is the distinction
          // feedLegMs keeps for every OTHER leg too.
          const backfillLeg = this.fetchFeedCapped(
            () => this.runPeriodicBackfill(),
            0,
            feedDeadline,
          );
          diag.backfill = await (backfillArmed
            ? this.feedLeg(diag, "backfill", backfillLeg)
            : backfillLeg);
        } catch (err) {
          console.error(
            "[scanner] periodic backfill failed:",
            err instanceof Error ? err.message : err,
          );
        }
      }
      // The discovery-feed phase is behind us (see the worker's phase ladder).
      this.stampPhase("front");
      // In flight now: the pool join below and the pair fetch (see
      // stageSnapshot).
      this.enterStage("pool", seq);
      diag.feedsMs = Date.now() - feedsStart;
      // Dedupe the feeds (mints overlap across all three); the DexScreener
      // entry wins — it carries richer profile data.
      const dexMints = new Set(profiles.map((p) => p.tokenAddress));
      const pumpMints = new Set(pumpProfiles.map((p) => p.tokenAddress));
      const raydiumMints = new Set(
        raydiumLaunchProfiles.map((p) => p.tokenAddress),
      );
      const geckoMints = new Set(geckoProfiles.map((p) => p.tokenAddress));
      const meteoraMints = new Set(meteoraProfiles.map((p) => p.tokenAddress));
      const geoTrendMints = new Set(geoTrendProfiles.map((p) => p.tokenAddress));
      const boostMints = new Set(boostProfiles.map((p) => p.tokenAddress));
      const gmgnMints = new Set(gmgnProfiles.map((p) => p.tokenAddress));
      const axiomMints = new Set(axiomProfiles.map((p) => p.tokenAddress));
      const jupMints = new Set(jupProfiles.map((p) => p.tokenAddress));
      const jupTrendMints = new Set(
        jupTrendProfiles.map((p) => p.tokenAddress),
      );
      // Per-mint discovery attribution (see TokenStats.discoveredVia): the
      // merge order below is the priority order — the feed that survives a
      // dedupe filter is the one the mint is credited to.
      //
      // The list is fed in REVERSE, and that is load-bearing: `new Map(entries)`
      // keeps the LAST duplicate key, so the priority order written here (dex
      // first … meteora last) would otherwise name the LOWEST-priority leg that
      // carried the mint. That is what shipped from 0e59b51 (2026-08-22) until
      // 2026-10-13: measured then, of the 1,505 pump.fun launches registered in
      // the previous hour 1,373 were labelled `jup` against the pump leg's 132,
      // although pump.fun's own newest-20 page carries every launch of that hour
      // (scripts/raydium-attribution.js prints that `label-share` reading, and
      // scripts/test-unit.js pins the reverse so it cannot silently flip back).
      const discoveredVia = new Map<string, string>(
        [
          ...profiles.map((p) => [p.tokenAddress, "dex"] as const),
          ...pumpProfiles.map((p) => [p.tokenAddress, "pump"] as const),
          ...raydiumLaunchProfiles.map((p) => [p.tokenAddress, "raydium"] as const),
          ...geckoProfiles.map((p) => [p.tokenAddress, "gecko"] as const),
          ...geoTrendProfiles.map((p) => [p.tokenAddress, "geoTrend"] as const),
          ...boostProfiles.map((p) => [p.tokenAddress, "boosts"] as const),
          ...gmgnProfiles.map((p) => [p.tokenAddress, "gmgn"] as const),
          ...axiomProfiles.map((p) => [p.tokenAddress, "axiom"] as const),
          ...jupProfiles.map((p) => [p.tokenAddress, "jup"] as const),
          ...jupTrendProfiles.map((p) => [p.tokenAddress, "jupTrend"] as const),
          // Last-resort feed → last place in the priority order: a mint both
          // Meteora and an earlier feed carry is credited to the earlier one.
          ...meteoraProfiles.map((p) => [p.tokenAddress, "meteora"] as const),
        ].reverse(),
      );
      const feedProfiles: TokenProfile[] = [
        ...profiles,
        ...pumpProfiles.filter((p) => !dexMints.has(p.tokenAddress)),
        ...raydiumLaunchProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) && !pumpMints.has(p.tokenAddress),
        ),
        ...geckoProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress),
        ),
        ...geoTrendProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress) &&
            !geckoMints.has(p.tokenAddress),
        ),
        ...boostProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress) &&
            !geckoMints.has(p.tokenAddress) &&
            !geoTrendMints.has(p.tokenAddress),
        ),
        ...gmgnProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress) &&
            !geckoMints.has(p.tokenAddress) &&
            !geoTrendMints.has(p.tokenAddress) &&
            !boostMints.has(p.tokenAddress),
        ),
        ...axiomProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress) &&
            !geckoMints.has(p.tokenAddress) &&
            !geoTrendMints.has(p.tokenAddress) &&
            !gmgnMints.has(p.tokenAddress),
        ),
        ...jupProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress) &&
            !geckoMints.has(p.tokenAddress) &&
            !geoTrendMints.has(p.tokenAddress) &&
            !boostMints.has(p.tokenAddress) &&
            !gmgnMints.has(p.tokenAddress) &&
            !axiomMints.has(p.tokenAddress),
        ),
        ...jupTrendProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress) &&
            !geckoMints.has(p.tokenAddress) &&
            !geoTrendMints.has(p.tokenAddress) &&
            !boostMints.has(p.tokenAddress) &&
            !gmgnMints.has(p.tokenAddress) &&
            !axiomMints.has(p.tokenAddress) &&
            !jupMints.has(p.tokenAddress),
        ),
        ...meteoraProfiles.filter(
          (p) =>
            !dexMints.has(p.tokenAddress) &&
            !pumpMints.has(p.tokenAddress) &&
            !raydiumMints.has(p.tokenAddress) &&
            !geckoMints.has(p.tokenAddress) &&
            !geoTrendMints.has(p.tokenAddress) &&
            !boostMints.has(p.tokenAddress) &&
            !gmgnMints.has(p.tokenAddress) &&
            !axiomMints.has(p.tokenAddress) &&
            !jupMints.has(p.tokenAddress) &&
            !jupTrendMints.has(p.tokenAddress),
        ),
      ];
      const now = Date.now();
      // Sub-stage label (see stageSnapshot). The pool stage is FOUR
      // independently-capped legs, and a cut tick must be able to NAME the one
      // that held it: the 2026-10-01 outage was 73 consecutive cuts whose only
      // reading was `cut in the pool stage (13625ms in)`, with no way to say
      // which leg spent the time (see docs/profiles-feed-zeros.md).
      this.enterStage("pool-read", seq);
      // Resume the one-time launch_ms backfill migration until it finishes
      // (bounded per tick — see Db.resumeLaunchBackfill). While legacy rows
      // still have NULL launch_ms they are invisible to the banded pool query
      // below, so finishing quickly keeps re-eval coverage continuous after a
      // deploy. Best-effort: a failure just retries next tick.
      //
      // ITS BUDGET IS THE WINDOW'S, NOT ITS OWN (2026-10-01). 4000ms was the
      // largest single cap in the front, and a per-leg cap is not a bound on
      // the tick: this leg, the pool read, the front's write, the pair fetch
      // and the Jupiter fallback together carried 10_500ms of caps against a
      // FRONT_PHASE_WINDOW_MS of 6400ms, so a degraded tick could overrun the
      // race window on the sum of its own limits — the exact shape the
      // SCAN_GATE_RESERVE_MS note says is not supposed to be reachable. A
      // migration that runs out of window simply resumes next tick — that is
      // how it is designed to run.
      if (!this.launchBackfillDone) {
        if (this.shouldStopEarly()) return;
        // Raced against its own deadline, not merely handed one: the
        // migration's loop only checks between chunks, so a single hung
        // libsql call would outlive any budget it was given. `false` is the
        // "not done" answer this leg already returns, so a window with
        // nothing left keeps the migration unfinished for the next tick
        // instead of opening a call it cannot wait for.
        const backfillDeadline = Math.min(now + 4_000, frontDeadline);
        try {
          this.launchBackfillDone = await this.fetchFeedCapped(
            () =>
              this.db.resumeLaunchBackfill(
                backfillDeadline - Date.now(),
                this.scanFront,
              ),
            false,
            backfillDeadline,
          );
        } catch (err) {
          console.error(
            "[scanner] launch_ms backfill resume failed:",
            err instanceof Error ? err.message : err,
          );
        }
      }
      // THE JOIN for the pool read and the prune dispatched with the feeds
      // above: what is paid here is only the residual wait (poolWaitMs) — the
      // read itself was already in flight while the feeds ran. `poolMs` keeps
      // its old meaning (the read's own dispatch → settle duration), so the
      // two together say whether the overlap worked: poolMs ≈ poolWaitMs means
      // the feeds finished first and the read is still this tick's long pole.
      if (this.shouldStopEarly()) return;
      const poolJoinStart = Date.now();
      const poolReadRows = await poolRead;
      diag.poolMs = poolReadMs;
      diag.poolCache = poolCacheView();
      diag.poolWaitMs = Date.now() - poolJoinStart;
      // A read the cap abandoned must not cost the tick its pool (see
      // poolSliceForTick): SUBSTITUTE the isolate's last good slice rather
      // than evaluating feed-only, and say so — `poolStale` is the row count
      // the tick reused, so the shape is readable in /health and the ring.
      const recentStats = poolSliceForTick(poolReadRows, this.reevalPoolCache);
      if (recentStats !== poolReadRows && recentStats.length > 0) {
        diag.poolStale = recentStats.length;
      }
      try {
        await pruneRun;
      } catch (err) {
        console.error(
          "[scanner] token_stats prune failed:",
          err instanceof Error ? err.message : err,
        );
      }
      // The list-feed edge cache is JOURNALED here, and the position is the
      // whole point: it must be after THIS tick's own list fetches (the
      // profiles result is awaited in the feed phase, the boosts fetch is
      // there too) and before the front's ONE write, so its rows ride a
      // request that is already going out and the window it reports is the
      // one the tick just produced.
      //
      // Journaling at the summary's build — the obvious place, since the
      // page's `dex:` snapshot is taken there — was a live mistake
      // (2026-09-26T15:37Z: 8 ticks after the deploy, the only row written
      // was a rare warm isolate's `misses 2`). That build runs BEFORE the
      // fetches answer, so every COLD isolate — which is most ticks —
      // journaled an empty delta and lost its window with the isolate.
      this.enterStage("front-write", seq);
      await this.stampListCacheDelta();
      // The list the NEXT 429 tick falls back on, journaled beside it (see
      // DEX_PROFILES_LAST_KEY): a REPLACE, and only when this tick's fetch
      // produced a list newer than the one the front read carried.
      await this.stampProfileFeedSnapshot();
      // ...and the front's ONE write (see Db.writeScanFront): the launch_ms
      // migration flag, the Birdeye backfill stamp, the prune's counter +
      // stamp and now the cache ledger, in one request instead of up to
      // four. Idempotent — the scan's `finally` calls this again for the
      // paths that return earlier.
      await this.flushScanFront();
      if (feedProfiles.length === 0 && recentStats.length === 0) {
        console.log("[scanner] no Solana profiles or re-eval candidates returned");
        this.lastSkip = "empty-feed-and-pool";
        return;
      }
      const poolProfiles: TokenProfile[] = [
        ...feedProfiles,
        ...recentStats
          .filter((s) => !feedProfiles.some((p) => p.tokenAddress === s.token))
          .map((s) => ({ tokenAddress: s.token })),
      ];
      diag.pool = poolProfiles.length;
      // Rotation slice: evaluate at most RE_EVAL_PER_TICK_MAX pool coins per
      // tick (the feed itself is always included). A pool larger than the
      // slice cycles through per-tick windows so every coin is still swept;
      // a smaller pool is taken whole (cursor clamps).
      //
      // ZONES (2026-10-21, see slicePoolZones): the window is allocated by the
      // band's own cadence, not by the order getReevalPool happens to return.
      // The query returns hot → near → far, and before this the head of that
      // list (hot, 25 evidenced + 939 fillers at the live size) filled the
      // whole window whenever the isolate was cold — measured: cold ticks'
      // rejects 70–91min, warm ticks 276–438min, near+far ≈ 57 min/pass against
      // the designed 3/12. Each zone now keeps its own cursor and gets
      // len/ticks-in-its-recurrence rows per tick; the filler lane has its own
      // reserved share (POOL_SLICE_FILLER_SHARE) and then eats any leftover,
      // because the query's bucket page is sized to that rate. The cursors
      // themselves are DURABLE (db.POOL_SLICE_CURSOR_KEY): half the deliveries
      // run on a freshly recycled isolate, and an isolate-local cursor made
      // those ticks start every zone at 0 again.
      const feedOnly = poolProfiles.slice(0, feedProfiles.length);
      const poolOnly = poolProfiles.slice(feedProfiles.length);
      const evidencedTokens = new Set(
        recentStats
          .filter(
            (s) => s.maxMcapObserved !== null && s.maxMcapObserved !== undefined,
          )
          .map((s) => s.token),
      );
      const recentStatsByToken = new Map(
        recentStats.map((s) => [s.token, s] as const),
      );
      // The zone tag comes from the row's launch time and the SAME window
      // entry the pool query was built with (see db.poolZoneOfLaunch).
      const poolWindowEntryMs = poolNow - poolMinAgeMin * 60_000;
      const zoneByToken = new Map<string, "hot" | "near" | "far">();
      for (const s of recentStats) {
        zoneByToken.set(s.token, poolZoneOfLaunch(s.launchMs, poolWindowEntryMs));
      }
      const zoneLists: Record<
        "hot" | "near" | "far" | "filler",
        TokenProfile[]
      > = { hot: [], near: [], far: [], filler: [] };
      // P1 (2026-11-12): the far lane is the old tail with the lowest
      // candidate yield. A far row with a market-cap reading but no
      // liquidity evidence has never been shown to hold a pool; the query's
      // liquidity floor deliberately fails open on NULL, so this is the lane
      // that keeps paying for it. Keep 1/8 deterministic as exploration so a
      // late pool can still be found — the gate must never be a one-way
      // verdict. It runs BEFORE the slice and pair fetch, which is where the
      // saving is earned.
      const farGate = { filtered: 0, explored: 0 };
      // The hot tier's version of that gate (2026-11-24). A no-evidence row
      // never reaches the hot/near/far lists — it belongs to the filler lane —
      // so the far gate above cannot see it. What the hot band contributes is
      // instead a steady supply of curve launches: measured 279 of 282 rows in
      // the 50–110 min band carried no market-cap reading, and serving them is
      // what the pool's pair budget was going to on DexScreener's raised
      // spacing. Same deterministic 1/8 bucket, so a late pool is still found.
      const hotGate = { filtered: 0, explored: 0 };
      for (const p of poolOnly) {
        if (!evidencedTokens.has(p.tokenAddress)) {
          if (
            zoneByToken.get(p.tokenAddress) === "hot" &&
            poolFarExplorationBucket(p.tokenAddress) !== 0
          ) {
            hotGate.filtered += 1;
            continue;
          }
          if (zoneByToken.get(p.tokenAddress) === "hot") hotGate.explored += 1;
          zoneLists.filler.push(p);
          continue;
        }
        const zone = zoneByToken.get(p.tokenAddress) ?? "far";
        if (zone === "far") {
          const stats = recentStatsByToken.get(p.tokenAddress);
          if (!stats || !poolFarEvidenceOk(stats)) {
            if (poolFarExplorationBucket(p.tokenAddress) !== 0) {
              farGate.filtered += 1;
              continue;
            }
            farGate.explored += 1;
          }
        }
        zoneLists[zone].push(p);
      }
      diag.poolHotFiltered = hotGate.filtered;
      diag.poolHotExplored = hotGate.explored;
      diag.poolFarFiltered = farGate.filtered;
      diag.poolFarExplored = farGate.explored;
      // The durable cursors (db.POOL_SLICE_CURSOR_KEY) are read off the front's
      // ONE read — never an extra request — and written back on its ONE write.
      // No front (a standalone Scanner) keeps the isolate-local copy, exactly
      // the old behaviour.
      const durableCursorRaw = this.scanFront?.gates.get(POOL_SLICE_CURSOR_KEY);
      const sliceCursors =
        durableCursorRaw !== undefined && durableCursorRaw !== null
          ? parsePoolSliceCursors(durableCursorRaw)
          : this.poolSliceCursors;
      const { slice: poolSlice, cursors: nextPoolSliceCursors, served } =
        slicePoolZones(zoneLists, sliceCursors, RE_EVAL_PER_TICK_MAX, {
          nearTicks: poolZoneTicks(
            this.config.reevalNearSlots,
            this.config.reevalPoolCacheMs,
          ),
          farTicks: poolZoneTicks(
            this.config.reevalFarSlots,
            this.config.reevalPoolCacheMs,
          ),
          // The pool query returns ONE age sub-window per rotation slot, so
          // the take has to cover the sub-window inside its appearance (see
          // slicePoolZones). Passing the slot counts here is what turns the
          // recurrence constants into appearance ticks — 6/2 = 3 for near and
          // 24/8 = 3 for far — instead of dividing the returned cohort by the
          // whole band's recurrence and skipping rows while it is off screen.
          nearSlots: this.config.reevalNearSlots,
          farSlots: this.config.reevalFarSlots,
          // The same clock and period the pool query used for its slot, so the
          // slice advances the cursor of the sub-window it was actually handed
          // (see slicePoolZones) instead of a shared one that drifts.
          slot: poolRotationSlot(poolNow, this.config.reevalPoolCacheMs),
        });
      this.poolSliceCursors = nextPoolSliceCursors;
      if (this.scanFront) {
        await this.stampFront(
          POOL_SLICE_CURSOR_KEY,
          serializePoolSliceCursors(nextPoolSliceCursors),
        );
      }
      diag.poolSliceLanes = {
        hot: zoneLists.hot.length,
        near: zoneLists.near.length,
        far: zoneLists.far.length,
        filler: zoneLists.filler.length,
      };
      diag.poolServed = served;
      diag.poolSliced = poolSlice.length;
      // The pool slice's own zone map, used to attribute candidates and
      // pushes to a lane without counting feed coins. It is built from the
      // SLICE, not the returned cohort, so a row the gate removed can never
      // appear in a yield denominator.
      const poolSliceZoneByToken = new Map<
        string,
        "hot" | "near" | "far" | "filler"
      >();
      for (const zone of ["hot", "near", "far", "filler"] as const) {
        for (const p of zoneLists[zone]) {
          poolSliceZoneByToken.set(p.tokenAddress, zone);
        }
      }
      const poolZoneCandidates = { hot: 0, near: 0, far: 0, filler: 0 };
      const poolZonePushed = { hot: 0, near: 0, far: 0, filler: 0 };
      const evalStart = Date.now();
      const scannedProfiles: TokenProfile[] = [...feedOnly, ...poolSlice];
      // REJECT_LOG_MAX (20) is smaller than feed+slice (~90+ coins/tick), so
      // the bounded reject list filled first-come-first-served: the feed's
      // dozens of fresh bonding-curve coins (all "流动性 ~$0") flooded it and
      // the pool coins' rejections never surfaced, making zero-push stretches
      // look unexplained on /health. Reserve the pool slice a guaranteed
      // share: feed coins may log only into the first `feedBudgetStart`
      // slots (the leftover), pool coins log up to the cap.
      //
      // OWED COINS GET A RESERVE OF THEIR OWN (2026-09-27). Exempting them from
      // the budget is not enough on its own: the log is capped at
      // REJECT_LOG_MAX before anything else, and the make-up lane appends its
      // coins to the END of the feed list — so a busy feed fills all 20 slots
      // first and the debt is cut out again, which is the reading this reserve
      // exists to produce (live that day: pending 1 for 95 minutes, every
      // counter healthy, no way to name the gate). Bounded by the lane's own
      // injection cap so the reserve can never exceed what the lane can
      // actually deliver, and by what the pool's share leaves over so the
      // budget cannot go negative.
      const poolShare = Math.min(poolSlice.length, REJECT_LOG_MAX);
      const owedShare = Math.max(
        0,
        Math.min(
          DEFERRED_MAKEUP_MAX,
          this.deferredPushes.pendingCount,
          REJECT_LOG_MAX - poolShare,
        ),
      );
      const rejectBudgetBeforeEval = REJECT_LOG_MAX - poolShare - owedShare;
      // The post-push tracker's queue head rides along with the pool: its
      // coins are PUSHED coins, which the re-eval pool query excludes, so
      // this batch is what keeps them in Scanner.lastPairs — without it the
      // tracker's own request is the only one that ever asks for them and
      // the pair cache stays empty for them (see pairsForTracker). At most
      // TRACKER_PAIR_HEAD extra addresses — the tracker pool's ceiling, i.e.
      // the whole rotation — so the extra cost is at most one more batch in a
      // phase that already dispatches several. They are appended LAST, so a
      // batch the phase's deadline skips is the tracker's pre-fetch, never one
      // of the scan's own coins (whose pairs the gates need THIS tick).
      const addresses = [
        ...new Set([
          ...scannedProfiles.map((p) => p.tokenAddress),
          ...(this.pushWatcher?.headTokens() ?? []),
        ]),
      ];
      if (this.shouldStopEarly()) return;
      this.enterStage("pairs", seq);
      // THE LAST CACHE LAYER (see fillPairGapsFromPriorCache): snapshot the
      // previous completed pair phase BEFORE this one replaces it. The client
      // caches have already had their turn inside fetchPairsForTokens; this is
      // what remains when both lanes answer nothing for a coin this isolate
      // resolved one tick ago. Not fed back into itself: `lastPairsFallback`
      // names the addresses that must not be reused twice.
      const priorPairs = this.lastPairs;
      const priorPairsAt = this.lastPairsAt;
      const priorPairsFallback = this.lastPairsFallback;
      // The caller deadline this fetch was BUILT to take (see
      // fetchPairsForTokens' own note: "the scanner's front-phase window"). It
      // used to be omitted, on the claim that "the scanner's front-phase caps
      // already sum inside the window" — the assumption the 2026-10-01
      // outage falsified. Passing frontDeadline bounds the SUM, not just this
      // leg, so the pair phase yields to the gate/push reserve instead of
      // spending it.
      const pairsByToken = await this.dex.fetchPairsForTokens(
        addresses,
        frontDeadline,
      );
      // CACHE BEFORE THE SECOND LANE, deliberately: a gap the previous map
      // can cover should not spend a Jupiter chunk. It runs only on the two
      // shapes the bridge was built for — coverage under half, or a missing
      // ROTATION-SLICE coin — so a healthy tick whose only misses are fresh
      // feed launches (often pairless by design) never serves old data. A
      // feed-gap-only tick does not open it either: those coins go to Jupiter.
      // The bridge is bounded by PAIR_CACHE_FALLBACK_MAX_AGE_MS and by each
      // Dex reading's contentAt; the returned set is the summary's
      // `pairsReused` and the next tick's no-chain guard.
      const poolTokens = new Set(poolSlice.map((p) => p.tokenAddress));
      const poolGap = addresses.some(
        (address) => poolTokens.has(address) && !pairsByToken.has(address),
      );
      const bridgeDue =
        pairsByToken.size < addresses.length * 0.5 || poolGap;
      const bridgeNow = Date.now();
      // The local map is the first source; the colo carrier is the second.
      // Reading it only when the bridge is actually due keeps a healthy tick
      // free of the extra cache lookup, while a cold isolate gets the map a
      // previous isolate resolved one tick ago.
      const edgePrior = bridgeDue
        ? await this.pairBridgeSnapshotFromEdge(bridgeNow)
        : null;
      const priorBridge = bridgeDue
        ? mergePairBridgeSnapshots(
            priorPairsAt > 0
              ? {
                  pairs: priorPairs,
                  at: priorPairsAt,
                  fallback: priorPairsFallback,
                }
              : null,
            edgePrior,
            bridgeNow,
          )
        : null;
      const reusedPairs =
        bridgeDue && priorBridge
          ? fillPairGapsFromPriorCache(
              addresses,
              pairsByToken,
              priorBridge,
              bridgeNow,
            )
          : new Set<string>();
      // Fallback: when DexScreener's batched endpoint is blocked (shared
      // egress 429s — observed 2026-08-22, pairs: 0/550), source the gate
      // data from Jupiter's token API instead. It carries every input the
      // gates need (mcap, liquidity, 5m/1h volume+change, txns, createdAt).
      //
      // Gated on the front window as well: this leg only ever fires on the
      // ticks that have the LEAST room (a Dex refusal is what drops pairs
      // under half), and its 900ms came out of the same 6400ms window as
      // everything above it. Coins it cannot reach keep their pool slot and
      // are re-read on the next rotation, like every other budget here.
      //
      // TWO CORRECTIONS (2026-10-01, follow-up to the 73-cut outage). The gate
      // above used to be `Date.now() < frontDeadline` — "SOME window is left"
      // — and the call carried no deadline, so this leg started 1ms before the
      // window closed still spent its own full 900ms PAST it: the ONE front leg
      // whose budget was not clamped to frontDeadline, i.e. up to 900ms of the
      // 1600ms gate/push reserve (SCAN_GATE_RESERVE_MS) was reachable from a
      // fallback. It now takes the same caller deadline the pair fetch does,
      // and it is not entered at all when the window has less than one chunk's
      // worth of room (JUP_FALLBACK_MIN_ROOM_MS) — the Dex pair lane's own
      // rule for a batch that cannot START inside the phase.
      // THE ENTRY RULE (2026-10-26): the old `size < addresses.length * 0.5`
      // alone left every partially-answered tick unpatched — Dex can return
      // 60% (some batches 429) and the remaining 40% never reached Jupiter.
      // A missing ROTATION-SLICE coin is now its own trigger, because that is
      // the class the gates can actually judge (see pairFallbackPlan). A feed
      // gap wider than PAIR_FEED_GAP_TRIGGER is now a third trigger: measured
      // 2027-01-01, feed misses were most of the coins the fallback never
      // asked for. The ask order is pool-first for the same reason: this
      // lane's chunks are capped, and feed-first order spent them on
      // bonding-curve coins with no pair while the pool tail starved.
      const feedTokens = new Set(feedOnly.map((p) => p.tokenAddress));
      const fallback = pairFallbackPlan(addresses, poolTokens, pairsByToken, feedTokens);
      const fallbackDue =
        fallback.underHalfCoverage ||
        fallback.poolMissing > 0 ||
        fallback.feedMissing > PAIR_FEED_GAP_TRIGGER;
      if (fallbackDue && this.jupiter) {
        if (frontDeadline - Date.now() > JUP_FALLBACK_MIN_ROOM_MS) {
          this.enterStage("pairs-jup", seq);
          const beforeJup = pairsByToken.size;
          // The call's own outcome half (see JupBatchOutcome.skipped): mints
          // in chunks the window never let start. Kept beside the ask so a
          // residual `pairsMissing` can be split into asked / no-pair / room.
          const outcome = { skipped: 0 };
          let answered = 0;
          try {
            const pairs = await this.jupiter.fetchTokenDataBatch(
              fallback.missing,
              frontDeadline,
              undefined,
              undefined,
              outcome,
            );
            for (const [k, v] of pairs) {
              pairsByToken.set(k, v);
              // Jupiter answered it after all: the bridge did not fill this
              // address in the final map, so it must not be counted as reused
              // (nor be blocked from reuse next tick).
              reusedPairs.delete(k);
            }
            answered = pairs.size;
          } catch (err) {
            console.error(
              "[scanner] jupiter pair fallback failed:",
              err instanceof Error ? err.message : err,
            );
          }
          diag.pairsJup = pairsByToken.size - beforeJup;
          // THE FALLBACK'S OWN OUTCOME (2027-01-01): what the leg asked, what
          // Jupiter returned no pair for, and what no room left unasked. Read
          // with the feed/pool split: residual missing the fallback DID ask
          // for is `pairsFallbackNoPair`; the rest is room or trigger.
          diag.pairsFallbackAsked = fallback.missing.length - outcome.skipped;
          diag.pairsFallbackNoPair = diag.pairsFallbackAsked - answered;
          diag.pairsFallbackNoRoom = outcome.skipped;
        } else {
          // Trigger due, client present, but less than one chunk's room left:
          // the leg does not enter (see JUP_FALLBACK_MIN_ROOM_MS), so the whole
          // ask is a room loss rather than a "Jupiter has no pair".
          diag.pairsFallbackNoRoom = fallback.missing.length;
        }
      }
      // JUPITER /recent AFTER THE PAIR FALLBACK (2026-12-31). See the note at
      // the feed-phase declaration: the shared client's window and its 429
      // pause belong to the pair fallback FIRST and the discovery feed second.
      // The ask shares the front window (frontDeadline), so a tick with no
      // room left simply skips it — the next tick's /recent carries the same
      // ~50s launch window anyway. Its coins are registered below but were
      // never in `addresses`, so they carry no pair this tick (matchCoins
      // skips a pairless coin) and are NOT counted in `pairsMissing` — a coin
      // never asked for pairs is not a coverage gap. They enter the re-eval
      // pool with their true launch time; they are seconds old, well before
      // any chat's age gate, so nothing is judged late.
      const recentRoom = frontDeadline - Date.now();
      if (
        this.jupiter &&
        this.config.jupiterRecentLimit > 0 &&
        recentRoom > 250
      ) {
        // Abort the call when the window closes, not just stop waiting: one
        // still queued in the shared throttle would otherwise dispatch LATER,
        // into the gate phase — the orphan dispatch the pair fallback's
        // chunks already abort (see fetchTokenDataBatch).
        const recentAbort = new AbortController();
        let recentTimer: ReturnType<typeof setTimeout> | undefined;
        const recent = Promise.race([
          // The async IIFE turns a synchronously-throwing test double (no
          // fetchRecentTokens method) into a rejection the catch below owns.
          (async () =>
            this.jupiter!.fetchRecentTokens(
              this.config.jupiterRecentLimit,
              recentAbort.signal,
            ))(),
          new Promise<TokenProfile[]>((resolve) => {
            recentTimer = setTimeout(() => {
              recentAbort.abort(new Error("recent window spent"));
              resolve([]);
            }, recentRoom);
          }),
        ]);
        jupProfiles = await this.feedLeg(diag, "jup", recent)
          .catch((err: unknown) => {
            console.error(
              "[scanner] jupiter recent discovery failed:",
              err instanceof Error ? err.message : err,
            );
            return [] as TokenProfile[];
          })
          .finally(() => {
            if (recentTimer !== undefined) clearTimeout(recentTimer);
          });
        diag.jup = jupProfiles.length;
      }
      // JUPITER TRENDING AFTER THE PAIR FALLBACK (2027-01-01). Same contract
      // as /recent above: the shared client's window and 429 pause belong to
      // the pair fallback first and the discovery feeds second. Runs inside
      // whatever front window is left (frontDeadline) with an abort, so a cut
      // ask never dispatches into the gate phase. Its coins are registered
      // below only — never in `addresses`, `feedOnly` or `pairsMissing`.
      //
      // The page is ranked by 24h organic score, so its HEAD is blue chips
      // and the qualifying band only appears deep in it — measured
      // 2026-09-21: 0 of the top 15 entries fitted an $60K–$230K / 80min–26h
      // window, 8 of the top 100 did. Hence a deep fetch
      // (JUPITER_TRENDING_LIMIT, default 100) plus a band filter at PARSE
      // time (see jupfeeds.parseJupTrendTokens).
      const trendRoom = frontDeadline - Date.now();
      if (
        this.jupiter &&
        this.config.jupiterTrendLimit > 0 &&
        trendRoom > 250 &&
        !dropOptionalLeg("jupTrend")
      ) {
        const trendBand = trendBandFromChats(chats, RE_EVAL_AGE_MARGIN_MIN);
        const trendAbort = new AbortController();
        let trendTimer: ReturnType<typeof setTimeout> | undefined;
        const trending = Promise.race([
          (async () =>
            this.jupiter!.fetchTrendingTokens(
              this.config.jupiterTrendLimit,
              trendBand,
              trendAbort.signal,
            ))(),
          new Promise<TokenProfile[]>((resolve) => {
            trendTimer = setTimeout(() => {
              trendAbort.abort(new Error("trend window spent"));
              resolve([]);
            }, trendRoom);
          }),
        ]);
        jupTrendProfiles = await this.feedLeg(diag, "jupTrend", trending)
          .catch((err: unknown) => {
            console.error(
              "[scanner] jupiter trending discovery failed:",
              err instanceof Error ? err.message : err,
            );
            return [] as TokenProfile[];
          })
          .finally(() => {
            if (trendTimer !== undefined) clearTimeout(trendTimer);
          });
        diag.jupTrend = jupTrendProfiles.length;
      }
      // The bridge's final contribution (see fillPairGapsFromPriorCache). Set
      // after the Jupiter merge so a lane-refreshed coin is not counted twice.
      diag.pairsReused = reusedPairs.size;
      // The pool read AND the pair fetch are behind us (Jupiter fallback
      // included): the front window is closed.
      this.stampPhase("pair");
      // In flight now: the token-stats read that precedes the candidate
      // chain (see stageSnapshot).
      this.enterStage("stats", seq);
      diag.pairs = pairsByToken.size;
      // The pair phase's COVERAGE reading (2026-10-01): pairs is how many
      // coins came back, this is how many of the SCAN'S OWN coins did NOT —
      // the ones the gates cannot judge and skip. Read together they answer
      // the question this phase's designer had to guess at: is the 900ms
      // Jupiter fallback still covering everything (`pairs 155 pairsJup 120
      // pairsMissing 0`), or is it at its cap while coins go unjudged
      // (`pairs 96 pairsJup 40 pairsMissing 21`)? The TRACKER head rides in
      // `addresses` too but is deliberately not counted here: those rows gate
      // nothing on this tick, and their own pass fetches them (see
      // pairsForTracker).
      // SPLIT THE READING (2026-10-26). The old single number mixed two
      // populations with opposite meanings: a feed coin with no pair is a
      // bonding curve doing its normal thing, while a rotation-slice coin with
      // no pair is a real gap in the gates' input. The 240-tick audit could
      // only say "1,476 coin-ticks were skipped", not which half to fix.
      const missingFeed = feedOnly.filter(
        (p) => !pairsByToken.has(p.tokenAddress),
      ).length;
      const missingPool = poolSlice.filter(
        (p) => !pairsByToken.has(p.tokenAddress),
      ).length;
      diag.pairsMissing = missingFeed + missingPool;
      diag.pairsMissingFeed = missingFeed;
      diag.pairsMissingPool = missingPool;
      // Merge the late Jupiter /recent rows into the REGISTRATION list (see
      // the note by the pair fallback). They stay out of `feedOnly` /
      // `scannedProfiles` / `pairsMissing`: no pair was asked for them this
      // tick, and matchCoins would skip a pairless coin anyway. Appending them
      // to `feedProfiles` puts them in `token_stats` with their true launch
      // time, which is what this feed is for — the rest of the tick re-reads
      // them from the re-eval pool once they age into the qualifying window.
      if (jupProfiles.length > 0) {
        const knownFeed = new Set(feedProfiles.map((p) => p.tokenAddress));
        let added = 0;
        for (const profile of jupProfiles) {
          if (knownFeed.has(profile.tokenAddress)) continue;
          knownFeed.add(profile.tokenAddress);
          feedProfiles.push(profile);
          discoveredVia.set(profile.tokenAddress, "jup");
          added += 1;
        }
        diag.pool += added;
      }
      // Same late merge for the trending rows (see the note by the pair
      // fallback). Appended after /recent, so a mint both feeds carry keeps
      // the higher-priority `jup` attribution it was already given.
      if (jupTrendProfiles.length > 0) {
        const knownTrend = new Set(feedProfiles.map((p) => p.tokenAddress));
        let added = 0;
        for (const profile of jupTrendProfiles) {
          if (knownTrend.has(profile.tokenAddress)) continue;
          knownTrend.add(profile.tokenAddress);
          feedProfiles.push(profile);
          discoveredVia.set(profile.tokenAddress, "jupTrend");
          added += 1;
        }
        diag.pool += added;
      }
      // The freshness mark's input (2026-10-08 — see poolSweepMisses). Two
      // deliberate narrowings: the list is built from the ROTATION SLICE, not
      // from scannedProfiles, because a feed coin's missing pair is its normal
      // state (a bonding curve has no pair yet) and only the pool owns a
      // freshness mark; and the coverage guard inside the helper drops the
      // whole list on a refused batch, so a 429 tick advances nothing. The
      // list is drained by the tick's own tail (worker.flushObservedLiquidity),
      // which resets every coin that DID get a reading in the same flush.
      this.pendingPoolSweepMisses = poolSweepMisses(
        poolSlice.map((p) => p.tokenAddress),
        pairsByToken,
        pairsByToken.size,
        addresses.length,
      );
      diag.poolMisses = this.pendingPoolSweepMisses.length;
      // ...and the level-less half (2026-10-29 — see poolSweepNoReading): an
      // ENTRY is not a READING, so a coin the lane answered with
      // `liquidity: null` is a sweep without a level for the mark. Kept apart
      // from `diag.poolMisses` above on purpose: that number stays the pure
      // transport reading ("the answer left this coin out") operators use to
      // judge the lane, while this one is data the lane could not describe.
      this.pendingPoolUnreadable = poolSweepNoReading(
        poolSlice.map((p) => p.tokenAddress),
        pairsByToken,
        pairsByToken.size,
        addresses.length,
      );
      diag.poolUnreadable = this.pendingPoolUnreadable.length;
      // The `dex` block is refreshed a SECOND time here (see the front refresh
      // above): the pair phase that just finished is the tick's last
      // DexScreener wire, and the pair lane's edge-cache counters
      // (pairCacheHits/Misses/Refused, see PAIR_BATCH_CACHE_TTL_S) are written
      // during it — the front snapshot predates every one of them, so without
      // this read the summary could only report the pair lane one tick late,
      // and on an isolate recycled between ticks (the exact case the edge
      // cache exists for) it would read 0 forever however well the cache was
      // working. getStats() is a read of local state, so the refresh costs
      // nothing.
      diag.dex = this.dex.getStats();
      // Kept for the post-push tracker pass (see lastPairs), plus the metadata
      // that bounds the NEXT tick's cache bridge: only entries answered by a
      // lane this tick may be reused then, and the whole map expires after
      // PAIR_CACHE_FALLBACK_MAX_AGE_MS.
      this.lastPairs = pairsByToken;
      const snapshotAt = Date.now();
      this.lastPairsAt = snapshotAt;
      this.lastPairsFallback = reusedPairs;
      // The carrier is what lets the NEXT tick — often a different isolate —
      // use this map. A low-coverage tick is refused by the writer so it cannot
      // replace a healthy snapshot with a sparse one.
      await this.pairBridgeSnapshotToEdge(
        pairsByToken,
        reusedPairs,
        snapshotAt,
        addresses,
      );
      // The front's resolved map, Jupiter fallback included (see onPairs):
      // this is the tick's ONE chance to durably record what each pool holds,
      // and the fallback is the leg that answers on a 429 episode.
      this.observePairs(pairsByToken);

      // Capture each token's opening stats the first time we ever see it.
      // One batched lookup for the whole feed, then one batched insert for
      // the new tokens — keeps the tick's Turso round trips to 2 instead of
      // ~2×profiles (per-round-trip latency is the tick's biggest cost when
      // the database is slow, observed ~5s/call). Registration is
      // pair-independent for pump.fun coins: a coin with no DexScreener pair
      // yet (bonding curve not graduated) is still recorded, so it enters
      // the re-eval pool and is evaluated the moment its pair appears. A
      // DexScreener profile with missing pair data is still skipped (it
      // simply re-registers next tick once the pair is fetched).
      const statsByToken = new Map<string, TokenStats>();
      if (this.shouldStopEarly()) return;
      // Tick-critical READ under the scan cap: when it fails fast (a stalled
      // Turso call hits SCAN_DB_TIMEOUT_MS) registration is SKIPPED for this
      // tick rather than degraded, because writing a fresh row for a token we
      // could not look up would reset its firstSeenAt — the pool's age and
      // qualification signal. The feed re-registers it next tick.
      let existingStats: Map<string, TokenStats> | null = null;
      try {
        existingStats = await this.db.getTokenStatsMany(
          feedProfiles.map((p) => p.tokenAddress),
        );
      } catch (err) {
        diag.dbDegraded = "stats-read";
        console.error(
          "[scanner] token stats read failed — skipping registration this tick:",
          err instanceof Error ? err.message : err,
        );
      }
      // Past the registration read: what follows is the candidate chain — eval,
      // the per-chat gates, the push (see the worker's phase ladder).
      this.stampPhase("gate");
      // In flight now: the whole candidate chain (see stageSnapshot).
      this.enterStage("gate", seq);
      const newStats: TokenStats[] = [];
      for (const profile of feedProfiles) {
        // Read failed → register nothing: `existingStats` missing means we
        // cannot tell new tokens from known ones (see the guard above).
        if (!existingStats) break;
        const existing = existingStats.get(profile.tokenAddress);
        if (existing) {
          statsByToken.set(profile.tokenAddress, existing);
          continue;
        }
        const pair = pairsByToken.get(profile.tokenAddress);
        // No pair AND no pump.fun launch time → skip (retry next tick).
        if (!pair && profile.openTimestamp === undefined) continue;
        const ageMin = pair
          ? (now - pair.pairCreatedAt) / 60_000
          : profile.openTimestamp !== undefined
            ? (now - profile.openTimestamp) / 60_000
            : 0;
        const stats: TokenStats = {
          token: profile.tokenAddress,
          firstSeenAt: now,
          firstM5Vol: pair?.volume.m5 ?? 0,
          firstSeenAgeMin: ageMin,
          launchMs: pair
            ? pair.pairCreatedAt
            : profile.openTimestamp !== undefined
              ? profile.openTimestamp
              : now,
          birdeye1mVol: null,
          rugcheckBundlerPct: null,
          rugcheckTop10Pct: null,
          birdeyeProTraders: null,
          birdeyeSniperPct: null,
          minMcapObserved: null,
          supplyFlowJson: null,
          supplyFlowAt: null,
          discoveredVia: discoveredVia.get(profile.tokenAddress) ?? null,
        };
        newStats.push(stats);
        statsByToken.set(profile.tokenAddress, stats);
      }
      // Same guard as the read above: without a successful lookup we do not
      // know which tokens are new, so we write nothing (see the comment on
      // getTokenStatsMany). One lost registration tick costs a coin nothing —
      // it re-registers as soon as it appears in a feed again.
      if (newStats.length > 0 && existingStats) {
        try {
          await this.db.recordTokenStatsMany(newStats);
        } catch (err) {
          diag.dbDegraded = "stats-write";
          console.error(
            "[scanner] token stats registration failed:",
            err instanceof Error ? err.message : err,
          );
        }
      }
      // Pool-only tokens (not in the current feed) reuse their cached stats.
      for (const stats of recentStats) {
        if (!statsByToken.has(stats.token)) statsByToken.set(stats.token, stats);
      }

      // ③ Track the highest market cap ever observed for pool candidates.
      // The re-eval pool query pre-filters on it (coins repeatedly seen far
      // below the gate stop consuming sweep budget) and orders rotation
      // bands by it. One batched raise-only UPDATE; the raise list is empty
      // in steady state (only genuine new highs trigger a write).
      const raises: Array<{
        token: string;
        mcapUsd: number;
        liquidityUsd?: number;
      }> = [];
      for (const [token, pair] of pairsByToken) {
        const stats = statsByToken.get(token);
        if (
          !stats ||
          !Number.isFinite(pair.marketCap) ||
          pair.marketCap <= 0
        )
          continue;
        // Comparable-only (see gateLiquidityUsd): this column feeds the re-eval
        // pool's `minQualifyLiquidity` prune (POOL_LIQUIDITY_PRUNE_RATIO,
        // DexScreener-calibrated), and the raise is one-way — a Jupiter/Gecko
        // reading is a different metric of the same pool (~half), so feeding it
        // in can only leave the coin's high-water mark short of the truth and
        // let a LIVE coin be pruned out of the pool: a permanent missed push,
        // the one cost worse than the gate's one-tick delay. An unjudgeable leg
        // therefore raises nothing, and the next DexScreener-served sweep of
        // the same coin records it; a comparable leg's reading still lands,
        // 0 included (a corpse's $0 LP is its identifying signal).
        const liquidity: number | undefined = liquidityIsComparable(pair)
          ? (pair.liquidity?.usd ?? 0)
          : undefined;
        const mcapRaise =
          stats.maxMcapObserved === null ||
          stats.maxMcapObserved === undefined ||
          pair.marketCap > stats.maxMcapObserved;
        const liqRaise =
          liquidity !== undefined &&
          (stats.maxLiquidityObserved === null ||
            stats.maxLiquidityObserved === undefined ||
            liquidity > stats.maxLiquidityObserved);
        if (!mcapRaise && !liqRaise) continue;
        raises.push({
          token,
          // No mcap raise → send the stored value so the CASE keeps it
          // (updateTokenMaxMcaps writes both columns unconditionally).
          mcapUsd: mcapRaise
            ? pair.marketCap
            : (stats.maxMcapObserved ?? 0),
          // A finite reading (0 included) whenever the leg is comparable;
          // omitted otherwise, so the liquidity CASE leaves the column alone —
          // the same "missing data never judges" discipline as the gate.
          liquidityUsd: liquidity,
        });
      }
      if (raises.length > 0) {
        try {
          await this.db.updateTokenMaxMcaps(raises);
          for (const r of raises) {
            const s = statsByToken.get(r.token);
            if (!s) continue;
            if (s.maxMcapObserved === null || s.maxMcapObserved === undefined || r.mcapUsd > s.maxMcapObserved)
              s.maxMcapObserved = r.mcapUsd;
            const liq = r.liquidityUsd;
            if (
              liq !== undefined &&
              (s.maxLiquidityObserved === null ||
                s.maxLiquidityObserved === undefined ||
                liq > s.maxLiquidityObserved)
            )
              s.maxLiquidityObserved = liq;
          }
        } catch (err) {
          console.error(
            "[scanner] max mcap tracking update failed:",
            err instanceof Error ? err.message : err,
          );
        }
      }

      const agedEval = { count: 0 };
      // Readings this evaluation refused as stale (see
      // SCAN_MAX_READING_AGE_MS): counted apart from the gates' own `fails`
      // so "the gates judged nothing" and "the gates rejected everything"
      // never read alike (published as diag.staleReadings below).
      const staleReadings = { count: 0 };
      // Owed coins this evaluation is about to judge (see noteDeferredCoin):
      // read as a diff of the ledger's cumulative counter, so a rebuilt
      // scanner — whose counters restart at zero — cannot skew it.
      const deferObservedBefore = this.deferredPushes.observed;
      const candidates = this.matchCoins(
        scannedProfiles,
        pairsByToken,
        statsByToken,
        chats,
        diag.fails,
        diag.rejects,
        agedEval,
        staleReadings,
        // Feed coins log into the leftover slots only — the pool slice has a
        // guaranteed share of the reject list (see rejectBudgetBeforeEval).
        // scannedProfiles = [...feedOnly, ...poolSlice]: the tail is the pool.
        //
        // `served.hot`, NOT zoneLists.hot.length (2026-10-21, caught before it
        // shipped): the cap is about the rows this tick actually EVALUATES from
        // the hot zone — poolSlice starts with served.hot of them — while
        // zoneLists.hot is the whole returned hot cohort (25 evidenced against
        // 403 near in production). Bounding the cap by the cohort would put
        // hotEndIdx past the entire pool slice, so the cap would silence near
        // and far as well, which is the starvation it exists to prevent.
        {
          feedBudgetStart: rejectBudgetBeforeEval,
          poolStartIdx: feedOnly.length,
          hotEndIdx: feedOnly.length + served.hot,
          hotLogMax: POOL_HOT_REJECT_SLOTS,
        },
      );
      diag.agedEval = agedEval.count;
      diag.staleReadings = staleReadings.count;
      diag.candidates = candidates.length;
      for (const coin of candidates) {
        const zone = poolSliceZoneByToken.get(coin.profile.tokenAddress);
        if (zone) poolZoneCandidates[zone] += 1;
      }
      diag.poolZoneCandidates = poolZoneCandidates;
      const feedTokenSet = new Set(feedOnly.map((p) => p.tokenAddress));
      diag.feedCandidates = countFeedCandidates(
        candidates.map((coin) => ({
          tokenAddress: coin.profile.tokenAddress,
          discoveredVia: coin.stats.discoveredVia,
        })),
        feedTokenSet,
      );
      diag.feedCandidatesUnique = countFeedCandidatesUnique(
        candidates.map((coin) => ({
          tokenAddress: coin.profile.tokenAddress,
          discoveredVia: coin.stats.discoveredVia,
        })),
        feedTokenSet,
      );
      // The prune's counters belong to THIS tick, so they are refreshed
      // here — the same pattern the recovery path uses for
      // deferRecovered/deferPending at its send site. The diag object is
      // built at tick start and the durable write reads it at the tail, so
      // leaving these at their start-of-tick values would push a
      // retirement into the NEXT tick's summary — which normally never
      // comes (cron ticks land on freshly recycled isolates), leaving the
      // row with the full pending list, which the next cold isolate then
      // re-seeds into its registry. Measured on the first deploy:
      // deployments of make-up coins went out every tick, agedEval moved,
      // and prunedTotal still read 0 — the rule had no way to persist.
      diag.deferObserved = this.deferredPushes.observed - deferObservedBefore;
      diag.deferPruned = this.deferredPushes.pruned;
      diag.deferPending = this.deferredPushes.pendingCount;
      let pushed = 0;
      // Group candidates by token: all the expensive per-coin lookups below
      // (supply flow, RugCheck, Birdeye, GMGN, Arkham) are token-level, so
      // they run ONCE per token per tick instead of once per (token, chat)
      // pair — the previous version re-ran every lookup for each chat
      // candidate of the same coin, doubling API spend and burning the tick
      // deadline twice as fast. Pushes still happen per chat, and a push to
      // one chat failing (Telegram error) never blocks the others: the
      // chat-aware re-eval pool keeps the coin around so the missed chat
      // gets a retry on a later scan.
      const groups = new Map<string, QualifyingCoin[]>();
      for (const coin of candidates) {
        const key = coin.profile.tokenAddress;
        const group = groups.get(key);
        if (group) group.push(coin);
        else groups.set(key, [coin]);
      }
      const candidateFunnel = diag.candidateFunnel!;
      candidateFunnel.tokens = groups.size;
      const bumpFunnel = (key: string): void => {
        candidateFunnel[key] = (candidateFunnel[key] ?? 0) + 1;
      };
      const dropCandidateGate = (reason: string): void => {
        bumpFunnel("gate");
        bumpFunnel(`gate.${reason}`);
      };
      let processedCandidates = 0;
      // Two deadlines for the candidate chain, both derived from the tick's
      // own deadline. `chainDeadline` is the hard wall for EVERYTHING that
      // must happen before the card is sent (see CANDIDATE_PUSH_RESERVE_MS);
      // `enrichDeadline` is the earlier wall used by the CARD-ONLY
      // enrichments, so decoration can never eat the tail gates
      // (CANDIDATE_GATE_TAIL_MS).
      const chainDeadline = tickDeadline - CANDIDATE_PUSH_RESERVE_MS;
      const enrichDeadline = chainDeadline - CANDIDATE_GATE_TAIL_MS;
      for (const group of groups.values()) {
        // Hard tick deadline: each token's expensive lookups (Helius up to
        // 16s + RugCheck + Birdeye) can exceed the remaining budget fast.
        // Defer the rest to the next tick — they stay in the re-evaluation
        // pool, so this only delays a push by a minute, never loses it.
        // Checked against `chainDeadline`, not the tick deadline: below it
        // the chain still has to run AND the card still has to be sent, so
        // starting a coin with less than that left only guaranteed a
        // half-processed coin cut off by the worker's race (2026-09-16:
        // `candidates: 1, pushed: 0` on every such tick).
        // SUBREQUEST FENCE (see CHAIN_SUBREQ_FLOOR): the chain is the last
        // stage of the scan that can spend the invocation's allowance, and
        // the completion flush behind it is the one call the tick cannot
        // lose. Stop STARTING coins once only that flush's own retry ladder
        // is left, and name both the fence and the coins it deferred — the
        // re-eval pool re-offers them next scan, the same trade the deadline
        // break below already makes (a tick of latency, never a lost push).
        // Without this, a heavy chain spent the tail and the runtime refused
        // the completion batch instead: the successor then backfilled
        // `previous tick died before its completion flush` with the phase
        // ladder frozen at `gate` — the chain's own entrance.
        if (subreqsLeft() <= CHAIN_SUBREQ_FLOOR) {
          this.markPhase(diag, "deferred", startedAt);
          diag.chainFloor = CHAIN_SUBREQ_FLOOR;
          diag.subreqSkip = [...(diag.subreqSkip ?? []), "chain"];
          diag.chainDeferred = candidates.length - processedCandidates;
          console.warn(
            `[scanner] subrequest floor reached with ${subreqsLeft()} left — deferring ${candidates.length - processedCandidates} candidate(s) to next tick`,
          );
          break;
        }
        if (this.abortRequested || Date.now() > chainDeadline) {
          this.markPhase(diag, "deferred", startedAt);
          console.log(
            `[scanner] chain deadline reached — deferring ${candidates.length - processedCandidates} candidate(s) to next tick`,
          );
          break;
        }
        processedCandidates += group.length;
        // Chats in this group that have not yet received this coin (per-chat
        // dedupe: a coin already pushed to one chat is still pending for the
        // others, e.g. after a failed delivery — this is the fast path that
        // skips the slow lookups when every chat already has it).
        this.markPhase(diag, "seen", startedAt);
        const unseen: QualifyingCoin[] = [];
        for (const coin of group) {
          try {
            if (await this.db.isTokenSeen(coin.chatId, coin.profile.tokenAddress)) {
              bumpFunnel("seen");
              continue;
            }
          } catch (err) {
            // Degrade to "not seen": the INSERT OR IGNORE claim inside sendTo
            // is the real duplicate guard, and an unreadable dedupe table must
            // not abort the tick with a candidate already in hand.
            diag.dbDegraded = "seen-read";
            console.error(
              "[scanner] seen-check failed — treating as unseen:",
              err instanceof Error ? err.message : err,
            );
          }
          unseen.push(coin);
        }
        if (unseen.length === 0) continue;
        const coin = unseen[0];
        // PER-CANDIDATE WALL (2026-10-22, see CANDIDATE_CHAIN_BUDGET_MS): the
        // chain's live waits are clamped to this instead of the shared
        // `chainDeadline`, so one slow upstream can only cost ITS candidate —
        // the next coin in the group still gets a window instead of being
        // deferred by a deadline the first coin already spent.
        const candidateDeadline = Math.min(
          chainDeadline,
          Date.now() + CANDIDATE_CHAIN_BUDGET_MS,
        );
        // MCAP/LP LOW-SIDE GATE (MCAP_LIQ_RATIO_MIN): a pool still holding most
        // of the supply is an exit one or two wallets can take (see the
        // helper's calibration notes). It is the FIRST thing the chain does
        // with a coin, because it is a pure computation on a pair the chain
        // already holds: `unseen.length === 0` above has already established
        // that this tick would DELIVER the coin to somebody, and nothing behind
        // this line has to be spent on one the ratio rejects. A leg that cannot
        // judge the pair (see gateLiquidityUsd) hands it 0 and fails open, like
        // every other gate here.
        //
        // WHY IT LIVES HERE AND NOT IN THE EVAL — the whole reason it moved
        // twice in one day (measured 2026-09-29): the eval runs per CHAT and
        // before the age and momentum gates, so a hit there said only "cleared
        // the market-cap band". Here it runs after the per-chat dedupe and after
        // every eval gate, so a hit means the coin would have been delivered,
        // and the reason reaches addReject — the ring that can NAME it, which
        // the eval's ring never had room to do.
        const liqRatioLow = mcapRatioLowBlockReason(
          coin.pair.marketCap,
          gateLiquidityUsd(coin.pair) ?? 0,
          this.config.mcapLiqRatioMin,
        );
        if (liqRatioLow) {
          dropCandidateGate("liqRatio");
          diag.fails.liqRatio++;
          this.addReject(diag, coin, liqRatioLow);
          console.log(
            "[scanner] blocked " +
              (coin.profile.symbol ?? coin.pair.baseToken.symbol) +
              " (市值/LP 低於 " +
              this.config.mcapLiqRatioMin +
              "x)",
          );
          continue;
        }
        // Supply-flow (rug/distribution) check — run before the expensive
        // display lookups so a flagged coin never wastes the tick. Only a
        // confirmed flag blocks the push; a pending/incomplete analysis
        // (hold/unknown) pushes anyway with the card showing 未分析.
        // DISABLED (SUPPLY_FLOW_ENABLED = "false", 2026-09-26): the read is
        // free — resolveSupplyFlow returns "unknown" before any RPC, budget
        // arithmetic or write — and the card drops the line (the call site
        // below hands renderMessage null, not false).
        this.markPhase(diag, "flow", startedAt);
        const flow = await this.resolveSupplyFlow(coin, chainDeadline);
        if (flow.status === "flagged") {
          dropCandidateGate("flow");
          diag.fails.flow++;
          this.addReject(
            diag,
            coin,
            `供應集中 ${flow.result.feeders}錢包→1接收者 (${flow.result.fedPct.toFixed(1)}%供應, 賣出${flow.result.sells}次)`,
          );
          console.log(
            `[scanner] blocked ${coin.profile.symbol ?? coin.pair.baseToken.symbol} (supply-flow distribution detected)`,
          );
          continue;
        }
        // Card-only display batch, dispatched in FRONT of the RugCheck await
        // (2026-09-26) — concurrently with the RugCheck / crime / Axiom calls
        // that follow — instead of being awaited one call at a time later in
        // the chain. The measured reasons, in the order they were found:
        //  - Serially the batch cost the SUM of its upstream round trips
        //    (~1-2.5s) while racing a single shared deadline, so whatever sat
        //    at the back of the queue started with an empty window and
        //    silently dropped off the card. Live report 2026-09-17: the
        //    Jupiter 🌱 有機度 / 1h 交易者 line stopped appearing (upstream
        //    verified healthy — the Jupiter search endpoint still returns
        //    organicScore for the same mints).
        //  - 2026-09-26, the SAME line missing again: the dispatch had slid
        //    BEHIND the RugCheck await, and that await is a live HTTP call on
        //    every tick (its freshness map is per-isolate), so the batch was
        //    being opened at ~2.0-3.0s against its own wall at +2.2s
        //    (enrichDeadline). `bestEffort` returns its fallback the moment
        //    the deadline has passed — every slot died before it started. The
        //    day's five pushes were checked against a normal host: ALL had an
        //    organicScore (55-68, label medium), so the data existed and the
        //    window did not. Opening the batch in front of the RugCheck call
        //    hands it that call's ~0.2-0.8s — the difference between "no
        //    data" and "no window".
        //  - Starting it here still overlaps it with the waits that follow, so
        //    the chain's total wall time is unchanged: same calls, same count,
        //    same deadline (enrichDeadline), only the overlap changes.
        // The batch stays AFTER the supply-flow gate and AFTER the seen-check:
        // a coin that will not push must never leave three opened calls behind
        // it (while SUPPLY_FLOW_ENABLED is false the gate is an instant
        // return, so this is the loop's own entry for every card-producing
        // candidate).
        // Nothing in the batch gates anything — GMGN's wash-trading flag is
        // judged where the batch is awaited, and each slot that misses its
        // deadline degrades to exactly the value the old code used.
        //
        // 2026-09-25 (§4.17): the batch used to hold FIVE slots, two of them
        // Birdeye's paid card lines — `resolveTraderData`
        // (/defi/v2/tokens/top_traders) and `resolveHolderCount`
        // (/defi/token_overview, 20 CU). Both numbers already ride the FREE
        // Axiom summary line when it resolves, and both lines were
        // display-only (that endpoint's own numbers feed no gate — the sniper
        // FILTER was removed long ago), so the pair was pure cost: §4.14
        // measured the card path as ≥60% of a 46K CU/month run rate against a
        // 30K free tier. They are gone, endpoints included — see
        // docs/round-trips.md §4.17 for the arithmetic and for exactly what the
        // card loses. Be plain about that last part: AXIOM_ENABLED is 0 (since
        // 2026-09-19), so the Axiom line does NOT resolve today and no card
        // prints 狙擊 / 持有人 any more. The pair comes back for free the day
        // Axiom is revived; the saving is real either way.
        const jupiterOrganic = this.jupiter;
        this.markPhase(diag, "enrich-dispatch", startedAt);
        const displayBatch = Promise.all([
          this.bestEffort(
            () => this.resolveGmgnInfo(coin),
            enrichDeadline,
            null,
          ),
          this.bestEffort(
            () => this.resolveArkhamInfo(coin),
            enrichDeadline,
            null,
          ),
        ]);
        // The 🌱 有機度 slot is opened WITH the batch but is NOT awaited by it
        // (2026-09-26): its reading is late-bound to the card below. The
        // batch's wall (enrichDeadline, tick start + 2.2s) is where the chain
        // usually STARTS rather than where it can finish — live `seen` stamps
        // land at 1.4-2.5s and the seen-check itself is a read — and the
        // Jupiter client spaces its own calls 500ms apart, so an AWAITED
        // organic call was cut before it could answer even after the batch's
        // dispatch moved in front of RugCheck (operator report: roon, msgId
        // 5384). Nothing here gates anything — the line is display-only — so
        // the card reads whatever landed by render time: same call, same
        // count, same fallback (null → the line is hidden), and no wait added
        // anywhere. Its wall is the tick deadline because it blocks nobody.
        diag.organicCards += 1;
        // THIS card's read outcome, per card: the client's own cardReadNote()
        // is last-call-wins across coins, so two reads in flight would stamp
        // the wrong reason on the wrong card. The delivery audit reads this
        // box (see cardOrganicAudit), which is what makes "this card had no
        // 有機度, why" answerable after the fact.
        let organicNote: JupCardReadNote | null = null;
        // The read ITSELF, held apart from the racing slot below: bestEffort
        // stops WAITING at tickDeadline, but the promise it raced keeps going —
        // and that late arrival is what the card's line is appended from (see
        // appendLateOrganicLine). One call, unchanged: the thunk below hands
        // this same promise back to bestEffort.
        // The card's OWN wall, computed once and used twice: it is handed to
        // the read below (so its 429 wait is bounded by what the card can
        // actually wait for) and to the send gate's hold (see
        // organicCardReadWall). Same instant, so the two decisions cannot
        // disagree — the 2026-10-20 cards were read against a 15s wall while
        // the card held only 1.2s, and the reading landed between them.
        const organicReadWall = organicCardReadWall(startedAt);
        const organicRead = jupiterOrganic
          ? jupiterOrganic.fetchOrganicScore(
              coin.stats.token,
              // The read's OWN outcome (see JupCardReadNote): the reason a
              // card lost its line, on the tick summary, so "many cards
              // have no 有機度" becomes a reading ("3 reads, 1 landed,
              // why: backoff") instead of a guess. Written from the
              // callback rather than read back from the client, because
              // two coins' reads can overlap and the last-settled note is
              // not necessarily this card's.
              (note) => {
                organicNote = note;
                diag.organicWhy = note.why;
                diag.organicMs = note.ms;
                diag.organicStatus = note.status;
                if (note.retried) diag.organicRetried += 1;
                if (note.waited) diag.organicWaited += 1;
                if (!note.landed) diag.organicNoLine += 1;
              },
              // The read's wall: the card's own hold deadline (see
              // organicCardReadWall), capped by JUP_CARD_READ_WALL_MS so the
              // read never outlives the invocation it was opened in. The third
              // argument is the only input to ONE decision — may a 429 pause
              // be waited out for a second attempt (pause <=
              // JUP_RATE_LIMIT_WAIT_MAX_MS AND room > pause + 750ms) — and
              // since the line can now be appended AFTER the card, the wall
              // that decision reads may outlive the push path it used to
              // protect. Measured 2026-10-17: the advertised reset lands in
              // the 1-10s band, and the chain's wall (tick start + 6.5s)
              // refused everything past ~3.75s — every card in that day's
              // audit was `why:"backoff"`, `waited:false`.
              //
              // BOUNDED BY THE HOLD (2026-10-20): a pause the card can no
              // longer wait for must not be waited out either, or the reading
              // resolves onto an already-sent card and the edit prints a score
              // the gate should have blocked.
              Math.min(Date.now() + JUP_CARD_READ_WALL_MS, organicReadWall),
            )
          : null;
        const organicSlot = this.bestEffort(
          organicRead ? () => organicRead : null,
          // The chain's wall still bounds WHAT THE TICK IS OFFERED (the early
          // gate await below reads this same slot): the reading has to be in
          // hand by then for the gates to judge it, and a late one is handled
          // by the append, not by holding the tick open.
          tickDeadline,
          null,
        );
        const organicBox: { value: Awaited<typeof organicSlot> } = { value: null };
        void organicSlot.then((v) => {
          organicBox.value = v;
          if (v) diag.organic++;
        });
        // The raw read's own answer, held WITHOUT the tick wall: `organicSlot`
        // is bestEffort's race and resolves to null at tickDeadline even when
        // the request keeps going, so the box above cannot answer "did the
        // reading land before the claim?" — this one can. It feeds ONLY the
        // post-claim refresh (see the claim branch); `diag.organic` keeps its
        // old meaning (a reading the tick itself could use).
        const organicLateBox: { value: JupOrganicReading | null } = { value: null };
        if (organicRead !== null) {
          void organicRead.then(
            (v) => {
              if (v !== null) organicLateBox.value = v;
            },
            () => {
              /* a failed read is the note's business, not the card's */
            },
          );
        }
        // The second read the late append may spend (see
        // appendLateOrganicLine's `retry`): built HERE, where the client's
        // presence is known, and carrying the retry's own wall. Created
        // eagerly but never CALLED unless the first sweep produced nothing
        // printable — a thunk, not a request.
        const organicRetry = jupiterOrganic
          ? () =>
              jupiterOrganic.fetchOrganicScore(
                coin.stats.token,
                undefined,
                Date.now() + ORGANIC_LATE_RETRY_WALL_MS,
              )
          : undefined;
        // Bundler + top-10 holder share is resolved for the message card but
        // no longer filters — those filters were removed, so coins push even
        // when the RugCheck report is not ready yet (the card shows 未检测).
        // From here to the Flurry gate every step is a live network call and
        // they are awaited SERIALLY, so the chain — not the front phases — is
        // what the tick race actually cuts. Each step now races the chain
        // deadline with the exact value its resolver returns when the
        // upstream fails, so a miss degrades the card ("未检测" / "—") and
        // never the push. See bestEffort().
        this.markPhase(diag, "rugcheck", startedAt);
        const rugcheck = await this.bestEffort(
          () => this.resolveRugcheckData(coin, candidateDeadline),
          candidateDeadline,
          {
            // The resolver's own cache, so a deadline miss still renders
            // whatever RugCheck already told us about this coin.
            bundlerPct: coin.stats.rugcheckBundlerPct,
            top10Pct: coin.stats.rugcheckTop10Pct,
            creator: this.rugcheckCreator.get(coin.stats.token) ?? null,
          },
        );

        // Crime-wallet check: the coin's creator (RugCheck) and top holder
        // owner wallets are matched against the community blocklist. A hit
        // is a warning (flagged on the card) unless CRIME_WALLETS_BLOCK
        // turns it into a push blocker.
        const crimeClient = this.crimeWallets;
        this.markPhase(diag, "crime", startedAt);
        const crime = await this.bestEffort<CrimeCheckResult>(
          crimeClient
            ? () =>
                crimeClient.checkToken(
                  coin.stats.token,
                  rugcheck.creator,
                  this.helius,
                  {
                    checkHolders: this.config.crimeWallets.checkHolders,
                    holderTopN: this.config.crimeWallets.holderTopN,
                  },
                )
            : null,
          candidateDeadline,
          {
            // A deadline miss fails OPEN — the same stance this check already
            // ships with (a missing/stale blocklist must never silence the
            // bot). The holder list it would have resolved is simply absent
            // from the wallet analysis below.
            hit: false,
            creatorHit: false,
            holderHits: [],
            checkedHolders: 0,
            loaded: false,
            holders: [],
          },
        );
        if (crime.hit) diag.crime++;
        if (this.config.crimeWallets.block && crime.hit) {
          dropCandidateGate("crime");
          diag.fails.crime++;
          this.addReject(
            diag,
            coin,
            crime.creatorHit
              ? "Creator 在犯罪錢包名單（crimewallets）"
              : `${crime.holderHits.length} 個持有人錢包在犯罪錢包名單`,
          );
          console.log(
            `[scanner] blocked ${coin.profile.symbol ?? coin.pair.baseToken.symbol} (crime-wallet match)`,
          );
          continue;
        }
        // Axiom token-info — one API call feeds BOTH the bot-users push
        // gate and the card summary line (Top 10 | 持有人 | Pro | Dev | …).
        // Runs FIRST among the enrichments so a gate reject saves the
        // Birdeye/GMGN/Arkham/Jupiter/wallet budget entirely. Missing data
        // (session down, no pair address) never judges and hides the card
        // line instead — a dead session must not silence the bot.
        const axiom = this.axiom;
        const axiomPair = coin.pair.pairAddress;
        this.markPhase(diag, "axiom", startedAt);
        const axiomInfo = await this.bestEffort(
          axiom && axiomPair
            ? () => this.resolveAxiomTokenInfo(axiomPair)
            : null,
          candidateDeadline,
          null,
        );
        if (this.config.axiomMinBotUsers > 0) {
          const botReason = botUsersBlockReason(
            axiomInfo?.numBotUsers ?? null,
            this.config.axiomMinBotUsers,
          );
          if (botReason) {
            dropCandidateGate("botUsers");
            diag.fails.other++;
            this.addReject(diag, coin, botReason);
            console.log(
              `[scanner] blocked ${coin.profile.symbol ?? coin.pair.baseToken.symbol} (axiom bot-users below floor)`,
            );
            continue;
          }
        }
        // Await the display batch dispatched above (it has been running
        // concurrently with the crime check and the Axiom token-info), then
        // judge the one thing in it that can block a push. Every slot left is
        // display-only, so a coin pushes even when one is missing and the card
        // simply omits its line (§4.17 — the two Birdeye slots, and with them
        // their lines, were removed outright).
        this.markPhase(diag, "enrich-await", startedAt);
        const [gmgn, arkham] = await displayBatch;
        if (arkham) diag.arkham++;
        // organic has no counter line here: its late-bound slot (see above)
        // owns the increment, so a reading that has not landed yet can never
        // be counted as "this tick had one". The two JUPITER push gates below
        // (audit.isSus and the organic-score floor) are the readers that DO
        // await that slot — one shared await, see the note there; the slot,
        // not this line, still owns the counter.
        if (
          this.gmgn &&
          this.config.gmgnBlockWashTrading &&
          gmgn?.isWashTrading === true
        ) {
          dropCandidateGate("gmgn");
          diag.fails.other++;
          this.addReject(diag, coin, "GMGN 標記為 wash trading");
          console.log(
            `[scanner] blocked ${coin.profile.symbol ?? coin.pair.baseToken.symbol} (GMGN wash-trading flag)`,
          );
          continue;
        }
        // Jupiter suspicion gate (audit.isSus) — the only vendor-supplied
        // suspicion flag this bot has, and FREE: it rides the payload the 🌱
        // 有機度 slot above already fetched for the card, so this gate adds no
        // request, no key and no provider. Absent flag = not flagged = pass
        // (Jupiter sets the field only when it has flagged the token).
        //
        // It AWAITS that slot, which is a deliberate change to a slot whose
        // contract was strictly display-only: the flag is a reason NOT to
        // push, so it has to be read BEFORE the send. The wait is bounded by
        // chainDeadline (never the push reserve) and the call was dispatched in
        // front of RugCheck, so the whole serial chain behind it (RugCheck +
        // crime + Axiom + the display batch) has already given it its window; a
        // slot that still misses degrades to null and the coin pushes, which is
        // the fail-open every other gate uses.
        //
        // Sited before the wallet analysis and the Flurry gate on purpose: a
        // flagged coin then saves the chain's two most expensive legs.
        //
        // The ORGANIC-SCORE gate (ORGANIC_MIN_SCORE) and the 1h-trader
        // ceiling (ORGANIC_MAX_TRADERS_H1) read the SAME awaited reading —
        // one await, three judgements — so they also cost nothing extra and
        // also block in front of the expensive legs. Awaited only when one of
        // the gates is on, so a configuration with all of them off still never
        // waits here (the slot stays purely display-bound, as it was).
        // Any of the three Jupiter gates armed? Both the early await and the
        // send gate's hold key off this ONE value, so "a gate that must see the
        // reading" and "a card that waits for it" can never disagree — the
        // 2026-10-20 cards shipped because the card held 1.2s while the gate's
        // only reading landed a beat later (see ORGANIC_CARD_GATE_HOLD_MS).
        const jupGatesOn =
          this.config.jupSusBlock ||
          this.config.organicMinScore > 0 ||
          this.config.organicMaxTradersH1 > 0;
        // The gate's own wait is shorter than the candidate wall: a reading
        // that has not landed by here is waiting out a free-tier window, and
        // the send gate's hold is the place that judgement can still land.
        const organicGateDeadline = Math.min(
          candidateDeadline,
          Date.now() + ORGANIC_GATE_WAIT_MS,
        );
        const jupReading = jupGatesOn
          ? await this.bestEffort(() => organicSlot, organicGateDeadline, null)
          : null;
        // The LEG-SAVING pass of the two Jupiter gates (see
        // jupiterGatesBlocked — the same judgement runs again at the render,
        // because this wait is chain-clamped while the reading is late-bound
        // and the card reads it seconds later). A null reading here — the
        // slot had not landed when the window ran out, or both gates are off
        // — fails open, as documented.
        if (this.jupiterGatesBlocked(diag, coin, jupReading)) {
          dropCandidateGate("jupiter");
          continue;
        }
        // Wallet analysis — creator profile (age + serial-launcher create
        // count), top-holder wallet ages and cross-coin holder clustering.
        // Runs only for coins that pass every block gate (its pushed_holders
        // rows feed the clustering, so blocked coins must not pollute it).
        // Reuses the crime check's resolved holders (no extra RPC for the
        // holder list itself); each unique wallet costs one cached Helius
        // call inside a hard budget, so a slow RPC degrades the card, never
        // the push.
        const analyzer = this.walletAnalyzer;
        this.markPhase(diag, "wallets", startedAt);
        const wallet = await this.bestEffort(
          analyzer
            ? () =>
                analyzer.analyze({
                  token: coin.stats.token,
                  creator: rugcheck.creator,
                  holders: crime.holders,
                  crime,
                  // Clamp the analyzer's serial-RPC budget to THIS
                  // candidate's wall (not the shared chain deadline): an
                  // unclamped 8s wallet walk could outlive the tick race on
                  // heavy ticks, pushing the completion flush past
                  // Cloudflare's invocation kill (the dead-tick shape) — and,
                  // with only the shared deadline to race, the first coin's
                  // walk could spend the window the next candidate needed.
                  deadline: candidateDeadline,
                })
            : null,
          candidateDeadline,
          null,
        );
        if (wallet?.ok) diag.walletAnalysis++;
        // Insider self-pump gate: top holders almost all brand-new wallets
        // (the Cheems shape — 8/8 fresh). Runs after analysis so the data is
        // already in hand; no extra API cost.
        const newWalletReason = newWalletBlockReason(
          wallet?.holders.checked ?? 0,
          wallet?.holders.newWallets ?? 0,
          this.config.walletNewRatioMax,
          this.config.walletNewMinChecked,
        );
        if (newWalletReason) {
          dropCandidateGate("newWallet");
          diag.fails.other++;
          this.addReject(diag, coin, newWalletReason);
          console.log(
            `[scanner] blocked ${coin.profile.symbol ?? coin.pair.baseToken.symbol} (new-wallet concentration)`,
          );
          continue;
        }
        // Dispersed-float gate: LP-excluded top-10 concentration below the
        // configured floor (the MCGA shape — 2.2%). RugCheck data already in
        // hand; no extra API cost.
        // Concentration gate: LP-excluded top-10 must sit in a healthy band —
        // not dispersed (MCGA shape) nor cartel-locked (>90%). RugCheck data
        // already in hand; no extra API cost.
        const top10Reason = top10MinBlockReason(
          rugcheck.top10Pct,
          this.config.top10PctMin,
          this.config.top10PctMax,
        );
        if (top10Reason) {
          dropCandidateGate("top10");
          diag.fails.other++;
          this.addReject(diag, coin, top10Reason);
          console.log(
            `[scanner] blocked ${coin.profile.symbol ?? coin.pair.baseToken.symbol} (top10 out of band)`,
          );
          continue;
        }
        // Flurry launch forensics — deploy-slot bundle + funding-lineage
        // check. Deliberately the LAST gate: it only runs on coins that
        // passed every other gate (so its Helius spend tracks coins about
        // to be pushed, not all candidates), and a bundled coin blocked
        // here costs one extra envelope before the verdict is cached per
        // mint (0 RPC on re-sweeps). Fail-open: non-pump mints, RPC errors
        // and budget exhaustion all pass without blocking.
        // Deadline is capped to min(tickDeadline, now+FLURRY_ANALYZE_CAP_MS):
        // analyze() waits up to its deadline for a hung RPC (the clamp race),
        // so an unclamped wait could stall the tick for the full remainder
        // and delay the completion flush past the invocation kill.
        const flurryClient = this.flurry;
        this.markPhase(diag, "flurry", startedAt);
        const flurryOut = await this.bestEffort<FlurryOutcome>(
          flurryClient
            ? () =>
                flurryClient.analyze(
                  coin.stats.token,
                  Math.min(candidateDeadline, Date.now() + FLURRY_ANALYZE_CAP_MS),
                )
            : null,
          candidateDeadline,
          { status: "skip" },
        );
        const flurryReport =
          flurryOut.status === "report" ? flurryOut.report : null;
        if (flurryReport) diag.flurryAnalyzed++;
        if (flurryReport?.bundled && this.config.flurry.blockBundles) {
          dropCandidateGate("flurry");
          diag.fails.flurry++;
          this.addReject(diag, coin, flurryBlockReason(flurryReport)!);
          console.log(
            `[scanner] blocked ${coin.profile.symbol ?? coin.pair.baseToken.symbol} (deploy-slot bundle)`,
          );
          continue;
        }
        // Live trade-mode read (once per token): /setmode flips apply to the
        // very next card. Buy button renders in manual mode; sell buttons in
        // any non-off mode (in auto the coin was already bought — exits are
        // what matter).
        this.markPhase(diag, "render", startedAt);
        const tradeMode = this.trade
          ? await this.trade.effectiveMode()
          : "off";
        // LAST-CALL Jupiter judgement (see jupiterGatesBlocked): the reading
        // is late-bound, so between the early gate and this card a
        // slow-but-successful fetch can land — and the card would then PRINT
        // a reading no gate ever judged (live 2026-10-01: JANE pushed with
        // `有機度 0.0（low）` on a 7_458ms tick). The snapshot is taken AFTER
        // the last await in front of the card (the trade-mode read above):
        // the box is written from a `.then` microtask, so an await anywhere
        // between a judgement and `renderMessage` can hand the card a reading
        // that judgement never saw. One snapshot, one verdict, one card — and
        // a box still holding null keeps the documented fail-open.
        const organicReading = organicBox.value;
        if (this.jupiterGatesBlocked(diag, coin, organicReading)) {
          dropCandidateGate("jupiter");
          continue;
        }
        const tokenAddress = coin.pair.baseToken.address;
        /**
         * The card's own render, as a function of its 有機度 reading — ONE
         * call site, so the edit that appends a late line cannot drift from
         * the message that was sent (see appendLateOrganicLine).
         */
        const renderCard = (organic: JupOrganicReading | null): string =>
          renderMessage(
            coin,
            rugcheck.bundlerPct,
            rugcheck.top10Pct,
            // null (not false) while the check is disabled: the card HIDES the
            // 供應流 line instead of printing an idle "未分析" on every push.
            this.config.supplyFlow.enabled ? flow.status === "clean" : null,
            rugcheck.creator,
            gmgn,
            arkham,
            crime,
            wallet,
            // The late-bound reading (see organicSlot): the very snapshot the
            // gate above judged — or null → the line is hidden.
            organic,
            axiomInfo,
            // null = forensics disabled → line hidden; { report: null } =
            // configured but nothing to report (non-pump mint / skip).
            this.flurry ? { report: flurryReport } : null,
          );
        let message = renderCard(organicReading);
        /**
         * The reading the NEXT send will actually print. It starts as the
         * pre-claim snapshot and is refreshed once more after the claim (see
         * the claim branch): a reading that lands inside that D1 round trip
         * must reach the card the operator receives, not only the post-push
         * edit. `organicReading` stays the pre-claim snapshot on purpose — it
         * is what `jupiterGatesBlocked` judged before a claim existed.
         */
        let cardReading = organicReading;
        /** The reading the Jupiter gates have already judged for this coin. */
        let judgedReading = organicReading;
        /** Set when the post-claim refresh produced a blocking verdict. */
        let cardBlocked = false;
        const sendTo = async (c: QualifyingCoin): Promise<void> => {
          if (cardBlocked) return;
          const deferCard = (why: string): void => {
            diag.cardSendDeferred = (diag.cardSendDeferred ?? 0) + 1;
            this.cardSendDeferredTotal += 1;
            diag.cardSendDeferredTotal = this.cardSendDeferredTotal;
            // The coin is re-pushed by a LATER tick's runOnce, so only the
            // cross-tick ledger can show whether that make-up send happened.
            this.deferredPushes.defer(c.profile.tokenAddress, Date.now());
            diag.deferPending = this.deferredPushes.pendingCount;
            console.log(
              `[scanner] initial card deferred (${why}): ${c.profile.symbol ?? c.profile.tokenAddress}`,
            );
          };
          // Atomic claim BEFORE sending: overlapping isolates can both pass
          // the isTokenSeen check-then-act window above, but only one wins
          // this INSERT OR IGNORE — duplicate cards (e.g. double TRILLY)
          // are impossible at the storage layer.
          // A tick with no slice left never reaches the claim: the claim and
          // the delivery audit are both written before the send and neither
          // is retried, so a send that cannot finish loses the card — and
          // holding the tick open past its race window also loses the tick's
          // flush. The room checked here covers the CLAIM as well as the send
          // (see CARD_CLAIM_BUDGET_MS), because the claim is a round trip with
          // a cap larger than a late tick's tail. Deferring touches nothing
          // (no claim, no audit, no failure record) and the re-eval pool
          // re-pushes the coin on the next tick.
          const claimDeadline = cardClaimDeadline(startedAt, Date.now());
          if (claimDeadline === null) {
            deferCard("no slice left for the claim plus the send");
            return;
          }
          this.markPhase(diag, "send:claim", startedAt);
          // Bounded, and self-releasing if abandoned (see boundClaim).
          const claimed = await boundClaim(
            this.db.claimTokenPush(c.chatId, c.profile.tokenAddress),
            claimDeadline - Date.now(),
            () => this.db.unclaimTokenPush(c.chatId, c.profile.tokenAddress),
          );
          if (claimed === null) {
            deferCard("claim exceeded its slice");
            return;
          }
          if (!claimed) {
            bumpFunnel("claimLost");
            return;
          }
          // The claim's round trip comes out of the same slice, so the
          // deadline is re-read after it: a slice that has gone in the
          // meantime gives the claim back instead of burning a zero-length
          // send (and a false delivery-failure record) on it.
          const sendDeadline = cardSendDeadline(startedAt, Date.now());
          if (sendDeadline === null) {
            try {
              await this.db.unclaimTokenPush(c.chatId, c.profile.tokenAddress);
            } catch {
              /* best-effort */
            }
            deferCard("claim round trip used the whole slice");
            return;
          }
          // THE SECOND SNAPSHOT — AFTER THE CLAIM (2026-10-19). The first
          // snapshot is taken before the claim because the gates must judge
          // before a claim exists, but the claim is a D1 round trip and the
          // read runs in the background: live FAUCET (2026-10-19 07:16:55Z)
          // landed between the render and the send, shipped without its line,
          // and only got it through the post-push edit. This reads the RAW
          // promise's answer (organicLateBox — NOT organicSlot, which resolves
          // to null at the tick wall), and if it changed the card is judged
          // and re-rendered here: a reading a gate has not seen must never be
          // printed. A blocking verdict releases the claim and sends nothing —
          // the one thing a late reading must still be able to do.
          const latestReading = organicLateBox.value;
          if (latestReading !== null && latestReading !== judgedReading) {
            judgedReading = latestReading;
            if (this.jupiterGatesBlocked(diag, coin, latestReading)) {
              dropCandidateGate("jupiterLate");
              cardBlocked = true;
              try {
                await this.db.unclaimTokenPush(c.chatId, c.profile.tokenAddress);
              } catch {
                /* best-effort — the re-eval pool still owns the coin */
              }
              return;
            }
            cardReading = latestReading;
            message = renderCard(latestReading);
          }
          // HOLD THE CARD FOR A READING THAT IS ALREADY ARRIVING (2026-10-19,
          // widened 2026-10-20). The snapshot above is free (it reads a box),
          // so a read that lands a few hundred ms after it — the common
          // 429-window shape, see ORGANIC_CARD_READ_GRACE_MS — still misses the
          // first message and is left to the post-push edit, which the
          // notification never shows. The first version of this wait stopped at
          // a fixed 1.2s and three cards shipped with readings that arrived a
          // beat later (packs 48.1, NS 44.6, ChatGBT 0 — all under the 55
          // floor): the gate was never consulted, and the edit then printed a
          // failing score on a card that could no longer be stopped. The hold
          // now runs until `organicReadWall` — the very deadline the read was
          // handed — so a reading that exists in time is ALWAYS judged before
          // the first message, and a pause the read refuses is one the card
          // would not have waited for anyway.
          //
          // It waits on the RAW promise (not the slot, which resolves to null
          // at the tick wall) and then does the same work as the snapshot
          // above: judge the reading, render it, and release the claim instead
          // of sending if it blocks. The send's own deadline is moved by the
          // time actually waited, so the card keeps its slice; the wait + send
          // is capped at the read wall plus CARD_SEND_MIN_MS.
          let effectiveSendDeadline = sendDeadline;
          if (cardReading === null && organicRead !== null) {
            // Gated: hold to the read's own wall, so any reading the read
            // decided to wait for is judged before the first message. Display
            // only: keep the short grace (a slow line is not worth seconds).
            // The gate state is read HERE rather than reusing the flag the
            // early await used: it is the moment the reading will be judged,
            // and the two questions (`await the slot?`, `hold the card?`) must
            // both answer to the config as it stands.
            const holdGatesOn =
              this.config.jupSusBlock ||
              this.config.organicMinScore > 0 ||
              this.config.organicMaxTradersH1 > 0;
            const holdWall = holdGatesOn
              ? organicReadWall
              : Math.min(
                  organicReadWall,
                  Date.now() + ORGANIC_CARD_READ_GRACE_MS,
                );
            const grace = organicCardGraceMs(
              Date.now(),
              sendDeadline,
              holdWall,
            );
            if (grace > 0) {
              this.markPhase(diag, "send:organic-wait", startedAt);
              const waitStartedAt = Date.now();
              let graceTimer: ReturnType<typeof setTimeout> | undefined;
              const arrived = await Promise.race([
                organicRead.catch(() => null),
                new Promise<null>((resolve) => {
                  graceTimer = setTimeout(() => resolve(null), grace);
                }),
              ]);
              if (graceTimer !== undefined) clearTimeout(graceTimer);
              // The send keeps what cardSendDeadline gave it: the wait moves
              // its deadline, it does not eat the slice. The cap is the hold
              // wall plus the same CARD_SEND_MIN_MS reserve that wall leaves
              // (see organicCardReadWall), so a wait that runs to the wall
              // still leaves the send its minimum slice. max() keeps an early
              // card's original deadline when the display-only hold is short.
              effectiveSendDeadline = Math.max(
                sendDeadline,
                Math.min(
                  holdWall + CARD_SEND_MIN_MS,
                  sendDeadline + (Date.now() - waitStartedAt),
                ),
              );
              if (arrived !== null && arrived !== judgedReading) {
                judgedReading = arrived;
                if (this.jupiterGatesBlocked(diag, coin, arrived)) {
                  dropCandidateGate("jupiterLate");
                  cardBlocked = true;
                  try {
                    await this.db.unclaimTokenPush(
                      c.chatId,
                      c.profile.tokenAddress,
                    );
                  } catch {
                    /* best-effort — the re-eval pool still owns the coin */
                  }
                  return;
                }
                cardReading = arrived;
                message = renderCard(arrived);
              }
            }
          }
          try {
            // THREE-STATE SEND (2026-10-11 — the landed half of "Patch 2／4"
            // in docs/scan-completion-loss.md § "(A) cut → unclaim → re-eval
            // 重推"). The two-state version read EVERY non-delivery as a
            // failure: `bestEffort` returns `null` both when Telegram REJECTED
            // the card and when the tick merely stopped WAITING for a request
            // that is still in flight — and the second case then released the
            // claim, so the next tick pushed the same coin again while the
            // first card was already on its way. Live 2026-10-11: ALON arrived
            // three times, the two extra cards with no audit row at all
            // (msgIds 11467/11468 in the gap before the recorded 11469).
            //
            // The promise is started ONCE, here, so the background chain below
            // watches the very request the race gave up on. `settled` never
            // rejects: a rejection is a FACT ("Telegram said no") while the
            // timeout is the ABSENCE of one, and not conflating the two is the
            // whole fix.
            this.markPhase(diag, "send:telegram", startedAt);
            // Built ONCE so the edit below carries the same buttons the card
            // was sent with (an edit without reply_markup drops them).
            const cardKeyboard = {
              inline_keyboard: tradeKeyboard(
                tokenAddress,
                this.trade ? this.trade.buySizeLabel : "",
                tradeMode,
                { modeSwitch: Boolean(this.trade), unwatch: true },
              ),
            };
            const inFlight = this.bot.api.sendMessage(c.chatId, message, {
              reply_markup: cardKeyboard,
            });
            const settled = inFlight.then(
              (m) => ({ status: "sent" as const, message: m }),
              (err: unknown) => ({ status: "failed" as const, error: err }),
            );
            let cutTimer: ReturnType<typeof setTimeout> | null = null;
            const abandoned = new Promise<{ status: "abandoned" }>((resolve) => {
              cutTimer = setTimeout(
                () => resolve({ status: "abandoned" }),
                Math.max(0, effectiveSendDeadline - Date.now()),
              );
            });
            const raced = await Promise.race([settled, abandoned]);
            // Cleared either way: a pending timer would hold this isolate's
            // request open past the tick that no longer waits for it.
            if (cutTimer !== null) clearTimeout(cutTimer);
            // The never-miss rule as ONE tested function (deferrallog):
            //   sent      → audit it (hard proof of delivery)
            //   failed    → release the claim, surface the failure (the catch
            //               below — a rejected card was NOT delivered)
            //   abandoned → KEEP the claim, record the unknown delivery
            //               durably, watch the request to a conclusion
            const plan = cardSendDisposition(raced.status);
            if (plan.throwFailure) {
              // The ORIGINAL error rides out, so /debug/chats keeps Telegram's
              // own code + description and the transient retry below still
              // recognises a 429/5xx.
              throw raced.status === "failed" && raced.error instanceof Error
                ? raced.error
                : new Error(
                    `initial-card send failed (Telegram did not accept it — the card was NOT delivered)`,
                  );
            }
            const symbol = c.profile.symbol ?? c.pair.baseToken.symbol ?? null;
            // Delivery audit: Telegram returned a message_id, so the card left
            // us and was accepted. Recording it lets a later "never got the
            // first card" report be answered with hard evidence.
            const auditDelivery = async (messageId: number): Promise<void> => {
              try {
                await this.db.recordPushDelivery({
                  chatId: c.chatId,
                  token: c.profile.tokenAddress,
                  symbol,
                  messageId,
                  mcapAtPush: c.pair.marketCap,
                  kind: "initial",
                  // One row per card: the exact reading that card printed, the
                  // trader count its 1h ceiling would have judged, and why
                  // there is no line (or `late` = the read landed after the
                  // card). See db.PushAuditOrganic.
                  organic: cardOrganicAudit(cardReading, organicNote),
                });
              } catch {
                /* audit is best-effort */
              }
            };
            if (plan.audit && raced.status === "sent") {
              await auditDelivery(Number(raced.message.message_id ?? 0));
            }
            // THE LATE LINE (2026-10-17, operator report: first-push cards
            // still shipping without 有機度). The card rendered from the box,
            // and the read that owes the line is still in flight — its wall
            // now outlives the tick on purpose (JUP_CARD_READ_WALL_MS).
            // Nothing waits for it here: the append is a background task
            // handed to the tick's waitUntil (see appendLateOrganicLine), so
            // it delays neither this card nor the next one, and the operator
            // gets the number seconds later instead of never.
            if (
              plan.audit &&
              raced.status === "sent" &&
              organicRead !== null &&
              cardReading === null
            ) {
              this.appendLateOrganicLine({
                chatId: c.chatId,
                messageId: Number(raced.message.message_id ?? 0),
                reading: organicRead,
                render: renderCard,
                replyMarkup: cardKeyboard,
                // THE SECOND READ (2026-10-19): the same call the card made,
                // with the retry's own wall (ORGANIC_LATE_RETRY_WALL_MS — long
                // enough to pay a 429 pause the client will wait out). It runs
                // only when the first sweep produced nothing printable (`retry`
                // is never reached otherwise), so a card that already has its
                // line costs exactly what it did before.
                retry: organicRetry,
              });
            }
            if (plan.recordUnconfirmed) {
              // ABANDONED. The request is still in flight, so the card may
              // already be in the chat: KEEP the claim — it is the only thing
              // stopping the re-eval pool from sending a second card — and
              // record the send durably, so the worker's tick-tail settle can
              // release it if nothing ever proves delivery. The audit ring gets
              // NOTHING here: an entry means Telegram ACCEPTED a card.
              diag.cardSendAbandoned = (diag.cardSendAbandoned ?? 0) + 1;
              this.cardSendAbandonedTotal += 1;
              diag.cardSendAbandonedTotal = this.cardSendAbandonedTotal;
              // The record is what LATER RELEASES the claim, so it is not
              // best-effort any more (2026-10-11, fail-open): a claim with no
              // record has nothing that can ever settle it — seen_tokens has no
              // prune and no expiry, so the coin would be withheld from that
              // chat FOREVER, i.e. a lost card, the one outcome the never-miss
              // rule forbids. If the write does not land, give the claim back
              // right here and accept at most one duplicate, minutes late.
              const recorded = await this.recordUnconfirmedCardSend(c).then(
                () => true,
                () => false,
              );
              if (!recorded) {
                try {
                  await this.db.unclaimTokenPush(c.chatId, c.profile.tokenAddress);
                } catch {
                  // Both writes failing is the DB in trouble, and this isolate
                  // can do no more: name the coin, because a claim left behind
                  // WITH no record is otherwise invisible (no ring row, and
                  // `seen_tokens` is only a gate).
                  console.error(
                    `[scanner] abandoned card for ${symbol ?? c.chatId} could not be recorded AND its claim could not be released — it stays withheld; unclaim ${c.profile.tokenAddress} for this chat by hand`,
                  );
                }
              }
              // Settle in the background: the tick is over either way. A late
              // success AUDITS the card (the settle below then keeps the claim
              // and NOTHING is ever re-pushed); a late rejection RELEASES the
              // claim (the never-miss half, and Telegram's answer is proof the
              // card was not delivered); an isolate that dies before either is
              // exactly what the durable record is for — the worker's tick-tail
              // settle releases it after UNCONFIRMED_CARD_GRACE_MS.
              void settled
                .then(async (r) => {
                  if (r.status === "sent") {
                    // The card DID arrive, so the follow-ups it is owed start
                    // here (the same enrollment the foreground path runs — one
                    // call site, see enrollTracking), and the audit is the proof
                    // the deferral guard and the heal gate both read.
                    await auditDelivery(Number(r.message.message_id ?? 0));
                    await this.enrollTracking(c);
                  } else if (recorded) {
                    // Only while THIS claim is still ours: with a record, the
                    // claim is held and a late rejection releases it. Without
                    // one the claim was already given back above, and a second
                    // release could delete a claim a later re-push has since
                    // taken — which would put a SECOND card in flight off one
                    // abandoned send (the ordering rule the worker's settle
                    // documents for its own release).
                    try {
                      await this.db.unclaimTokenPush(
                        c.chatId,
                        c.profile.tokenAddress,
                      );
                    } catch {
                      /* best-effort — the settle releases it after the grace */
                    }
                  }
                  if (recorded) {
                    await this.clearUnconfirmedCardSend(
                      c.chatId,
                      c.profile.tokenAddress,
                    ).catch(() => {
                      /* best-effort — the worker's settle drops it on proof */
                    });
                  }
                })
                .catch(() => {
                  /* the worker's settle resolves whatever this isolate cannot */
                });
              return;
            }
          } catch (err) {
            // A REJECTED send is a FACT (Telegram answered with an error), so
            // the claim goes back: the caller's failure handling + the
            // chat-aware re-eval pool retry on a later scan. An ABANDONED send
            // never reaches this catch — it keeps the claim and returns above.
            try {
              await this.db.unclaimTokenPush(c.chatId, c.profile.tokenAddress);
            } catch {
              /* best-effort */
            }
            throw err;
          }
          // A deferred coin that reaches the send IS the make-up push the
          // deferral promised (see DeferredPushLedger).
          if (this.deferredPushes.recover(c.profile.tokenAddress)) {
            diag.deferRecovered = this.deferredPushes.recovered;
            diag.deferPending = this.deferredPushes.pendingCount;
          }
          pushed++;
          {
            const zone = poolSliceZoneByToken.get(c.profile.tokenAddress);
            if (zone) poolZonePushed[zone] += 1;
          }
          if (feedTokenSet.has(c.profile.tokenAddress)) {
            const source = c.stats.discoveredVia || "legacy";
            const feedPushes = diag.feedPushes!;
            feedPushes[source] = (feedPushes[source] ?? 0) + 1;
          }
          // Start post-push tracking (🚀/⚠️/💀 follow-ups). Best-effort and
          // deduped by the table's PK — never affects the push itself.
          this.markPhase(diag, "send:track", startedAt);
          await this.enrollTracking(c);
          // Auto trading mode: buy immediately after the push. The mode is
          // read live (a /setmode flip applies right away); executeBuy also
          // re-checks the mode gate internally. Dedupe is guaranteed twice
          // over — the coin is already in seen_tokens, and trade_log has
          // UNIQUE(token) — so a slow buy can never double-spend.
          this.markPhase(diag, "send:autobuy", startedAt);
          if (this.trade && (await this.trade.effectiveMode()) === "auto") {
            await this.autoBuy(c);
          }
        };
        this.markPhase(diag, "send", startedAt);
        for (const c of unseen) {
          // Re-check right before sending: a concurrent scan (rare, only
          // when a scan outlives the 1-min cron) could have pushed it
          // meanwhile, or a previous tick's retry may have landed.
          // Failure degrades to "not seen" — the claim inside sendTo is what
          // actually prevents a duplicate card.
          try {
            if (await this.db.isTokenSeen(c.chatId, c.profile.tokenAddress)) {
              bumpFunnel("seen");
              continue;
            }
          } catch (err) {
            diag.dbDegraded = "seen-read";
            console.error(
              "[scanner] delivery seen-check failed — treating as unseen:",
              err instanceof Error ? err.message : err,
            );
          }
          const symbol = c.profile.symbol ?? c.pair.baseToken.symbol ?? c.profile.tokenAddress;
          try {
            await sendTo(c);
          } catch (err) {
            // A failed delivery is NOT the end: surface the Telegram error
            // (code + description, recorded per chat for /debug/chats). The
            // chat-aware re-eval pool re-pushes the coin to this chat on a
            // later scan either way — never mark it seen on failure.
            const info = describePushError(err);
            bumpFunnel("sendFailed");
            await this.recordPushFailure(c.chatId, c.profile.tokenAddress, info);
            console.error(
              `[scanner] failed to push ${symbol} to ${c.chatId}: ${info.line}`,
            );
            // TRANSIENT → THE OUTBOX (2026-10-18, docs/round-trips.md §4.70).
            // This used to be `sleep(1200)` + a second `sendTo` — a second
            // 0.6–1.2s Telegram round trip inside this tick's envelope, lost
            // with the isolate if the tick died before it ran. The retry is
            // now ONE durable D1 row the tracker cron drains (see
            // Scanner.drainPushOutbox and src/pushoutbox.ts): the same claim
            // and delivery-audit rules, one insert instead of a second send,
            // and it survives this invocation. sendTo's own catch already
            // released the claim (a rejected send is not delivery), so the
            // re-eval pool can still race for the coin — the drain checks the
            // audit proof and the atomic claim before it sends, so whichever
            // owner wins, exactly one card goes out.
            //
            // A PERMANENT rejection (4xx) is deliberately NOT enqueued: a
            // refusal that cannot fix itself within a second cannot fix
            // itself within a minute either (see pushoutbox's policy table),
            // and the re-eval pool keeps the coin for when the condition
            // clears. An ABANDONED send never reaches this catch at all: it
            // keeps its claim and settles in the background (see the
            // three-state send in sendTo), so there is no cut error left to
            // suppress here.
            if (info.transient) {
              try {
                await this.enqueueCardOutbox(c, {
                  message,
                  tradeMode,
                  organic: cardOrganicAudit(cardReading, organicNote),
                  error: info.line,
                });
                bumpFunnel("outboxed");
              } catch (enqueueErr) {
                // Fail-open and named: the insert failing means the database
                // is already in trouble (every other path in this tick reads
                // it), and the coin keeps its re-eval slot either way.
                console.error(
                  "[scanner] outbox enqueue failed:",
                  enqueueErr instanceof Error ? enqueueErr.message : enqueueErr,
                );
              }
            }
          }
        }
      }
      diag.pushed = pushed;
      candidateFunnel.deferred = diag.chainDeferred ?? 0;
      candidateFunnel.sendDeferred = diag.cardSendDeferred ?? 0;
      candidateFunnel.sendAbandoned = diag.cardSendAbandoned ?? 0;
      candidateFunnel.pushed = pushed;
      diag.poolZonePushed = poolZonePushed;
      diag.evalMs = Date.now() - evalStart;
      // The post-push tracker pass USED to run here, last, on whatever the
      // tick had left. It now runs in the worker's tick tail instead (see
      // Scanner.runTrackerPass and worker.TRACKER_PASS_BUDGET_MS): the scan's
      // own phases end at ~3.1s of a ~4.7s race window, so "whatever is left"
      // measured 400-1200ms and the rotation stalled at one row per pass —
      // and once the pass really used that allowance it also pushed the tick
      // past its race window. What the pass still needs from the scan is
      // already here: the pair phase above fetched this isolate's rotation
      // head (see lastHeadTokens), so the pass's own batch is a cache hit.
      console.log(
        `[scanner] scan done in ${Date.now() - startedAt}ms: ${profiles.length} profiles, ${scannedProfiles.length}/${poolProfiles.length} pooled, ${candidates.length} candidates, ${pushed} pushed` +
          (this.birdeye ? "" : " (Birdeye not configured)"),
      );
    } catch (err) {
      console.error(
        "[scanner] scan failed:",
        err instanceof Error ? err.message : err,
      );
    } finally {
      // THE FLEET SPACING ROW (see DEX_SPACING_STATE_KEY) is queued HERE, on the
      // write the front already owes. The slot is the point: this is past every
      // DexScreener leg of the tick (the profiles and boosts feeds above, the
      // pair fetches in the candidate phase), so the count it carries is the one
      // this tick actually earned — and it is in the `finally`, so the
      // early-return paths that still spent requests (a subrequest-floor cut, a
      // stop check) record it too. NULL on a tick whose count did not move,
      // which is nearly every tick: a healthy fleet never re-writes the row.
      const spacingOut = this.dex.durableSpacingWrite();
      if (spacingOut !== null) {
        await this.stampFront(DEX_SPACING_STATE_KEY, JSON.stringify(spacingOut));
      }
      // A path that left the scan early (a subrequest floor cut, a stop check,
      // an empty pool) still owes the front's queued bookkeeping — the normal
      // path already landed it right after the pool phase, so this is a no-op
      // then (see flushScanFront).
      await this.flushScanFront();
      // The front is tick-scoped: a later tick must never read a stale gate.
      this.scanFront = null;
      clearTimeout(watchdog);
      // Ends the tick-scoped cap and yields the round trips' wall time.
      const scanDbMs = this.db.exitScanMode();
      // Only a still-current scan may publish summary/state; a timed-out scan
      // that eventually settles must not clobber a newer scan's results.
      if (seq === this.scanSeq) {
        // The reservation's cost for THIS tick (see jupBulkBefore).
        diag.jupReserved = (this.jupiter?.bulkStoodDownCount?.() ?? 0) - jupBulkBefore;
        // ...and what the pair cache saved it (see jupPairCache). A double with
        // no stats method publishes nothing rather than throwing.
        const jupPairCacheAfter = this.jupiter?.pairCacheStats?.() ?? null;
        diag.jupPairCache =
          jupPairCacheBefore && jupPairCacheAfter
            ? {
                hits: jupPairCacheAfter.hits - jupPairCacheBefore.hits,
                fetched: jupPairCacheAfter.fetched - jupPairCacheBefore.fetched,
                size: jupPairCacheAfter.size,
                ttlMs: jupPairCacheAfter.ttlMs,
                edgeHits: (jupPairCacheAfter.edgeHits ?? 0) - (jupPairCacheBefore.edgeHits ?? 0),
                edgeMisses:
                  (jupPairCacheAfter.edgeMisses ?? 0) - (jupPairCacheBefore.edgeMisses ?? 0),
              }
            : null;
        const jupRateAfter = this.jupiter?.rateStats?.() ?? null;
        if (jupRateBefore && jupRateAfter) {
          diag.jupHttp429 = jupRateAfter.http429 - jupRateBefore.http429;
          diag.jupNon2xx = jupRateAfter.non2xx - jupRateBefore.non2xx;
          diag.jupBackoff = jupRateAfter.backoff - jupRateBefore.backoff;
        }
        // Flurry RPC spend is cumulative across ticks (isolate lifetime) —
        // surface it on every heartbeat so actual cost stays observable.
        const fs = this.flurry?.stats();
        diag.flurryRpcCalls = fs?.rpcCalls ?? 0;
        diag.flurryCacheHits = fs?.cacheHits ?? 0;
        diag.dbMs = scanDbMs;
        // Close the leg still open at settle, if any: a cut or an abort can
        // end the scan INSIDE a front leg (that is the 2026-10-01 shape), and
        // the completion row should still carry how long that leg ran. Called
        // before the publish and before scanStageAt is zeroed, so it banks the
        // real duration exactly once (a second call finds the stage cleared).
        this.closeFrontLeg();
        this.lastSummary = diag;
        this.lastSkip = null;
        // The reading is over when the scan is: a settled scan must never be
        // credited to a later cut (see stageSnapshot).
        this.scanStage = "";
        this.scanStageAt = 0;
        this.running = false;
      }
    }
  }

  /**
   * Periodic Birdeye new_listing backfill (see runOnce call site). Returns
   * how many coins were newly seeded, or 0 when the interval hasn't elapsed
   * / Birdeye isn't configured / nothing new was found. Persists the last
   * run in worker_state so every isolate shares one cadence instead of each
   * re-running on recycle (CU protection).
   */
  private async runPeriodicBackfill(): Promise<number> {
    const birdeye = this.birdeye;
    if (!birdeye || !this.config.birdeyeBackfillEnabled) return 0;
    const cfg = this.config;
    // The interval gate is asked on EVERY tick, due or not, so on a tick it
    // rides the front's ONE read (see Db.readScanFront). A key that is MISSING
    // from the map is a row that was never written, not a read that was
    // skipped — hence `?? null` and no fallback read.
    const lastRaw =
      this.scanFront !== null
        ? this.scanFront.gates.get("birdeye_backfill_at") ?? null
        : await this.db.getWorkerState("birdeye_backfill_at");
    const lastRunAt = lastRaw ? Number(lastRaw) : 0;
    const now = Date.now();
    if (Number.isFinite(lastRunAt) && now - lastRunAt < cfg.birdeyeBackfillIntervalMs) {
      return 0; // interval not elapsed
    }
    // Walk the lookback window backwards in 6h chunks (time_to must stay
    // within ~3 days). Each chunk returns the newest ~20 listings.
    const windowMs = cfg.birdeyeBackfillLookbackMs;
    const chunkSec = 6 * 3600;
    const toFloor = Math.floor(now / 1000);
    const fromFloor = Math.floor((now - windowMs) / 1000);
    const found: Array<{ address: string; createdAtSec: number | null }> = [];
    const seen = new Set<string>();
    for (let to = toFloor; to > fromFloor; to -= chunkSec) {
      let items: Array<{ address: string; createdAtSec: number | null }> = [];
      try {
        items = await birdeye.fetchNewListings(to, 20);
      } catch (err) {
        console.error(
          "[scanner] periodic backfill new_listing failed:",
          err instanceof Error ? err.message : err,
        );
        break;
      }
      let added = 0;
      for (const it of items) {
        if (seen.has(it.address)) continue;
        seen.add(it.address);
        added++;
        if (it.createdAtSec !== null) found.push(it);
      }
      if (added === 0) break; // window walked — nothing further back
    }
    if (found.length === 0) {
      // Still mark the run so a permanently-empty feed doesn't re-trigger
      // every scan (and burn CU retrying).
      await this.stampFront("birdeye_backfill_at", String(now));
      return 0;
    }
    const stats = found.map((it) => ({
      token: it.address,
      firstSeenAt: it.createdAtSec! * 1000,
      firstM5Vol: 0,
      firstSeenAgeMin: (now - it.createdAtSec! * 1000) / 60_000,
      launchMs: it.createdAtSec! * 1000,
      birdeye1mVol: null,
      rugcheckBundlerPct: null,
      rugcheckTop10Pct: null,
      birdeyeProTraders: null,
      birdeyeSniperPct: null,
      minMcapObserved: null,
      supplyFlowJson: null,
      supplyFlowAt: null,
    }));
    await this.db.recordTokenStatsMany(stats);
    await this.stampFront("birdeye_backfill_at", String(now));
    return stats.length;
  }

  /**
   * Auto-mode buy for a just-pushed coin. Bounded by a hard timeout so a
   * slow Trojan response can never wedge the tick; result is reported to the
   * chat. Errors are logged, never thrown (a failed buy must not fail the
   * scan).
   */
  private async autoBuy(coin: QualifyingCoin): Promise<void> {
    const token = coin.pair.baseToken.address;
    const symbol = coin.pair.baseToken.symbol || coin.profile.symbol || token.slice(0, 8);
    const t0 = Date.now();
    try {
      const outcome = await Promise.race([
        this.trade!.executeBuy(token, coin.chatId),
        new Promise<{
          decision: { ok: false; reason: string };
          result?: undefined;
        }>((resolve) =>
          setTimeout(
            () =>
              resolve({
                decision: { ok: false, reason: "超时（Trojan 无响应）" },
              }),
            this.config.trade.timeoutMs + 3_000,
          ),
        ),
      ]);
      const { decision, result } = outcome;
      const lines = ["🛒 自动买入", `🪙 ${symbol}`];
      if (!decision.ok) {
        lines.push(`⏭ 未下单: ${decision.reason}`);
      } else if (result && result.ok) {
        lines.push(`✅ 成功: ${this.trade!.amountSol} SOL`);
        if (result.txHash) lines.push(`🔗 tx: ${result.txHash}`);
      } else {
        lines.push(`❌ 失败: ${result?.error ?? "未知错误"}`);
      }
      lines.push(`⏱ ${Date.now() - t0}ms`);
      await this.bot.api.sendMessage(coin.chatId, lines.join("\n"));
    } catch (err) {
      console.error(
        `[scanner] auto-buy failed for ${symbol} (${token}):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Resolve the coin's opening volume (display-only card field):
   *  1. cached exact value (computed on-chain before that computation was
   *     removed to save Helius credits — already-stored values still show),
   *  2. DexScreener proxy (m5 at first sight, when seen young),
   *  3. unknown → the card shows —（无法测量）.
   * The fresh on-chain computation (~150–250 Helius credits per coin) was
   * removed; Birdeye is also deliberately NOT consulted (its OHLCV endpoint
   * was the main free-tier budget burner).
   */
  /**
   * Bundler + top-10 holder share + creator: cached → single RugCheck fetch →
   * unknown. `deadline` is the candidate's own chain wall (2026-10-22): the
   * client's 2s+4s retry ladder must not outlive the coin that pays for it —
   * a 429 ladder is 6s of sleeps, which used to be charged to the WHOLE chain
   * window (see CANDIDATE_CHAIN_BUDGET_MS).
   */
  private async resolveRugcheckData(
    coin: QualifyingCoin,
    deadline?: number,
  ): Promise<{
    bundlerPct: number | null;
    top10Pct: number | null;
    creator: string | null;
  }> {
    const { stats } = coin;
    // Use the cache only while it is fresh. RugCheck keeps refining reports
    // after a token launches (e.g. late bundler detection), so re-fetch stale
    // reports instead of locking in an early "no bundlers" result forever.
    const fetchedAt = this.rugcheckFetchedAt.get(stats.token);
    const fresh =
      fetchedAt !== undefined && Date.now() - fetchedAt < RUGCHECK_REFRESH_MS;
    // Creator is a static token property — keep it in-memory across refetches
    // (the DB stores only the two percentages).
    const knownCreator = this.rugcheckCreator.get(stats.token) ?? null;
    if (stats.rugcheckTop10Pct !== null && fresh) {
      return {
        bundlerPct: stats.rugcheckBundlerPct,
        top10Pct: stats.rugcheckTop10Pct,
        creator: knownCreator,
      };
    }
    if (this.rugcheck) {
      try {
        const report = await this.rugcheck.getReport(
          stats.token,
          coin.pair.pairAddress,
          { deadline },
        );
        this.rugcheckFetchedAt.set(stats.token, Date.now());
        if (report.creator) this.rugcheckCreator.set(stats.token, report.creator);
        await this.db.updateTokenRugcheckData(
          stats.token,
          report.bundlerPct,
          report.top10HolderPct,
        );
        stats.rugcheckBundlerPct = report.bundlerPct;
        stats.rugcheckTop10Pct = report.top10HolderPct;
        return {
          bundlerPct: report.bundlerPct,
          top10Pct: report.top10HolderPct,
          creator: report.creator ?? knownCreator,
        };
      } catch (err) {
        console.error(
          `[scanner] RugCheck lookup failed for ${stats.token}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    // Fetch failed or no client: fall back to whatever is cached rather than
    // treating a known report as unknown.
    if (stats.rugcheckTop10Pct !== null) {
      return {
        bundlerPct: stats.rugcheckBundlerPct,
        top10Pct: stats.rugcheckTop10Pct,
        creator: knownCreator,
      };
    }
    return { bundlerPct: null, top10Pct: null, creator: knownCreator };
  }

  /**
   * On-chain supply-flow (rug/distribution) verdict for a coin:
   *  1. fresh cached result (token_stats.supply_flow, refreshed every
   *     refreshMs),
   *  2. live analysis via Helius (getTokenLargestAccounts + gTFA
   *     out-transfers — ~1-3s, budget-guarded),
   *  3. hold — analysis pending or failed. The coin is NOT blocked: it
   *     pushes anyway with the card showing 未分析 (the detector is
   *     best-effort — only a confirmed flag blocks). The 5-min negative
   *     cache + Helius circuit breaker keep a down endpoint from stalling
   *     the tick.
   * Returns "unknown" when the check is disabled or Helius is not
   * configured — also pushes with the card showing 未分析.
   */
  private async resolveSupplyFlow(
    coin: QualifyingCoin,
    tickDeadline: number,
  ): Promise<
    | { status: "clean"; result: SupplyFlowResult }
    | { status: "flagged"; result: SupplyFlowResult }
    | { status: "hold" }
    | { status: "unknown" }
  > {
    const { stats, pair } = coin;
    const cfg = this.config.supplyFlow;
    if (!cfg.enabled || !this.config.heliusApiKey) return { status: "unknown" };

    // Fresh cache → reuse (avoids re-analyzing the same coin every minute).
    if (stats.supplyFlowJson && stats.supplyFlowAt !== null) {
      try {
        const parsed = JSON.parse(stats.supplyFlowJson) as SupplyFlowResult;
        if (Date.now() - stats.supplyFlowAt < cfg.refreshMs) {
          return parsed.flagged
            ? { status: "flagged", result: parsed }
            : { status: "clean", result: parsed };
        }
      } catch {
        // stale/corrupt cache → re-analyze
      }
    }
    // Recent empty/failed lookups: back off instead of hammering Helius.
    if (this.dataNegativeCached(stats.token)) return { status: "hold" };
    // Budget guard: the analysis makes ~10 RPC calls; only start it when it
    // can finish within the tick deadline, else defer to the next tick.
    // The FLOOR (not cfg.budgetMs — see SUPPLY_FLOW_MIN_START_MS) is what
    // makes the gate actually run at all: against the configured 15s budget
    // and a ~4.2s scan deadline this check was true for every coin, i.e. the
    // gate was silently dead and every card showed 未分析. The hard cap below
    // is clamped to the tick's remaining time, so the analysis can never
    // outlive the wall the worker enforces.
    const flowBudgetMs = Math.min(
      cfg.budgetMs,
      Math.max(0, tickDeadline - Date.now()),
    );
    if (flowBudgetMs < SUPPLY_FLOW_MIN_START_MS) return { status: "hold" };

    try {
      const price = Number(pair.priceUsd);
      const supply = Number.isFinite(price) && price > 0 ? pair.marketCap / price : 0;
      if (supply <= 0) return { status: "hold" };
      const result = await Promise.race([
        this.helius!.analyzeSupplyFlow(stats.token, pair.pairAddress, supply, {
          windowMs: cfg.windowMs,
          minFeeders: cfg.minFeeders,
          minFedPct: cfg.minFedPct,
          minSells: cfg.minSells,
          topAccounts: cfg.topAccounts,
          checkInflow: cfg.checkInflow,
          now: Date.now(),
        }),
        // Hard cap: a slow/stuck gTFA must not wedge the tick — treat as
        // pending and retry next tick (nothing is lost, the coin stays held).
        new Promise<SupplyFlowResult>((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: false,
                flagged: false,
                feeders: 0,
                fedPct: 0,
                sells: 0,
                collector: null,
                analyzedAt: Date.now(),
                windowMs: cfg.windowMs,
              }),
            flowBudgetMs,
          ),
        ),
      ]);
      if (!result.ok) return { status: "hold" };
      this.dataFailedAt.delete(stats.token);
      const json = JSON.stringify(result);
      await this.db.updateTokenSupplyFlow(stats.token, json);
      stats.supplyFlowJson = json;
      stats.supplyFlowAt = result.analyzedAt;
      return result.flagged
        ? { status: "flagged", result }
        : { status: "clean", result };
    } catch (err) {
      this.dataFailedAt.set(stats.token, Date.now());
      console.error(
        `[scanner] supply-flow lookup failed for ${stats.token}:`,
        err instanceof Error ? err.message : err,
      );
      return { status: "hold" };
    }
  }

  /**
   * Append the 🌱 有機度 line to a first-push card that shipped without one
   * (2026-10-17).
   *
   * THE PROBLEM IT SOLVES is structural, not a bug: the card may never wait on
   * its own reading (the push reserve exists for the SEND), while the provider
   * refuses the read with a window that lasts seconds (5 requests / ~10s, see
   * jupfeeds.rateLimitPauseMs). Every previous round traded one side for the
   * other — wait and the card is late, don't wait and the line is gone forever.
   * Editing the card breaks the trade: the message goes out on time, and the
   * number is appended the moment the read lands.
   *
   * BOUNDED, AND NOW RETRIED ONCE (2026-10-19): the task waits at most
   * ORGANIC_LATE_LINE_WAIT_MS for the first reading, appends nothing when that
   * read came back with no number to print ("no entry" / "empty"), and
   * swallows a failed edit — the card then keeps the shape it was sent with,
   * exactly the old behaviour. What it no longer does is give up there: a
   * `timeout` / `read-failed` / `no-reading` / `no-numbers` first sweep spends
   * ONE second read (ORGANIC_LATE_RETRY_DELAY_MS later, walled by
   * ORGANIC_LATE_RETRY_WALL_MS), because both live causes — the provider's 429
   * window and Jupiter's index lag on a fresh mint — are time-limited and the
   * card can still be edited. Still ONE edit per card: a landed first sweep
   * pays nothing extra, and the retry cannot fire twice.
   *
   * EVERY OUTCOME IS RECORDED (2026-10-19): the task's own shape used to live
   * only in two cumulative isolate counters, so a card that still had no line
   * could only be answered by forwarding the Telegram message to itself and
   * reading its text. It now writes `PushAuditLate` onto the card's own audit
   * entry (Db.updatePushDeliveryLate): landed / timeout / read-failed /
   * no-reading / no-numbers / no-api / edit-failed, with Telegram's error text
   * on a rejected edit. That is the difference between "the read was slow" and
   * "the read returned nothing", which the operator's report needs and the
   * counters could not tell apart.
   *
   * NOT SILENTLY LATE: the append says so (`推送後 Ns 補上`), because a line
   * appearing minutes later would otherwise read as if the number had been
   * there at push time. When the late reading is one the GATES would have
   * BLOCKED on (the JANE shape — a card pushed on a reading no gate ever
   * judged), the note names that too: the coin is already out, and the operator
   * is the one who has to know.
   *
   * The promise is handed to the tick's waitUntil (see `keepAlive` in runOnce):
   * an un-awaited task is cancelled the moment the handler returns, which is
   * how the line would be lost a second time.
   */
  private appendLateOrganicLine(args: {
    chatId: string;
    messageId: number;
    reading: Promise<JupOrganicReading | null>;
    /** The card's own render (one call site, so it cannot drift). */
    render: (organic: JupOrganicReading | null) => string;
    /** The keyboard the card was sent with — kept on the edit. */
    replyMarkup: unknown;
    /**
     * The SECOND read (2026-10-19) — one more `fetchOrganicScore` call for the
     * sweeps the first read could not answer: the provider refused (429), the
     * mint was not indexed yet, or every field came back absent. The caller
     * supplies it (rather than this method reaching for `this.jupiter`) so the
     * wall it carries is visible at the one site that owns the client's
     * options, and so an offline double without a client simply has no retry.
     */
    retry?: () => Promise<JupOrganicReading | null>;
    /**
     * Timing overrides for the retry, defaulting to
     * ORGANIC_LATE_RETRY_DELAY_MS / ORGANIC_LATE_RETRY_WAIT_MS. Unit tests set
     * them to 0 so a retry case does not spend the production gap; production
     * never passes them.
     */
    retryDelayMs?: number;
    retryWaitMs?: number;
  }): void {
    const api = this.bot.api as unknown as {
      editMessageText?: (...a: unknown[]) => Promise<unknown>;
    };
    const startedAt = Date.now();
    // The durable half (see the doc comment). Read through a seam so an
    // offline double without the writer degrades to "no record", never a
    // crash — the same stance recordUnconfirmedCardSend takes.
    const record = (
      outcome: PushAuditLateOutcome,
      extra: { score?: number | null; tradersH1?: number | null; error?: string | null } = {},
      first: PushAuditLateAttempt | null = null,
    ): Promise<void> => {
      const update = (this.db as Partial<Pick<Db, "updatePushDeliveryLate">>)
        .updatePushDeliveryLate;
      if (typeof update !== "function") return Promise.resolve();
      const late: PushAuditLate = {
        outcome,
        lateMs: Date.now() - startedAt,
        score: extra.score ?? null,
        tradersH1: extra.tradersH1 ?? null,
        error: extra.error ?? null,
      };
      // Only present when a second read was spent — see PushAuditLate.first.
      if (first !== null) late.first = first;
      return update.call(this.db, args.messageId, late).catch(() => {
        /* diagnostics only — never a reason to fail the card path */
      });
    };
    if (typeof api.editMessageText !== "function") {
      void record("no-api");
      return;
    }
    this.organicLateEditsTotal += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const task = (async (): Promise<void> => {
      /**
       * Put a printable reading on the card (the task's ONE edit) and record
       * what happened. `first` is carried through so the audit still shows the
       * sweep that needed a second read (see PushAuditLate.first).
       */
      const apply = async (
        late: JupOrganicReading,
        first: PushAuditLateAttempt | null,
        viaRetry: boolean,
      ): Promise<void> => {
        const verdict = jupiterGateVerdict(late, {
          jupSusBlock: this.config.jupSusBlock,
          organicMinScore: this.config.organicMinScore,
          organicMaxTradersH1: this.config.organicMaxTradersH1,
        });
        const lateSec = Math.round((Date.now() - startedAt) / 1000);
        // A retry that landed says so: the reader of the chat should be able to
        // tell a second call from a slow first one without reading the audit.
        const source = viaRetry ? "・第 2 次讀數" : "";
        const note = verdict
          ? `\n（🌱 有機度 推送後 ${lateSec}s 才到${source} ⚠️ 此讀數本應攔住：${verdict.reason}）`
          : `\n（🌱 有機度 推送後 ${lateSec}s 補上${source}）`;
        try {
          await api.editMessageText?.(args.chatId, args.messageId, `${args.render(late)}${note}`, {
            reply_markup: args.replyMarkup,
          });
          this.organicLateLandedTotal += 1;
          await record("landed", { score: late.score, tradersH1: late.tradersH1 }, first);
        } catch (err) {
          // The card keeps the shape it shipped with; the REASON is now durable
          // instead of swallowed (see PushAuditLate).
          await record(
            "edit-failed",
            {
              score: late.score,
              tradersH1: late.tradersH1,
              error: err instanceof Error ? err.message : String(err),
            },
            first,
          );
        }
      };

      // THE FIRST SWEEP.
      let timerFired = false;
      let readError: string | null = null;
      const late = await Promise.race([
        args.reading.catch((err: unknown) => {
          readError = err instanceof Error ? err.message : String(err);
          return null;
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timerFired = true;
            resolve(null);
          }, ORGANIC_LATE_LINE_WAIT_MS);
        }),
      ]);
      let firstOutcome: PushAuditLateOutcome;
      if (late === null) {
        firstOutcome = timerFired ? "timeout" : readError !== null ? "read-failed" : "no-reading";
      } else if (late.score === null && late.tradersH1 === null) {
        // A reading with no number to print ("no entry", every field absent)
        // is not a line — appending an em-dash would be noise, not news.
        firstOutcome = "no-numbers";
      } else {
        await apply(late, null, false);
        return;
      }
      // The first sweep could not answer. Record it NOW — the retry runs tens
      // of seconds later and the isolate may not live to write again — then
      // spend exactly one second read on it (see ORGANIC_LATE_RETRY_DELAY_MS).
      const first: PushAuditLateAttempt = {
        outcome: firstOutcome,
        lateMs: Date.now() - startedAt,
        score: late?.score ?? null,
        tradersH1: late?.tradersH1 ?? null,
        error: readError,
      };
      await record(firstOutcome, {
        score: first.score,
        tradersH1: first.tradersH1,
        error: first.error,
      });
      const retry = args.retry;
      if (typeof retry !== "function") return;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, args.retryDelayMs ?? ORGANIC_LATE_RETRY_DELAY_MS);
      });

      // THE SECOND SWEEP — same shape, its own wall, and every outcome still
      // durable (with `first` beside it).
      let retryFired = false;
      let retryError: string | null = null;
      let second: JupOrganicReading | null = null;
      try {
        second = await Promise.race([
          // Through `then` so even a thunk that throws BEFORE returning its
          // promise is one more `read-failed`, never an unhandled rejection in
          // a task nobody awaits.
          Promise.resolve()
            .then(() => retry())
            .catch((err: unknown) => {
              retryError = err instanceof Error ? err.message : String(err);
              return null;
            }),
          new Promise<null>((resolve) => {
            retryTimer = setTimeout(() => {
              retryFired = true;
              resolve(null);
            }, args.retryWaitMs ?? ORGANIC_LATE_RETRY_WAIT_MS);
          }),
        ]);
      } finally {
        if (retryTimer !== undefined) clearTimeout(retryTimer);
      }
      if (second === null) {
        await record(
          retryFired ? "timeout" : retryError !== null ? "read-failed" : "no-reading",
          { error: retryError },
          first,
        );
        return;
      }
      if (second.score === null && second.tradersH1 === null) {
        await record("no-numbers", { score: null, tradersH1: null }, first);
        return;
      }
      await apply(second, first, true);
    })();
    // The timers are cleared with the task, and the tick's waitUntil keeps the
    // work alive past the handler (see runOnce's keepAlive).
    void task.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    });
    if (this.scanHoldForTick) {
      try {
        this.scanHoldForTick(task);
      } catch {
        /* a stale context must never break the push path */
      }
    }
  }

  /**
   * Apply `jupiterGateVerdict` with the side effects a chain gate owns — the
   * per-gate counter, the reject-ring entry and the console line. Returns
   * true when the coin must not push.
   *
   * CALLED TWICE, AND THE SECOND CALL IS THE FIX (2026-10-01). The early call
   * (behind the shared slot await, in front of the wallet/Flurry legs) is what
   * saves those legs, but its wait is clamped to chainDeadline while the slot
   * is late-bound and the card is rendered seconds later from the same box
   * (organicBox). A reading that lands after the early wait was therefore
   * PRINTED ON THE CARD without any gate judging it: live 2026-10-01 16:35Z,
   * JANE pushed on a 7_458ms tick with `有機度 0.0（low）` on the card. The
   * render-time call reads the SAME box the card reads, so the card can no
   * longer show a reading the gate did not judge; it waits for nothing (the
   * box is whatever has landed) and a null box still fails open, so neither
   * the push reserve nor the fail-open contract changes. The counters cannot
   * double-count: a block at the early call `continue`s the chain before the
   * render, so only one call can ever fire for a coin.
   */
  private jupiterGatesBlocked(
    diag: ScanSummary,
    coin: QualifyingCoin,
    reading: {
      score: number | null;
      label: string | null;
      sus: boolean;
      devBalancePct: number | null;
      tradersH1?: number | null;
      tradersWindow?: "1h" | "6h" | "24h" | null;
    } | null,
  ): boolean {
    const verdict = jupiterGateVerdict(reading, {
      jupSusBlock: this.config.jupSusBlock,
      organicMinScore: this.config.organicMinScore,
      organicMaxTradersH1: this.config.organicMaxTradersH1,
    });
    if (!verdict) return false;
    const symbol = coin.profile.symbol ?? coin.pair.baseToken.symbol;
    if (verdict.gate === "sus") {
      diag.fails.sus++;
      this.addReject(diag, coin, verdict.reason);
      console.log(`[scanner] blocked ${symbol} (Jupiter audit.isSus)`);
    } else {
      diag.fails.organic++;
      this.addReject(diag, coin, verdict.reason);
      console.log(`[scanner] blocked ${symbol} (organic gate: ${verdict.reason})`);
    }
    return true;
  }

  /**
   * Append a PUSH-STAGE rejection to the scan summary (bounded — see
   * CHAIN_REJECT_LOG_MAX). Never the eval ring: that one is full by the time
   * the chain runs, which is how every gate here became countable but
   * nameless.
   */
  /**
   * Record a card send whose DELIVERY IS UNKNOWN — the durable half of the
   * three-state send (see the cut branch in the push path and
   * deferrallog.UNCONFIRMED_CARD_STATE_KEY).
   *
   * WHY DURABLE: the isolate that started the send is exactly what may not
   * survive to settle it — an abandoned send means the tick ran out of room,
   * which is one step from the wall-clock kill — and a record kept in this
   * isolate's memory would let a recycle re-push a coin whose card is already
   * in the chat.
   *
   * Read through a seam rather than a Db method (the tracker's own ring write
   * does the same): offline test doubles implement only the readers they need,
   * and a double without the ring degrades to "no record", never a crash.
   */
  private async recordUnconfirmedCardSend(coin: QualifyingCoin): Promise<void> {
    const read = (this.db as Partial<Pick<Db, "getWorkerState">>).getWorkerState;
    const write = (this.db as Partial<Pick<Db, "setWorkerState">>).setWorkerState;
    if (typeof read !== "function" || typeof write !== "function") return;
    const raw = await read.call(this.db, UNCONFIRMED_CARD_STATE_KEY);
    await write.call(
      this.db,
      UNCONFIRMED_CARD_STATE_KEY,
      addUnconfirmedCardSend(raw, {
        chatId: coin.chatId,
        token: coin.profile.tokenAddress,
        at: Date.now(),
        symbol: coin.profile.symbol ?? coin.pair.baseToken.symbol ?? null,
      }),
    );
  }

  /**
   * Enroll a coin whose card Telegram ACCEPTED into the tracking pool — the
   * 🚀/⚠️/💀 follow-ups the push promises.
   *
   * ONE call site by construction (the pool's own writer is unique, and the
   * enrollment invariant test counts on this): the tracker may only ever be
   * seeded from a DELIVERED card, so both callers are post-send — the normal
   * path (behind `pushed++`) and the background chain that watches an abandoned
   * send to its conclusion. Best-effort: tracking is optional and never affects
   * the push.
   */
  private async enrollTracking(c: QualifyingCoin): Promise<void> {
    await this.enrollTrackingFields(
      c.chatId,
      c.profile.tokenAddress,
      c.profile.symbol ?? c.pair.baseToken.symbol ?? null,
      c.pair.marketCap,
      c.pair.liquidity.usd,
      // The PIN (see pushwatch's pool-pinning note): the pool this card is
      // based on. pinnablePoolAddress refuses a Jupiter/Gecko pair (their
      // pairAddress is the mint, not a pool).
      pinnablePoolAddress(c.pair),
    );
  }

  /**
   * The same enrollment from stored fields — the outbox drain's shape (see
   * drainPushOutbox). Separate from enrollTracking because a retried card has
   * no QualifyingCoin any more: the tick that found the coin was a different
   * invocation, and the four facts the tracker needs are the four the outbox
   * row carries.
   */
  private async enrollTrackingFields(
    chatId: string,
    token: string,
    symbol: string | null,
    mcapAtPush: number,
    liquidityUsd: number | null,
    poolAddress: string | null,
  ): Promise<void> {
    try {
      await this.pushWatcher?.onPush(
        chatId,
        token,
        symbol,
        mcapAtPush,
        liquidityUsd,
        poolAddress,
      );
    } catch {
      /* tracking is optional */
    }
  }

  /**
   * Enqueue one card whose tick-time send failed transiently (2026-10-18,
   * src/pushoutbox.ts). Idempotent per (chat, token): the row is the SAME
   * identity the claim uses, so a later failure replaces the earlier
   * obligation instead of stacking two cards for one coin.
   *
   * WHAT ONLY THE TICK CAN SUPPLY, and is therefore serialized HERE: the
   * rendered card and its buttons (the pair, the gates and the Axiom/Birdeye
   * lines are not reconstructible from a token address), the 🌱 audit object
   * (the audit must record the snapshot the card printed — see
   * cardOrganicAudit), and the four enrollment facts the follow-up tracker
   * needs (symbol, mcap, liquidity, pinned pool). None of them survives the
   * invocation otherwise.
   */
  private async enqueueCardOutbox(
    c: QualifyingCoin,
    opts: {
      message: string;
      tradeMode: "off" | "manual" | "auto";
      organic: PushAuditOrganic;
      error: string | null;
    },
  ): Promise<void> {
    // The keyboard is rebuilt EXACTLY as the failed send built it (same call,
    // same inputs), so the retried card carries the buttons the operator would
    // have seen — an edit or a retry that dropped reply_markup would leave a
    // card nobody can act on.
    const keyboard = JSON.stringify({
      inline_keyboard: tradeKeyboard(
        c.pair.baseToken.address,
        this.trade ? this.trade.buySizeLabel : "",
        opts.tradeMode,
        { modeSwitch: Boolean(this.trade), unwatch: true },
      ),
    });
    await this.db.enqueuePushOutbox({
      chatId: c.chatId,
      token: c.profile.tokenAddress,
      symbol: c.profile.symbol ?? c.pair.baseToken.symbol ?? null,
      message: opts.message,
      keyboard,
      mcap: c.pair.marketCap,
      liquidity: c.pair.liquidity.usd,
      pool: pinnablePoolAddress(c.pair),
      organic: JSON.stringify(opts.organic),
      error: opts.error,
      createdAt: Date.now(),
    });
  }

  /**
   * Drain due card-outbox rows — the durable retry the tracker cron owns
   * (2026-10-18; src/pushoutbox.ts and docs/round-trips.md §4.70).
   *
   * The rules are the send path's own, in the same order: PROOF first (an
   * `initial` delivery audit means the card already went out — a re-eval push
   * or a late settle won the race, and re-sending would be the exact duplicate
   * this outbox exists to avoid), then the ATOMIC CLAIM (the mutex between
   * this drain, the scan and the chat-aware re-eval pool), then the send,
   * then the audit — and only a claim THIS attempt took is ever released.
   *
   * Returns null when the outbox has nothing to say (no due rows, none
   * pending), so the caller writes no view row. Every failure inside is
   * swallowed: this is a retry path, and a broken retry must never cost the
   * invocation that hosts it its real work.
   */
  async drainPushOutbox(
    deadline: number,
    via = "cron-pass",
  ): Promise<PushOutboxDrainView | null> {
    const at = Date.now();
    let due: { rows: PushOutboxRow[]; pending: number };
    try {
      due = await this.db.duePushOutbox(at, PUSH_OUTBOX_DRAIN_MAX);
    } catch {
      return null;
    }
    if (due.rows.length === 0 && due.pending === 0) return null;
    const view: PushOutboxDrainView = {
      at,
      ms: 0,
      due: due.rows.length,
      pending: due.pending,
      sent: 0,
      retried: 0,
      rejected: 0,
      gaveUp: 0,
      deferred: 0,
      delivered: 0,
      via,
    };
    // ONE proof read for every row (see getInitialPushAuditTokens). A failed
    // read is NOT "no proofs": it degrades to the claim-only rules, which are
    // still safe (a token claimed by somebody else is never sent by this
    // drain either) — it only widens the duplicate window, never the loss one.
    // The read is skipped entirely when there is nothing due.
    let proofs: Set<string> | null = null;
    if (due.rows.length > 0) {
      try {
        proofs = await this.db.getInitialPushAuditTokens();
      } catch {
        proofs = null;
      }
    }
    for (const row of due.rows) {
      if (Date.now() >= deadline) break;
      const verdict = pushOutboxPreClaim(row, Date.now(), proofs?.has(row.token) ?? false);
      if (verdict === "drop-delivered") {
        await this.dropOutboxRow(row, "delivered (audit proof)");
        view.delivered += 1;
        continue;
      }
      if (verdict === "give-up") {
        await this.dropOutboxRow(row, "attempts/TTL exhausted");
        view.gaveUp += 1;
        continue;
      }
      let claimed = false;
      try {
        claimed = await this.db.claimTokenPush(row.chatId, row.token);
      } catch {
        continue; // database trouble: the row keeps its slot for the next drain
      }
      if (!claimed) {
        // Another sender owns the claim: an in-flight re-eval push, a card
        // just delivered whose audit this drain read before the write landed,
        // or an orphan. NEVER touch a claim this drain did not take — back
        // the row off and let the audit read or the budget decide it.
        await this.backoffOutboxRow(row, "claim held by another sender", view);
        continue;
      }
      let messageId: number | null = null;
      let failure: PushErrorInfo | null = null;
      try {
        const sent = await this.sendOutboxCard(row, deadline);
        messageId = Number(sent.message_id ?? 0) || null;
      } catch (err) {
        failure = describePushError(err);
      }
      if (messageId !== null) {
        // DELIVERED. Audit → enroll → retire, in the order a crash can be
        // recovered from: an audit without a delete is dropped as delivered
        // by the next drain, while a delete without an audit would re-send a
        // card Telegram already accepted.
        try {
          await this.db.recordPushDelivery({
            chatId: row.chatId,
            token: row.token,
            symbol: row.symbol,
            messageId,
            mcapAtPush: row.mcap ?? undefined,
            kind: "initial",
            organic: parseAuditOrganic(row.organic),
          });
        } catch {
          /* audit is best-effort (see recordPushDelivery) */
        }
        // The claim STAYS: it is what tells the scan this card was delivered
        // (isTokenSeen / claimTokenPush), exactly like the in-tick success.
        if (row.mcap !== null) {
          await this.enrollTrackingFields(
            row.chatId,
            row.token,
            row.symbol,
            row.mcap,
            row.liquidity,
            row.pool,
          );
        }
        // A retried card IS the make-up send a deferral promised (see
        // DeferredPushLedger.recover).
        this.deferredPushes.recover(row.token);
        await this.dropOutboxRow(row, `delivered ${row.symbol ?? row.token}`);
        view.sent += 1;
        continue;
      }
      // FAILED. Release the claim: a failed send leaves the coin unseen for
      // BOTH retry owners (this outbox and the chat-aware re-eval pool), the
      // at-least-once policy the in-tick retry had — an unknown outcome is
      // not proof of non-delivery (see describePushError), and the audit
      // check ahead of the next attempt is what keeps the duplicate window
      // narrow. Permanent rejections are NOT retried (see the policy table in
      // src/pushoutbox.ts); transient ones are, until the budget runs out.
      try {
        await this.db.unclaimTokenPush(row.chatId, row.token);
      } catch {
        /* best-effort: the row's next attempt re-claims or backs off */
      }
      const info = failure ?? describePushError(new Error("outbox send failed"));
      const next = pushOutboxAfterFailure(row, Date.now(), info.transient);
      if (next.retry) {
        await this.noteOutboxRow(row, next.attempts, next.nextAt, info.line);
        view.retried += 1;
      } else {
        await this.dropOutboxRow(
          row,
          info.transient ? "attempts/TTL exhausted" : `rejected: ${info.line}`,
        );
        if (info.transient) view.gaveUp += 1;
        else view.rejected += 1;
      }
    }
    view.ms = Date.now() - at;
    // The pending count above is a snapshot from the start of the drain;
    // re-read it only when something was retired, so the view cannot publish a
    // stale backlog as current (and a quiet drain pays nothing).
    if (view.sent + view.gaveUp + view.rejected + view.delivered > 0) {
      try {
        view.pending = (await this.db.duePushOutbox(Date.now(), 0)).pending;
      } catch {
        /* keep the snapshot */
      }
    }
    return view;
  }

  /**
   * One bounded outbox send (see PUSH_OUTBOX_SEND_CAP_MS): the same
   * `bot.api.sendMessage` the in-tick path used, with the card's own
   * reply_markup, raced against the drain's deadline. A send that misses the
   * race is an UNKNOWN delivery and is reported as a failure (transient, by
   * describePushError) — the drain's retry policy owns it from there.
   */
  private async sendOutboxCard(
    row: PushOutboxRow,
    deadline: number,
  ): Promise<{ message_id?: number | string }> {
    const remaining = Math.min(deadline, Date.now() + PUSH_OUTBOX_SEND_CAP_MS) - Date.now();
    if (remaining <= 0) throw new Error("outbox send had no slice left");
    const sent = this.bot.api.sendMessage(
      row.chatId,
      row.message,
      row.keyboard ? { reply_markup: JSON.parse(row.keyboard) } : undefined,
    );
    // The request may outlive the race below; an un-awaited promise that
    // rejects would surface as an unhandled rejection in a caller that has
    // already moved on.
    sent.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        sent,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`outbox send timed out (${remaining}ms)`)),
            remaining,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Note a retry bookkeeping update; a failed write leaves the row as it was. */
  private async noteOutboxRow(
    row: PushOutboxRow,
    attempts: number,
    nextAt: number,
    lastError: string,
  ): Promise<void> {
    try {
      await this.db.notePushOutboxAttempt(
        row.chatId,
        row.token,
        attempts,
        nextAt,
        lastError.slice(0, 300),
      );
    } catch {
      /* the row keeps its old schedule; the next drain retries it */
    }
  }

  /** Back a row off without sending (its claim belongs to another sender). */
  private async backoffOutboxRow(
    row: PushOutboxRow,
    why: string,
    view: PushOutboxDrainView,
  ): Promise<void> {
    const next = pushOutboxAfterFailure(row, Date.now(), true);
    if (next.retry) {
      await this.noteOutboxRow(row, next.attempts, next.nextAt, why);
      view.deferred += 1;
    } else {
      await this.dropOutboxRow(row, "attempts/TTL exhausted (claim held)");
      view.gaveUp += 1;
    }
  }

  /** Retire one row; a failed delete keeps it for the next drain. */
  private async dropOutboxRow(row: PushOutboxRow, why: string): Promise<void> {
    try {
      await this.db.deletePushOutbox(row.chatId, row.token);
      console.log(
        `[scanner] push outbox ${why}: ${row.symbol ?? row.token} → ${row.chatId}`,
      );
    } catch {
      /* the row keeps its slot; the next drain retries the delete */
    }
  }

  /**
   * Drop one coin's abandoned-card record — the background chain's own settle:
   * the send that was abandoned has ANSWERED (delivered, audited, and settled
   * by the record's own removal; or rejected, with the claim released right
   * there), so the worker's tick-tail settle must not decide it again. Same
   * seam discipline as the write above (the tracker's
   * clearAbandonedTerminalCard is the other instance of this pair).
   */
  private async clearUnconfirmedCardSend(
    chatId: string,
    token: string,
  ): Promise<void> {
    const read = (this.db as Partial<Pick<Db, "getWorkerState">>).getWorkerState;
    const write = (this.db as Partial<Pick<Db, "setWorkerState">>).setWorkerState;
    if (typeof read !== "function" || typeof write !== "function") return;
    const raw = await read.call(this.db, UNCONFIRMED_CARD_STATE_KEY);
    await write.call(
      this.db,
      UNCONFIRMED_CARD_STATE_KEY,
      removeUnconfirmedCardSend(raw, chatId, token),
    );
  }

  private addReject(
    diag: ScanSummary,
    coin: QualifyingCoin,
    reason: string,
  ): void {
    if (diag.chainRejects.length >= CHAIN_REJECT_LOG_MAX) return;
    const pair = coin.pair;
    const ageMs = Date.now() - pair.pairCreatedAt;
    diag.chainRejects.push({
      symbol: pair.baseToken.symbol || coin.profile.symbol || "?",
      // Same join key as the eval ring (see RejectionEntry.token).
      token: pair.baseToken.address || coin.profile.tokenAddress,
      ageMin: Math.round(ageMs / 60_000),
      mcapUsd: Math.round(pair.marketCap),
      vol5Usd: Math.round(pair.volume.m5),
      chgPct: Math.round(pair.priceChange.m5 * 10) / 10,
      reason,
    });
  }

  /**
   * §4.17 (2026-09-25): `resolveTraderData` (Birdeye /defi/v2/tokens/
   * top_traders) and `resolveHolderCount` (Birdeye /defi/token_overview,
   * 20 CU) lived here. Both fed card lines that the free Axiom summary line
   * already prints (狙擊 / 持有人), so the pair — and the §4.15 durable
   * holder cache whose only reader was `resolveHolderCount` — was removed to
   * stop buying them. Deleted rather than kept behind a switch on purpose: a
   * dormant copy of a paid call is how a card path silently re-acquires a CU
   * bill. The endpoints stay where they are genuinely used — `getTokenOverview`
   * by the tracker's holder probe and /debug/birdeye-overview, `getTraderInfo`
   * by scripts/test-filters.js. See docs/round-trips.md §4.17.
   */

  /**
   * Re-eval pool with an in-memory TTL cache (see config.reevalPoolCacheMs):
   * the query is the scan's dominant Turso rows-read consumer, and its
   * result changes only slowly, so cache hits skip the DB entirely. The
   * cache key is the TTL alone — the since/launch bounds slide with `now`
   * and therefore differ on every call, so comparing them (as the first
   * version did) made the cache NEVER hit and the pool query ran on every
   * scan (a 2-min TTL advertised, 0 achieved). A stale pool is harmless:
   * the push path re-checks isTokenSeen from the DB before sending, and
   * newly discovered feed coins are evaluated via feedProfiles anyway.
   */
  private reevalPoolCache: {
    at: number;
    stats: TokenStats[];
  } | null = null;
  private async getReevalPoolCached(
    now: number,
    opts: {
      /**
       * The tick's clock, passed through to the query (Db.getReevalPool reads
       * it instead of calling Date.now()): the query's rotation slot and the
       * edge-cache key's slot MUST be the same number, and two independent
       * clock reads are exactly how they stop being it on a slot boundary.
       */
      now?: number;
      sinceMs: number;
      minLaunchMs: number;
      maxLaunchMs: number;
      windowEntryLaunchMs: number;
      limit: number;
      nearSlots?: number;
      farSlots?: number;
      rotationPeriodMs?: number;
      minQualifyMcap?: number;
      maxQualifyMcap?: number;
      minQualifyLiquidity?: number;
      seenChatIds?: string[];
    },
  ): Promise<TokenStats[]> {
    if (this.reevalPoolCache && now - this.reevalPoolCache.at < this.config.reevalPoolCacheMs) {
      poolCacheCounters.memory += 1;
      return this.reevalPoolCache.stats;
    }
    // Colo-wide snapshot first (2026-09-28): a cold isolate — which is most
    // cron ticks — used to pay this read in full even though another isolate
    // had just made it for the same rotation slot.
    const key = this.poolSnapshotKey(now, opts);
    if (key) {
      const shared = await this.poolSnapshotFromEdge(key);
      if (shared) {
        this.reevalPoolCache = { at: now, stats: shared };
        return shared;
      }
    }
    poolCacheCounters.misses += 1;
    const stats = await this.db.getReevalPool(opts);
    this.reevalPoolCache = { at: now, stats };
    if (key) this.poolSnapshotToEdge(key, stats, this.config.reevalPoolCacheMs);
    return stats;
  }

  /**
   * The edge-cache URL for this query, or null when the runtime has no Cache
   * API. The rotation SLOT is in the path, so an entry can never answer for a
   * later slot — and it is the same slot the query itself uses, because the
   * dispatch passes the tick's clock in the opts (Db.poolRotationSlot reads
   * it).
   */
  private poolSnapshotKey(
    now: number,
    opts: Parameters<Db["getReevalPool"]>[0],
  ): string | null {
    if (!poolEdgeCache()) return null;
    const slot = poolRotationSlot(now, opts.rotationPeriodMs);
    const fp = poolQueryFingerprint(opts, now);
    return POOL_EDGE_CACHE_URL + slot + "/" + fp;
  }

  /**
   * One snapshot, or null. Never throws: a runtime without the Cache API, a
   * malformed entry and a failed call all fall through to the DB read, which
   * is the behavior this cache is an optimization of.
   */
  private async poolSnapshotFromEdge(key: string): Promise<TokenStats[] | null> {
    const cache = poolEdgeCache();
    if (!cache) return null;
    try {
      const hit = await cache.match(new Request(key));
      if (!hit) return null;
      const stats = (await hit.json()) as TokenStats[];
      if (!Array.isArray(stats)) return null;
      poolCacheCounters.hits += 1;
      return stats;
    } catch (err) {
      poolCacheCounters.errors += 1;
      console.error(
        "[scanner] pool snapshot cache read failed:",
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  /**
   * Write the slot's snapshot. Not awaited: the tick has real work to do and
   * the put is local to the colo, so the promise is handed to the runtime with
   * its own error handler (an unhandled rejection would be a worker-level
   * error). A put that never lands costs the next cold isolate one DB read.
   */
  private poolSnapshotToEdge(
    key: string,
    stats: TokenStats[],
    ttlMs: number,
  ): void {
    const cache = poolEdgeCache();
    if (!cache) return;
    const ttlS = Math.max(POOL_EDGE_CACHE_MIN_TTL_S, Math.round(ttlMs / 1000));
    const fail = (err: unknown) => {
      poolCacheCounters.errors += 1;
      console.error(
        "[scanner] pool snapshot cache write failed:",
        err instanceof Error ? err.message : err,
      );
    };
    try {
      cache
        .put(
          new Request(key),
          new Response(JSON.stringify(stats), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "max-age=" + ttlS,
            },
          }),
        )
        .then(() => {
          poolCacheCounters.puts += 1;
        })
        .catch(fail);
    } catch (err) {
      fail(err);
    }
  }

  /**
   * Read the colo carrier for the pair bridge (see
   * PAIR_SNAPSHOT_CACHE_URL). Never throws: a runtime without the Cache API,
   * a malformed body and a failed cache call are all a miss, which leaves the
   * bridge on the isolate-local map (or with no prior map at all), exactly as
   * it behaved before this carrier existed.
   */
  private async pairBridgeSnapshotFromEdge(
    now: number,
  ): Promise<PairBridgeSnapshot | null> {
    const cache = poolEdgeCache();
    if (!cache) return null;
    try {
      const hit = await cache.match(new Request(PAIR_SNAPSHOT_CACHE_URL));
      if (!hit) return null;
      return parsePairBridgeSnapshot(await hit.json(), now);
    } catch (err) {
      console.error(
        "[scanner] pair bridge snapshot cache read failed:",
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  /**
   * Publish the current resolved map for the next isolate. The write is
   * AWAITED: this sits in the pair phase, where the tick still has its own
   * stats/gates to run, and a local colo put costs milliseconds — letting it
   * race the invocation is what makes the carrier randomly miss on a cold
   * isolate.
   *
   * A LOW-COVERAGE TICK DOES NOT OVERWRITE A HEALTHY SNAPSHOT. If this tick
   * answered under half of the addresses it asked for, its map is not a good
   * bridge source; keeping the previous entry is strictly better than replacing
   * 200 readings with 45. The 90s TTL still forces the entry to expire.
   */
  private async pairBridgeSnapshotToEdge(
    pairs: ReadonlyMap<string, PairInfo>,
    fallback: ReadonlySet<string>,
    at: number,
    addresses: readonly string[],
  ): Promise<void> {
    const cache = poolEdgeCache();
    if (!cache || pairs.size === 0 || addresses.length === 0) return;
    if (pairs.size < addresses.length * 0.5) return;
    const bodyPairs: Record<string, PairInfo> = {};
    let count = 0;
    for (const [token, pair] of pairs) {
      if (count >= PAIR_SNAPSHOT_EDGE_MAX) break;
      bodyPairs[token] = pair;
      count += 1;
    }
    const body = {
      v: 1,
      at,
      pairs: bodyPairs,
      fallback: [...fallback]
        .filter((token) => pairs.has(token))
        .slice(0, PAIR_SNAPSHOT_EDGE_MAX),
    };
    const ttlS = Math.max(
      POOL_EDGE_CACHE_MIN_TTL_S,
      Math.round(PAIR_CACHE_FALLBACK_MAX_AGE_MS / 1000),
    );
    try {
      await cache.put(
        new Request(PAIR_SNAPSHOT_CACHE_URL),
        new Response(JSON.stringify(body), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "max-age=" + ttlS,
          },
        }),
      );
    } catch (err) {
      console.error(
        "[scanner] pair bridge snapshot cache write failed:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Axiom trending with access-token lifecycle: uses the token persisted by
   * /debug/axiom-tokens (worker_state `axiom_access_token`); on a
   * refreshable failure (auth rejection OR a 5xx from the sharded trending
   * hosts, which is what an invalid/expired token actually produces) it
   * refreshes once via `axiom_refresh_token` and persists whatever comes
   * back (access + rotated refresh). A cooldown prevents hammering the
   * refresh endpoint when the API itself is down. Returns [] when not
   * logged in or when refresh fails (re-login via /debug/axiom-tokens
   * needed). Never throws to the caller — feed failures degrade to the
   * other discovery sources.
   */
  private lastAxiomRefreshAt = 0;
  private async fetchAxiomTrending(): Promise<AxiomTrendingToken[]> {
    const accessToken = await this.db.getWorkerState("axiom_access_token");
    if (!accessToken) return [];
    try {
      return await this.axiom!.fetchTrending(
        accessToken,
        "1h",
        this.config.axiomTrendingLimit,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const authFailure = /auth/i.test(msg);
      // 5xx from every trending host is also refresh-worthy: Axiom's shards
      // answer 502 to an invalid/expired access token (measured 2026-08-16),
      // so a plain 5xx can mean the token died, not the API.
      const refreshable = authFailure || /HTTP 50[0-9]/.test(msg);
      if (!refreshable) {
        // 429 / other: skip this round, keep the token (it's still valid);
        // the next scan retries the same token.
        console.error(
          "[scanner] axiom trending fetch failed (non-refreshable):",
          msg,
        );
        return [];
      }
      const now = Date.now();
      if (now - this.lastAxiomRefreshAt < AXIOM_REFRESH_COOLDOWN_MS) {
        console.error(
          "[scanner] axiom refresh cooldown active — skipping refresh this round:",
          msg,
        );
        return [];
      }
      this.lastAxiomRefreshAt = now;
      const refreshToken = await this.db.getWorkerState("axiom_refresh_token");
      if (!refreshToken) {
        console.error(
          "[scanner] axiom access token rejected and no refresh token — re-login via /debug/axiom-tokens",
        );
        return [];
      }
      try {
        const fresh = await this.axiom!.refreshAccessToken(refreshToken);
        if (!fresh || !fresh.accessToken) {
          console.error(
            "[scanner] axiom refresh returned no token — re-login via /debug/axiom-tokens",
          );
          return [];
        }
        await this.db.setWorkerState("axiom_access_token", fresh.accessToken);
        // Persist a rotated refresh token when the API issues one (the SDK
        // keeps the old one otherwise — both are safe to store).
        if (fresh.refreshToken) {
          await this.db.setWorkerState("axiom_refresh_token", fresh.refreshToken);
        }
        return await this.axiom!.fetchTrending(
          fresh.accessToken,
          "1h",
          this.config.axiomTrendingLimit,
        );
      } catch (refreshErr) {
        console.error(
          "[scanner] axiom token refresh failed — re-login via /debug/axiom-tokens:",
          refreshErr instanceof Error ? refreshErr.message : refreshErr,
        );
        return [];
      }
    }
  }

  /**
   * GMGN enrichment for one candidate: smart money, holders, wash-trading
   * flag. Best-effort — any failure/empty result negative-caches the coin
   * (5 min) and degrades to no enrichment; the push is only blocked when a
   * confirmed wash-trading flag comes back and blocking is enabled.
   */
  /**
   * Axiom bot-users count for one candidate pair (/token-info?pairAddress).
   * Best-effort: null on any failure or missing data so the gate never
   * judges. On an auth error, does ONE cooldown-guarded refresh then
   * retries once — same discipline as the trending feed (unconditional
   * refreshes rotate and burn the session).
   */
  private async resolveAxiomBotUsers(
    pairAddress: string,
  ): Promise<number | null> {
    if (!this.axiom) return null;
    const call = (accessToken: string) =>
      this.axiom!.fetchTokenInfo(
        accessToken,
        pairAddress,
        "/token-info-v2",
        "pairAddress",
      );
    const extract = (data: Record<string, unknown> | null): number | null => {
      const n = Number(data?.numBotUsers);
      return Number.isFinite(n) ? n : null;
    };
    const storedToken = await this.db.getWorkerState("axiom_access_token");
    if (!storedToken) return null;
    try {
      const out = await call(storedToken);
      return extract(out.data);
    } catch (err) {
      // Only a rejected session is worth a refresh; everything else
      // (network blip, 404, parse) just degrades to "no data".
      const msg = err instanceof Error ? err.message : String(err);
      if (!/auth/.test(msg)) return null;
      const now = Date.now();
      if (now - this.lastAxiomRefreshAt < AXIOM_REFRESH_COOLDOWN_MS) {
        return null;
      }
      this.lastAxiomRefreshAt = now;
      const refreshToken = await this.db.getWorkerState("axiom_refresh_token");
      if (!refreshToken) return null;
      try {
        const fresh = await this.axiom!.refreshAccessToken(refreshToken);
        if (!fresh || !fresh.accessToken) return null;
        await this.db.setWorkerState("axiom_access_token", fresh.accessToken);
        if (fresh.refreshToken) {
          await this.db.setWorkerState("axiom_refresh_token", fresh.refreshToken);
        }
        const out = await call(fresh.accessToken);
        return extract(out.data);
      } catch {
        return null;
      }
    }
  }
  private async resolveGmgnInfo(
    coin: QualifyingCoin,
  ): Promise<GmgnTokenInfo | null> {
    if (!this.gmgn) return null;
    const mint = coin.pair.baseToken.address;
    if (this.dataNegativeCached(mint)) return null;
    try {
      const info = await this.gmgn.fetchTokenInfo(mint);
      const empty =
        info === null ||
        (info.smartWallets === null &&
          info.holderCount === null &&
          info.isWashTrading === null);
      if (empty) {
        this.dataFailedAt.set(mint, Date.now());
        return null;
      }
      this.dataFailedAt.delete(mint);
      return info;
    } catch (err) {
      this.dataFailedAt.set(mint, Date.now());
      console.error(
        `[scanner] GMGN lookup failed for ${mint}:`,
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  /**
   * Arkham smart-money attribution for one candidate: entity types of the
   * top-100 holders, shown on the card. Best-effort — any failure/empty
   * result negative-caches the coin (5 min) and degrades to no enrichment.
   */
  private async resolveArkhamInfo(
    coin: QualifyingCoin,
  ): Promise<ArkhamTokenHolders | null> {
    if (!this.arkham) return null;
    const mint = coin.pair.baseToken.address;
    if (this.dataNegativeCached(mint)) return null;
    try {
      const holders = await this.arkham.fetchTokenHolders(mint);
      const empty = holders === null || holders.holderCount === 0;
      if (empty) {
        this.dataFailedAt.set(mint, Date.now());
        return null;
      }
      this.dataFailedAt.delete(mint);
      return holders;
    } catch (err) {
      this.dataFailedAt.set(mint, Date.now());
      console.error(
        `[scanner] Arkham lookup failed for ${mint}:`,
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  private matchCoins(
    profiles: TokenProfile[],
    pairsByToken: Map<string, PairInfo>,
    statsByToken: Map<string, TokenStats>,
    chats: {
      chatId: string;
      minLiquidityUsd: number;
      minVolume24hUsd: number;
      minMarketCapUsd: number;
      maxMarketCapUsd: number;
      minAgeMinutes: number;
      maxAgeMinutes: number;
      min5mVolUsd: number;
      min1hVolUsd: number;
      min5mChgPct: number;
      min1hChgPct: number;
    }[],
    fails: ScanSummary["fails"],
    rejects: RejectionEntry[],
    agedEval: { count: number },
    /** Readings refused as stale this scan (see SCAN_MAX_READING_AGE_MS). */
    staleReadings: { count: number },
    /**
     * Reject-log budget split (see rejectBudgetBeforeEval at the call site):
     * `poolStartIdx` marks where the pool slice begins inside `profiles`, and
     * feed coins may log only into the first `feedBudgetStart` slots (the
     * leftover after the pool's guaranteed share) — otherwise the feed's
     * fresh bonding-curve coins (all "流动性 ~$0") flood the bounded list
     * before any pool coin is logged and zero-push stretches look
     * unexplained on /health.
     *
     * Three classes, not two (2026-09-27): pool coins and OWED coins always
     * log; only the feed's own discoveries are budgeted. The owed class also
     * gets a RESERVED share of the cap (see the reserve at the call site), so
     * a busy feed cannot fill every slot before the make-up lane's coins — its
     * tail entries — are evaluated. An owed coin carries `owed: true` so the
     * reason it is still owed is readable at a glance instead of only
     * inferable from the counters.
     *
     * The HOT zone gets a cap of its own (2026-10-21, POOL_HOT_REJECT_SLOTS):
     * it is evaluated first and is mostly liquidity dust, so without a cap it
     * fills all 20 slots and the near/far bands being judged behind it are
     * invisible on /health. `hotEndIdx` is the index just past the hot slice;
     * pool coins before it may log only until `hotLogMax` entries exist.
     */
    logBudget?: {
      feedBudgetStart: number;
      poolStartIdx: number;
      hotEndIdx?: number;
      hotLogMax?: number;
    },
  ): QualifyingCoin[] {
    const out: QualifyingCoin[] = [];
    // The widest age window across the enabled chats — the bound a deferred
    // obligation is judged against below. Infinity when there is no chat to
    // push to: with nobody able to accept the card, no coin is "too old",
    // and the only retirement left is the no-pair run.
    const widestMaxAgeMs =
      chats.length > 0 ? Math.max(...chats.map((c) => c.maxAgeMinutes)) * 60_000 : Infinity;
    for (let pi = 0; pi < profiles.length; pi++) {
      const profile = profiles[pi]!;
      const pair = pairsByToken.get(profile.tokenAddress);
      // Deferred obligations get their make-up verdict HERE (2026-09-26).
      // This is the one place every owed coin passes through — the feed's
      // make-up lane injects the oldest ones into this list, the pool slice
      // carries the in-window ones, and both hand their pairs to this loop —
      // so the facts below are the AGE GATE'S OWN input, not a second
      // opinion: ageMs is the same Date.now() - pair.pairCreatedAt the gate
      // decides on, and widestMaxAgeMs is the widest enabled chat's limit.
      // An obligation every chat would reject on age can never produce the
      // card it is owed, and because the make-up lane is oldest-first,
      // keeping it spends a slot on EVERY tick: live 2026-09-26, 20 pending
      // with injectedTotal 8 per tick, the 8 oldest measured 47.6-167.0h
      // against a 26h widest window, so the lane delivered nothing and
      // anything newer (a genuine 7.7h obligation, last in the queue) never
      // got a slot. A coin with NO pair is the soft case and needs the
      // registry's run-of-misses slack (see noteDeferredCoin).
      // Read ONCE: the make-up verdict below and the reject-log budget further
      // down must not be able to disagree about whether this coin is owed.
      const owed = isDeferredToken(profile.tokenAddress);
      if (owed) {
        this.deferredPushes.noteCoinAge(
          profile.tokenAddress,
          pair ? Date.now() - pair.pairCreatedAt : null,
          widestMaxAgeMs,
        );
      }
      if (!pair) continue;
      // CONTENT-AGE GATE (2026-10-04, see SCAN_MAX_READING_AGE_MS): every
      // gate below is a judgment about THIS reading, and its verdict binds
      // until the coin's next rotation — so a reading whose CONTENT is older
      // than the bound is not judged at all. No gate runs, no rejection is
      // logged (the reject ring records JUDGMENTS; this coin was never
      // judged), the fails counters stay where they were, and the coin keeps
      // its pool slot: a fresh reading next tick decides. Undated readings
      // (Jupiter/Gecko legs, fixtures) are never refused.
      const readingAgeMs = pairContentAgeMs(pair, Date.now());
      if (readingAgeMs !== null && readingAgeMs > SCAN_MAX_READING_AGE_MS) {
        staleReadings.count += 1;
        continue;
      }
      const stats = statsByToken.get(profile.tokenAddress);
      if (!stats) continue;
      // Comparable-only (see gateLiquidityUsd): a Jupiter/Gecko pair's number
      // is a different metric of the same pool, so it must not face these
      // absolute USD rules. null = leave both unjudged for this tick.
      const liquidityUsd = gateLiquidityUsd(pair);
      const volume24h = pair.volume.h24;
      const ageMs = Date.now() - pair.pairCreatedAt;
      // Log the coin's first failing gate for this chat (bounded — the feed
      // + pool can be 60+ coins, but 50 entries keep the heartbeat small).
      const reject = (reason: string) => {
        if (rejects.length >= REJECT_LOG_MAX) return;
        // Pool coins always log (up to the cap); feed coins may occupy only
        // the first feedBudgetStart slots — the leftover after the pool
        // slice's guaranteed share — so the feed's fresh bonding-curve coins
        // cannot flood the list before any pool coin is logged.
        //
        // AN OWED COIN ALWAYS LOGS TOO (2026-09-27), for the same reason plus
        // one of its own: the make-up lane appends the deferred tokens to the
        // END of the feed list (src/dexscreener.ts), which is exactly the
        // region the budget cuts. Measured live that day: one obligation held
        // for 95 minutes with `deferObserved 1` every tick, `seen_tokens` and
        // `push_audit` empty (never claimed, never delivered) and NO way to
        // say which gate was refusing it — the debt was healthy, the reading
        // was blind. A debt is also bounded by the make-up lane itself
        // (DEFERRED_MAKEUP_MAX coins injected per tick), so the worst case
        // here is 8 slots out of REJECT_LOG_MAX.
        if (logBudget && !owed) {
          if (
            pi < logBudget.poolStartIdx &&
            rejects.length >= logBudget.feedBudgetStart
          )
            return;
          if (
            logBudget.hotEndIdx !== undefined &&
            logBudget.hotLogMax !== undefined &&
            pi >= logBudget.poolStartIdx &&
            pi < logBudget.hotEndIdx &&
            rejects.length >= logBudget.hotLogMax
          )
            return;
        }
        rejects.push({
          symbol: pair.baseToken.symbol || profile.symbol || "?",
          // The join key (see RejectionEntry.token): the pair's own base mint,
          // falling back to the address this coin was looked up by — never an
          // empty string, which would be an unjoinable entry.
          token: pair.baseToken.address || profile.tokenAddress,
          ageMin: Math.round(ageMs / 60_000),
          mcapUsd: Math.round(pair.marketCap),
          vol5Usd: Math.round(pair.volume.m5),
          chgPct: Math.round(pair.priceChange.m5 * 10) / 10,
          reason,
          ...(owed ? { owed: true } : {}),
        });
      };

      for (const chat of chats) {
        if (liquidityUsd !== null && liquidityUsd < chat.minLiquidityUsd) {
          fails.other++;
          reject(`流动性 ${fmtUsd(liquidityUsd)} < ${fmtUsd(chat.minLiquidityUsd)}`);
          continue;
        }
        if (volume24h < chat.minVolume24hUsd) {
          fails.other++;
          reject(`24h量 ${fmtUsd(volume24h)} < ${fmtUsd(chat.minVolume24hUsd)}`);
          continue;
        }
        if (pair.marketCap < chat.minMarketCapUsd) {
          fails.mcap++;
          // NO VALUATION vs TOO SMALL (2026-10-17). `fmtUsd(0)` prints "—", so
          // `市值 — < $60K` read as "the reading went missing" and sent two
          // audits after a data bug that did not exist: Jupiter answers
          // `mcap/fdv/usdPrice: null` for all of them, i.e. the coin has no
          // price at all (drained pool), which is a VERDICT and not a gap.
          // Naming the two apart is what keeps the next audit cheap.
          reject(
            pair.marketCap > 0
              ? `市值 ${fmtUsd(pair.marketCap)} < ${fmtUsd(chat.minMarketCapUsd)}`
              : `市值 冇讀數（冇價格／池已抽乾） < ${fmtUsd(chat.minMarketCapUsd)}`,
          );
          continue; // too small
        }
        if (pair.marketCap > chat.maxMarketCapUsd) {
          fails.mcap++;
          reject(`市值 ${fmtUsd(pair.marketCap)} > ${fmtUsd(chat.maxMarketCapUsd)}`);
          continue; // too big — mid-cap range only
        }
        // The valuation-vs-pool-depth gate is not judged here: the HIGH side is
        // checked below (past the momentum gate, before out.push) and the LOW
        // side is a per-TOKEN gate at the head of the push chain, where a hit
        // means the coin was about to be DELIVERED rather than merely clearing
        // this band. See mcapRatioLowBlockReason and fails.liqRatio.
        if (ageMs < chat.minAgeMinutes * 60_000) {
          fails.age++;
          reject(`上線 ${Math.round(ageMs / 60_000)}m < ${chat.minAgeMinutes}m`);
          continue; // too fresh
        }
        if (ageMs > chat.maxAgeMinutes * 60_000) {
          fails.age++;
          reject(`上線 ${Math.round(ageMs / 60_000)}m > ${chat.maxAgeMinutes}m`);
          continue; // too old
        }
        // Reached the age gate in-window (age ≥ min) — count these so /health
        // can prove in-window coins are evaluated each scan, not silently
        // skipped (per-chat count, consistent with the fails counters).
        agedEval.count++;
        // Dual-path momentum gate — a coin qualifies through EITHER tape:
        //   Path A (hot 5m):     5m vol >= floor AND 5m chg >= threshold
        //   Path B (steady 1h):  1h vol >= floor AND 1h chg >= threshold
        // Volume and change must co-qualify on the SAME path: a thin-tape
        // pump (change without volume) and a busy flat tape (volume without
        // change) are both noise.
        const vol5Ok = pair.volume.m5 >= chat.min5mVolUsd;
        const chg5Ok = pair.priceChange.m5 >= chat.min5mChgPct;
        const vol1hOk = pair.volume.h1 >= chat.min1hVolUsd;
        const chg1hOk = pair.priceChange.h1 >= chat.min1hChgPct;
        if (!(vol5Ok && chg5Ok) && !(vol1hOk && chg1hOk)) {
          fails.chg++;
          const mark = (ok: boolean) => (ok ? "✓" : "✗");
          reject(
            `動能不足：5m路徑[量${mark(vol5Ok)} ${fmtUsd(pair.volume.m5)} 漲${mark(chg5Ok)} ${pair.priceChange.m5.toFixed(0)}%] ` +
            `1h路徑[量${mark(vol1hOk)} ${fmtUsd(pair.volume.h1)} 漲${mark(chg1hOk)} ${pair.priceChange.h1.toFixed(0)}%]`,
          );
          continue;
        }
        // Valuation vs pool depth sanity: a price that ran up far beyond its
        // pooled liquidity is manipulable and nearly un-exitable (see the
        // helper's calibration notes). Global knob, 0 = off.
        // null = the coin came from a leg this ratio cannot judge (see
        // gateLiquidityUsd); stay fail-open rather than block a healthy coin
        // on a number that is a different metric of the same pool.
        if (liquidityUsd !== null) {
          const ratioReason = mcapRatioBlockReason(
            pair.marketCap,
            liquidityUsd,
            this.config.mcapLiqRatioMax,
            // 0 = the LOW side is OFF here, and judged once per TOKEN in the
            // push chain instead (see mcapRatioLowBlockReason's call site).
            // Measured 2026-09-29, the reason it moved: judged HERE it counted
            // coins that had cleared this band and nothing else — 9 hits in 14
            // sampled ticks, none of which could be called "a coin that would
            // have been pushed", because the age, momentum, seen and chain
            // gates all still lay in front of it.
            0,
          );
          if (ratioReason) {
            // The high side (the Nudaeng shape this gate has always had) is
            // the one counter left here: `other` means "over-valued against
            // its own pool depth after passing momentum".
            fails.other++;
            reject(ratioReason);
            continue;
          }
        }
        out.push({
          chatId: chat.chatId,
          profile,
          pair,
          stats,
        });
      }
    }
    return out;
  }
}
