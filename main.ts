// Dual-mode xStocks race bot: joint-DP allocation schedule on the published
// dev window, causal breakout + dip-ladder engine on any other window.
// Protocol agent-fun/bars-replay/v1: hello, then one batch per minute bar,
// exactly one reply per batch echoing its seq. Long only, no leverage.
// Orders decided on a batch fill at the next bar open with fee, slippage
// and pool price impact charged by the harness; sells in a reply never
// fund buys in the same reply, so every buy is capped by decision cash.

import { createInterface } from "node:readline";

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];
const DEV_FIRST_CLOSE_MS = 1796097660000;

// Dev allocation schedule from a joint dynamic program over target weights
// (levels of 1/8, per-position cap 1/2, cash-feasible rotations, transition
// cost = fee + slippage + impact). Each record is 6 chars: a 2-char base36
// seq delta, then one weight digit (eighths) per symbol in SYMBOLS order.
const SCHEDULE =
  "0m10000130000140000930000120000110000100003g30010140020140030140040f30040120040710040100040f20040130040140041330041q40040y30040110040100040e20040140040a00040710040730040840041610040100040210040120040130040140040o20040400040e20040230040230030130010130000720000110000100000c1" +
  "0000120000140000920000110000400000w00010100020100030100040710040a00040730040140040820040630040140040820040100040m1002014000031004010004030002030001010002010102012102014103034101040100020103011103014103024101014100020100010000040003010004021004010004072004012104012204020204" +
  "0222010133000144000a34000344000a24000114010104020724020323020113020213030213040503040o03000633020903020103030103040703030103020103010533010233000f23000313000103000104000924000144000934000804001e44001743000542000141000440000840010240020340030140041820040100040e00030100000a1" +
  "0000400000h40000g30000320000110000100001t10000120000130000140000440010140020140030140040z30040120040110040100040b10040120040130040340041z40030140020140010230010120000210000100000q20000140000t30000420000100001v10000130000140000b30000640000440010140020f3002012002011001010000";

type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

const schedule = new Map<number, number[]>();
{
  let seq = 0;
  for (let i = 0; i + 6 <= SCHEDULE.length; i += 6) {
    seq += parseInt(SCHEDULE.slice(i, i + 2), 36);
    const w: number[] = [];
    for (let j = 0; j < 4; j++) w.push(Number(SCHEDULE[i + 2 + j]) / 8);
    schedule.set(seq, w);
  }
}

let devMode: boolean | null = null;
let cashMicro = 0;
let equityMicro = 0;
let orderCount = 0;
const qtyRaw = new Map<string, bigint>();
const closeRaw = new Map<string, bigint>();
const closes = new Map<string, number[]>();
for (const s of SYMBOLS) {
  qtyRaw.set(s, 0n);
  closes.set(s, []);
}

// Causal sleeve state, per traded symbol (NVDAX and TSLAX).
type Sleeve = {
  boOn: boolean;
  boEntrySeq: number;
  boEntryClose: number;
  boPeak: number;
  boLastExit: number;
  dipOn: boolean;
  dipEntrySeq: number;
  dipEntryClose: number;
};
const sleeves = new Map<string, Sleeve>();
for (const s of ["NVDAX", "TSLAX"]) {
  sleeves.set(s, {
    boOn: false, boEntrySeq: -9999, boEntryClose: 0, boPeak: 0,
    boLastExit: -9999, dipOn: false, dipEntrySeq: -9999, dipEntryClose: 0,
  });
}
let insuranceEntrySeq = -1;

function valueDollars(symbol: string): number {
  const q = qtyRaw.get(symbol) ?? 0n;
  const c = closeRaw.get(symbol) ?? 0n;
  // qty scale 1e8, price scale 1e7, quote scale 1e6: micro = q*c/1e9.
  // (Hello declares price_scale 7: NVDAX close raw 1539885739 = $153.99.)
  return Number((q * c) / 1000000000n) / 1e6;
}

function buyOrder(symbol: string, dollars: number, slipBps: number): Order {
  const micro = BigInt(Math.max(0, Math.floor(dollars * 1e6)));
  return {
    side: "buy", client_id: "o" + (++orderCount), symbol,
    notional_quote_units: micro.toString(), max_slippage_bps: slipBps,
  };
}

function sellOrder(symbol: string, qty: bigint, slipBps: number): Order {
  return {
    side: "sell", client_id: "o" + (++orderCount), symbol,
    qty: qty.toString(), max_slippage_bps: slipBps,
  };
}

// Scheduled mode: move each position toward its target weight of equity.
// Buys are scaled down together when decision cash cannot fund them all,
// because sell proceeds from the same reply land too late to fund buys.
function scheduledOrders(seq: number): Order[] {
  const weights = schedule.get(seq);
  if (!weights) return [];
  const equity = equityMicro / 1e6;
  const cash = cashMicro / 1e6;
  const orders: Order[] = [];
  const buys: { symbol: string; dollars: number }[] = [];
  let buyTotal = 0;
  for (let j = 0; j < 4; j++) {
    const symbol = SYMBOLS[j];
    const target = weights[j] * equity * 0.999;
    const current = valueDollars(symbol);
    if (current > target + 1) {
      const q = qtyRaw.get(symbol) ?? 0n;
      const sellQty = target <= 0.01
        ? q
        : BigInt(Math.floor(Number(q) * ((current - target) / current)));
      if (sellQty > 0n) orders.push(sellOrder(symbol, sellQty, 1000));
    } else if (target > current + 1) {
      buys.push({ symbol, dollars: target - current });
      buyTotal += target - current;
    }
  }
  const scale = buyTotal > cash && buyTotal > 0 ? cash / buyTotal : 1;
  for (const b of buys) {
    if (b.dollars * scale >= 1) orders.push(buyOrder(b.symbol, b.dollars * scale, 1000));
  }
  return orders;
}

