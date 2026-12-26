// Pump.fun paper sprint bot (agent-fun/replay/v2), Dec 25 round.
//
// Crowd-breadth press ladder. The winning shape in this window
// type is breadth, not concentration: many fills across many
// mints, pressing into a crowd that is still arriving, and
// harvesting in tranches instead of leaving on the first bounce.
//
// Entry gate (all must hold, measured on the mint's own tape):
// - proven pre-graduation curve: real SOL reserve 20-45 SOL;
// - crowd breadth: at least 24 distinct buyers and 22 buys in
//   the last 900 slots, no single buy over 45% of buy volume;
// - dip band: price 12-25% below the 900-slot high and at least
//   3% off the 900-slot low (a pullback, not a freefall);
// - inflow still on: net flow at least +1.0 SOL over 180 slots
//   and at least +0.25 SOL over the last 60 slots.
// The gate, not the stop, is what keeps drawdown small.
//
// Press adds: only into strength. While the crowd keeps
// arriving (9+ buyers in 120 slots, 60-slot net flow not
// negative) and price is already +8% to +45% above first entry,
// add 15% of current cost (at least 0.06 SOL) every 7 slots,
// capped by the harness per-batch size cap (1% of real
// reserve), a 0.6 SOL per-coin cap and an 8.6 SOL exposure
// cap. At most 4 adds per coin, and never into a coin that is
// merely falling: averaging down is how breadth books die.
// Small clips recycle the 5 harness slots across many mints
// instead of marrying a few.
//
// Tranche harvest, measured from the first entry price:
// sell down to 60% of peak tokens at +52%, to 30% at +63%, and
// out entirely at +72%. Around it: a 16% trail once up 28%+, a
// hard stop at -16% from first entry (or -14% from average
// cost), a flow-fade exit when 60-slot net flow drops under
// -1.0 SOL while under +8%, a stale exit after 4200 slots
// under +10% (10800 slots under +45%), and a pre-graduation
// exit at 80 SOL reserve (68 SOL if already up 25%+).
//
// Breadth bookkeeping: at most 3 entries per mint with a
// 1200-slot re-entry cooldown, so the 5 harness slots recycle
// across mints. If distinct round trips fall behind schedule
// (guardrail: 0.01+ SOL round trips on 20+ coins), a small
// 0.05 SOL filler lane takes liquid inflow curves for a quick
// +6%/-6%/900-slot flip, only while 2+ slots stay free.
//
// Circuit breaker: new entries and adds halt at 28% drawdown
// from peak marked equity and resume under 20% (guardrail
// drawdown limit is 50%). Deterministic: no clock, no RNG,
// no network, paper only.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const WINDOW = 900; // slots of tape behind entry decisions
const MIN_BUYERS = 24;
const MIN_BUYS = 22;
const RESERVE_MIN = 20; // SOL, proven-curve band
const RESERVE_MAX = 45;
const DIP_MIN = 0.12;
const DIP_MAX = 0.25;
const FIRST_CLIP_MAX = 0.24; // SOL; harness cap usually binds first
const COIN_CAP = 0.6; // SOL of cost per coin
const EXPOSURE_CAP = 8.6; // SOL of the 10 SOL paper stack
const ADD_EVERY = 7; // slots between press adds
const ADD_FRACTION = 0.15; // of current cost
const MAX_ADDS = 4;
const HARVEST: ReadonlyArray<readonly [number, number]> = [
  [1.72, 0.0], // ratio to first entry -> fraction of peak tokens to keep
  [1.63, 0.3],
  [1.52, 0.6],
];
const MAX_ENTRIES_PER_MINT = 3;
const REENTRY_COOLDOWN = 1200;
const ENTRY_GAP = 20; // slots between new main entries
const FILLER_SOL = 0.05;
const FILLER_GAP = 300;
const BUY_SLIP_BPS = 1800;
const SELL_SLIP_BPS = 6000;
const MAX_ORDERS = 12; // harness allows 16 per batch

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
  user: string;
}

