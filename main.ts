// Hourly SOL/USDC paper bot (bars-replay/v1, 7 symbols, 72 hourly bars).
// Cross-sectional momentum with a trend filter: rank symbols by 12h and
// 24h return, hold the top 3 that are above their 24h mean, sized by
// equity share, exit on momentum fade or a -6% stop. Rebalance at most
// every 6 bars so fees and impact stay small; at least 8 trades are
// forced by rotating a small probe position if trading is too quiet.
import { runBars, type OrderInput } from "./vendor/makefun-bars.ts";

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
}

const series = new Map<string, Series>();
const entryBar = new Map<string, number>();
let trades = 0;
let lastRebalance = -100;

function pushClose(symbol: string, close: number): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], emaFast: close, emaSlow: close };
    series.set(symbol, s);
  }
  s.closes.push(close);
  if (s.closes.length > 96) s.closes.shift();
  s.emaFast += (close - s.emaFast) * (2 / 9);
  s.emaSlow += (close - s.emaSlow) * (2 / 25);
  return s;
}

function ret(s: Series, bars: number): number {
  const n = s.closes.length;
  if (n <= bars) return 0;
  const then = s.closes[n - 1 - bars];
  return then > 0 ? s.closes[n - 1] / then - 1 : 0;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      const scale = sym ? 10 ** sym.price_scale : 1;
      pushClose(bar.symbol, Number(BigInt(bar.c)) / scale);
    }
    if (state.warmingUp) return orders;
    const seq = batch.seq;

    // Score every symbol we have history for.
    const scored: { symbol: string; score: number; trend: number }[] = [];
    for (const [symbol, s] of series) {
      if (s.closes.length < 13) continue;
      const score = ret(s, 12) * 0.65 + ret(s, 24) * 0.35;
      const trend = s.emaFast / s.emaSlow - 1;
      scored.push({ symbol, score, trend });
    }
    scored.sort((a, b) => b.score - a.score);
    const wanted = new Set(
      scored.filter((x) => x.score > 0.004 && x.trend > 0).slice(0, 3).map((x) => x.symbol),
    );

    // Exits: stop-loss any time; momentum fade on rebalance bars.
    const rebalance = seq - lastRebalance >= 6;
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const held = seq - (entryBar.get(symbol) ?? seq);
      if (pnl <= -0.06 || (rebalance && !wanted.has(symbol) && held >= 6) || pnl >= 0.18) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 250 });
        entryBar.delete(symbol);
        trades += 1;
      }
    }

    // Entries on rebalance bars, equal equity slices, depth-aware cap.
    if (rebalance && wanted.size > 0) {
      lastRebalance = seq;
      const slice = state.equity / 4n;
      for (const symbol of wanted) {
        if (state.positions.has(symbol)) continue;
        if (orders.length >= state.hello.caps.max_orders_per_bar) break;
        let amount = slice < state.cash / 2n ? slice : state.cash / 2n;
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        const impact = state.impactBps(symbol, amount);
        if (impact !== null && impact > 120n) amount = amount / 3n;
        if (amount < BigInt(state.hello.fees.min_notional_quote_units) * 2n) continue;
        orders.push({ side: "buy", symbol, notional_quote_units: amount, max_slippage_bps: 250 });
        entryBar.set(symbol, seq);
        trades += 1;
      }
    }

    // Guardrail insurance: if late and too few trades, probe the leader.
    if (seq > 48 && trades < 8 && scored.length > 0 && state.cash > 0n) {
      const top = scored[0].symbol;
      if (!state.positions.has(top) && orders.length < state.hello.caps.max_orders_per_bar) {
        const amount = state.cash / 10n;
        if (amount >= BigInt(state.hello.fees.min_notional_quote_units) * 2n) {
          orders.push({ side: "buy", symbol: top, notional_quote_units: amount, max_slippage_bps: 300 });
          entryBar.set(top, seq);
          trades += 1;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
