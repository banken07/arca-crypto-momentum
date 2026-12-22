// Arca Crypto Momentum — live paper-trading bot for predicted.gg crypto races.
//
// Objective: maximize annualized MPPM(gamma=10) over the race splits, which
// punishes variance hard. So this bot is built around three ideas:
//   1. Relative-strength rotation: only hold the strongest coins in the
//      predicted.gg crypto universe, and only while their short trend is up.
//      In a broad downtrend the correct position is mostly cash.
//   2. Gamma-aware sizing: total exposure is capped (default 30% of equity),
//      scaled down when BTC itself is falling, and per-coin weights are
//      inverse-volatility so one jumpy alt cannot dominate the split return.
//   3. Optimal stopping against the field: once the split profit is large
//      enough to clear the paid places with room to spare, exposure is cut
//      to a stub and the profit is locked instead of gambled back. A hard
//      drawdown stop flattens everything before a bad split can compound.
//
// Market data: Kraken public OHLC (predicted.gg serves no quotes; its crypto
// venue is Kraken). Execution: predicted.gg HTTP API, market orders tagged
// client_order_id = mf1.<commit8>.<n> with a persisted monotonic counter.
//
// Env: CT_API_KEY, RACE_COMMIT8 required. Optional: RACE_END_ISO,
// POLL_INTERVAL_SEC (300), MAX_EXPOSURE_FRAC (0.30), PROFIT_LOCK_FRAC
// (0.0015), DRAWDOWN_STOP_FRAC (0.0035), STATE_FILE, DRY_RUN=1, ONCE=1.
// No secrets are ever written to the repository; the key comes from env only.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC || 300));
const MAX_EXPOSURE = Math.min(0.6, Math.max(0.02, Number(process.env.MAX_EXPOSURE_FRAC || 0.30)));
const PROFIT_LOCK = Number(process.env.PROFIT_LOCK_FRAC || 0.0015);
const DD_STOP = Number(process.env.DRAWDOWN_STOP_FRAC || 0.0035);
const RACE_END = process.env.RACE_END_ISO ? Date.parse(process.env.RACE_END_ISO) : null;
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.STATE_FILE || join(HERE, 'bot-state.json');