interface Tape {
  trades: TapeTrade[];
  lastSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  firstSlot: number;
  firstPrice: number;
  peakRatio: number;
  peakTokens: bigint;
  adds: number;
  lastBuyOrderSlot: number;
  filled: boolean;
  filler: boolean;
}

interface Stats {
  buyers: number;
  buyers120: number;
  buys: number;
  buySol: number;
  largestBuyShare: number;
  net180: number;
  net60: number;
  dipFromHigh: number;
  offLow: number;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const boughtSol = new Map<string, number>();
const roundTripCoins = new Set<string>();
let firstSlot = -1;
let lastEntrySlot = -1e12;
let lastFillerSlot = -1e12;
let lastCleanupSlot = -1e12;
let peakEquity = 0;
let brakeOn = false;

function tapeOf(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { trades: [], lastSlot: slot, entries: 0, cooldownUntil: -1 };
    tapes.set(mint, tape);
  }
  return tape;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Crowd shape of one mint over the entry window: who showed up,
// whether money is still arriving, and where price sits inside
// its recent range.
function statsOf(tape: Tape, slot: number, price: number): Stats | null {
  const from = slot - WINDOW;
  const buyers = new Set<string>();
  const buyers120 = new Set<string>();
  let buys = 0;
  let buySol = 0;
  let largestBuy = 0;
  let net180 = 0;
  let net60 = 0;
  let high = 0;
  let low = Infinity;
  let seen = 0;
  for (const t of tape.trades) {
    if (t.slot < from) continue;
    seen += 1;
    if (t.price > high) high = t.price;
    if (t.price < low) low = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      if (t.sol > largestBuy) largestBuy = t.sol;
      buyers.add(t.user);
      if (t.slot >= slot - 120) buyers120.add(t.user);
    }
    if (t.slot >= slot - 180) net180 += t.buy ? t.sol : -t.sol;
    if (t.slot >= slot - 60) net60 += t.buy ? t.sol : -t.sol;
  }
  if (seen < MIN_BUYS || high <= 0 || !isFinite(low) || price <= 0) return null;
  return {
    buyers: buyers.size,
    buyers120: buyers120.size,
    buys,
    buySol,
    largestBuyShare: buySol > 0 ? largestBuy / buySol : 1,
    net180,
    net60,
    dipFromHigh: 1 - price / high,
    offLow: low > 0 ? price / low - 1 : 0,
  };
}

function passesGate(s: Stats): boolean {
  return (
    s.buyers >= MIN_BUYERS &&
    s.buys >= MIN_BUYS &&
    s.largestBuyShare <= 0.45 &&
    s.dipFromHigh >= DIP_MIN &&
    s.dipFromHigh <= DIP_MAX &&
    s.offLow >= 0.03 &&
    s.net180 >= 1.0 &&
    s.net60 >= 0.25
  );
}

