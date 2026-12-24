// Backtest on the universe the runner actually trades: every Gate USDT perpetual,
// point-in-time (24h quote volume >= 5M at that bar, top-N by scan anomaly score).
// backtest-strategies.mjs uses today's top-25 OKX coins, which are neither the coins
// the runner trades nor chosen without hindsight (90-POSTMORTEM §12).
//
//   node scripts/backtest-live-universe.mjs fetch            # ~3 min, ~103 days (API limit)
//   node scripts/backtest-live-universe.mjs run [--patch OLD NEW]...
//   node scripts/backtest-live-universe.mjs fidelity state.json   # compare with GET /state
//
// Trades are gross: no fees, funding or slippage (same as the paper runner).
// Not covered: contracts Gate has already delisted, xyz markets, shorts found by the extended scan, BTC risk-off.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { loadStrategyModule } from './strategy-module.mjs';

const DIR = fileURLToPath(new URL('.cache/gate15/', import.meta.url));
const HTML = new URL('../momentum_trader_claude.html', import.meta.url);
const API = 'https://api.gateio.ws/api/v4/futures/usdt/';
const MIN_VOLUME = 5e6;   // GATE_MIN_QUOTE_VOLUME in the worker
const SCAN_RANK = 12;     // crypto K-line budget per scan
const W = 7;              // columns: time, open, high, low, close, volume, quote volume
const HOUR = 3600e3;

const readBars = (file) => {
  const b = readFileSync(DIR + file);
  return new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
};

async function gate(path) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fetch(API + path);
      if (res.ok) return await res.json();
      if (res.status !== 429 && res.status < 500) return null;
    } catch { /* network error: retry */ }
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  return null;
}

async function fetchAll() {
  mkdirSync(DIR, { recursive: true });
  const queue = (await gate('contracts')).map((c) => c.name).filter((n) => n.endsWith('_USDT'));
  const end = Math.floor(Date.now() / 900e3) * 900 - 900;
  let kept = 0;
  let failed = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const name = queue.shift();
      const days = await gate(`candlesticks?contract=${name}&interval=1d&limit=106`);
      if (!days) { failed++; continue; }
      if (!days.some((d) => Number(d.sum) >= MIN_VOLUME * 0.7)) continue;
      const bars = new Map();
      for (let page = 0, to = end; page < 5; page++) {
        const from = to - 900 * 1989;
        const rows = await gate(`candlesticks?contract=${name}&interval=15m&from=${from}&to=${to}`);
        if (!rows?.length) break;
        for (const k of rows) bars.set(k.t, [k.t * 1000, +k.o, +k.h, +k.l, +k.c, +k.v, +k.sum]);
        to = from - 900;
      }
      const sorted = [...bars.values()].sort((a, b) => a[0] - b[0]);
      if (!sorted.length) { failed++; continue; }
      writeFileSync(`${DIR}${name}.bin`, Buffer.from(Float64Array.from(sorted.flat()).buffer));
      kept++;
    }
  }));
  console.log(`saved ${kept} contracts, ${failed} failed`);
}

// Rank every eligible contract at every bar using only data available at that bar.
function rankUniverse(files) {
  const slots = new Map();
  for (const file of files) {
    const a = readBars(file);
    let volume = 0;
    for (let i = 0; i < a.length / W; i++) {
      volume += a[i * W + 6];
      if (i >= 96) volume -= a[(i - 96) * W + 6];
      if (i < 130 || volume < MIN_VOLUME) continue;
      const close = a[i * W + 4];
      let high = 0;
      let low = Infinity;
      for (let k = i - 95; k <= i; k++) { high = Math.max(high, a[k * W + 2]); low = Math.min(low, a[k * W + 3]); }
      const change = (close / a[(i - 96) * W + 4] - 1) * 100;
      const position = high > low ? (close - low) / (high - low) : 0.5;
      const recent = (close / a[(i - 1) * W + 4] - 1) * 100;
      const score = Math.max(0, change) * 2 + Math.max(0, position - 0.65) * 120
        + Math.min(Math.max(0, recent), 30) * 4 + Math.max(0, Math.log10(volume / 1e6)) * 2;
      const time = a[i * W];
      if (!slots.has(time)) slots.set(time, []);
      slots.get(time).push([file, score, volume]);
    }
  }
  const eligible = new Map();
  for (const [time, list] of slots) {
    list.sort((x, y) => y[1] - x[1]);
    for (const [file, , volume] of list.slice(0, SCAN_RANK)) {
      if (!eligible.has(file)) eligible.set(file, new Map());
      eligible.get(file).set(time, volume);
    }
  }
  return eligible;
}

function patchedSource(patches) {
  let source = readFileSync(HTML, 'utf8');
  for (const [from, to] of [['minQuoteVolume: 20000000', `minQuoteVolume: ${MIN_VOLUME}`], ...patches]) {
    if (!source.includes(from)) throw new Error(`patch target not found: ${from}`);
    source = source.replace(from, to);
  }
  return source;
}

