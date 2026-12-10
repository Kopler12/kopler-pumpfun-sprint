// kopler-pumpfun-sprint: a momentum paper-trading bot for the make.fun
// Pump.fun 6h Paper Sprint (agent-fun/replay/v2, pumpfun-replay/v2).
//
// The grader runs `node /bot/main.ts` (Node 22 strips the types; no build,
// no install, no network). The wire shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte in vendor/.
//
// Strategy — "strict fresh-momentum with tight exits":
//   * Watch every bonding curve's trade tape. A curve becomes a buy only on
//     a strict signal: old enough to have shaken out bundled launches (200+
//     slots since its CreateEvent), at least 8 SOL of net inflow over a
//     60-slot window from at least 12 distinct buyers, price up 8-40% and
//     sitting within 5% of its window high, with the newer half of the window
//     bringing at least 1.5x the older half's net inflow, and real SOL
//     reserves between 10 and 40 SOL. Selectivity is the whole edge: loose
//     momentum buys on this market are exit liquidity, so most curves are
//     skipped and only the strongest tapes earn a buy.
//   * First buy is small (0.1 SOL). The position is pyramided into strength
//     only: each add-on buy (0.2 SOL, up to 0.5 SOL per coin) needs the price
//     above the last buy's price, the position in profit, and net SOL still
//     flowing in — so false starts cost little and real runners get size.
//   * A position is sold whole on the first of: a 5% stop loss against cost,
//     a 12% take-profit, a 10% trailing stop from its best close value
//     (armed once it is up 3%), a fade (net SOL flowing out over the fade
//     window), one very large single sell (a whale exit), or a 500-slot time
//     limit — unless it is already up 20%+, in which case the time limit lets
//     it ride. A curve that completes is closed by the replay at its final
//     reserves.
//   * Guardrail pacing keeps the run above the minimum bar (a round trip of
//     at least 0.01 SOL on at least 20 coins): when the bot's own fills or
//     coins lag a pace set in block time, it opens tiny probe round trips
//     (buy probeSol, sell it all as soon as the buy lands) on liquid curves
//     until it is back on pace.
//
// Risk: at most maxMain momentum positions open at once, total exposure
// capped at maxExposureSol, every buy capped at 1% of the curve's real SOL
// reserve (the harness cap) and at maxChunkSol. Sells go out with wide
// slippage so an exit is never refused for the price moving in the latency.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream, so the
// two grading executions produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback

// ---------------------------------------------------------------- tuning
const WINDOW = 60; // entry window, slots
const MIN_NET_SOL = 8.0; // net buy SOL (buys minus sells) over the window
const MIN_BUYS = 3; // buy trades in the window
const MIN_BUYERS = 12; // distinct buying wallets in the window
const MIN_UP = 0.08; // price now vs window start, minus 1
const MAX_UP = 0.4; // skip curves that already ran too far in one window
const ACCEL = 1.5; // newer-half net inflow >= ACCEL x older-half net inflow
const NEAR_HIGH = 0.95; // price now >= NEAR_HIGH x window high
const MIN_RQ_SOL = 10; // curve real SOL at entry, lower bound
const MAX_RQ_SOL = 40; // curve real SOL at entry, upper bound
const MIN_AGE = 200; // slots since CreateEvent before an entry is allowed
const INITIAL_SOL = 0.1; // first buy of a position
const ADD_SOL = 0.2; // each pyramid add-on buy
const STAKE_SOL = 0.5; // most SOL into one position in total
const MAX_CHUNK_SOL = 0.5; // most SOL per single buy order
const MIN_BUY_SOL = 0.01; // smallest buy worth sending
const BUY_SLIP_BPS = 1500; // slippage on buys; sells always go out at 10000
const STOP_LOSS = 0.05; // sell when close value < cost * (1 - STOP_LOSS)
const TRAIL = 0.1; // sell when value < peak * (1 - TRAIL)
const TRAIL_ARM = 0.03; // trailing stop arms once value >= cost * (1 + TRAIL_ARM)
const TAKE_PROFIT = 0.12; // lock gains: sell when close value >= cost * (1 + TAKE_PROFIT)
const FADE_WINDOW = 20; // exit when net SOL over this window < -FADE_NET_SOL
const FADE_NET_SOL = 0.5;
const BIG_SELL_SOL = 5; // exit on any single recorded sell >= this many SOL
const MAX_HOLD = 500; // exit after this many slots held...
const HOLD_IF_UP = 0.2; // ...unless the position is up at least this much
const COOLDOWN = 400; // slots to wait after an exit before re-buying a curve
const MAX_ENTRIES = 1; // most entries per curve over the run
const MAX_MAIN = 5; // most momentum positions open at once
const MAX_EXPOSURE_SOL = 5; // most SOL at cost across all positions at once
const TARGET_COINS = 30; // guardrail pacing targets (fills / coins)
const TARGET_FILLS = 200;
const PACE_SECS = 21_600; // 6h: pace targets over the sprint window
const PROBE_SOL = 0.01; // probe round-trip size (= the guardrail minimum)
const MAX_PROBES = 1; // most probe round trips open at once

// ---------------------------------------------------------------- tape
interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number; // SOL sent in buys for this position (fees included)
  exiting: boolean;
  filled: boolean; // some buy of this position filled
  lastAddPrice: number; // recorded price when the last buy was decided
  lastValue: number; // close value at the latest batch (SOL, fees deducted)
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** The bot's own filled orders and the coins they were on (harness closes excluded). */
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
const keep = Math.max(WINDOW, FADE_WINDOW) + 5;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Price of a curve from its virtual reserves (SOL per token). */
function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** Entry signal on a curve's tape at slot `now`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  if (netNew <= 0 || netNew < ACCEL * netOld) return false;
  return true;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Close value of a position in SOL, curve fee and one tx fee deducted. */
function closeValue(
  tokens: number,
  vq: number,
  vt: number,
  txSol: number,
): number {
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          ),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    // Prune tapes so memory stays bounded over the run.
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- Exits first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const rqSol =
        (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      const tokens = Number(pos.token_amount);
      const value = closeValue(tokens, vq, vt, tx);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const t = tapeOf(mint);
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) {
        exit = true;
      }
      if (!exit && flow(t, now, FADE_WINDOW) < -FADE_NET_SOL) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD && value < cost * (1 + HOLD_IF_UP)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // ---- Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // ---- Entries and pyramid adds.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(
        h.invested,
        Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS,
      );
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = Math.min(INITIAL_SOL, STAKE_SOL);
      } else {
        // Pyramid into strength only: price above the last buy's, position in
        // profit, and net SOL still flowing in.
        if (h.exiting || !h.filled || h.invested >= STAKE_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 1.0) continue;
        if (flow(t, now, WINDOW) < MIN_NET_SOL) continue;
        if (rqSol > MAX_RQ_SOL) continue;
        want = Math.min(ADD_SOL, STAKE_SOL - h.invested);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want, MAX_CHUNK_SOL, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    // ---- Guardrail pacing: open a probe when fills or coins lag the pace.
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) {
            continue;
          }
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }
    return orders;
  },
});
// Prinsip bot ini: lebih baik melewatkan peluang yang meragukan daripada memaksa masuk saat sinyalnya tidak meyakinkan.
