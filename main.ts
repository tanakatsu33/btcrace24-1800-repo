// BTC pullback bot for make.fun btc-race-24h-20261201-1800 (agent-fun/bars-replay/v1).
// Deterministic: no clock, no environment, no randomness. Erasable TypeScript only (Node 22 type stripping).
import { runBars, BPS } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters
const FAST_EMA = 8;
const SLOW_EMA = 48;
const RSI_LEN = 14;
const RSI_MIN = 35;
const RSI_MAX = 60;
const MOM_BARS = 4;
const MOM_MIN_BPS = -40;
const MOM_MAX_BPS = 10;
const RANGE_BARS = 45;
const RANGE_MIN_BPS = 45;
const DIP_BPS = 8; // close must sit at least this far below the fast EMA
const HISTORY = 64;

const LOT_USDC = 200n;
const MIN_LOT_USDC = 100n;
const MAX_LOTS = 4;
const COOLDOWN_BARS = 5;
const MAX_IMPACT_BPS = 8n;

const STOP_BPS = -55n;
const TARGET_BPS = 90n;
const TRAIL_ARM_BPS = 35n;
const TRAIL_GAP_BPS = 18n;
const MAX_HOLD_BARS = 180;
const GUARD_DD_BPS = 1500n; // 15% from peak equity

const BUY_SLIP_BPS = 30;
const EXIT_SLIP_BPS = 80;
const GUARD_SLIP_BPS = 500;

// ---------------------------------------------------------------- state
interface Lot { qty: bigint; cost: bigint; openSeq: number; peakBps: bigint; exitId: string | null }