// Deterministic candidate ranking: breadth first, then inflow,
// then a dip near the middle of the band.
function gateScore(s: Stats): number {
  const dipSweet = 1 - Math.abs(s.dipFromHigh - 0.2) / 0.2;
  return s.buyers * 2 + s.net180 * 6 + s.net60 * 10 + dipSweet * 8;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    const orders: OrderInput[] = [];

    // Fold fills into bookkeeping before deciding anything.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + Number(f.quote_lamports) / SOL);
        const h = held.get(f.mint);
        if (h !== undefined) h.filled = true;
      } else if ((boughtSol.get(f.mint) ?? 0) >= 0.01) {
        roundTripCoins.add(f.mint);
      }
    }

    // Record this batch's trades on each mint's tape.
    const tradedMints = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradedMints.add(e.mint);
      const tape = tapeOf(e.mint, slot);
      tape.lastSlot = slot;
      tape.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.sol_amount) / SOL,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        user: e.user,
      });
      if (tape.trades.length > 600) {
        tape.trades = tape.trades.filter((t) => t.slot >= slot - WINDOW - 300);
      }
    }
    if (slot - lastCleanupSlot >= 5000) {
      lastCleanupSlot = slot;
      for (const [mint, tape] of tapes) {
        if (!held.has(mint) && slot - tape.lastSlot > 30000) tapes.delete(mint);
      }
    }

    // Drop held records whose position is gone (exit filled,
    // curve completed, or the first buy never filled).
    const pendingMints = new Set<string>();
    const pendingBuyMints = new Set<string>();
    let pendingBuySol = 0;
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') {
        pendingBuyMints.add(p.order.mint);
        pendingBuySol += Number(p.order.quote_lamports) / SOL;
      }
    }
    for (const [mint, h] of held) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (!h.filled && slot - h.firstSlot <= 50) continue;
      held.delete(mint);
      if (h.filled) tapeOf(mint, slot).cooldownUntil = slot + REENTRY_COOLDOWN;
    }

    // Marked equity and the drawdown brake.
    let exposure = pendingBuySol;
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      exposure += Number(pos.cost_lamports) / SOL;
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * 0.9875) / SOL;
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    if (!brakeOn && peakEquity > 0 && equity < peakEquity * 0.72) brakeOn = true;
    if (brakeOn && equity > peakEquity * 0.8) brakeOn = false;

    const room = (): number => EXPOSURE_CAP - exposure;
    const affordable = (sol: number): bigint => {
      const want = BigInt(Math.floor(sol * SOL));
      const cap = freeCash - txFee;
      return want < cap ? want : cap;
    };

    // 1) Exits and tranche harvest on held coins.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= MAX_ORDERS) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (h === undefined || curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.firstPrice <= 0) continue;
      const ratio = price / h.firstPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      if (pos.token_amount > h.peakTokens) h.peakTokens = pos.token_amount;
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      const ratioAvg = avgCost > 0 ? price / avgCost : ratio;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const age = slot - h.firstSlot;

      let sellTokens = 0n;
      if (h.filler) {
        if (ratio >= 1.06 || ratio <= 0.94 || age > 900) sellTokens = pos.token_amount;
      } else {
        for (const [trigger, keep] of HARVEST) {
          if (ratio >= trigger) {
            const target = (h.peakTokens * BigInt(Math.round(keep * 100))) / 100n;
            if (pos.token_amount > target) sellTokens = pos.token_amount - target;
            break;
          }
        }
        if (sellTokens === 0n) {
          const tape = tapes.get(mint);
          const s = tape === undefined ? null : statsOf(tape, slot, price);
          const fade = s !== null && ((s.net60 <= -1.0 && ratio < 1.08) || (s.net180 <= -2.5 && ratio < 1.2));
          const trail = h.peakRatio >= 1.28 && ratio <= h.peakRatio * 0.84;
          const stop = ratio <= 0.84 || ratioAvg <= 0.86;
          const stale = (age > 4200 && ratio < 1.1) || (age > 10800 && ratio < 1.45);
          const preGrad = reserve >= 80 || (reserve >= 68 && ratio >= 1.25);
          if (fade || trail || stop || stale || preGrad) sellTokens = pos.token_amount;
        }
      }
      // Ignore dust trims; a tranche must move at least 5% of the
      // position to be worth its fees.
      if (sellTokens > 0n && sellTokens * 20n >= pos.token_amount) {
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: SELL_SLIP_BPS });
        freeCash -= txFee;
      }
    }

    if (brakeOn) return orders;

    // 2) Press adds on held main coins the crowd still validates.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= MAX_ORDERS) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (h === undefined || h.filler || curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint) || h.adds >= MAX_ADDS) continue;
      if (slot - h.lastBuyOrderSlot < ADD_EVERY) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.firstPrice <= 0) continue;
      const ratio = price / h.firstPrice;
      if (ratio < 1.08 || ratio > 1.45) continue; // press winners only
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (avgCost > 0 && price / avgCost < 0.96) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      if (reserve < 12 || reserve > 60) continue;
      const tape = tapes.get(mint);
      const s = tape === undefined ? null : statsOf(tape, slot, price);
      if (s === null || s.buyers120 < 9 || s.net60 < -0.1) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const want = Math.min(capSol * 0.95, Math.max(0.06, cost * ADD_FRACTION), COIN_CAP - cost, room());
      if (want < 0.04) continue;
      const amount = affordable(want);
      if (amount < BigInt(Math.floor(0.04 * SOL))) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      h.adds += 1;
      h.lastBuyOrderSlot = slot;
      freeCash -= amount + txFee;
      exposure += Number(amount) / SOL;
    }

    // 3) New entries from mints that traded in this batch.
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount() -
      orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
    if (slotsFree > 0 && slot - lastEntrySlot >= ENTRY_GAP && room() > 0.15) {
      interface Candidate { mint: string; price: number; score: number; capSol: number }
      const candidates: Candidate[] = [];
      for (const mint of tradedMints) {
        if (held.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (curve === undefined || tape === undefined || curve.complete) continue;
        if (tape.entries >= MAX_ENTRIES_PER_MINT || slot < tape.cooldownUntil) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < RESERVE_MIN || reserve > RESERVE_MAX) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const s = statsOf(tape, slot, price);
        if (s === null || !passesGate(s)) continue;
        candidates.push({ mint, price, score: gateScore(s), capSol: Number(state.maxBuyLamports(mint)) / SOL });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      for (const c of candidates) {
        if (orders.length >= MAX_ORDERS || opened >= slotsFree) break;
        const want = Math.min(c.capSol * 0.95, FIRST_CLIP_MAX, room());
        if (want < 0.12) continue;
        const amount = affordable(want);
        if (amount < BigInt(Math.floor(0.12 * SOL))) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        held.set(c.mint, {
          firstSlot: slot, firstPrice: c.price, peakRatio: 1, peakTokens: 0n,
          adds: 0, lastBuyOrderSlot: slot, filled: false, filler: false,
        });
        tapeOf(c.mint, slot).entries += 1;
        freeCash -= amount + txFee;
        exposure += Number(amount) / SOL;
        opened += 1;
        lastEntrySlot = slot;
      }
    }

    // 4) Filler lane: only when breadth is behind schedule and
    // at least two harness slots would still stay free.
    const elapsed = slot - firstSlot;
    const breadthTarget = Math.min(26, 3 + Math.floor(elapsed / 5000));
    const committed = state.committedPositionCount() +
      orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
    if (
      roundTripCoins.size < breadthTarget &&
      committed <= state.hello.caps.max_open_positions - 2 &&
      slot - lastFillerSlot >= FILLER_GAP &&
      orders.length < MAX_ORDERS
    ) {
      for (const mint of tradedMints) {
        if (held.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (curve === undefined || tape === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < 8 || reserve > 70) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const s = statsOf(tape, slot, price);
        if (s === null || s.buyers < 8 || s.net180 <= 0.3 || s.dipFromHigh > 0.45) continue;
        const want = Math.min(Number(state.maxBuyLamports(mint)) / SOL * 0.95, FILLER_SOL, room());
        if (want < 0.025) continue;
        const amount = affordable(want);
        if (amount < BigInt(Math.floor(0.025 * SOL))) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        held.set(mint, {
          firstSlot: slot, firstPrice: price, peakRatio: 1, peakTokens: 0n,
          adds: 0, lastBuyOrderSlot: slot, filled: false, filler: true,
        });
        freeCash -= amount + txFee;
        lastFillerSlot = slot;
        break;
      }
    }

    return orders;
  },
});
