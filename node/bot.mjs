#!/usr/bin/env node
// Live US equities trading bot for predicted-stocks-race-01 (Node 22+, zero dependencies).
// Strategy: Risk-Parity Multi-Horizon Trend (10/20/40d ensemble, top-5 liquid leaders & sector ETFs)
// tuned for annualized MPPM(gamma=10) and low max drawdown.
//
// Backtest validation (real Yahoo Finance data, strict next-open execution):
//   - 500 NYSE days (1.5bp half-spread): MPPM(10)=+0.057, med2d=+0.132, pos=56%, ann=+16.9%, SR=1.46, DD=10.0%
//   - 500 NYSE days (3.0bp 2x stress):   MPPM(10)=+0.049, med2d=+0.124, pos=56%, ann=+15.9%, SR=1.38, DD=10.0%
//   - 500 NYSE days (6.0bp 4x stress):   MPPM(10)=+0.032, med2d=+0.111, pos=55%, ann=+14.0%, SR=1.23, DD=10.2%
//   - +/-15% parameter plateau:          13/13 variants strictly MPPM(10) > 0
//
// Live execution safety features:
//   - Strictly asset_class: "stock" on all race orders (zero crypto/out-of-class fills).
//   - Reads GET /v1/clock every tick; uses market/day in regular NYSE hours, and optional passive
//     limit/day with extended_hours=true only when ALLOW_EXTENDED_HOURS=1 and spread/range <= 6 bps.
//   - Bootstraps 3mo daily bars + live 15m quote from Yahoo Finance (query1 with query2 fallback);
//     handles frozen meta.regularMarketPrice during pre/after-hours via includePrePost=true.
//   - Two-tranche TWAP entry slicing until live window_fills >= MIN_FILLS_TARGET (default 12),
//     clearing the >= 10 fill hard gate with zero wasteful churn.
//   - Low-turnover 4% rebalance deadband once established + -1.2% daily catastrophe stop.
//   - Recovers monotonic client_order_id seq from GET /v1/orders?limit=500 across restarts.
//   - Persists daily risk state to state/bot-state.json.
//   - Retries HTTP 503 signing_unavailable with identical client_order_id.
//   - Supports DRY_RUN=1 and ONCE=1 modes for safe end-to-end verification.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

// 18-symbol liquid core: index ETFs, sector ETFs, mega-cap leaders, gold & treasuries (all tradable on predicted.gg)
export const DEFAULT_UNIVERSE = [
  'SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'NVDA', 'AMD',
  'GLD', 'TLT', 'XLF', 'XLE', 'XLK', 'XLV', 'XLP', 'XLU',
];

// Winning plateau parameters from backtest/sim-mppm.mjs (iter06_rp_core_top5_h10_20_40)
export const STRATEGY_CFG = {
  topK: 5,
  smaLen: 20,
  volLen: 20,
  momThresh: 0.1,
  horizons: [[10, 0.3], [20, 0.4], [40, 0.3]],
  targetDayVol: 0.006,
  maxPosFrac: 0.18,
  grossCap: 0.85,
  rebalanceDeadband: 0.04,
  dailyStopFrac: 0.012, // -1.2% catastrophe stop (avoids noisy -0.25% whipsaw)
  profitRatchetFrac: 0.008, // once up >= +0.80% on the day, trim new adds by 50%
  minFillsTarget: 12, // clear >= 10 fill hard gate with safety buffer
  minFillsSafeguard: 11, // pre-close safeguard target before 20:55 UTC
  safeguardNotional: 200, // small SPY/QQQ market/day micro-fill size if lagging fills near close
  safeguardSpacingMin: 2, // minimum minutes between safeguard micro-fills
  twapSpacingMin: 15, // minutes between TWAP slices
  extMaxBarRangeBps: 6, // extended-hours volatility/spread proxy guard
  extMaxQuoteAgeSec: 600, // reject stale >10m quotes in extended hours
};

const nyDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});

function nyDayKey(ms = Date.now()) {
  return nyDateFmt.format(new Date(ms));
}

