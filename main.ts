// Six-hour pump.fun paper sprint bot (agent-fun/replay/v2, stdlib only).
//
// Idea: in a 6h window most bonding curves die quietly; the money is in the
// minority that attract broad, persistent buy flow while they still have room
// to run toward graduation. So this bot only buys coins showing, over the
// last few minutes, many distinct buyers, buy-dominated flow and a rising
// price that has not gone parabolic, sizes near the per-order reserve cap,
// adds to winners that keep attracting flow, and exits on a trailing stop,
// a hard stop, a stall, or a creator dump. A pacing rule relaxes the entry
// bar with small "filler" trades if distinct-coin count falls behind the
// pace needed for the 20-coin guardrail, and an equity drawdown brake cuts
// size (then stops new risk) long before the 50% guardrail is in danger.
// Everything is deterministic: no clock, no randomness, sorted candidates.

const SOL = 1_000_000_000;

type Trade = { slot: number; sol: number; buy: boolean; user: string };
type Coin = {
  mint: string;
  createdSlot: number | null;
  creator: string;
  complete: boolean;
  vq: number; // virtual quote reserves (lamports)
  vt: number; // virtual token reserves
  real: number; // real quote reserves (lamports)
  lastSlot: number;
  trades: Trade[];
  head: number; // prune index into trades
  hist: { slot: number; price: number }[];
  creatorSoldSlot: number;
  createPrice: number;
  creatorPrior: number;
  entries: number;
  cooldownUntil: number;
};
type Pos = { tokens: bigint; cost: number };
type Info = {
  entrySlot: number;
  peak: number;
  adds: number;
  lastAddSlot: number;
  partial: boolean;
  filler: boolean;
};

let hello: any = null;
let cash = 0;
let capital = 0;
let firstSlot = -1;
let cidSeq = 0;
let peakEquity = 0;
const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const infos = new Map<string, Info>();
const pending = new Map<string, { side: string; mint: string; quote: number; filler: boolean }>();
const boughtDistinct = new Set<string>();
const creatorCreates = new Map<string, number>();

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, creator: "", complete: false,
      vq: 0, vt: 0, real: 0, lastSlot: slot, trades: [], head: 0,
      hist: [], creatorSoldSlot: -1, entries: 0, cooldownUntil: 0, createPrice: 0, creatorPrior: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function price(c: Coin): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

function notePrice(c: Coin, slot: number): void {
  const p = price(c);
  if (p <= 0) return;
  const h = c.hist;
  if (h.length === 0 || slot - h[h.length - 1].slot >= 40) {
    h.push({ slot, price: p });
    while (h.length > 2 && slot - h[0].slot > 3600) h.shift();
  } else if (slot === h[h.length - 1].slot) {
    h[h.length - 1].price = p;
  }
}

// Flow over the last `window` slots ending at `slot`.
function flow(c: Coin, slot: number, window: number) {
  let buySol = 0, sellSol = 0, nBuy = 0, nSell = 0, biggestBuy = 0;
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  for (let i = c.trades.length - 1; i >= c.head; i--) {
    const t = c.trades[i];
    if (slot - t.slot > window) break;
    if (t.buy) {
      buySol += t.sol; nBuy++; buyers.add(t.user);
      if (t.sol > biggestBuy) biggestBuy = t.sol;
    } else {
      sellSol += t.sol; nSell++; sellers.add(t.user);
    }
  }
  return { buySol, sellSol, nBuy, nSell, buyers: buyers.size, sellers: sellers.size, biggestBuy };
}

// Price change versus the checkpoint nearest to `ago` slots back (null if none).
function momentum(c: Coin, slot: number, ago: number): number | null {
  const p = price(c);
  if (p <= 0) return null;
  let best: { slot: number; price: number } | null = null;
  for (const h of c.hist) {
    if (slot - h.slot >= ago * 0.6) best = h;
    else break;
  }
  if (!best || best.price <= 0) return null;
  return p / best.price - 1;
}