// predicted.gg crypto universe (spot, Kraken venue) -> Kraken pair name.
const UNIVERSE = [
  'AAVE', 'ADA', 'ALGO', 'AVAX', 'BTC', 'DOGE', 'ENA', 'ETH', 'HYPE', 'INJ',
  'LINK', 'LTC', 'NEAR', 'NIGHT', 'PAXG', 'PEPE', 'QNT', 'SOL', 'STRK', 'SUI',
  'TAO', 'TRX', 'UNI', 'VVV', 'XLM', 'XMR', 'XRP', 'ZEC',
];
const krakenPair = (s) => ({ BTC: 'XBT', DOGE: 'XDG' }[s] || s) + 'USD';
const symbolOf = (s) => `${s}-USD`;

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ }
  }
  return { seq: 0, fills: 0, peakEquity: 0, stoppedUntil: 0, startedAt: new Date().toISOString() };
}
function saveState(st) { writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); }

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Kraken 5-minute OHLC, last ~48 bars (4h) per coin, fetched in parallel.
async function fetchBars() {
  const out = new Map();
  await Promise.all(UNIVERSE.map(async (s) => {
    try {
      const r = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${krakenPair(s)}&interval=5`);
      const d = await r.json();
      const key = Object.keys(d.result || {}).find((k) => k !== 'last');
      if (!key) return;
      const bars = d.result[key].slice(-60).map((b) => ({ t: b[0], c: Number(b[4]) }));
      if (bars.length >= 30) out.set(s, bars);
    } catch { /* coin skipped this tick */ }
  }));
  return out;
}

const ema = (xs, n) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs) e = x * k + e * (1 - k); return e; };
const ret = (bars, n) => bars[bars.length - 1].c / bars[bars.length - 1 - n].c - 1;
function vol(bars) {
  const rs = [];
  for (let i = Math.max(1, bars.length - 36); i < bars.length; i++) rs.push(Math.log(bars[i].c / bars[i - 1].c));
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / rs.length) * Math.sqrt(288); // daily vol
}

function rankCoins(barsMap) {
  const rows = [];
  for (const [s, bars] of barsMap) {
    const closes = bars.map((b) => b.c);
    const price = closes[closes.length - 1];
    const r15 = ret(bars, 3), r1h = ret(bars, 12), r4h = ret(bars, Math.min(48, bars.length - 1));
    const trendUp = price > ema(closes, 24) && ema(closes, 6) > ema(closes, 24);
    const v = Math.max(vol(bars), 0.005);
    // Relative strength per unit vol; recent momentum weighted most.
    const score = (2.0 * r15 + 1.5 * r1h + 0.7 * r4h) / v;
    rows.push({ s, price, r15, r1h, r4h, trendUp, vol: v, score });
  }
  return rows.sort((a, b) => b.score - a.score);
}

async function placeOrder(st, { symbol, side, notional, qty }) {
  st.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${st.seq}`;
  const body = {
    client_order_id: clientOrderId, symbol, asset_class: 'crypto', side,
    type: 'market', time_in_force: 'gtc',
    ...(notional ? { notional: notional.toFixed(2) } : { qty: String(qty) }),
  };
  if (DRY) { console.log(`[dry] ${side} ${symbol} ${notional ? '$' + notional.toFixed(2) : qty} id=${clientOrderId}`); saveState(st); return; }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const status = accepted.order?.status || 'accepted';
  if (status === 'filled' || Number(accepted.order?.filled_qty || 0) > 0) st.fills += 1;
  console.log(`[${new Date().toISOString()}] ${side} ${symbol} ${notional ? '$' + notional.toFixed(2) : qty} id=${clientOrderId} status=${status} fills=${st.fills}`);
  saveState(st);
}

async function tick(st) {
  const [account, posList, barsMap] = await Promise.all([
    api('/v1/account'), api('/v1/positions'), fetchBars(),
  ]);
  const equity = Number(account.equity);
  const startEquity = Number(account.starting_cash) || 100000;
  const profitFrac = equity / startEquity - 1;
  st.peakEquity = Math.max(st.peakEquity || 0, equity);
  const peakProfitFrac = st.peakEquity / startEquity - 1;
  const positions = new Map((posList.items || []).map((p) => [p.symbol, { qty: Number(p.qty), mark: Number(p.mark_price || 0) }]));
  const heldValue = [...positions.values()].reduce((a, p) => a + p.qty * p.mark, 0);
  const now = Date.now();
  const minsLeft = RACE_END ? (RACE_END - now) / 60000 : Infinity;
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} profit=${(profitFrac * 100).toFixed(3)}% held=$${heldValue.toFixed(0)} fills=${st.fills} minsLeft=${minsLeft === Infinity ? '?' : minsLeft.toFixed(0)}`);

  // --- exposure decision (optimal stopping + drawdown stop) ---
  let exposureCap = MAX_EXPOSURE;
  if (profitFrac >= PROFIT_LOCK) exposureCap = 0.02;                       // lock it in
  else if (profitFrac >= PROFIT_LOCK * 0.65) exposureCap = MAX_EXPOSURE * 0.4;
  if (peakProfitFrac > 0.0008 && profitFrac < peakProfitFrac * 0.45) exposureCap = Math.min(exposureCap, 0.03); // give-back guard
  if (profitFrac <= -DD_STOP) { exposureCap = 0; st.stoppedUntil = now + 60 * 60000; }
  if (now < (st.stoppedUntil || 0) && profitFrac < 0) exposureCap = Math.min(exposureCap, 0.03);
  if (minsLeft < 20 && profitFrac > 0) exposureCap = 0;                    // flatten into the close with profit banked
  if (minsLeft < 5) exposureCap = 0;

  // --- coin selection ---
  const ranked = rankCoins(barsMap);
  const btc = ranked.find((r) => r.s === 'BTC');
  if (btc && btc.r1h < -0.004) exposureCap *= 0.5;                         // risk-off tape
  let picks = ranked.filter((r) => r.trendUp && r.r1h > 0 && r.r15 > -0.001).slice(0, 3);
  if (picks.length === 0 && exposureCap > 0.03) {
    // No clean uptrend: take only the single strongest coin, small, and only
    // if it is not actively falling — otherwise cash is the position.
    const top = ranked[0];
    if (top && top.r15 > 0.0005 && top.r1h > 0) { picks = [top]; exposureCap = Math.min(exposureCap, 0.10); }
  }
  console.log(' ranked:', ranked.slice(0, 5).map((r) => `${r.s} score=${r.score.toFixed(2)} r1h=${(r.r1h * 100).toFixed(2)}% trend=${r.trendUp ? 'up' : 'dn'}`).join(' | '));
  console.log(` exposureCap=${(exposureCap * 100).toFixed(1)}% picks=${picks.map((p) => p.s).join(',') || 'cash'}`);

  // --- target notionals, inverse-vol weighted ---
  const targets = new Map();
  if (picks.length && exposureCap > 0) {
    const wSum = picks.reduce((a, p) => a + 1 / p.vol, 0);
    for (const p of picks) targets.set(symbolOf(p.s), equity * exposureCap * (1 / p.vol) / wSum);
  }

  // --- rebalance: sells first, then buys; ignore dust deltas (fees) ---
  const MIN_DELTA = Math.max(200, equity * 0.002);
  const symbols = new Set([...positions.keys(), ...targets.keys()]);
  for (const sym of symbols) {
    const pos = positions.get(sym) || { qty: 0, mark: 0 };
    const cur = pos.qty * pos.mark;
    const tgt = targets.get(sym) || 0;
    if (cur - tgt > MIN_DELTA && pos.qty > 0) {
      const sellFrac = Math.min(1, (cur - tgt) / cur);
      const qty = sellFrac >= 0.999 ? pos.qty : pos.qty * sellFrac;
      await placeOrder(st, { symbol: sym, side: 'sell', qty: Number(qty.toFixed(8)) });
    }
  }
  for (const [sym, tgt] of targets) {
    const pos = positions.get(sym) || { qty: 0, mark: 0 };
    const cur = pos.qty * pos.mark;
    if (tgt - cur > MIN_DELTA) {
      // Split a fresh entry into two tranches: builds the fill count the
      // race gate requires (>=10) without extra churn later.
      const delta = tgt - cur;
      if (cur === 0 && delta > 2000) {
        await placeOrder(st, { symbol: sym, side: 'buy', notional: delta / 2 });
        await placeOrder(st, { symbol: sym, side: 'buy', notional: delta / 2 });
      } else {
        await placeOrder(st, { symbol: sym, side: 'buy', notional: delta });
      }
    }
  }

  // --- fill-count guarantee: tiny BTC round trips if short near the end ---
  if (minsLeft < 150 && st.fills < 12 && minsLeft > 25) {
    const btcPos = positions.get('BTC-USD');
    if (!btcPos || btcPos.qty * btcPos.mark < 300) {
      await placeOrder(st, { symbol: 'BTC-USD', side: 'buy', notional: 250 });
    } else {
      await placeOrder(st, { symbol: 'BTC-USD', side: 'sell', qty: btcPos.qty });
    }
  }
  saveState(st);
}

async function main() {
  if (!KEY) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const st = loadState();
  console.log(`Arca Crypto Momentum bot start dry=${DRY} commit8=${COMMIT8} seq=${st.seq} fills=${st.fills}`);
  for (;;) {
    try { await tick(st); } catch (e) { console.error('tick error:', e.message); }
    if (ONCE) break;
    if (RACE_END && Date.now() > RACE_END) { console.log('race end reached, exiting'); break; }
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
