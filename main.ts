// Dip-Bounce Recycler: breadth-first dip pyramid on the Pump.fun replay.
// Entry idea: a mature curve that has fallen to 50-70% of its trailing peak
// and is already bouncing off its low, with buyers back in control of the
// tape, is a recycling candidate. We stage in small (the per-batch order cap
// is 1% of real reserve anyway), keep adding toward a five-SOL cost target
// while the liquidation gain stays above -10%, and recycle the capital on a
// +25% take-profit, a -12% stop, a trailing giveback, a stalled winner, or
// a hard holding limit. Gains are marked at liquidation value, never at
// spot: what the whole position would actually fetch from the curve.
import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const WINDOW_SLOTS = 1500;
const MIN_REAL_SOL = 13;
const DIP_FLOOR = 0.5;
const DIP_CEIL = 0.7;
const BOUNCE_RATIO = 1.05;
const ENTRY_STAKE_SOL = 1.0;
const TARGET_COST_SOL = 5.0;
const POSITION_CAP_RATIO = 0.97;
const ORDER_CAP_RATIO = 0.99;
const ADD_MIN_GAIN = -0.1;
const TAKE_PROFIT = 0.25;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.2;
const TRAIL_DROP = 0.12;
const STALL_SLOTS = 200;
const STALL_MIN_GAIN = 0.1;
const MAX_HOLD_SLOTS = 1200;
const COOLDOWN_SLOTS = 150;
const CASH_RESERVE_SOL = 0.02;
const LIQUIDATION_HAIRCUT_BPS = 125;
const ENTRY_SLIPPAGE_BPS = 500;
const ADD_SLIPPAGE_BPS = 10000;
const EXIT_SLIPPAGE_BPS = 3000;
const MAX_ORDERS_PER_BATCH = 16;

interface TapePoint {
  slot: number;
  price: number;
}

interface FlowTrade {
  isBuy: boolean;
  sol: number;
}

interface MintTape {
  points: TapePoint[];
  flow: FlowTrade[];
  lastRealSol: number;
  complete: boolean;
}

interface PositionMemory {
  firstFillSlot: number;
  bestGain: number;
  bestGainSlot: number;
}

const tapes = new Map<string, MintTape>();
const memories = new Map<string, PositionMemory>();
const cooldownUntil = new Map<string, number>();
const roundTripMints = new Set<string>();

function tapeFor(mint: string): MintTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { points: [], flow: [], lastRealSol: 0, complete: false };
    tapes.set(mint, tape);
  }
  return tape;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Liquidation value of selling every held token into the curve at once:
// constant-product output, capped at the real SOL reserve, less a haircut
// for the curve and creator fees the exit will pay.
function liquidationGain(
  tokens: bigint,
  costLamports: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
  realQuote: bigint,
): number {
  if (costLamports <= 0n || tokens <= 0n || virtualToken <= 0n) return 0;
  const grossOut = (Number(virtualQuote) * Number(tokens)) / (Number(virtualToken) + Number(tokens));
  const cappedOut = Math.min(grossOut, Number(realQuote));
  const netOut = cappedOut * (1 - LIQUIDATION_HAIRCUT_BPS / 10000);
  return netOut / Number(costLamports) - 1;
}

function pendingBuySol(state: BotState, mint: string): number {
  let total = 0;
  for (const pending of state.pending.values()) {
    if (pending.order.side === "buy" && pending.order.mint === mint) {
      total += Number(BigInt(pending.order.quote_lamports)) / LAMPORTS;
    }
  }
  return total;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === "sell" && pending.order.mint === mint) return true;
  }
  return false;
}

function freeCashSol(state: BotState): number {
  return Number(state.freeCashLamports()) / LAMPORTS;
}

// Fold this batch's fills into memory: cooldowns run from the sell fill,
// holding time and the stall clock run from the first buy fill.
function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== "filled") continue;
    if (fill.side === "sell") {
      cooldownUntil.set(fill.mint, fill.slot + COOLDOWN_SLOTS);
      roundTripMints.add(fill.mint);
      memories.delete(fill.mint);
    } else if (!memories.has(fill.mint)) {
      memories.set(fill.mint, {
        firstFillSlot: fill.slot,
        bestGain: -Infinity,
        bestGainSlot: fill.slot,
      });
    }
  }
}

// Fold this batch's events into the per-mint tape, in chain order, and
// return the mints that traded, in first-touch order: the entry scan only
// looks at curves that actually moved this slot.
function absorbEvents(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    const tape = tapeFor(event.mint);
    if (event.event === "CompleteEvent") {
      tape.complete = true;
      continue;
    }
    if (event.event !== "TradeEvent") continue;
    const price = curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
    if (price > 0) tape.points.push({ slot: event.slot, price });
    tape.flow.push({ isBuy: event.is_buy, sol: Number(BigInt(event.sol_amount)) / LAMPORTS });
    if (tape.flow.length > 6) tape.flow.shift();
    tape.lastRealSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
    if (!seen.has(event.mint)) {
      seen.add(event.mint);
      touched.push(event.mint);
    }
  }
  return touched;
}