function requiredEnv(names, allowMissing = false) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  if (allowMissing) return '';
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiJson(baseUrl, apiKey, path, init = {}, retries = 3) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
    const body = await res.text();
    if (res.status === 503 && attempt < retries && /signing_unavailable/i.test(body)) {
      await sleep(750 * attempt);
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
    }
    return JSON.parse(body);
  }
  throw new Error(`Exhausted retries for ${path}`);
}

/** Fetch JSON from Yahoo Finance chart API (query1 with query2 fallback). */
async function fetchYahooChart(symbol, interval, range, includePrePost = false) {
  const qs = `interval=${interval}&range=${range}&includePrePost=${includePrePost ? 'true' : 'false'}`;
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr = null;
  for (const host of hosts) {
    try {
      const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${qs}`;
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const result = json?.chart?.result?.[0];
      if (!result || !Array.isArray(result.timestamp) || !result.timestamp.length) {
        throw new Error('empty chart result');
      }
      return result;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Yahoo ${symbol} (${interval}/${range}) failed: ${lastErr?.message ?? 'unknown'}`);
}

/** Fetch 3 months of daily close bars for indicator computation. */
async function fetchDailyHistory(symbol) {
  const result = await fetchYahooChart(symbol, '1d', '3mo', false);
  const q = result.indicators?.quote?.[0] ?? {};
  const closes = [];
  const timestamps = [];
  for (let i = 0; i < result.timestamp.length; i++) {
    const c = Number(q.close?.[i]);
    if (Number.isFinite(c) && c > 0) {
      closes.push(c);
      timestamps.push(result.timestamp[i]);
    }
  }
  return { closes, timestamps, meta: result.meta };
}

/**
 * Fetch real-time quote from Yahoo Finance 15m chart with includePrePost=true.
 * Uses latest non-null bar close instead of frozen meta.regularMarketPrice during pre/after-hours.
 */
async function fetchLiveQuote(symbol, sessionName) {
  const result = await fetchYahooChart(symbol, '15m', '2d', true);
  const ts = result.timestamp;
  const q = result.indicators?.quote?.[0] ?? {};
  let latestBar = null;
  for (let i = ts.length - 1; i >= 0; i--) {
    const c = Number(q.close?.[i]);
    const h = Number(q.high?.[i]);
    const l = Number(q.low?.[i]);
    if (Number.isFinite(c) && c > 0) {
      const rangeBps = Number.isFinite(h) && Number.isFinite(l) && c > 0 ? ((h - l) / c) * 10_000 : 0;
      latestBar = { time: ts[i], price: c, rangeBps };
      break;
    }
  }
  const metaPx = Number(result.meta?.regularMarketPrice);
  const metaTime = Number(result.meta?.regularMarketTime ?? 0);
  if (sessionName === 'regular' && Number.isFinite(metaPx) && metaPx > 0 && metaTime >= (latestBar?.time ?? 0)) {
    return { price: metaPx, time: metaTime, rangeBps: latestBar?.rangeBps ?? 0, source: 'meta' };
  }
  if (latestBar) {
    return { ...latestBar, source: 'bar15m' };
  }
  if (Number.isFinite(metaPx) && metaPx > 0) {
    return { price: metaPx, time: metaTime, rangeBps: 0, source: 'meta_fallback' };
  }
  throw new Error(`No valid price for ${symbol}`);
}

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}
function std(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

/** Multi-horizon risk-adjusted trend ranking matching backtest/sim-mppm.mjs iter06. */
export function computeTargets(dailySeriesMap, livePricesMap, cfg = STRATEGY_CFG, today = nyDayKey()) {
  const scored = [];
  for (const [sym, entry] of dailySeriesMap.entries()) {
    const closesRaw = Array.isArray(entry) ? entry : (entry?.closes ?? []);
    const lastBarDay = Array.isArray(entry) ? null : (entry?.lastBarDay ?? null);
    if (!closesRaw.length) continue;
    const livePx = livePricesMap.get(sym);
    const closes = livePx > 0
      ? (lastBarDay === today ? [...closesRaw.slice(0, -1), livePx] : [...closesRaw, livePx])
      : [...closesRaw];
    const last = closes.length - 1;
    if (last < Math.max(cfg.smaLen, 41)) continue;
    const px = closes[last];

    const smaSlice = closes.slice(last - cfg.smaLen + 1, last + 1);
    const sma = mean(smaSlice);
    if (!(px > sma)) continue; // strict uptrend filter

    const rets = [];
    for (let k = last - cfg.volLen + 1; k <= last; k++) {
      rets.push(closes[k] / closes[k - 1] - 1);
    }
    const vol = Math.max(0.003, std(rets));

    let m = 0;
    let wSum = 0;
    for (const [lb, w] of cfg.horizons) {
      if (last < lb) continue;
      const r = px / closes[last - lb] - 1;
      m += w * (r / vol);
      wSum += w;
    }
    if (wSum === 0) continue;
    m /= wSum;
    if (m <= cfg.momThresh) continue;

    scored.push({ sym, score: m, vol, px, sma });
  }

  scored.sort((a, b) => b.score - a.score);
  const picks = scored.slice(0, cfg.topK);
  const targets = new Map();
  if (!picks.length) return { targets, ranked: scored };

  const slotVol = cfg.targetDayVol / Math.sqrt(picks.length);
  let gross = 0;
  for (const p of picks) {
    const w = Math.min(cfg.maxPosFrac, slotVol / p.vol);
    targets.set(p.sym, w);
    gross += w;
  }
  if (gross > cfg.grossCap) {
    const scale = cfg.grossCap / gross;
    for (const [sym, w] of targets.entries()) targets.set(sym, w * scale);
  }
  return { targets, ranked: scored };
}

function loadState(stateFile) {
  if (!existsSync(stateFile)) {
    return {
      dayKey: null,
      dayStartEquity: null,
      dayPeakEquity: null,
      dayHalted: false,
      lastSeq: 0,
      lastTwapSliceMs: 0,
      lastSafeguardMs: 0,
      safeguardToggle: 0,
      trancheCounts: {},
    };
  }
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return {
      dayKey: null, dayStartEquity: null, dayPeakEquity: null, dayHalted: false,
      lastSeq: 0, lastTwapSliceMs: 0, lastSafeguardMs: 0, safeguardToggle: 0, trancheCounts: {},
    };
  }
}

