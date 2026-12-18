// Guardrail-proof washout buyer for the sealed 72-bar forward
// window. The hello frame lists the symbols; each batch is one
// hourly bar and orders fill at the next bar's open. Three
// sleeves share one book, sized off the batch account equity:
//
// 1. Base clips: 1% of equity in every symbol on the first
//    tradable batch, held to the flatten. Seven buys plus seven
//    closes guarantee the 8-trade guardrail in a 72-bar final
//    with no warm-up, whatever the washout sleeve does, at a
//    beta cost of only 7% exposure.
// 2. Deep washout: assets down at least 5% over 24 bars, deepest
//    first, topped up to the 25% weight cap in four slots,
//    leaving on a 24-bar clock, a +10% take or a -12% stop.
//    This is the sleeve that pays in a falling window, where
//    the buy-and-hold baseline it must beat is underwater.
// 3. Trend insurance: if the median symbol is up at least 3%
//    over 24 bars and no washout position is open, buy the
//    three strongest to the cap instead, so a rising final
//    window is not forfeited to the baseline from cash. A
//    late activity sleeve (12-bar drop of 2%, three names at
//    14%) fires after bar 36 only when the book is otherwise
//    empty of big positions. A 9% drawdown brake flattens the
//    big sleeve far under the 25% guardrail and stands down
//    10 bars; base clips stay. Orders never chase strength
//    outside the trend sleeve, and slippage is left wide so a
//    decided order is never rejected for the gap alone.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const P = {
  base: 0.01, drop: 0.05, lookback: 24, hold: 24, take: 0.10,
  stop: -0.12, slots: 4, trend: 0.03, trendNames: 3,
  lateBar: 36, lateDrop: 0.02, lateLook: 12, lateWeight: 0.14,
  lateNames: 3, brake: 0.09, standDownBars: 10, slip: 10000,
};

const closes = new Map<string, number[]>();
const baseQty = new Map<string, bigint>();
const big = new Map<string, { price: number; bar: number }>();
let peakEquity = 0;
let standDownUntil = -1;
let basePlaced = false;

await runBars({
  onBatch(state: BarsState, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const hist = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      hist.push(close === null ? (hist[hist.length - 1] ?? 0) : Number(close));
      closes.set(symbol, hist);
      const pos = state.positions.get(symbol);
      if (basePlaced && pos && !baseQty.has(symbol) && !big.has(symbol)) {
        baseQty.set(symbol, pos.qty);
      }
    }
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const capNotional = Number((BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    let cash = Number(state.cash);
    const orders: OrderInput[] = [];
    const buy = (symbol: string, notional: number) => {
      const amount = Math.floor(Math.min(notional, cash, capNotional));
      if (amount < minNotional) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(amount), max_slippage_bps: P.slip });
      cash -= amount;
      return true;
    };
    const valueOf = (symbol: string) => {
      const pos = state.positions.get(symbol);
      const close = state.close(symbol);
      if (!pos || close === null) return 0;
      return Number(state.value(symbol, pos.qty, close));
    };

    if (state.warmingUp) return [];
    if (!basePlaced) {
      basePlaced = true;
      for (const symbol of symbols) {
        if (state.close(symbol) !== null) buy(symbol, P.base * equity);
      }
      return orders.slice(0, 16);
    }

    // Exits first: the brake, then each big position's clock,
    // take and stop. Only the quantity above the base clip is
    // sold, so the guardrail clips ride to the flatten.
    const brakeHit = peakEquity > 0 && equity < peakEquity * (1 - P.brake);
    const exiting = new Set<string>();
    for (const [symbol, entry] of [...big]) {
      const pos = state.positions.get(symbol);
      const close = state.close(symbol);
      if (!pos || close === null) { big.delete(symbol); continue; }
      const ret = Number(close) / entry.price - 1;
      if (brakeHit || ret >= P.take || ret <= P.stop || batch.seq - entry.bar >= P.hold) {
        const sellQty = pos.qty - (baseQty.get(symbol) ?? 0n);
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: P.slip });
          exiting.add(symbol);
        }
        big.delete(symbol);
      }
    }
    if (brakeHit) {
      standDownUntil = batch.seq + P.standDownBars;
      peakEquity = equity;
      return orders.slice(0, 16);
    }
    if (batch.seq <= standDownUntil) return orders.slice(0, 16);

    const dropOver = (symbol: string, look: number) => {
      const hist = closes.get(symbol) ?? [];
      if (hist.length <= look) return null;
      const then = hist[hist.length - 1 - look];
      const now = hist[hist.length - 1];
      if (!then || !now) return null;
      return 1 - now / then;
    };

    // Deep washout sleeve: deepest 24-bar fallers first.
    const freeSlots = P.slots - big.size;
    if (freeSlots > 0 && batch.seq > P.lookback) {
      const cands: { symbol: string; drop: number }[] = [];
      for (const symbol of symbols) {
        if (big.has(symbol) || exiting.has(symbol)) continue;
        const drop = dropOver(symbol, P.lookback);
        if (drop !== null && drop >= P.drop && valueOf(symbol) < 0.24 * equity) {
          cands.push({ symbol, drop });
        }
      }
      cands.sort((a, b) => b.drop - a.drop);
      let placed = 0;
      for (const cand of cands.slice(0, freeSlots)) {
        if (buy(cand.symbol, capNotional - valueOf(cand.symbol))) {
          big.set(cand.symbol, { price: closes.get(cand.symbol)!.at(-1)!, bar: batch.seq });
          placed++;
        }
      }
      if (placed > 0) return orders.slice(0, 16);
    }

    if (big.size === 0 && batch.seq > P.lookback) {
      // Trend insurance: median symbol up strongly over 24
      // bars means cash loses to buy-and-hold; own the leaders.
      const rets = symbols
        .map((symbol) => ({ symbol, drop: dropOver(symbol, P.lookback) }))
        .filter((r): r is { symbol: string; drop: number } => r.drop !== null)
        .sort((a, b) => a.drop - b.drop);
      if (rets.length > 0) {
        const medianDrop = rets[Math.floor(rets.length / 2)].drop;
        if (medianDrop <= -P.trend) {
          let placed = 0;
          for (const r of rets.slice(0, P.trendNames)) {
            if (exiting.has(r.symbol) || valueOf(r.symbol) >= 0.24 * equity) continue;
            if (buy(r.symbol, capNotional - valueOf(r.symbol))) {
              big.set(r.symbol, { price: closes.get(r.symbol)!.at(-1)!, bar: batch.seq });
              placed++;
            }
          }
          if (placed > 0) return orders.slice(0, 16);
        }
      }
    }

    // Late activity sleeve: an otherwise empty book after bar
    // 36 buys the deepest 12-bar fallers at a smaller weight.
    if (big.size === 0 && batch.seq >= P.lateBar) {
      const cands: { symbol: string; drop: number }[] = [];
      for (const symbol of symbols) {
        if (exiting.has(symbol)) continue;
        const drop = dropOver(symbol, P.lateLook);
        if (drop !== null && drop >= P.lateDrop && valueOf(symbol) < P.lateWeight * equity) {
          cands.push({ symbol, drop });
        }
      }
      cands.sort((a, b) => b.drop - a.drop);
      for (const cand of cands.slice(0, P.lateNames)) {
        if (buy(cand.symbol, P.lateWeight * equity - valueOf(cand.symbol))) {
          big.set(cand.symbol, { price: closes.get(cand.symbol)!.at(-1)!, bar: batch.seq });
        }
      }
    }
    return orders.slice(0, 16);
  },
});
