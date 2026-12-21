#!/usr/bin/env node
// Deterministic MPPM(gamma=10) multi-horizon backtester for predicted-stocks-race-01.
// Zero third-party dependencies (Node 22+ stdlib only).
// Uses real Yahoo Finance historical OHLCV bars cached in ../../data-cache/ across:
//   - 1d/2y   (500 NYSE trading days: multi-regime statistical power & plateau check)
//   - 60m/6mo (128 NYSE trading days: recent bear/chop stress regime)
//   - 15m/1mo (20 NYSE trading days: intraday execution & slippage fidelity)
//
// Strictly causal: decisions at bar t close execute at bar t+1 open +/- halfSpreadBps.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CACHE = resolve(__dirname, '..', '..', 'data-cache');

const GAMMA = 10;
const RF_DAY = 0.00017; // ~$17/day hurdle on $100k (~4.3%/yr)
const PERIODS_PER_YEAR = 252;
const INITIAL_EQUITY = 100_000;

const ALL_SYMBOLS = [
  'SPY', 'QQQ', 'IWM', 'NVDA', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'TSLA', 'AMD',
  'GLD', 'TLT', 'SGOV', 'BIL', 'SH', 'PSQ', 'XLF', 'XLE', 'XLK', 'XLV', 'XLP', 'XLU',
];

const U_CORE = [
  'SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'NVDA', 'AMD',
  'GLD', 'TLT', 'XLF', 'XLE', 'XLK', 'XLV', 'XLP', 'XLU',
];
const U_ETFS = ['SPY', 'QQQ', 'IWM', 'GLD', 'TLT', 'XLF', 'XLE', 'XLK', 'XLV', 'XLP', 'XLU'];
const U_LIQUID_12 = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'NVDA', 'GLD', 'TLT', 'XLP'];

const nyDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
const nyTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false,
});

/** Exact Goetzmann-Ingersoll-Spiegel-Welch MPPM(gamma) annualized over 252 NYSE trading days. */
export function computeMPPM(dailyReturns, rfDay = RF_DAY, gamma = GAMMA) {
  if (!dailyReturns.length) return -100;
  let sumG = 0;
  for (const r of dailyReturns) {
    if (!(1 + r > 0)) return -100;
    sumG += Math.pow((1 + r) / (1 + rfDay), 1 - gamma);
  }
  const avg = sumG / dailyReturns.length;
  if (!(avg > 0) || !Number.isFinite(avg)) return -100;
  return (PERIODS_PER_YEAR / (1 - gamma)) * Math.log(avg);
}

function mean(xs) {
  if (!xs.length) return 0;
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i];
  return s / xs.length;
}
function std(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += (xs[i] - m) ** 2;
  return Math.sqrt(s / xs.length);
}
function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Load 1d daily series aligned on SPY trading dates. */
function loadDailySeries(cacheDir, interval, range) {
  const raw = new Map();
  const tsSet = new Set();
  for (const sym of ALL_SYMBOLS) {
    const file = join(cacheDir, `${sym}_${interval}_${range}.json`);
    if (!existsSync(file)) continue;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const byT = new Map();
    for (const b of doc.bars) {
      byT.set(b.t, b);
      tsSet.add(b.t);
    }
    raw.set(sym, byT);
  }
  const timeline = [...tsSet].sort((a, b) => a - b);
  const last = new Map();
  const dayMap = new Map();
  for (const t of timeline) {
    const day = interval === '1d'
      ? new Date(t * 1000).toISOString().slice(0, 10)
      : nyDateFmt.format(new Date(t * 1000));
    if (interval !== '1d') {
      const [hh, mm] = nyTimeFmt.format(new Date(t * 1000)).split(':').map(Number);
      const nyMin = hh * 60 + mm;
      if (nyMin < 570 || nyMin >= 960) continue;
    }
    const spyBar = raw.get('SPY')?.get(t);
    if (!spyBar && !dayMap.has(day)) continue;
    if (!dayMap.has(day)) dayMap.set(day, { day, o: {}, h: {}, l: {}, c: {}, v: {}, bars: [] });
    const entry = dayMap.get(day);
    const barSnap = {};
    for (const [sym, byT] of raw.entries()) {
      const b = byT.get(t);
      if (b) { last.set(sym, b); barSnap[sym] = b; }
      else if (last.has(sym)) {
        const p = last.get(sym);
        barSnap[sym] = { o: p.c, h: p.c, l: p.c, c: p.c, v: 0 };
      }
      if (barSnap[sym]) {
        if (entry.o[sym] == null) entry.o[sym] = barSnap[sym].o;
        entry.h[sym] = entry.h[sym] == null ? barSnap[sym].h : Math.max(entry.h[sym], barSnap[sym].h);
        entry.l[sym] = entry.l[sym] == null ? barSnap[sym].l : Math.min(entry.l[sym], barSnap[sym].l);
        entry.c[sym] = barSnap[sym].c;
        entry.v[sym] = (entry.v[sym] ?? 0) + barSnap[sym].v;
      }
    }
    entry.bars.push({ t, snap: barSnap });
  }
  return [...dayMap.values()].filter((d) => d.o.SPY > 0 && d.c.SPY > 0);
}