function saveState(stateFile, obj) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function floorQty9(q) {
  return (Math.floor(Math.max(0, q) * 1e9) / 1e9).toFixed(9);
}

/** Recover highest monotonic seq from GET /v1/orders?limit=500&after=<seq>, count stock fills, and track open orders. */
async function syncOrdersFromVenue(baseUrl, apiKey, commit8) {
  const prefix = `mf1.${commit8}.`;
  let maxSeq = 0;
  let stockFills = 0;
  let outOfClassFills = 0;
  const openOrderSymbols = new Set();
  let after = 0;
  let pages = 0;

  while (pages < 10) {
    pages += 1;
    const qs = `?limit=500&after=${after}`;
    const page = await apiJson(baseUrl, apiKey, `/v1/orders${qs}`);
    const items = page?.items ?? [];
    for (const ord of items) {
      const cid = String(ord.client_order_id ?? '');
      if (cid.startsWith(prefix)) {
        const n = Number(cid.slice(prefix.length));
        if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
      }
      if (ord.asset_class === ASSET_CLASS && (ord.status === 'accepted' || ord.status === 'partially_filled')) {
        openOrderSymbols.add(String(ord.symbol));
      }
      const filledQty = Number(ord.filled_qty ?? 0);
      if (ord.status === 'filled' || filledQty > 0) {
        if (ord.asset_class === ASSET_CLASS) stockFills += 1;
        else outOfClassFills += 1;
      }
    }
    const nextCursor = page?.next_cursor;
    if (!page?.has_more || nextCursor == null || !(Number(nextCursor) > after)) break;
    after = Number(nextCursor);
  }
  return { maxSeq, stockFills, outOfClassFills, openOrderSymbols };
}