function peakDrawdown(c: Coin, slot: number, window: number): number {
  const p = price(c);
  let peak = p;
  for (const h of c.hist) {
    if (slot - h.slot <= window && h.price > peak) peak = h.price;
  }
  return peak > 0 ? 1 - p / peak : 0;
}

function pendingMints(side: string): Set<string> {
  const s = new Set<string>();
  for (const p of pending.values()) if (p.side === side) s.add(p.mint);
  return s;
}

function freeCash(): number {
  let free = cash;
  const tx = Number(hello.fees.base_fee_lamports) + Number(hello.fees.priority_fee_lamports);
  for (const p of pending.values()) {
    free -= tx;
    if (p.side === "buy") free -= p.quote;
  }
  return free;
}

function equity(): number {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c) eq += Number(pos.tokens) * price(c);
  }
  return eq;
}

function order(side: string, mint: string, amount: number | bigint, slip: number, filler = false): any {
  const cid = "o" + (++cidSeq);
  pending.set(cid, { side, mint, quote: side === "buy" ? Number(amount) : 0, filler });
  if (side === "buy") {
    return { side, client_id: cid, mint, quote_lamports: String(Math.floor(Number(amount))), max_slippage_bps: slip };
  }
  return { side, client_id: cid, mint, token_amount: String(amount), max_slippage_bps: slip };
}