let symbol = '';
let unit = 0n; // quote units per USDC
const closes: number[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;
let prevClose: number | null = null;
let rsiCount = 0;
let gainSum = 0;
let lossSum = 0;
let avgGain = 0;
let avgLoss = 0;
let rsi: number | null = null;

const lots: Lot[] = [];
let pendingBuyId: string | null = null;
let guardExitId: string | null = null;
let lastEntrySeq = -1_000_000;
let peakEquity = 0n;
let halted = false;
const exitCounts = new Map<string, number>(); // diagnostics only (stderr)

function pickSymbol(state: BarsState): string {
  const syms = state.hello.symbols.map((s) => s.symbol);
  return syms.find((s) => s.includes('BTC')) ?? syms[0]!;
}

function ema(prev: number | null, x: number, len: number): number {
  if (prev === null) return x;
  const k = 2 / (len + 1);
  return prev + k * (x - prev);
}

function updateIndicators(c: number): void {
  closes.push(c);
  if (closes.length > HISTORY) closes.shift();
  emaFast = ema(emaFast, c, FAST_EMA);
  emaSlow = ema(emaSlow, c, SLOW_EMA);
  if (prevClose !== null) {
    const d = c - prevClose;
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    if (rsiCount < RSI_LEN) {
      gainSum += g;
      lossSum += l;
      rsiCount++;
      if (rsiCount === RSI_LEN) {
        avgGain = gainSum / RSI_LEN;
        avgLoss = lossSum / RSI_LEN;
      }
    } else {
      avgGain = (avgGain * (RSI_LEN - 1) + g) / RSI_LEN;
      avgLoss = (avgLoss * (RSI_LEN - 1) + l) / RSI_LEN;
    }
    if (rsiCount >= RSI_LEN) {
      if (avgLoss === 0) rsi = avgGain === 0 ? 50 : 100;
      else rsi = 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  prevClose = c;
}

// ---------------------------------------------------------------- fills -> lot book
function applyFills(fills: Fill[], state: BarsState): void {
  for (const f of fills) {
    if (f.symbol !== symbol || f.client_id.startsWith('_')) continue;
    if (f.client_id === pendingBuyId) {
      pendingBuyId = null;
      if (f.status === 'filled') {
        lots.push({ qty: BigInt(f.qty), cost: BigInt(f.notional_quote_units), openSeq: state.seq, peakBps: 0n, exitId: null });
      }
      continue;
    }
    if (f.client_id === guardExitId) {
      guardExitId = null;
      if (f.status === 'filled') lots.length = 0;
      continue;
    }
    const i = lots.findIndex((l) => l.exitId === f.client_id);
    if (i < 0) continue;
    if (f.status === 'filled') lots.splice(i, 1);
    else lots[i]!.exitId = null; // rejected: release the latch, retry later
  }
  // Reconcile with the harness: no position means no lots.
  const held = state.positions.get(symbol)?.qty ?? 0n;
  if (held === 0n && pendingBuyId === null) lots.length = 0;
}

// ---------------------------------------------------------------- decisions
function lotPnlBps(state: BarsState, lot: Lot): bigint {
  if (lot.cost === 0n) return 0n;
  return ((state.value(symbol, lot.qty) - lot.cost) * BPS) / lot.cost;
}

function exitOrder(state: BarsState): OrderInput | null {
  if (lots.some((l) => l.exitId !== null)) return null; // one lot exit in flight at a time
  const held = state.positions.get(symbol)?.qty ?? 0n;
  if (held === 0n) return null;
  const pnl = lots.map((l) => lotPnlBps(state, l));
  for (let i = 0; i < lots.length; i++) if (pnl[i]! > lots[i]!.peakBps) lots[i]!.peakBps = pnl[i]!;
  const names = ['stop', 'target', 'trail', 'maxhold'];
  const rules: Array<(l: Lot, p: bigint) => boolean> = [
    (_l, p) => p <= STOP_BPS,
    (_l, p) => p >= TARGET_BPS,
    (l, p) => l.peakBps >= TRAIL_ARM_BPS && p <= l.peakBps - TRAIL_GAP_BPS,
    (l) => state.seq - l.openSeq >= MAX_HOLD_BARS,
  ];
  for (let r = 0; r < rules.length; r++) {
    const rule = rules[r]!;
    for (let i = 0; i < lots.length; i++) {
      const lot = lots[i]!;
      if (!rule(lot, pnl[i]!)) continue;
      const name = names[r]!;
      exitCounts.set(name, (exitCounts.get(name) ?? 0) + 1);
      const qty = lots.length === 1 || lot.qty > held ? held : lot.qty;
      const id = state.clientId();
      lot.exitId = id;
      return { side: 'sell', symbol, qty, max_slippage_bps: EXIT_SLIP_BPS, client_id: id };
    }
  }
  return null;
}

function entrySignal(): boolean {
  if (closes.length < RANGE_BARS || emaFast === null || emaSlow === null || rsi === null) return false;
  const c = closes[closes.length - 1]!;
  if (!(emaFast > emaSlow)) return false;
  if (!(c < emaFast * (1 - DIP_BPS / 10_000))) return false;
  if (rsi < RSI_MIN || rsi > RSI_MAX) return false;
  const past = closes[closes.length - 1 - MOM_BARS]!;
  const mom = ((c - past) / past) * 10_000;
  if (mom < MOM_MIN_BPS || mom > MOM_MAX_BPS) return false;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = closes.length - RANGE_BARS; i < closes.length; i++) {
    const x = closes[i]!;
    if (x > hi) hi = x;
    if (x < lo) lo = x;
  }
  return ((hi - lo) / lo) * 10_000 > RANGE_MIN_BPS;
}

function entryOrder(state: BarsState): OrderInput | null {
  if (halted || pendingBuyId !== null || lots.length >= MAX_LOTS) return null;
  if (lots.some((l) => l.exitId !== null)) return null;
  if (state.seq - lastEntrySeq < COOLDOWN_BARS) return null;
  if (!entrySignal()) return null;
  const minLot = MIN_LOT_USDC * unit;
  let amount = LOT_USDC * unit;
  if (state.cash < amount) amount = state.cash;
  const room = state.weightRoom(symbol);
  if (room < amount) amount = room;
  const impact = state.impactBps(symbol, amount);
  if (impact === null) return null;
  if (impact > MAX_IMPACT_BPS) amount = (amount * MAX_IMPACT_BPS) / impact;
  if (amount < minLot) return null;
  const id = state.clientId();
  pendingBuyId = id;
  lastEntrySeq = state.seq;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP_BPS, client_id: id };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(batch.fills, state);
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar !== undefined) {
    const scale = state.symbols.get(symbol)!.price_scale;
    updateIndicators(Number(BigInt(bar.c)) / 10 ** scale);
  }
  if (state.equity > peakEquity) peakEquity = state.equity;
  if (state.warmingUp || bar === undefined) return [];

  const held = state.positions.get(symbol)?.qty ?? 0n;
  if (!halted && state.equity * BPS < peakEquity * (BPS - GUARD_DD_BPS)) {
    halted = true;
    console.error(`seq ${state.seq}: drawdown guard tripped, equity ${state.equity} peak ${peakEquity}`);
  }
  if (halted) {
    if (held > 0n && guardExitId === null) {
      const id = state.clientId();
      guardExitId = id;
      for (const l of lots) l.exitId = null;
      return [{ side: 'sell', symbol, qty: held, max_slippage_bps: GUARD_SLIP_BPS, client_id: id }];
    }
    return [];
  }

  const exit = exitOrder(state);
  if (exit !== null) return [exit];
  const entry = entryOrder(state);
  return entry === null ? [] : [entry];
}

await runBars({
  onHello(state) {
    symbol = pickSymbol(state);
    unit = 10n ** BigInt(state.hello.capital.quote_scale);
    peakEquity = state.equity;
  },
  onBatch,
  onDone(state, done) {
    console.error(`done (${done.reason}) at seq ${done.seq}: equity ${state.equity}, exits ${JSON.stringify([...exitCounts])}`);
  },
});