// One trade per symbol at a time, 24h cooldown after stop exits, repeat-loss block.
function candidateTrades(file, eligible, mod, keepAll) {
  const a = readBars(file);
  const rows = Array.from({ length: a.length / W }, (_, i) => Array.from(a.subarray(i * W, i * W + W)));
  const symbol = file.replace('_USDT.bin', 'USDT');
  const min = mod.CFG.paperMinScore;
  const closed = [];
  const out = [];
  let until = 0;
  for (let i = 130; i < rows.length - 300; i++) {
    const volume = eligible.get(rows[i][0]);
    const time = rows[i + 1][0];
    if (!volume || (!keepAll && (time < until || mod.repeatLossBlocked(closed, symbol, time)))) continue;
    const sig = mod.evaluateSignal(symbol, rows.slice(i - 129, i + 1), volume, rows[i][0], false, min);
    if (!sig || sig.score < min || (sig.strategyKey === 'narrative_momentum' && sig.score < min + 8)) continue;
    if (!keepAll && (mod.strategyDisabled(sig.strategyKey) || mod.chopBlocked(mod.erFrom15mRows(rows, i)))) continue;
    const from = Math.max(0, i - 110);
    const trade = mod.simulateTrade(symbol, sig.strategyKey, sig.score, rows.slice(from, i + 300), i + 1 - from, 1000);
    if (!trade) continue;
    out.push({ symbol, time, strategy: sig.strategyKey, r: trade.rMultiple });
    closed.push(trade);
    until = trade.exitTime + (['stop', 'be_stop', 'early_stop'].includes(trade.reason) ? 24 * HOUR : HOUR / 4);
  }
  return out;
}

async function run(patches, keepAll = false) {
  if (!existsSync(DIR)) throw new Error('no data: run "fetch" first');
  const eligible = [...rankUniverse(readdirSync(DIR))].sort((x, y) => y[1].size - x[1].size);
  const trades = [];
  await Promise.all([0, 1, 2, 3].map((n) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { source: patchedSource(patches), keepAll, jobs: eligible.filter((_, i) => i % 4 === n) },
    });
    worker.on('message', (list) => trades.push(...list));
    worker.on('error', reject);
    worker.on('exit', resolve);
  })));
  return trades.sort((x, y) => x.time - y.time);
}

// Standard error clustered by day: same-day trades move together.
function describe(label, list) {
  if (!list.length) return;
  const mean = list.reduce((s, t) => s + t.r, 0) / list.length;
  const days = {};
  for (const t of list) days[Math.floor(t.time / (24 * HOUR))] = (days[Math.floor(t.time / (24 * HOUR))] || 0) + t.r - mean;
  const se = Math.sqrt(Object.values(days).reduce((s, d) => s + d * d, 0)) / list.length;
  console.log(`${label.padEnd(28)} n ${String(list.length).padStart(5)}  avgR ${mean.toFixed(3).padStart(7)} ±${se.toFixed(3)}  totR ${(mean * list.length).toFixed(1).padStart(7)}  R>=3 ${list.filter((t) => t.r >= 3).length}`);
}

if (!isMainThread) {
  const mod = loadStrategyModule(workerData.source);
  for (const [file, eligible] of workerData.jobs) parentPort.postMessage(candidateTrades(file, eligible, mod, workerData.keepAll));
} else {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'fetch') await fetchAll();
  else if (command === 'run') {
    const patches = [];
    for (let i = 0; i < args.length; i += 3) {
      if (args[i] !== '--patch' || args[i + 2] === undefined) throw new Error('usage: run [--patch OLD NEW]...');
      patches.push([args[i + 1], args[i + 2]]);
    }
    const trades = await run(patches);
    describe('ALL', trades);
    const [start, end] = [trades[0].time, trades.at(-1).time + 1];
    for (let g = 0; g < 3; g++) describe(`  period ${g + 1}/3`, trades.filter((t) => Math.floor((t.time - start) / (end - start) * 3) === g));
    for (const key of [...new Set(trades.map((t) => t.strategy))].sort()) describe(`  ${key}`, trades.filter((t) => t.strategy === key));
  } else if (command === 'fidelity') {
    const json = JSON.parse(readFileSync(args[0], 'utf8'));
    const signals = await run([], true);
    const live = (json.state || json).trades.filter((t) => t.marketProvider === 'gate'
      && t.entryTime >= signals[0].time && t.entryTime <= signals.at(-1).time);
    const pairs = live.map((t) => [Number(t.rMultiple), signals
      .filter((s) => s.symbol === t.symbol && s.strategy === t.strategyKey && Math.abs(s.time - t.entryTime) < 0.75 * HOUR)
      .sort((x, y) => Math.abs(x.time - t.entryTime) - Math.abs(y.time - t.entryTime))[0]?.r]).filter(([, r]) => r !== undefined);
    const avg = (k) => pairs.reduce((s, p) => s + p[k], 0) / pairs.length;
    const [mx, my] = [avg(0), avg(1)];
    const cov = (j, k, a, b) => pairs.reduce((s, p) => s + (p[j] - a) * (p[k] - b), 0);
    console.log(`live ${live.length}, matched ${pairs.length}, live avgR ${mx.toFixed(3)}, simulated ${my.toFixed(3)}, correlation ${(cov(0, 1, mx, my) / Math.sqrt(cov(0, 0, mx, mx) * cov(1, 1, my, my))).toFixed(3)}`);
  } else throw new Error('usage: backtest-live-universe.mjs fetch | run [--patch OLD NEW]... | fidelity state.json');
}