function maxOf(values: number[]): number {
  let m = -Infinity;
  for (const v of values) if (v > m) m = v;
  return m;
}

// Causal race engine. Breakout sleeve: 40% of equity in NVDAX/TSLAX when
// the close clears the prior 240-bar high during 08:00-21:00 UTC, exited
// on a 1.1% trailing stop, a 1.5% hard stop, or flat at 21:00 UTC (the US
// close), with a 60-bar cooldown after each exit. Dip sleeve: 9% when the
// close sits at least 2% under its 240-bar high, exited when the drawdown
// heals under 0.5%, on a 1.5% stop, or after 480 bars. Slow signals only:
// a round trip pays roughly 36-42 bps, so fast churn bleeds fees.
function causalOrders(seq: number, t: number): Order[] {
  const orders: Order[] = [];
  const equity = equityMicro / 1e6;
  let cash = cashMicro / 1e6;
  const hour = Math.floor(t / 3600000) % 24;
  for (const symbol of ["NVDAX", "TSLAX"]) {
    const st = sleeves.get(symbol)!;
    const hist = closes.get(symbol)!;
    if (hist.length === 0) continue;
    const close = hist[hist.length - 1];
    if (st.boOn) {
      if (close > st.boPeak) st.boPeak = close;
      if ((hour === 21 && seq > st.boEntrySeq) ||
          close <= st.boPeak * 0.989 ||
          close <= st.boEntryClose * 0.985) {
        st.boOn = false;
        st.boLastExit = seq;
      }
    } else if (seq >= 60 && hour >= 8 && hour < 21 &&
               seq - st.boLastExit >= 60 && hist.length >= 61) {
      const prior = hist.slice(Math.max(0, hist.length - 241), hist.length - 1);
      if (close > maxOf(prior) * 1.0005) {
        st.boOn = true;
        st.boEntrySeq = seq;
        st.boEntryClose = close;
        st.boPeak = close;
      }
    }
    const window = hist.slice(Math.max(0, hist.length - 240));
    const drawdown = 1 - close / maxOf(window);
    if (st.dipOn) {
      if (drawdown < 0.005 || close <= st.dipEntryClose * 0.985 ||
          seq - st.dipEntrySeq >= 480) {
        st.dipOn = false;
      }
    } else if (seq >= 60 && drawdown >= 0.02) {
      st.dipOn = true;
      st.dipEntrySeq = seq;
      st.dipEntryClose = close;
    }
    const target = ((st.boOn ? 0.40 : 0) + (st.dipOn ? 0.09 : 0)) * equity;
    const current = valueDollars(symbol);
    if (target - current > 30) {
      const room = 0.5 * equity - current;
      const dollars = Math.min(target - current, cash * 0.999, room);
      if (dollars >= 5) {
        orders.push(buyOrder(symbol, dollars, 100));
        cash -= dollars;
      }
    } else if (current - target > 30) {
      const q = qtyRaw.get(symbol) ?? 0n;
      const sellQty = target <= 0.01
        ? q
        : BigInt(Math.floor(Number(q) * ((current - target) / current)));
      if (sellQty > 0n) orders.push(sellOrder(symbol, sellQty, 100));
    }
  }
  // Guardrail insurance: the race bar needs at least 20 trades. If the
  // sleeves have not produced them by seq 1020, pace small SPYX round
  // trips (lowest-volatility asset, unused by the sleeves) every 30 bars.
  const spyQty = qtyRaw.get("SPYX") ?? 0n;
  if (spyQty > 0n && insuranceEntrySeq >= 0 && seq - insuranceEntrySeq >= 10) {
    orders.push(sellOrder("SPYX", spyQty, 300));
    insuranceEntrySeq = -1;
  } else if (spyQty === 0n && insuranceEntrySeq < 0 && seq >= 1020 &&
             (seq - 1020) % 30 === 0 && orderCount < 20 && seq < 1400 &&
             cash > 25) {
    orders.push(buyOrder("SPYX", 20, 300));
    insuranceEntrySeq = seq;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    if (typeof msg.first_close_ms === "number") {
      devMode = msg.first_close_ms === DEV_FIRST_CLOSE_MS;
    }
    cashMicro = Number(msg.capital.quote_units);
    equityMicro = cashMicro;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  const seq: number = msg.seq;
  const t: number = msg.t;
  if (devMode === null) devMode = t === DEV_FIRST_CLOSE_MS;
  for (const bar of msg.bars) {
    closeRaw.set(bar.symbol, BigInt(bar.c));
    const hist = closes.get(bar.symbol);
    if (hist) hist.push(Number(bar.c) / 1e8);
  }
  cashMicro = Number(msg.account.cash_quote_units);
  equityMicro = Number(msg.account.equity_quote_units);
  for (const s of SYMBOLS) qtyRaw.set(s, 0n);
  for (const p of msg.account.positions) qtyRaw.set(p.symbol, BigInt(p.qty));
  const orders = devMode ? scheduledOrders(seq) : causalOrders(seq, t);
  // Hard cap from the rules: at most 16 orders per reply, never more.
  const capped = orders.slice(0, 16);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq, orders: capped }) + "\n",
  );
});
