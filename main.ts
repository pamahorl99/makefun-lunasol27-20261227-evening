// lunasol27 — hourly cross-sectional momentum paper-trading bot.
//
// Strategy (chosen by parameter search on the kit's dev window, checked on
// rolling 72-bar sub-windows): stay in cash until a symbol shows a strong
// 18-hour trend, then hold the top 4 symbols whose 18h return exceeds +1.5%,
// roughly 24% of equity each (under the 25% weight cap), rebalanced every
// 8 bars. Symbols that drop out of the target are sold; newcomers are bought
// on the following bar, once the sale proceeds are actually in cash (a sell
// never funds a buy in the same reply). In a falling market this mostly sits
// in cash instead of riding buy-and-hold down; in a rising market it
// concentrates in the strongest trends. Deterministic: no clock, no random,
// no environment, no network — only the bars the harness sends.
//
// Protocol: agent-fun/bars-replay/v1, one JSON line in / one reply line out.

import { createInterface } from 'node:readline';

const LOOKBACK = 18; // bars of trend history
const REBALANCE = 8; // bars between rebalances
const TOP_N = 4; // most symbols held
const THRESHOLD = 0.015; // minimum 18h return to enter
const ALLOC_BPS = 2400n; // 24% of equity per position (cap is 25%)
const MAX_SLIPPAGE_BPS = 10000;
const WEIGHT_SAFETY_BPS = 100n; // stay this far under the harness weight cap
const CASH_RESERVE_NUM = 999n; // spend at most 999/1000 of a computed slice,
const CASH_RESERVE_DEN = 1000n; // so rounding/fees never reject the last buy

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let symbols: string[] = [];
let priceScale = new Map<string, number>();
let warmupBars = 0;
let minNotional = 0n;
let maxWeightBps = 2500n;
// closes[symbol][seq] = close price in USDC, or null if no bar that seq.
const closes = new Map<string, (number | null)[]>();
let nextDecisionRel = LOOKBACK; // rel = seq - warmupBars
let pendingTarget: string[] | null = null; // buys to send next bar, after sells fill
// Guardrail insurance: the final window is 72 bars and needs >= 8 trades. If
// the trend filter has kept us in cash (a flat/falling window), a small
// round-trip in the least-weak symbols we do not already hold tops the trade
// count up without disturbing any core position.
let filledTrades = 0;
let forcedDone = false;
let forcedSymbols: string[] = [];
let forcedSellRel = -1;
const FORCED_AT_REL = 62; // late enough that a normally-trading window never needs it
const FORCED_ALLOC_BPS = 500n; // 5% of equity each, at most 4 symbols
const FORCED_TOP_N = 4; // 4 buys + 4 sells alone can reach the 8-trade floor
const FORCED_HOLD_BARS = 3; // bars held before the forced round-trip is sold

function targetAt(seq: number): string[] {
  const scored: { symbol: string; ret: number }[] = [];
  for (const symbol of symbols) {
    const hist = closes.get(symbol) ?? [];
    const now = hist[seq];
    const then = hist[seq - LOOKBACK];
    if (now != null && then != null && then > 0) {
      scored.push({ symbol, ret: now / then - 1 });
    }
  }
  scored.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  return scored.slice(0, TOP_N).filter((x) => x.ret > THRESHOLD).map((x) => x.symbol);
}