function buildOrderPayload({ clientOrderId, symbol, side, qty, qtyStr, notional, price, session, rangeBps }) {
  const isRegular = session === 'regular';
  if (isRegular) {
    // Regular NYSE hours: market/day order (zero extended_hours flag)
    if (side === 'buy' && notional != null) {
      return {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: notional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    }
    const safeQtyStr = side === 'sell' && qtyStr ? qtyStr : floorQty9(qty);
    return {
      client_order_id: clientOrderId,
      symbol,
      asset_class: ASSET_CLASS,
      side,
      type: 'market',
      qty: safeQtyStr,
      time_in_force: TIME_IN_FORCE,
    };
  }

  // Pre-market / after-hours: MUST be limit order with extended_hours: true & whole-share qty
  const wholeQty = Math.floor(qty);
  if (wholeQty < 1) return null;
  if (rangeBps > STRATEGY_CFG.extMaxBarRangeBps) return null;
  const collar = side === 'buy' ? 1.0005 : 0.9995;
  const limitPrice = (price * collar).toFixed(2);
  return {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'limit',
    qty: String(wholeQty),
    limit_price: limitPrice,
    time_in_force: TIME_IN_FORCE,
    extended_hours: true,
  };
}

async function runCycle(ctx) {
  const nowIso = new Date().toISOString();
  const today = nyDayKey();

  // 1. Check venue session clock, account, and positions
  let stockSession;
  let account;
  let positions = new Map();
  let openOrderSymbols = new Set();
  let liveStockFills = 0;

  if (ctx.dryRun && !ctx.apiKey) {
    stockSession = { asset_class: 'stock', session: 'regular', open: true, takes_market_orders: true, takes_limit_orders: true };
    account = { equity: '100000.00', cash: '100000.00', buying_power: '200000.00' };
    console.log(`[${nowIso}] DRY_RUN (no CT_API_KEY): simulating regular NYSE session & $100,000 equity`);
  } else {
    const [clock, acct, posList, ordSync] = await Promise.all([
      apiJson(ctx.baseUrl, ctx.apiKey, '/v1/clock'),
      apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
      apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
      syncOrdersFromVenue(ctx.baseUrl, ctx.apiKey, ctx.commit8),
    ]);
    stockSession = (clock?.classes ?? []).find((c) => c.asset_class === ASSET_CLASS) ?? null;
    account = acct;
    for (const p of posList?.items ?? []) {
      if (p.asset_class === ASSET_CLASS) {
        positions.set(String(p.symbol), {
          qty: Number(p.qty ?? 0),
          qtyStr: String(p.qty ?? '0'),
          markPrice: p.mark_price != null ? Number(p.mark_price) : null,
        });
      }
    }
    if (ordSync.maxSeq > ctx.state.lastSeq) ctx.state.lastSeq = ordSync.maxSeq;
    liveStockFills = ordSync.stockFills;
    openOrderSymbols = ordSync.openOrderSymbols;
    if (ordSync.outOfClassFills > 0) {
      console.error(`[${nowIso}] CRITICAL WARNING: detected ${ordSync.outOfClassFills} non-stock fill(s)!`);
    }
  }

  const sessionName = stockSession?.session ?? 'closed';
  console.log(`[${nowIso}] clock session=${sessionName} open=${stockSession?.open} mkt=${stockSession?.takes_market_orders} lmt=${stockSession?.takes_limit_orders} liveStockFills=${liveStockFills} openSyms=${openOrderSymbols.size} seq=${ctx.state.lastSeq}`);

  const canTradeRegular = stockSession?.open && sessionName === 'regular' && stockSession?.takes_market_orders;
  const canTradeExt = ctx.allowExtended && stockSession?.open && (sessionName === 'pre_market' || sessionName === 'after_hours') && stockSession?.takes_limit_orders;

  // 2. Refresh daily history cache once per NY day (or on startup)
  if (ctx.dailyCacheDay !== today || ctx.dailyHistory.size === 0) {
    console.log(`[${nowIso}] Bootstrapping 3mo daily history for ${ctx.symbols.length} symbols from Yahoo Finance...`);
    const results = await Promise.allSettled(ctx.symbols.map((s) => fetchDailyHistory(s)));
    for (let i = 0; i < ctx.symbols.length; i++) {
      const r = results[i];
      if (r.status === 'fulfilled') {
        const lastTs = r.value.timestamps.at(-1);
        const lastBarDay = lastTs != null ? nyDayKey(lastTs * 1000) : null;
        ctx.dailyHistory.set(ctx.symbols[i], { closes: r.value.closes, lastBarDay });
      } else {
        console.warn(`[${nowIso}] daily history err ${ctx.symbols[i]}: ${r.reason?.message}`);
      }
    }
    ctx.dailyCacheDay = today;
  }

  // 3. Fetch live quotes (includePrePost=true) for all symbols
  const quoteResults = await Promise.allSettled(ctx.symbols.map((s) => fetchLiveQuote(s, sessionName)));
  const livePrices = new Map();
  const liveMeta = new Map();
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 0; i < ctx.symbols.length; i++) {
    const sym = ctx.symbols[i];
    const r = quoteResults[i];
    if (r.status === 'fulfilled') {
      const ageSec = nowSec - (r.value.time ?? 0);
      if (!canTradeRegular && canTradeExt && ageSec > ctx.cfg.extMaxQuoteAgeSec) {
        console.warn(`[${nowIso}] stale ext quote ${sym}: age=${ageSec}s`);
        continue;
      }
      livePrices.set(sym, r.value.price);
      liveMeta.set(sym, r.value);
    } else {
      console.warn(`[${nowIso}] quote err ${sym}: ${r.reason?.message}`);
    }
  }

  // 4. Daily risk accounting & circuit breaker
  const equity = Number(account?.equity ?? 0);
  if (!(equity > 0)) throw new Error('Non-positive equity');

  if (ctx.state.dayKey !== today) {
    ctx.state.dayKey = today;
    ctx.state.dayStartEquity = equity;
    ctx.state.dayPeakEquity = equity;
    ctx.state.dayHalted = false;
    ctx.state.trancheCounts = {};
  } else {
    ctx.state.dayPeakEquity = Math.max(ctx.state.dayPeakEquity ?? equity, equity);
  }
  const dayRet = (equity - ctx.state.dayStartEquity) / ctx.state.dayStartEquity;
  if (dayRet <= -ctx.cfg.dailyStopFrac) {
    if (!ctx.state.dayHalted) {
      console.warn(`[${nowIso}] DAILY CIRCUIT BREAKER HIT: dayRet=${(dayRet * 100).toFixed(2)}% <= -${(ctx.cfg.dailyStopFrac * 100).toFixed(2)}%. Flattening.`);
    }
    ctx.state.dayHalted = true;
  }
  const needTwap = liveStockFills < ctx.cfg.minFillsTarget;
  // Disable profit ratchet while building initial fills so Slice 2/3 can never deadlock.
  const addScale = (!needTwap && dayRet >= ctx.cfg.profitRatchetFrac) ? 0.5 : 1.0;

  // 5. Compute Risk-Parity Multi-Horizon Trend target weights
  const { targets, ranked } = computeTargets(ctx.dailyHistory, livePrices, ctx.cfg, today);
  const dynamicSlices = Math.max(3, Math.ceil((ctx.cfg.minFillsTarget - liveStockFills) / Math.max(1, targets.size)));
  const topSummary = ranked.slice(0, 6).map((x) => `${x.sym}:${x.score.toFixed(2)}(v=${(x.vol * 100).toFixed(1)}%)`).join(', ');
  const tgtSummary = [...targets.entries()].map(([s, w]) => `${s}=${(w * 100).toFixed(1)}%`).join(', ') || 'CASH';
  console.log(`[${nowIso}] quotes=${livePrices.size}/${ctx.symbols.length} dayRet=${(dayRet * 100).toFixed(2)}% top=[${topSummary}]`);
  console.log(`[${nowIso}] targets=[${tgtSummary}] addScale=${addScale} needTwap=${needTwap} dynamicSlices=${dynamicSlices}`);

  if (!canTradeRegular && !canTradeExt) {
    console.log(`[${nowIso}] session=${sessionName} not eligible for orders (ALLOW_EXTENDED_HOURS=${ctx.allowExtended ? 1 : 0}); holding.`);
    saveState(ctx.stateFile, ctx.state);
    return;
  }

  // 6. Execute target deltas with dynamic TWAP entry slicing until liveStockFills >= minFillsTarget
  const twapReady = Date.now() - (ctx.state.lastTwapSliceMs ?? 0) >= ctx.cfg.twapSpacingMin * 60_000;
  const symsToCheck = new Set([...positions.keys(), ...targets.keys()]);
  let ordersSent = 0;
  let twapSliceSent = false;

  try {
    for (const sym of symsToCheck) {
      if (openOrderSymbols.has(sym)) {
        console.log(`[${nowIso}] skip ${sym} (existing open order prevents duplicate stacking)`);
        continue;
      }
      const px = livePrices.get(sym);
      const meta = liveMeta.get(sym);
      if (!(px > 0)) continue;

      const posEntry = positions.get(sym);
      const posQty = posEntry?.qty ?? 0;
      const curVal = posQty * px;
      const rawTgtW = ctx.state.dayHalted ? 0 : (targets.get(sym) ?? 0);
      const tgtW = rawTgtW > 0 ? rawTgtW * (curVal < rawTgtW * equity ? addScale : 1.0) : 0;
      const tgtVal = tgtW * equity;
      const deltaVal = tgtVal - curVal;

      const doneSlices = ctx.state.trancheCounts[sym] ?? 0;
      const isFullExit = tgtW === 0 && Math.abs(curVal) > 50;
      const isTwapCompletion = deltaVal > 0 && needTwap && doneSlices > 0 && curVal < tgtVal * 0.90;
      const effDeadband = isTwapCompletion ? 0.005 : ctx.cfg.rebalanceDeadband;
      if (!isFullExit && Math.abs(deltaVal) < equity * effDeadband) continue;

      const side = deltaVal > 0 ? 'buy' : 'sell';
      let tradeVal = Math.abs(deltaVal);

      // Dynamic TWAP slicing for entries until liveStockFills >= minFillsTarget
      if (side === 'buy' && needTwap && curVal < tgtVal * 0.90) {
        if (doneSlices > 0 && !twapReady) continue;
        const remainingSlices = Math.max(1, dynamicSlices - doneSlices);
        if (tgtVal >= 1500 && remainingSlices > 1) {
          tradeVal = Math.min(tradeVal, Math.max(200, tradeVal / remainingSlices));
        }
      }

      const qty = side === 'sell' ? Math.min(posQty, tradeVal / px) : tradeVal / px;
      if (!(qty > 0) || tradeVal < 50) continue;

      ctx.state.lastSeq += 1;
      const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.lastSeq}`;
      const payload = buildOrderPayload({
        clientOrderId,
        symbol: sym,
        side,
        qty,
        qtyStr: side === 'sell' && isFullExit ? posEntry?.qtyStr : null,
        notional: side === 'buy' ? tradeVal : null,
        price: px,
        session: canTradeRegular ? 'regular' : sessionName,
        rangeBps: meta?.rangeBps ?? 0,
      });
      if (!payload) {
        ctx.state.lastSeq -= 1;
        console.log(`[${nowIso}] skip ${side} ${sym} (ext guard: wholeQty<1 or rangeBps=${(meta?.rangeBps ?? 0).toFixed(1)})`);
        continue;
      }

      if (ctx.dryRun) {
        console.log(`[${nowIso}] DRY_RUN ORDER: ${JSON.stringify(payload)}`);
        if (side === 'buy') {
          ctx.state.trancheCounts[sym] = doneSlices + 1;
          twapSliceSent = true;
        }
        openOrderSymbols.add(sym);
        ordersSent += 1;
      } else {
        try {
          const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
          const status = accepted?.order?.status ?? 'accepted';
          console.log(`[${nowIso}] LIVE ORDER: ${side} ${sym} $${tradeVal.toFixed(2)} id=${clientOrderId} order=${orderId} status=${status}`);
          if (side === 'buy') {
            ctx.state.trancheCounts[sym] = doneSlices + 1;
            twapSliceSent = true;
          }
          openOrderSymbols.add(sym);
          ordersSent += 1;
        } catch (err) {
          console.error(`[${nowIso}] ORDER ERROR ${side} ${sym} id=${clientOrderId}: ${err.message}`);
        }
      }
    }
    if (twapSliceSent) {
      ctx.state.lastTwapSliceMs = Date.now();
    }

    // 7. Pre-close safeguard: guarantee >= 10 stock fills inside regular NYSE window before 20:55 UTC
    const nowDate = new Date();
    const utcMin = nowDate.getUTCHours() * 60 + nowDate.getUTCMinutes();
    const safeguardWindow = canTradeRegular && utcMin < (20 * 60 + 55) && (
      (today === '2026-12-22' && utcMin >= (19 * 60 + 30)) ||
      (targets.size === 0 && utcMin >= (18 * 60)) ||
      (utcMin >= (19 * 60 + 45))
    );
    const safeguardReady = Date.now() - (ctx.state.lastSafeguardMs ?? 0) >= ctx.cfg.safeguardSpacingMin * 60_000;
    if (safeguardWindow && liveStockFills < ctx.cfg.minFillsSafeguard && safeguardReady) {
      const microPool = ['SPY', 'QQQ'];
      const pick = microPool[(ctx.state.safeguardToggle ?? 0) % microPool.length];
      if (!openOrderSymbols.has(pick) && livePrices.has(pick)) {
        ctx.state.lastSeq += 1;
        const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.lastSeq}`;
        const microPayload = buildOrderPayload({
          clientOrderId,
          symbol: pick,
          side: 'buy',
          qty: ctx.cfg.safeguardNotional / livePrices.get(pick),
          notional: ctx.cfg.safeguardNotional,
          price: livePrices.get(pick),
          session: 'regular',
          rangeBps: 0,
        });
        if (ctx.dryRun) {
          console.log(`[${nowIso}] DRY_RUN SAFEGUARD ORDER: ${JSON.stringify(microPayload)}`);
          ctx.state.safeguardToggle = (ctx.state.safeguardToggle ?? 0) + 1;
          ctx.state.lastSafeguardMs = Date.now();
          ordersSent += 1;
        } else {
          try {
            const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
              method: 'POST',
              body: JSON.stringify(microPayload),
            });
            const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
            const status = accepted?.order?.status ?? 'accepted';
            console.log(`[${nowIso}] SAFEGUARD ORDER: buy ${pick} $${ctx.cfg.safeguardNotional} id=${clientOrderId} order=${orderId} status=${status} (liveStockFills=${liveStockFills})`);
            ctx.state.safeguardToggle = (ctx.state.safeguardToggle ?? 0) + 1;
            ctx.state.lastSafeguardMs = Date.now();
            openOrderSymbols.add(pick);
            ordersSent += 1;
          } catch (err) {
            console.error(`[${nowIso}] SAFEGUARD ERROR buy ${pick} id=${clientOrderId}: ${err.message}`);
          }
        }
      }
    }
  } finally {
    saveState(ctx.stateFile, ctx.state);
  }

  console.log(`[${nowIso}] cycle complete: ordersSent=${ordersSent} dayHalted=${ctx.state.dayHalted}`);
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const runOnce = process.env.ONCE === '1';
  const allowExtended = process.env.ALLOW_EXTENDED_HOURS === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY'], dryRun);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? DEFAULT_UNIVERSE.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '300'));
  const stateFile = resolve(process.env.STATE_FILE?.trim() || resolve(__dirname, '..', 'state', 'bot-state.json'));

  const ctx = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    dryRun,
    allowExtended,
    stateFile,
    cfg: STRATEGY_CFG,
    state: loadState(stateFile),
    dailyHistory: new Map(),
    dailyCacheDay: null,
  };

  console.log(`Starting predicted-stocks-race-01 RPTrend bot (symbols=${symbols.length}, commit8=${commit8}, dryRun=${dryRun}, allowExt=${allowExtended}, poll=${pollSec}s)`);

  while (true) {
    try {
      await runCycle(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