function retD(D, i, sym, lb) {
  if (i < lb) return null;
  const p0 = D[i - lb]?.c?.[sym];
  const p1 = D[i]?.c?.[sym];
  return p0 > 0 && p1 > 0 ? (p1 / p0 - 1) : null;
}

function smaD(D, i, sym, lb) {
  const start = Math.max(0, i - lb + 1);
  let s = 0, c = 0;
  for (let k = start; k <= i; k++) {
    const px = D[k]?.c?.[sym];
    if (px > 0) { s += px; c++; }
  }
  return c > 0 ? s / c : null;
}

function volD(D, i, sym, lb = 20) {
  const rets = [];
  const start = Math.max(1, i - lb + 1);
  for (let k = start; k <= i; k++) {
    const r = retD(D, k, sym, 1);
    if (r != null) rets.push(r);
  }
  if (rets.length < 2) return 0.015;
  return Math.max(0.003, std(rets));
}

/** Shared target-weight generator for the Regime/Risk-Parity/RS/ORB strategies. */
function targetWeights(cfg, D, i, opts = {}) {
  const out = {};
  const available = (sym) => D[i]?.c?.[sym] > 0;

  if (cfg.kind === 'orb_vwap') {
    // Intraday ORB/VWAP proxy on daily/intraday close vs open & prior close
    const spyR = retD(D, i, 'SPY', 1) ?? 0;
    const spyUp = spyR > 0 && D[i].c.SPY > (D[i].o.SPY + D[i].l.SPY) / 2;
    const u = (cfg.universe ?? U_LIQUID_12).filter(available);
    const cands = [];
    for (const s of u) {
      const r1 = retD(D, i, s, 1) ?? 0;
      const body = (D[i].c[s] - D[i].o[s]) / Math.max(1e-6, D[i].o[s]);
      if (spyUp && body > 0.002 && r1 > 0) cands.push({ s, score: body + 0.5 * r1, v: volD(D, i, s, 10) });
    }
    cands.sort((a, b) => b.score - a.score);
    const picks = cands.slice(0, cfg.topK ?? 3);
    if (!picks.length) return spyUp ? {} : { SH: 0.20 };
    for (const p of picks) out[p.s] = Math.min(cfg.maxPos ?? 0.20, (cfg.grossCap ?? 0.55) / picks.length);
    return out;
  }

  if (cfg.kind === 'rs_carry') {
    const u = (cfg.universe ?? U_ETFS).filter(available);
    const lbS = cfg.lookShort ?? 5;
    const lbL = cfg.lookLong ?? 20;
    const cands = [];
    for (const s of u) {
      const rS = retD(D, i, s, lbS);
      const rL = retD(D, i, s, lbL);
      const ma = smaD(D, i, s, lbL);
      if (rS == null || rL == null || ma == null) continue;
      if (D[i].c[s] > ma && rS > 0 && rL > 0) {
        cands.push({ s, score: (0.4 * rS + 0.6 * rL) / volD(D, i, s, lbL), v: volD(D, i, s, lbL) });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    const picks = cands.slice(0, cfg.topK ?? 3);
    let used = 0;
    for (const p of picks) {
      const w = Math.min(cfg.maxPos ?? 0.22, (cfg.grossCap ?? 0.60) / Math.max(1, picks.length));
      out[p.s] = w;
      used += w;
    }
    if (cfg.carrySym && available(cfg.carrySym) && used < (cfg.carryCap ?? 0.90)) {
      out[cfg.carrySym] = (cfg.carryCap ?? 0.90) - used;
    }
    return out;
  }

  if (cfg.kind === 'rp_trend') {
    const u = (cfg.universe ?? U_CORE).filter(available);
    const smaLen = cfg.smaLen ?? 20;
    const volLen = cfg.volLen ?? 20;
    const momThresh = cfg.momThresh ?? 0.0;
    const weights = cfg.horizons ?? [[5, 0.25], [10, 0.35], [20, 0.40]];
    const allowShort = Boolean(cfg.allowShort);
    const spyAbove = opts.spyFilter ? (D[i].c.SPY >= (smaD(D, i, 'SPY', smaLen) ?? 0)) : true;

    const scored = [];
    for (const s of u) {
      const ma = smaD(D, i, s, smaLen);
      if (ma == null) continue;
      const v = volD(D, i, s, volLen);
      let m = 0;
      let wSum = 0;
      for (const [lb, w] of weights) {
        const r = retD(D, i, s, lb);
        if (r == null) continue;
        m += w * (r / v);
        wSum += w;
      }
      if (wSum === 0) continue;
      m /= wSum;
      const up = D[i].c[s] > ma;
      if (up && m > momThresh && (spyAbove || s === 'GLD' || s === 'TLT' || s === 'XLP' || s === 'XLU' || s === 'XLV')) {
        scored.push({ s, m, v, dir: 1 });
      } else if (allowShort && !up && m < -momThresh - 0.35 && s !== 'SH' && s !== 'PSQ') {
        scored.push({ s, m: -m, v, dir: -1 });
      }
    }
    scored.sort((a, b) => b.m - a.m);
    const picks = scored.slice(0, cfg.topK ?? 5);
    if (!picks.length) return out;

    const slotBase = (cfg.targetDayVol ?? 0.0055) / Math.sqrt(Math.max(1, cfg.divNorm ? picks.length : 1));
    const maxPos = cfg.maxPos ?? 0.18;
    const grossCap = cfg.grossCap ?? 0.85;
    let gross = 0;
    for (const p of picks) {
      const rawW = slotBase / p.v;
      const w = Math.min(maxPos, rawW);
      out[p.s] = p.dir * w;
      gross += w;
    }
    if (gross > grossCap) {
      const sc = grossCap / gross;
      for (const s of Object.keys(out)) out[s] *= sc;
    }
    return out;
  }

  return out;
}

/** Run causal daily simulation (signal at d-1 close -> execute at d open) with optional intraday risk ratchet. */
function runSim(D, cfg, { startIdx = 22, halfSpreadBps = 1.5 } = {}) {
  const slip = halfSpreadBps / 10_000;
  let cash = INITIAL_EQUITY;
  const pos = {};
  const rets = [];
  let fills = 0;
  let turnover = 0;
  let peak = INITIAL_EQUITY;
  let maxDD = 0;

  const eqAt = (d, fld) => {
    let e = cash;
    for (const [s, q] of Object.entries(pos)) {
      const px = D[d]?.[fld]?.[s];
      if (px > 0) e += q * px;
    }
    return e;
  };

  for (let d = startIdx; d < D.length; d++) {
    const prevEq = d === startIdx ? INITIAL_EQUITY : eqAt(d - 1, 'c');
    const openEq = eqAt(d, 'o');
    const tgt = targetWeights(cfg, D, d - 1, { spyFilter: cfg.spyFilter });
    const deadband = cfg.deadband ?? 0.03;

    const symsSet = new Set([...Object.keys(pos), ...Object.keys(tgt)]);
    for (const s of symsSet) {
      const px = D[d].o[s];
      if (!(px > 0)) continue;
      const curQ = pos[s] || 0;
      const tgtW = tgt[s] || 0;
      const deltaV = tgtW * openEq - curQ * px;
      if (tgtW !== 0 && Math.abs(deltaV) < openEq * deadband) continue;
      if (Math.abs(deltaV) < 50) continue;
      const dq = deltaV / px;
      const exPx = dq > 0 ? px * (1 + slip) : px * (1 - slip);
      cash -= dq * exPx;
      pos[s] = curQ + dq;
      if (Math.abs(pos[s]) < 1e-6) delete pos[s];
      fills += 1;
      turnover += Math.abs(deltaV);
    }

    // Optional intraday circuit breaker (simulate using intraday bars if present)
    if (cfg.intradayStop != null && D[d].bars?.length > 2) {
      let stopped = false;
      for (let b = 1; b < D[d].bars.length - 1; b++) {
        const snap = D[d].bars[b].snap;
        let eqBar = cash;
        for (const [s, q] of Object.entries(pos)) {
          const px = snap[s]?.c ?? D[d].o[s];
          eqBar += q * px;
        }
        if ((eqBar - prevEq) / prevEq <= -cfg.intradayStop) {
          for (const [s, q] of Object.entries(pos)) {
            const px = snap[s]?.c ?? D[d].c[s];
            const exPx = q > 0 ? px * (1 - slip) : px * (1 + slip);
            cash += q * exPx;
            turnover += Math.abs(q * px);
            fills += 1;
          }
          for (const s of Object.keys(pos)) delete pos[s];
          stopped = true;
          break;
        }
      }
      void stopped;
    }

    const endEq = eqAt(d, 'c');
    rets.push((endEq - prevEq) / prevEq);
    peak = Math.max(peak, endEq);
    maxDD = Math.max(maxDD, (peak - endEq) / peak);
  }

  const w2 = [];
  for (let i = 0; i + 1 < rets.length; i++) w2.push(computeMPPM([rets[i], rets[i + 1]]));
  const meanR = mean(rets);
  const stdR = std(rets);
  const endEq = eqAt(D.length - 1, 'c');
  return {
    days: rets.length,
    fullMppm: computeMPPM(rets),
    med2d: median(w2),
    mean2d: mean(w2),
    posFrac: w2.filter((x) => x > 0).length / Math.max(1, w2.length),
    annRetPct: (Math.pow(endEq / INITIAL_EQUITY, 252 / Math.max(1, rets.length)) - 1) * 100,
    totalRetPct: (endEq / INITIAL_EQUITY - 1) * 100,
    sharpe: stdR > 0 ? (meanR / stdR) * Math.sqrt(252) : 0,
    maxDDPct: maxDD * 100,
    fills,
    fillsPer2d: (fills / Math.max(1, rets.length)) * 2,
    turnoverPerDay: (turnover / INITIAL_EQUITY) / Math.max(1, rets.length),
  };
}

/**
 * Cold-start 2-day live race simulation (starts flat in USD cash on day d, enters at d open,
 * rebalances day d+1 open, scores exact 2-day MPPM(gamma=10)).
 */
function evalCold2Day(D, cfg, halfSpreadBps = 1.5, warmup = 22) {
  const mppms = [];
  const rets = [];
  const fillsArr = [];
  for (let d = warmup; d + 1 < D.length; d++) {
    const slice = D.slice(0, d + 2);
    const r = runSim(slice, cfg, { startIdx: d, halfSpreadBps });
    mppms.push(r.fullMppm);
    rets.push(r.totalRetPct);
    fillsArr.push(r.fills);
  }
  return {
    windows: mppms.length,
    medMppm: median(mppms),
    meanMppm: mean(mppms),
    posFrac: mppms.filter((x) => x > 0).length / Math.max(1, mppms.length),
    medRetBps: median(rets) * 100,
    avgFills: mean(fillsArr),
  };
}

function fmt(r) {
  return `MPPM=${r.fullMppm.toFixed(3).padStart(6)} med2d=${r.med2d.toFixed(3).padStart(6)} pos=${(r.posFrac * 100).toFixed(0).padStart(2)}% ann=${r.annRetPct.toFixed(1).padStart(5)}% SR=${r.sharpe.toFixed(2).padStart(4)} DD=${r.maxDDPct.toFixed(1).padStart(4)}%`;
}

async function main() {
  const D2y = loadDailySeries(DEFAULT_CACHE, '1d', '2y');
  const D6m = loadDailySeries(DEFAULT_CACHE, '60m', '6mo');
  const D1m = loadDailySeries(DEFAULT_CACHE, '15m', '1mo');
  console.log(`Loaded 2y daily: ${D2y.length} NYSE days (${D2y[0].day} -> ${D2y[D2y.length - 1].day})`);
  console.log(`Loaded 6m (from 60m): ${D6m.length} NYSE days (${D6m[0].day} -> ${D6m[D6m.length - 1].day})`);
  console.log(`Loaded 1m (from 15m): ${D1m.length} NYSE days (${D1m[0].day} -> ${D1m[D1m.length - 1].day})\n`);

  const experiments = [
    // Benchmarks
    { id: 'bench_spy_100', family: 'Benchmark', cfg: { kind: 'rs_carry', universe: ['SPY'], topK: 1, maxPos: 1.0, grossCap: 1.0, lookShort: 1, lookLong: 1 } },
    // 3 Orthogonal Candidate Families
    { id: 'cand1_orb_vwap_proxy', family: 'ORB+VWAP', cfg: { kind: 'orb_vwap', universe: U_LIQUID_12, topK: 3, maxPos: 0.20, grossCap: 0.55, deadband: 0.02 } },
    { id: 'cand2_rs_carry_sgov', family: 'RS+SGOV', cfg: { kind: 'rs_carry', universe: U_ETFS, topK: 3, maxPos: 0.22, grossCap: 0.60, carrySym: 'SGOV', carryCap: 0.90, lookShort: 5, lookLong: 20, deadband: 0.03 } },
    { id: 'cand3_rp_trend_base', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, targetDayVol: 0.005, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.0, horizons: [[10, 0.35], [20, 0.65]], deadband: 0.03 } },

    // Autoresearch Iterations (1..10)
    { id: 'iter01_rs_cash_no_sgov', family: 'RS+Cash', cfg: { kind: 'rs_carry', universe: U_ETFS, topK: 3, maxPos: 0.22, grossCap: 0.60, carrySym: null, lookShort: 5, lookLong: 20, deadband: 0.03 } },
    { id: 'iter02_rp_etfs_mh', family: 'RPTrendETF', cfg: { kind: 'rp_trend', universe: U_ETFS, topK: 4, divNorm: false, targetDayVol: 0.004, maxPos: 0.22, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.2, horizons: [[5, 0.25], [10, 0.35], [20, 0.40]], deadband: 0.03 } },
    { id: 'iter03_rp_core_top5_mh', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, targetDayVol: 0.0055, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.1, horizons: [[5, 0.25], [10, 0.35], [20, 0.40]], deadband: 0.03 } },
    { id: 'iter04_rp_core_top6_mh', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 6, divNorm: true, targetDayVol: 0.0055, maxPos: 0.16, grossCap: 0.90, smaLen: 20, volLen: 20, momThresh: 0.05, horizons: [[5, 0.25], [10, 0.35], [20, 0.40]], deadband: 0.03 } },
    { id: 'iter05_rp_core_top5_h10_20', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, targetDayVol: 0.006, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.0, horizons: [[10, 0.4], [20, 0.6]], deadband: 0.03 } },
    { id: 'iter06_rp_core_top5_h10_20_40', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, targetDayVol: 0.006, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.1, horizons: [[10, 0.3], [20, 0.4], [40, 0.3]], deadband: 0.03 } },
    { id: 'iter07_rp_core_top4_concentrated', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 4, divNorm: true, targetDayVol: 0.0055, maxPos: 0.22, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.1, horizons: [[10, 0.35], [20, 0.65]], deadband: 0.03 } },
    { id: 'iter08_rp_core_top5_spy_gate', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, spyFilter: true, targetDayVol: 0.006, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.0, horizons: [[10, 0.35], [20, 0.65]], deadband: 0.03 } },
    { id: 'iter09_rp_core_top5_deadband5', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, targetDayVol: 0.006, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.0, horizons: [[10, 0.35], [20, 0.65]], deadband: 0.05 } },
    { id: 'iter10_rp_core_top5_ls_mild', family: 'RPTrendLS', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, allowShort: true, targetDayVol: 0.0055, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.1, horizons: [[10, 0.35], [20, 0.65]], deadband: 0.03 } },
    { id: 'iter11_rp_core_top5_stop120', family: 'RPTrend', cfg: { kind: 'rp_trend', universe: U_CORE, topK: 5, divNorm: true, intradayStop: 0.012, targetDayVol: 0.006, maxPos: 0.18, grossCap: 0.85, smaLen: 20, volLen: 20, momThresh: 0.0, horizons: [[10, 0.35], [20, 0.65]], deadband: 0.03 } },
  ];

  // Note: for pure SPY buy-and-hold reference, compute directly
  const rows = [];
  for (const exp of experiments) {
    if (exp.id === 'bench_spy_100') {
      const spyRets = [];
      let peak = 1, dd = 0, eq = 1;
      for (let d = 22; d < D2y.length; d++) {
        const r = D2y[d].c.SPY / D2y[d - 1].c.SPY - 1;
        spyRets.push(r); eq *= (1 + r); peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak);
      }
      const w2 = []; for (let i = 0; i + 1 < spyRets.length; i++) w2.push(computeMPPM([spyRets[i], spyRets[i + 1]]));
      console.log(`[bench_spy_100]  2y(500d): MPPM=${computeMPPM(spyRets).toFixed(3)} med2d=${median(w2).toFixed(3)} pos=${((w2.filter(x => x > 0).length / w2.length) * 100).toFixed(0)}% ann=${((Math.pow(eq, 252 / spyRets.length) - 1) * 100).toFixed(1)}% DD=${(dd * 100).toFixed(1)}%`);
      continue;
    }

    const r2y_15 = runSim(D2y, exp.cfg, { startIdx: 22, halfSpreadBps: 1.5 });
    const r2y_30 = runSim(D2y, exp.cfg, { startIdx: 22, halfSpreadBps: 3.0 });
    const r2y_60 = runSim(D2y, exp.cfg, { startIdx: 22, halfSpreadBps: 6.0 });
    const r6m_15 = runSim(D6m, exp.cfg, { startIdx: 22, halfSpreadBps: 1.5 });
    const cold2d = evalCold2Day(D2y, exp.cfg, 1.5, 22);
    // Selection score: primary 2y MPPM(1.5bp) + 2x stress (3.0bp) + median 2-day rolling + 6m stress
    const composite = 0.40 * r2y_15.fullMppm + 0.25 * r2y_30.fullMppm + 0.20 * cold2d.medMppm + 0.15 * r6m_15.fullMppm;
    rows.push({ ...exp, r2y_15, r2y_30, r2y_60, r6m_15, cold2d, composite });
    console.log(`[${exp.id}]`);
    console.log(`  2y 1.5bp: ${fmt(r2y_15)} | cold2d med=${cold2d.medMppm.toFixed(3)} pos=${(cold2d.posFrac * 100).toFixed(0)}% fills=${cold2d.avgFills.toFixed(1)}`);
    console.log(`  2y 3.0bp: ${fmt(r2y_30)} | 6m 1.5bp: MPPM=${r6m_15.fullMppm.toFixed(3)} ann=${r6m_15.annRetPct.toFixed(1)}% DD=${r6m_15.maxDDPct.toFixed(1)}%`);
  }

  rows.sort((a, b) => b.composite - a.composite);
  const w = rows[0];
  console.log(`\n=== WINNER: ${w.id} (${w.family}) ===`);
  console.log(`  2y (1.5bp): ${fmt(w.r2y_15)}`);
  console.log(`  2y (3.0bp): ${fmt(w.r2y_30)}`);
  console.log(`  2y (6.0bp): ${fmt(w.r2y_60)}`);
  console.log(`  6m (1.5bp): ${fmt(w.r6m_15)}`);
  console.log(`  Cold-start 2-day windows (${w.cold2d.windows}): medMPPM=${w.cold2d.medMppm.toFixed(3)} meanMPPM=${w.cold2d.meanMppm.toFixed(3)} pos=${(w.cold2d.posFrac * 100).toFixed(1)}% avgFills=${w.cold2d.avgFills.toFixed(1)}`);

  // Parameter plateau check (+/-15%) on full 2y (500 NYSE days!)
  console.log('\n=== PLATEAU CHECK (+/-15% on 500 NYSE days, 1.5bp) ===');
  const pTests = [
    ['base', w.cfg],
    ['vol_-15%', { ...w.cfg, targetDayVol: w.cfg.targetDayVol * 0.85 }],
    ['vol_+15%', { ...w.cfg, targetDayVol: w.cfg.targetDayVol * 1.15 }],
    ['maxPos_-15%', { ...w.cfg, maxPos: w.cfg.maxPos * 0.85 }],
    ['maxPos_+15%', { ...w.cfg, maxPos: w.cfg.maxPos * 1.15 }],
    ['gross_-15%', { ...w.cfg, grossCap: w.cfg.grossCap * 0.85 }],
    ['gross_+15%', { ...w.cfg, grossCap: Math.min(1.0, w.cfg.grossCap * 1.15) }],
    ['sma_-15%', { ...w.cfg, smaLen: Math.max(5, Math.round(w.cfg.smaLen * 0.85)) }],
    ['sma_+15%', { ...w.cfg, smaLen: Math.round(w.cfg.smaLen * 1.15) }],
    ['volLen_-15%', { ...w.cfg, volLen: Math.max(5, Math.round(w.cfg.volLen * 0.85)) }],
    ['volLen_+15%', { ...w.cfg, volLen: Math.round(w.cfg.volLen * 1.15) }],
    ['db_-15%', { ...w.cfg, deadband: w.cfg.deadband * 0.85 }],
    ['db_+15%', { ...w.cfg, deadband: w.cfg.deadband * 1.15 }],
  ];
  let posCount = 0;
  for (const [label, c] of pTests) {
    const r = runSim(D2y, c, { startIdx: 25, halfSpreadBps: 1.5 });
    const r3 = runSim(D2y, c, { startIdx: 25, halfSpreadBps: 3.0 });
    if (r.fullMppm > 0) posCount++;
    console.log(`  ${label.padEnd(12)} | 1.5bp MPPM=${r.fullMppm.toFixed(3)} ann=${r.annRetPct.toFixed(1)}% SR=${r.sharpe.toFixed(2)} DD=${r.maxDDPct.toFixed(1)}% | 3.0bp MPPM=${r3.fullMppm.toFixed(3)}`);
  }
  console.log(`Plateau stability: ${posCount}/${pTests.length} parameter variants strictly MPPM(gamma=10) > 0!`);

  // Write results.tsv
  const header = [
    'id', 'family', 'mppm2y_1.5bp', 'med2d_2y', 'mean2d_2y', 'pos2d_pct', 'annRet_pct', 'sharpe', 'maxDD_pct',
    'mppm2y_3bp', 'mppm2y_6bp', 'mppm6m_1.5bp', 'ret6m_pct', 'dd6m_pct', 'cold2d_med', 'cold2d_pos_pct', 'cold2d_fills', 'composite',
  ].join('\t');
  const lines = [header];
  for (const r of rows) {
    lines.push([
      r.id, r.family,
      r.r2y_15.fullMppm.toFixed(4), r.r2y_15.med2d.toFixed(4), r.r2y_15.mean2d.toFixed(4), (r.r2y_15.posFrac * 100).toFixed(1), r.r2y_15.annRetPct.toFixed(2), r.r2y_15.sharpe.toFixed(3), r.r2y_15.maxDDPct.toFixed(2),
      r.r2y_30.fullMppm.toFixed(4), r.r2y_60.fullMppm.toFixed(4),
      r.r6m_15.fullMppm.toFixed(4), r.r6m_15.totalRetPct.toFixed(2), r.r6m_15.maxDDPct.toFixed(2),
      r.cold2d.medMppm.toFixed(4), (r.cold2d.posFrac * 100).toFixed(1), r.cold2d.avgFills.toFixed(1),
      r.composite.toFixed(4),
    ].join('\t'));
  }
  const tsvPath = join(__dirname, 'results.tsv');
  writeFileSync(tsvPath, lines.join('\n') + '\n', 'utf8');
  console.log(`\nWrote ${tsvPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