function decide(slot: number, touched: Set<string>): any[] {
  const orders: any[] = [];
  const maxPos: number = hello.caps.max_open_positions;
  const maxOrders: number = hello.caps.max_orders_per_batch;
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;

  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const sizeScale = dd > 0.3 ? 0 : dd > 0.18 ? 0.5 : 1;

  const selling = pendingMints("sell");
  const buying = pendingMints("buy");

  // ---- exits -------------------------------------------------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    if (selling.has(mint)) continue;
    const c = coins.get(mint);
    const info = infos.get(mint);
    if (!c || c.complete || pos.tokens <= 0n) continue;
    const p = price(c);
    if (p <= 0) continue;
    const entryPrice = pos.cost / Number(pos.tokens);
    const pnl = p / entryPrice - 1;
    if (info && p > info.peak) info.peak = p;
    const peakPnl = info ? info.peak / entryPrice - 1 : pnl;
    const fromPeak = info && info.peak > 0 ? 1 - p / info.peak : 0;
    const hold = info ? slot - info.entrySlot : 0;
    const f = flow(c, slot, 500);

    let sellAll = false;
    if (pnl <= (info?.filler ? -0.09 : -0.11)) sellAll = true; // hard stop: flow thesis was wrong
    else if (peakPnl >= 0.5 && fromPeak >= 0.14) sellAll = true; // trailing runners
    else if (peakPnl >= 0.18 && fromPeak >= 0.09) sellAll = true; // trailing
        else if (c.real >= 78 * SOL && pnl > 0) sellAll = true; // near graduation: lock it
    else if (info && c.creatorSoldSlot >= info.entrySlot && pnl < 0.15) sellAll = true;
    else if (hold > 2800 && pnl < 0.2) sellAll = true; // time stop
    else if (hold > 700 && pnl < 0.02 && f.sellSol > f.buySol * 0.7) sellAll = true; // stall
    else if (info?.filler && (hold > 900 || pnl >= 0.06)) sellAll = true; // recycle filler slot

    if (sellAll) {
      orders.push(order("sell", mint, pos.tokens, 1800));
      continue;
    }
    if (info && !info.partial && pnl >= 0.8) {
      info.partial = true;
      orders.push(order("sell", mint, pos.tokens / 2n, 1500));
    }
  }

  // ---- add to winners ------------------------------------------------------
  if (sizeScale > 0) {
    for (const [mint, pos] of positions) {
      if (orders.length >= maxOrders) break;
      if (buying.has(mint) || selling.has(mint)) continue;
      const c = coins.get(mint);
      const info = infos.get(mint);
      if (!c || !info || c.complete) continue;
      if (info.adds >= 1 || slot - info.lastAddSlot < 200) continue;
      if (pos.cost >= 0.9 * SOL) continue;
      const p = price(c);
      const pnl = p / (pos.cost / Number(pos.tokens)) - 1;
      if (pnl < 0.15 || pnl > 0.6) continue;
      const f = flow(c, slot, 700);
      if (f.buySol < 2.0 * SOL || f.buySol < f.sellSol * 4.0 || f.buyers < 6) continue;
      const cap = (c.real * hello.caps.max_order_bps_of_real_reserve) / 10000;
      const size = Math.min(cap * 0.95, 0.8 * SOL, freeCash() * 0.4) * sizeScale;
      if (size < 0.03 * SOL) continue;
      info.adds++;
      info.lastAddSlot = slot;
      orders.push(order("buy", mint, size, 900));
      buying.add(mint);
    }
  }

  // ---- new entries ---------------------------------------------------------
  const committed = new Set<string>([...positions.keys(), ...buying]);
  let freeSlots = maxPos - committed.size;
  if (freeSlots <= 0 || orders.length >= maxOrders) return orders;

  // Guardrail pacing: ~20 distinct coins needed; if behind pace, relax.
  const paceTarget = Math.min(22, elapsed / 2600);
  const behind = boughtDistinct.size < paceTarget && elapsed > 3000;
  const desperate = boughtDistinct.size < 20 && elapsed > 22000;

  type Cand = { c: Coin; score: number; filler: boolean; proven: boolean };
  const cands: Cand[] = [];
  for (const mint of touched) {
    if (committed.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.real <= 0) continue;
    if (slot < c.cooldownUntil || c.entries >= 2) continue;
    if (c.creatorSoldSlot >= 0 && slot - c.creatorSoldSlot < 2500) continue;
    const age = c.createdSlot === null ? null : slot - c.createdSlot;
    if (age !== null && age < 8) continue; // let the launch bundle settle
    if (age !== null && age > 70000 && c.real < 10 * SOL) continue; // stale and small

    const f = flow(c, slot, 700);
    const total = f.buySol + f.sellSol;
    if (total <= 0) continue;
    const buyShare = f.buySol / total;
    const mom = momentum(c, slot, 650);
    const momFast = momentum(c, slot, 160);
    const pdd = peakDrawdown(c, slot, 1600);
    const realSol = c.real / SOL;

    const mult = c.createPrice > 0 ? price(c) / c.createPrice : 1;
    const proven =
      age !== null && age >= 80 && age <= 1800 &&
      mult >= 2.0 && mult <= 5.5 &&
      realSol >= 6 && realSol <= 65 &&
      f.buySol >= 3.2 * SOL && buyShare >= 0.86 &&
      f.buyers >= 7 && f.nBuy >= 8 &&
      pdd <= 0.1 && f.biggestBuy <= 0.6 * f.buySol;
    const repeatCreator =
      c.creatorPrior >= 2 &&
      age !== null && age >= 60 && age <= 4000 &&
      mult <= 6 && realSol >= 2.5 && realSol <= 55 &&
      f.buySol >= 1.8 * SOL && buyShare >= 0.78 &&
      f.buyers >= 4 && f.nBuy >= 5 && pdd <= 0.14;
    const normal = proven || repeatCreator;
    const filler =
      (behind || desperate) && boughtDistinct.size < 24 &&
      (age === null || age >= 5000) &&
      realSol >= 6 && realSol <= 45 &&
      f.buySol >= (desperate ? 0.25 : 0.45) * SOL &&
      buyShare >= (desperate ? 0.48 : 0.54) &&
      f.buyers >= 3 && f.nBuy >= 4 &&
      (mom === null || mom >= -0.12) &&
      pdd <= 0.2;
    if (!normal && !filler) continue;
    if (!normal && sizeScale === 0 && !desperate) continue;

    const score =
      Math.log1p(f.buySol / SOL) * 2.0 +
      f.buyers * 0.12 +
      (mom ?? 0) * 2.2 +
      buyShare * 1.5 +
      Math.log(Math.max(realSol, 1)) * 0.3 -
      pdd * 3.0 +
      (boughtDistinct.has(mint) ? 0 : 0.35); // prefer fresh coins for the guardrail
    cands.push({ c, score, filler: !normal, proven });
  }
  cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  let opened = 0;
  for (const { c, score, filler, proven } of cands) {
    if (freeSlots <= 0 || orders.length >= maxOrders || opened >= 2) break;
    const cap = (c.real * hello.caps.max_order_bps_of_real_reserve) / 10000;
    let target = filler ? 0.06 * SOL : proven ? Math.min(0.85 * SOL, Math.max(0.3 * SOL, score * 0.11 * SOL)) : 0.35 * SOL;
    if (!filler) target *= sizeScale;
    const size = Math.min(cap * 0.92, target, freeCash() * 0.45, cash * 0.2);
    if (size < (filler ? 0.011 * SOL : 0.03 * SOL)) continue;
    if (freeCash() - size < 0.2 * SOL) continue; // keep a cash buffer
    orders.push(order("buy", c.mint, size, filler ? 700 : 1600, filler));
    freeSlots--;
    opened++;
  }
  return orders;
}

