// Extracts the real strategy functions from momentum_trader_claude.html so backtests
// always run the dashboard's current logic. Shared by backtest-strategies.mjs and
// backtest-live-universe.mjs.
import assert from 'node:assert/strict';

function braceMatchedSlice(source, start, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('no closing brace found');
}

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `function ${name} was not found in source`);
  return braceMatchedSlice(source, start, source.indexOf('{', start));
}

// Extract a `const NAME = {...}` object literal so the harness always runs
// with the dashboard's real constants — hardcoded copies would silently go
// stale when someone tunes CFG or adds a strategy.
function extractConst(source, name) {
  const start = source.indexOf(`const ${name} = {`);
  assert.notEqual(start, -1, `const ${name} was not found in source`);
  return braceMatchedSlice(source, start, source.indexOf('{', start)) + ';';
}

export function loadStrategyModule(source) {
  const constants = ['INTERVAL_MS', 'LABELS', 'STRATEGY_SIDES', 'CFG']
    .map((name) => extractConst(source, name)).join('\n');
  const scalars = ['CHOP_ER_HOURS'].map((name) => {
    const m = source.match(new RegExp(`const ${name} = [^;\\n]+;`));
    assert.ok(m, `const ${name} was not found in source`);
    return m[0];
  }).join('\n');
  const names = [
    'nowMs', 'evaluateSignal', 'classifyMarketContext', 'closedKlines', 'atrPct', 'rangePosition',
    'buildRisk', 'earlyProtectLevels', 'strategyKey', 'sideForStrategy', 'btcRiskOff',
    'kOpen', 'kHigh', 'kLow', 'kClose', 'kVol', 'kTime',
    'pct', 'safeDiv', 'clamp', 'mean', 'median', 'ema',
    'simulateTrade', 'positionSize', 'applyPortfolio', 'repeatLossBlocked', 'summarize', 'findIndex',
    'stopAtBarOpen', 'effectiveStopFor', 'stopReasonFor',
    'efficiencyRatio', 'chopBlocked', 'erFrom15mRows', 'strategyDisabled',
  ];
  const dependencies = names.map((name) => extractFunction(source, name)).join('\n');
  const factory = new Function(`
    ${constants}
    ${scalars}
    ${dependencies}
    return { evaluateSignal, simulateTrade, applyPortfolio, summarize, findIndex, kTime, kClose, pct, CFG, chopBlocked, erFrom15mRows, strategyDisabled, repeatLossBlocked };
  `);
  return factory();
}