function dipSignal(tape: MintTape, slot: number): boolean {
  if (tape.complete || tape.lastRealSol < MIN_REAL_SOL) return false;
  if (tape.flow.length < 6) return false;
  let buys = 0;
  let netFlow = 0;
  for (const trade of tape.flow) {
    if (trade.isBuy) buys += 1;
    netFlow += trade.isBuy ? trade.sol : -trade.sol;
  }
  const lastTrade = tape.flow[tape.flow.length - 1];
  if (buys < 3 || netFlow < 0 || lastTrade === undefined || !lastTrade.isBuy) return false;
  const cutoff = slot - WINDOW_SLOTS;
  let peak = 0;
  let low = Infinity;
  let current = 0;
  for (const point of tape.points) {
    if (point.slot < cutoff) continue;
    if (point.price >= peak) {
      peak = point.price;
      low = point.price;
    } else if (point.price < low) {
      low = point.price;
    }
    current = point.price;
  }
  if (peak <= 0 || !Number.isFinite(low) || current <= 0) return false;
  const lowRatio = low / peak;
  const currentRatio = current / peak;
  if (lowRatio < DIP_FLOOR || lowRatio > DIP_CEIL) return false;
  if (currentRatio < DIP_FLOOR || currentRatio > DIP_CEIL) return false;
  return current >= low * BOUNCE_RATIO;
}

function pruneTapes(slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  for (const tape of tapes.values()) {
    let drop = 0;
    while (drop < tape.points.length && (tape.points[drop]?.slot ?? Infinity) < cutoff) drop += 1;
    if (drop > 64) tape.points.splice(0, drop);
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    absorbFills(batch);
    const touched = absorbEvents(batch);
    if (batch.seq % 256 === 0) pruneTapes(batch.slot);
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const maxPositions = state.hello.caps.max_open_positions;
    // Marks for held mints are read first: they are the freshest reserves
    // the harness guarantees for a position, fresher than a stale curve.
    const markByMint = new Map<string, (typeof batch.marks)[number]>();
    for (const mark of batch.marks) markByMint.set(mark.mint, mark);

    const gainOf = (mint: string): number => {
      const holding = state.positions.get(mint);
      if (holding === undefined) return 0;
      const mark = markByMint.get(mint);
      if (mark !== undefined) {
        return liquidationGain(
          holding.token_amount,
          holding.cost_lamports,
          BigInt(mark.virtual_quote_reserves),
          BigInt(mark.virtual_token_reserves),
          BigInt(mark.real_quote_reserves),
        );
      }
      const curve = state.curves.get(mint);
      if (curve === undefined) return 0;
      return liquidationGain(
        holding.token_amount,
        holding.cost_lamports,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        curve.real_quote_reserves,
      );
    };

    // Exits first, so recycled capital and freed position slots are known
    // before any add or entry is sized in the same batch.
    const exiting = new Set<string>();
    for (const [mint, holding] of state.positions) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (hasPendingSell(state, mint)) continue;
      const gain = gainOf(mint);
      let memory = memories.get(mint);
      if (memory === undefined) {
        memory = { firstFillSlot: slot, bestGain: gain, bestGainSlot: slot };
        memories.set(mint, memory);
      }
      if (gain > memory.bestGain) {
        memory.bestGain = gain;
        memory.bestGainSlot = slot;
      }
      const heldSlots = slot - memory.firstFillSlot;
      const stalled =
        gain > STALL_MIN_GAIN &&
        heldSlots >= STALL_SLOTS &&
        slot - memory.bestGainSlot >= STALL_SLOTS;
      const trailed = memory.bestGain >= TRAIL_ARM && gain <= memory.bestGain - TRAIL_DROP;
      const shouldExit =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        trailed ||
        stalled ||
        heldSlots >= MAX_HOLD_SLOTS;
      if (!shouldExit) continue;
      exiting.add(mint);
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
    }

    // Earned adds: keep staging toward the capped target while the
    // liquidation gain has not broken down past the add floor.
    let cashLeft = freeCashSol(state);
    for (const [mint, holding] of state.positions) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (exiting.has(mint) || hasPendingSell(state, mint)) continue;
      const gain = gainOf(mint);
      if (gain < ADD_MIN_GAIN) continue;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      const projected = costSol + pendingBuySol(state, mint);
      const room = TARGET_COST_SOL * POSITION_CAP_RATIO - projected;
      if (room <= 0.01) continue;
      const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * ORDER_CAP_RATIO;
      const size = Math.min(room, capSol, cashLeft - CASH_RESERVE_SOL);
      if (size < 0.01) continue;
      cashLeft -= size;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
        max_slippage_bps: ADD_SLIPPAGE_BPS,
      });
    }

    // Fresh entries from this slot's traded mints, in touch order.
    let committed = state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (committed >= maxPositions) break;
      if (state.positions.has(mint) || pendingBuySol(state, mint) > 0) continue;
      if (slot < (cooldownUntil.get(mint) ?? -Infinity)) continue;
      const tape = tapes.get(mint);
      if (tape === undefined || !dipSignal(tape, slot)) continue;
      const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * ORDER_CAP_RATIO;
      const size = Math.min(ENTRY_STAKE_SOL, capSol, cashLeft - CASH_RESERVE_SOL);
      if (size < 0.01) continue;
      cashLeft -= size;
      committed += 1;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
        max_slippage_bps: ENTRY_SLIPPAGE_BPS,
      });
    }
    return orders;
  },
});