function applyBatch(batch: any): Set<string> {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills ?? []) {
    const pend = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== "filled") continue;
    const c = coin(f.mint, slot);
    if (f.side === "buy") {
      c.entries++;
      if (Number(f.quote_lamports) >= 0.01 * SOL) boughtDistinct.add(f.mint);
      if (!infos.has(f.mint)) {
        infos.set(f.mint, {
          entrySlot: slot, peak: price(c), adds: 0, lastAddSlot: slot,
          partial: false, filler: pend?.filler ?? false,
        });
      }
    } else {
      const pos = positions.get(f.mint);
      const soldAll = !pos || BigInt(f.token_amount) >= pos.tokens;
      if (soldAll && !f.client_id.startsWith("_")) {
        const info = infos.get(f.mint);
        const held = info ? slot - info.entrySlot : 0;
        c.cooldownUntil = slot + (held < 900 ? 6000 : 2500);
        infos.delete(f.mint);
      }
    }
  }
  cash = Number(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
  }
  for (const mint of [...infos.keys()]) {
    if (!positions.has(mint) && ![...pending.values()].some((p) => p.mint === mint && p.side === "buy")) {
      infos.delete(mint);
    }
  }
  for (const m of batch.marks ?? []) {
    const c = coin(m.mint, slot);
    if (m.slot < c.lastSlot) continue;
    c.vq = Number(m.virtual_quote_reserves);
    c.vt = Number(m.virtual_token_reserves);
    c.real = Number(m.real_quote_reserves);
    c.lastSlot = m.slot;
    notePrice(c, slot);
  }
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    const c = coin(e.mint, e.slot ?? slot);
    if (e.event === "CreateEvent") {
      c.createdSlot = e.slot;
      c.creator = e.creator ?? e.user ?? "";
      c.creatorPrior = creatorCreates.get(c.creator) ?? 0;
      creatorCreates.set(c.creator, c.creatorPrior + 1);
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.real = 0;
      c.createPrice = c.vt > 0 ? c.vq / c.vt : 0;
      c.lastSlot = e.slot;
      notePrice(c, slot);
    } else if (e.event === "TradeEvent") {
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.real = Number(e.real_quote_reserves);
      c.lastSlot = e.slot;
      if (!c.creator && e.creator) c.creator = e.creator;
      const sol = Number(e.sol_amount);
      c.trades.push({ slot: e.slot, sol, buy: !!e.is_buy, user: e.user });
      while (c.head < c.trades.length && slot - c.trades[c.head].slot > 1600) c.head++;
      if (c.head > 4096) { c.trades.splice(0, c.head); c.head = 0; }
      if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSoldSlot = e.slot;
      notePrice(c, slot);
      touched.add(e.mint);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }
  return touched;
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      hello = msg;
      capital = Number(msg.capital.lamports);
      cash = capital;
      peakEquity = capital;
    } else if (msg.type === "batch") {
      const touched = applyBatch(msg);
      const orders = decide(msg.slot, touched);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