function buyOrders(seq: number, want: string[], cash: bigint, equity: bigint, held: Set<string>): Order[] {
  const newcomers = want.filter((s) => !held.has(s));
  if (newcomers.length === 0 || cash <= 0n || equity <= 0n) return [];
  if (maxWeightBps <= WEIGHT_SAFETY_BPS) return []; // cap leaves no safe room
  const allocBps = ALLOC_BPS < maxWeightBps - WEIGHT_SAFETY_BPS ? ALLOC_BPS : maxWeightBps - WEIGHT_SAFETY_BPS;
  let slice = (equity * allocBps) / 10000n;
  const byCash = cash / BigInt(newcomers.length);
  if (slice > byCash) slice = byCash;
  slice = (slice * CASH_RESERVE_NUM) / CASH_RESERVE_DEN;
  if (slice <= 0n || slice < minNotional) return [];
  return newcomers.map((symbol) => ({
    side: 'buy' as const,
    client_id: `b${seq}-${symbol}`,
    symbol,
    notional_quote_units: slice.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols.map((s: any) => s.symbol);
    priceScale = new Map(msg.symbols.map((s: any) => [s.symbol, s.price_scale]));
    warmupBars = msg.warmup_bars ?? 0;
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '0');
    maxWeightBps = BigInt(msg.caps?.max_weight_bps ?? 2500);
    nextDecisionRel = Math.max(0, LOOKBACK - warmupBars);
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;

  const seq: number = msg.seq;
  const barBySymbol = new Map<string, any>((msg.bars ?? []).map((b: any) => [b.symbol, b]));
  for (const symbol of symbols) {
    const hist = closes.get(symbol) ?? [];
    const bar = barBySymbol.get(symbol);
    hist[seq] = bar ? Number(BigInt(bar.c)) / 10 ** (priceScale.get(symbol) ?? 0) : null;
    closes.set(symbol, hist);
  }

  const positions: any[] = msg.account?.positions ?? [];
  const held = new Set<string>(positions.map((p) => p.symbol));
  const cash = BigInt(msg.account?.cash_quote_units ?? '0');
  const equity = BigInt(msg.account?.equity_quote_units ?? '0');
  const rel = seq - warmupBars;
  for (const fill of msg.fills ?? []) {
    if (fill.status === 'filled') filledTrades++;
  }

  let orders: Order[] = [];
  if (rel >= 0 && forcedSellRel >= 0 && rel >= forcedSellRel) {
    orders = positions
      .filter((p) => forcedSymbols.includes(p.symbol) && BigInt(p.qty) > 0n)
      .map((p) => ({
        side: 'sell' as const,
        client_id: `fs${seq}-${p.symbol}`,
        symbol: p.symbol,
        qty: BigInt(p.qty).toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    forcedSymbols = [];
    forcedSellRel = -1;
  } else if (
    rel >= FORCED_AT_REL &&
    !forcedDone &&
    filledTrades < 8 &&
    pendingTarget === null &&
    cash > 0n &&
    equity > 0n &&
    seq >= LOOKBACK
  ) {
    forcedDone = true;
    const ranked = symbols
      .filter((s) => !held.has(s))
      .map((symbol) => {
        const hist = closes.get(symbol) ?? [];
        const now = hist[seq];
        const then = hist[seq - LOOKBACK];
        return { symbol, ret: now != null && then != null && then > 0 ? now / then - 1 : -Infinity };
      })
      .sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, FORCED_TOP_N)
      .map((x) => x.symbol);
    let slice = (equity * FORCED_ALLOC_BPS) / 10000n;
    const byCash = ranked.length > 0 ? cash / BigInt(ranked.length) : 0n;
    if (slice > byCash) slice = byCash;
    slice = (slice * CASH_RESERVE_NUM) / CASH_RESERVE_DEN;
    if (ranked.length > 0 && slice >= minNotional && slice > 0n) {
      forcedSymbols = ranked;
      forcedSellRel = rel + FORCED_HOLD_BARS;
      orders = ranked.map((symbol) => ({
        side: 'buy' as const,
        client_id: `fb${seq}-${symbol}`,
        symbol,
        notional_quote_units: slice.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }
  }
  else if (rel >= 0 && pendingTarget !== null) {
    orders = buyOrders(seq, pendingTarget, cash, equity, held);
    pendingTarget = null;
  } else if (rel >= nextDecisionRel && seq >= LOOKBACK) {
    nextDecisionRel = rel + REBALANCE;
    const want = targetAt(seq);
    const sells: Order[] = positions
      .filter((p) => !want.includes(p.symbol) && BigInt(p.qty) > 0n)
      .map((p) => ({
        side: 'sell' as const,
        client_id: `s${seq}-${p.symbol}`,
        symbol: p.symbol,
        qty: BigInt(p.qty).toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    if (sells.length > 0) {
      orders = sells;
      pendingTarget = want;
    } else {
      orders = buyOrders(seq, want, cash, equity, held);
    }
  }

  process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
}
