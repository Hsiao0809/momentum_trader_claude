import { DurableObject } from 'cloudflare:workers';

const STATE_KEY = 'paper-state-v1';
const STATE_META_KEY = 'paper-state-meta-v1';
const STATE_CHUNK_PREFIX = 'paper-state-chunk-v1-';
const STATE_CHUNK_BYTES = 1_500_000;
const NOTIFICATION_STATUS_KEY = 'notification-status-v1';
const NOTIFICATION_DLQ = 'momentum-trader-notifications-dlq';
const OKX_API = 'https://www.okx.com';
const GATE_API = 'https://api.gateio.ws';
const HYPERLIQUID_API = 'https://api.hyperliquid.xyz';
const INTERVAL_MS = { '15m': 900000, '1h': 3600000 };
// 個幣震盪閘門的回看小時數（見 DEFAULT_CFG.chopGateER）。97 根 1H ≤ 單一 subrequest 上限。
const CHOP_ER_HOURS = 96;
const RECENT_SIGNAL_TTL_MS = 30 * 60 * 1000;
const RECENT_SIGNAL_LIMIT = 50;
const TICKER_SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000;
const GATE_MIN_QUOTE_VOLUME = 5_000_000;
const GATE_FALLBACK_VOLUME_RATIO = 0.25;
const XYZ_MIN_QUOTE_VOLUME = 5_000_000;
const POSITION_KLINE_LOOKBACK_MIN = 8;
const POSITION_KLINE_LOOKBACK_MAX = 300;
const COMPLETE_SCAN_BATCH_SIZE = 2;
const SCAN_CONTINUATION_DELAY_MS = 1_000;
const GATE_RATE_LIMIT_BACKOFF_BASE_MS = 30_000;
const GATE_RATE_LIMIT_BACKOFF_MAX_MS = 10 * 60 * 1000;
const GATE_RATE_LIMIT_MAX_RETRIES = 3;
const GATE_RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;
const OKX_RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;
const OKX_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

const LABELS = {
  pullback_uptrend: '上升趨勢回檔',
  volume_breakout_follow: '放量突破跟進',
  impulse_pullback_reclaim: '急拉回檔確認',
  rally_downtrend: '下降趨勢反彈',
  strong_momentum_breakout: '強動量突破追價',
  volume_ignition: '放量啟動追隨',
  high_range_continuation: '高位續勢承接',
  narrative_momentum: '題材動量順勢',
};

const STRATEGY_SIDES = {
  pullback_uptrend: 'long',
  volume_breakout_follow: 'long',
  impulse_pullback_reclaim: 'long',
  rally_downtrend: 'short',
  strong_momentum_breakout: 'long',
  volume_ignition: 'long',
  high_range_continuation: 'long',
  narrative_momentum: 'long',
};

const DEFAULT_CFG = {
  initialEquity: 1000,
  riskPerTrade: 0.01,
  maxPositions: 8,
  maxTotalRisk: 0.08,
  minQuoteVolume: 20000000,
  minSignalScore: 70,
  paperMinScore: 82,
  maxHoldHours: 72,
  cooldownBars: 96,
  // 動能熄火出場：已過 be 減倉、連續 N 根 15m 收盤未創新高(多)/新低(空)→了結剩餘。
  // ATR≥momentumMinAtr% 的高波動標的用 momentumStallBars(8)；低波動慢磨標的(股票代幣)改用較長的
  // momentumLowAtrStallBars，而非完全豁免——原本的豁免讓 PEPE 這類標的停滯 106 根仍不出場、峰值 +13.7% 一路吐回。
  // 16 取自 OKX 回測 8~22 全區間優於豁免的平滑高原中段(109.5→159.5，PF 1.22→1.32)，非峰頂(20=162.8)；
  // 實盤重放 +23.9R→+24.7R 且大贏家零損傷（停滯出場依定義不會砍到正在創新極值的部位）。詳見 70-STRATEGY-PLAYBOOK。
  momentumStallBars: 8,
  momentumMinAtr: 1,
  momentumLowAtrStallBars: 16,
  // 「突破前 24h 高點」加分。⚠️ harness 證據強烈顯示有害（設 0 後平均R 0.176→0.342、配對 96% 勝率、
  // 回撤 10.6%→6.3%、p=1.9%），但實盤 82 筆多單重建未確認（p=56%，該組僅 24 筆）。
  // 預設維持現行 5；想跑實盤 A/B 就在 dashboard 設 0。詳見 70-STRATEGY-PLAYBOOK。
  scorePrevHighBreakBonus: 5,
  // strong_momentum_breakout 進場確認：>0 → 突破需前一根也成立才進(早進版，取代 1h≥4 追價擋單)；=0 → 恢復原 1h≥4 擋單。
  // ⚠️ 早進版實盤重放總分較高但屬雜訊尖峰(1 根時序翻轉、PUMP 仍滿停損)，非回測驗證，上線觀察用；不理想設回 0 即恢復原行為。
  smbConfirmBars: 1,
  // smbChaseHot：true → strong_momentum_breakout 突破一成立就進、追 1h≥6 的垂直噴出（跳過 ≥6 拒絕與 smbConfirmBars 確認）。
  // ⚠️ 實盤重放此版 +14.3R vs 等冷卻 +6.1（抗滑點到 ~2%，break-even ~3%），但進場點正是小幣滑點最兇處、解除全策略 ≥6 安全帶、harness 盲區、非回測驗證。
  // 預設開（使用者決定，因已有 dashboard 開關可隨時關）；緊盯實盤成交價 vs 訊號 K 收盤的價差＝真實滑點，不理想用開關設回 false。
  // 注意：已部署的 runner state.cfg 若已存 false，改此預設不會生效——需用 dashboard 開關或 POST /control/config {smbChaseHot:true} 覆蓋。
  smbChaseHot: true,
  symbolStopCooldownMs: 24 * 60 * 60 * 1000,
  // 同標的連敗封鎖：連續 repeatLossBlockCount 筆虧損出場 → 該標的封鎖 repeatLossBlockDays 天。
  // symbolStopCooldownMs 那條 24h 冷卻沒有累積記憶——等滿 24h 之後，第 4 次進場與第 1 次待遇完全相同
  // （實盤 271 筆：#4+ 佔 era C 虧損的 86%，見 90-POSTMORTEM-2026-08 §3.5）。
  // ⚠️ 用「連敗」而非「終身上限」：終身上限會誤殺尾巴（最大單筆 +13.2R 是第 2 次進場、
  // BANKUSDT +3.5R 在第 6 次），OKX 回測也證實終身版是負貢獻（連 3 敗永久＝虛無分布 2.5 百分位）。
  // 設 repeatLossBlockCount = 0 即關閉（POST /control/config 可即時改）。
  repeatLossBlockCount: 2,
  repeatLossBlockDays: 7,
  // 權益熔斷：累計從峰值回撤達 equityStopDrawdownPct% → running=false（整個 runner 停機）。
  // 0 = 關閉（現行預設）。2026-11-14 使用者明確要求取消——原本寫死 12%，在 -14.17% 時把線上 runner
  // 停住，且因為它在每一次 closePosition 都重檢，重啟後下一筆平倉就會再次觸發（見 90-POSTMORTEM §8）。
  // ⚠️ 這是唯一會「停機」的風控；日內熔斷（dailyRiskHalt，-2.5%/-3%，只擋當日開倉）與
  // 連損暫停（6h 內 3 敗 → pausedUntil）仍在作用，未一併移除。
  // 想恢復舊行為：設 12（POST /control/config 即時生效，不必重新部署）。
  equityStopDrawdownPct: 0,
  // 早期保護（全做多策略、以 R 計）：浮盈達 +earlyProtectR R → 停損從 -1R 拉到 -earlyProtectLevelR R。
  // **不追峰值**——與 07-24「真空區峰值回吐」、07-28「提前啟動移動停損」兩條死路不同機制：
  // 那兩個都在贏家洗盤時把它砍掉；這個只把「曾浮盈 1.25R 卻吐光」的最壞結果從 -1R 縮成 -0.25R，
  // 贏家只要沒跌回 -0.25R 就完全不受影響。
  // OKX harness 兩個窗口（10/15–11/14、10/26–11/25）：候選層 +5.3R / +8.9R，**兩窗口尾巴(R≥3)筆數都完整保留**；
  // 停到保本(Level=0)兩窗口都砍尾 1~5 筆，故不取。見 90-POSTMORTEM §9。回檔單沿用專屬 +3%/-1%，空單不適用。
  // 設 earlyProtectR = 0 即關閉（POST /control/config 即時生效）。
  earlyProtectR: 1.25,
  earlyProtectLevelR: 0.25,
  // 空單總開關（唯一的空單策略 rally_downtrend）。預設 true＝維持現行行為。
  // 實盤（gate/xyz 小幣）79 筆空單 -0.299R、每一種 BTC 行情都虧（連 BTC 單邊下跌時也 -0.129R）；
  // 但 OKX 主流幣 harness 在空頭期（9/26–11/25）停做空會讓候選層 -21.5R（虛無百分位 1%）——兩樣本衝突，
  // 依 LESSONS 07-29 慣例做成開關、保留預設，由使用者實盤 A/B。見 90-POSTMORTEM §10。
  // POST /control/config {"allowShorts": false} 即時關閉，不必重新部署。
  allowShorts: true,
  // 個幣震盪閘門：訊號標的自身最近 96 小時 1H 收盤的 efficiency ratio（|淨變動| / 路徑長）< 此值
  // ＝該幣在震盪區間內來回，不追動能進場。0 = 關閉。只在掃到訊號時多抓 1 根 subrequest（每批 ≤2）。
  // ⚠️ 2026-12-24 更正：下列「實盤 455 筆」數字含最多 1 小時的未來資料，乾淨重算後 8/04 起無鑑別力；
  // Gate 全市場回測也無效（大型幣有效）。詳見 90-POSTMORTEM §12.2。
  // 依據 90-POSTMORTEM §11：OKX 120d harness 候選層 10.7R→59.3R、回撤 18.1%→9.6%，
  // 前段（多頭）30.4→38.2R、後段（空頭）-21.7→+21.1R，虛無百分位 ≥98%；
  // 實盤 455 筆（gate/okx）保留 +0.241R vs 擋掉 -0.132R，置換檢定 99.4%。代價：R≥3 尾巴 24→15 筆。
  // xyz（股票代幣）沒有驗證樣本，不套用。POST /control/config {"chopGateER": 0} 即時關閉。
  chopGateER: 0.2,
  // 停用的策略（訊號照樣顯示、但不進場）。預設停「急拉回檔確認」：訊號後 24h 平均相對大盤 -3.5%（t=-5.3）、
  // Binance 2025-12~2026-08 全市場 582 筆 -0.197R（t=-3.8、四個季度全負），停掉後 Binance／Gate／xyz 三樣本總 R 都變好。
  // ⚠️ 反方證據：實盤 67 筆平均為正（樣本小，±0.2R 內）。設 [] 即恢復。見 90-POSTMORTEM §12。
  disabledStrategies: ['impulse_pullback_reclaim'],
  scanLimit: 35,
  maxKlineScans: 16,
  scanBatchSize: COMPLETE_SCAN_BATCH_SIZE,
  anomalyScanLimit: 10,
  coreScanLimit: 3,
  // Gate-only 在 crypto 掃描額度內的保留名額（crypto budget = maxKlineScans - xyzScanLimit = 12）。
  // 8 = 第一階段（Gate-only 8 / OKX 4），可在 dashboard 即時調整分階段放大或退回 0。
  gateScanMin: 8,
  coreScanEveryMs: 30 * 60 * 1000,
  extendedScanStart: 35,
  extendedScanEnd: 160,
  extendedScanBatch: 3,
  xyzScanLimit: 4,
  xyzAnomalyScanLimit: 2,
  xyzCoreScanLimit: 1,
  xyzExtendedScanStart: 8,
  xyzExtendedScanBatch: 1,
  scanRequestDelayMs: 500,
  scanStaleMs: 10 * 60 * 1000,
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store',
};

const CONTROL_PATHS = new Set(['/start', '/stop', '/reset', '/config', '/scan', '/tick', '/notify/test']);

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(triggerPaperTick(env, {
      reason: 'cron',
      scheduledAt: Number(controller.scheduledTime || Date.now()),
    }));
  },
  async queue(batch, env) {
    if (batch.queue === NOTIFICATION_DLQ) {
      await handleNotificationDeadLetters(batch, env);
      return;
    }
    await handleNotificationQueue(batch, env);
  },
};

async function handleRequest(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  try {
    if (request.method === 'POST' && CONTROL_PATHS.has(url.pathname)) {
      const authError = controlAuthError(request, env);
      if (authError) return authError;
    }

    if (request.method === 'GET' && url.pathname === '/') {
      return json({ ok: true, service: 'momentum-trader-claude-runner' });
    }

    if (request.method === 'GET' && url.pathname === '/state') {
      return paperCoordinator(env).fetch('https://paper-coordinator/state');
    }

    if (request.method === 'GET' && url.pathname === '/prices') {
      return paperCoordinator(env).fetch('https://paper-coordinator/prices');
    }

    if (request.method === 'GET' && url.pathname === '/snapshot') {
      return paperCoordinator(env).fetch('https://paper-coordinator/snapshot');
    }

    if (request.method === 'POST' && ['/start', '/stop', '/reset', '/config', '/scan', '/tick'].includes(url.pathname)) {
      const body = await readJson(request);
      if (url.pathname === '/tick') body.forceScan = url.searchParams.get('forceScan') === '1';
      return paperCoordinator(env).fetch(`https://paper-coordinator/control${url.pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    if (request.method === 'POST' && url.pathname === '/notify/test') {
      const text = 'Claude Momentum 測試通知\nWorker 通知通道已連線。';
      if (url.searchParams.get('queue') === '1' && env.NOTIFICATION_QUEUE) {
        await env.NOTIFICATION_QUEUE.send({
          id: `notification_test_${Date.now()}`,
          type: 'test',
          symbol: 'TEST',
          createdAt: Date.now(),
          text,
          payload: { type: 'test' },
        });
        return json({ ok: true, notification: { configured: configuredNotificationChannels(env), sent: 0, queued: true } });
      }
      const notification = await sendNotification(env, text, { type: 'test' });
      return json({ ok: true, notification });
    }

    return json({ ok: false, error: 'Not found' }, 404);
  } catch (error) {
    return json({ ok: false, error: error.message || String(error) }, 500);
  }
}

function timingSafeEqual(left, right) {
  const leftBytes = new TextEncoder().encode(String(left || ''));
  const rightBytes = new TextEncoder().encode(String(right || ''));
  const length = Math.max(leftBytes.length, rightBytes.length);
  let mismatch = leftBytes.length ^ rightBytes.length;
  for (let index = 0; index < length; index++) {
    mismatch |= (leftBytes[index] || 0) ^ (rightBytes[index] || 0);
  }
  return mismatch === 0;
}

function controlAuthError(request, env) {
  const expected = String(env.PAPER_CONTROL_TOKEN || '');
  if (!expected) {
    return json({ ok: false, error: 'paper_control_auth_not_configured' }, 503);
  }
  const authorization = request.headers.get('Authorization') || '';
  const provided = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!provided || !timingSafeEqual(provided, expected)) {
    return json({ ok: false, error: 'paper_control_unauthorized' }, 401);
  }
  return null;
}

export class PaperCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.tickChain = Promise.resolve();
  }

  async storedState() {
    const meta = await this.ctx.storage.get(STATE_META_KEY);
    if (meta?.chunkCount > 0) {
      const keys = Array.from({ length: meta.chunkCount }, (_, index) => `${STATE_CHUNK_PREFIX}${index}`);
      const stored = await this.ctx.storage.get(keys);
      const chunks = keys.map((key) => stored.get(key)).filter(Boolean).map((value) => new Uint8Array(value));
      if (chunks.length !== keys.length) throw new Error('Paper state chunk is missing');
      const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      if (totalLength !== Number(meta.byteLength || 0)) throw new Error('Paper state chunk length mismatch');
      const bytes = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return normalizeState(JSON.parse(new TextDecoder().decode(bytes)));
    }

    let state = await this.ctx.storage.get(STATE_KEY);
    if (!state) {
      const legacy = this.env.PAPER_STATE
        ? await this.env.PAPER_STATE.get(STATE_KEY, 'json').catch(() => null)
        : null;
      state = normalizeState(legacy || defaultState());
      state.stateVersion = Math.max(1, Number(state.stateVersion || 0));
      state.migratedFromKvAt = legacy ? Date.now() : 0;
    }
    await this.persistState(state);
    return normalizeState(state);
  }

  async persistState(state) {
    const bytes = new TextEncoder().encode(JSON.stringify(normalizeState(state)));
    const chunks = [];
    for (let offset = 0; offset < bytes.byteLength; offset += STATE_CHUNK_BYTES) {
      const chunk = bytes.slice(offset, Math.min(offset + STATE_CHUNK_BYTES, bytes.byteLength));
      chunks.push(chunk.buffer);
    }
    await this.ctx.storage.transaction(async (txn) => {
      const previous = await txn.get(STATE_META_KEY);
      for (let index = 0; index < chunks.length; index++) {
        await txn.put(`${STATE_CHUNK_PREFIX}${index}`, chunks[index]);
      }
      for (let index = chunks.length; index < Number(previous?.chunkCount || 0); index++) {
        await txn.delete(`${STATE_CHUNK_PREFIX}${index}`);
      }
      await txn.put(STATE_META_KEY, {
        chunkCount: chunks.length,
        byteLength: bytes.byteLength,
        stateVersion: Number(state.stateVersion || 0),
      });
      if (!previous) await txn.delete(STATE_KEY);
    });
  }

  async saveStoredState(state) {
    const next = normalizeState(state);
    next.stateVersion = Number(next.stateVersion || 0) + 1;
    next.savedAt = Date.now();
    await this.persistState(next);
    Object.assign(state, next);
    return next;
  }

  enqueue(operation) {
    const pending = this.tickChain.then(operation, operation);
    this.tickChain = pending.catch(() => {});
    return pending;
  }

  async scheduleScanContinuation(delayMs = SCAN_CONTINUATION_DELAY_MS) {
    const delay = Math.max(SCAN_CONTINUATION_DELAY_MS, Number(delayMs) || SCAN_CONTINUATION_DELAY_MS);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  async savePendingScan(state, plan) {
    state.scanPlan = plan;
    state.forceScanRequested = false;
    state.manualScanOnly = false;
    await this.saveStoredState(state);
    await this.scheduleScanContinuation();
    return pendingScanResponse(state);
  }

  async completeScan(state, plan) {
    const onlyScan = Boolean(plan.onlyScan);
    finalizeScanPlan(state, plan);
    const positionUpdate = { historyGaps: state.positionHistoryGaps || [] };
    await openNewPositionsAfterUpdate(state, this.env, onlyScan, positionUpdate);
    state.forceScanRequested = false;
    state.manualScanOnly = false;
    if (positionUpdate.historyGaps.length) {
      const symbols = positionUpdate.historyGaps.map((gap) => gap.symbol).join(', ');
      state.lastError = `position_history_gap: ${symbols}; new entries paused until candle history is continuous`;
      state.lastErrorAt = Date.now();
    } else if (Number(plan.skippedScanCount || 0) > 0) {
      state.lastError = `scan_degraded: Gate rate-limited; skipped ${plan.skippedScanCount} Gate instruments until ${new Date(Number(plan.gateRateLimitUntil || 0)).toISOString()}`;
      state.lastErrorAt = Date.now();
    } else {
      state.lastError = null;
    }
    await this.saveStoredState(state);
    return {
      ok: true,
      scanPending: false,
      stateVersion: state.stateVersion,
      scannedCount: state.scanMeta?.scannedCount || 0,
      signalCount: state.signals.length,
      openPositions: state.positions.length,
    };
  }

  async continueScan() {
    const state = await this.storedState();
    if (!hasActiveScanPlan(state)) return { ok: true, skipped: true, reason: 'no-active-scan' };
    if (scanPlanExpired(state.scanPlan, state.cfg)) {
      state.scanPlan = null;
      state.lastError = 'Scan plan expired before publication; restarting from a fresh universe';
      state.lastErrorAt = Date.now();
      await this.saveStoredState(state);
      return this.runTick({ forceScan: true, reason: 'expired-scan-recovery' });
    }
    const nextRetryAt = Number(state.scanPlan.nextRetryAt || 0);
    const retryDelay = scanRetryDelayMs(state.scanPlan);
    if (nextRetryAt > Date.now()) {
      await this.scheduleScanContinuation(retryDelay);
      return pendingScanResponse(state, retryDelay);
    }
    try {
      const plan = await advanceScanPlan(state, state.scanPlan);
      if (plan.cursor < plan.tickers.length) return this.savePendingScan(state, plan);
      return this.completeScan(state, plan);
    } catch (error) {
      const deferred = await this.deferRateLimitedScan(state, state.scanPlan, error);
      if (deferred) return deferred;
      state.lastError = `${error.message || error}`;
      state.lastErrorAt = Date.now();
      if (state.lastError === 'Scan plan expired before publication') state.scanPlan = null;
      await this.saveStoredState(state).catch(() => {});
      throw error;
    }
  }

  async deferRateLimitedScan(state, plan, error) {
    if (scanFailureReason(error) !== 'gate_rate_limit') return null;
    const retryPlan = withGateRateLimitRetry(plan);
    state.scanPlan = retryPlan;
    state.forceScanRequested = false;
    state.manualScanOnly = false;
    state.lastError = `${error.message || error}`;
    state.lastErrorAt = Date.now();
    const retryDelay = scanRetryDelayMs(retryPlan);
    await this.saveStoredState(state);
    await this.scheduleScanContinuation(retryDelay);
    return pendingScanResponse(state, retryDelay);
  }

  async alarm() {
    return this.enqueue(() => this.continueScan());
  }

  async runTick(options = {}) {
    const now = Date.now();
    const state = await this.storedState();
    try {
      state.lastRunAt = now;
      state.lastRunReason = options.reason || 'coordinator';
      state.marketProvider = 'okx+gate+xyz-perpetuals';

      recoverLastFailedNotification(state);
      if (await flushPendingNotifications(state, this.env)) await this.saveStoredState(state);

      let scanPending = hasActiveScanPlan(state);
      if (scanPending && scanPlanExpired(state.scanPlan, state.cfg, now)) {
        state.scanPlan = null;
        state.lastError = 'Scan plan expired before publication; restarting from a fresh universe';
        state.lastErrorAt = now;
        scanPending = false;
      }
      const forceScan = Boolean(options.forceScan || state.forceScanRequested);
      const onlyScan = Boolean(options.onlyScan || state.manualScanOnly);
      const scanStale = !state.signals.length || now - (state.lastScanAt || 0) >= state.cfg.scanStaleMs;
      const willScan = forceScan || scanStale;
      if (!state.running && !state.positions.length && !willScan && !onlyScan && !scanPending) {
        return { skipped: true, reason: 'paper-stopped' };
      }

      const positionUpdate = applyPositionUpdateStatus(
        state,
        // A partial scan can be retried later; a crossed stop cannot wait for it.
        await updatePositions(state, { markToMarket: scanPending || !willScan }),
      );
      if (scanPending) {
        await this.saveStoredState(state);
        const retryDelay = scanRetryDelayMs(state.scanPlan);
        await this.scheduleScanContinuation(retryDelay);
        return pendingScanResponse(state, retryDelay);
      }
      if (willScan) {
        let plan = await createScanPlan(state);
        assertCompleteScanUniverse(state, plan);
        plan.onlyScan = onlyScan;
        try {
          plan = await advanceScanPlan(state, plan);
        } catch (error) {
          const deferred = await this.deferRateLimitedScan(state, plan, error);
          if (deferred) return deferred;
          throw error;
        }
        if (plan.cursor < plan.tickers.length) return this.savePendingScan(state, plan);
        return this.completeScan(state, plan);
      }

      await openNewPositionsAfterUpdate(state, this.env, onlyScan, positionUpdate);
      state.forceScanRequested = false;
      state.manualScanOnly = false;
      if (positionUpdate.historyGaps.length) {
        const symbols = positionUpdate.historyGaps.map((gap) => gap.symbol).join(', ');
        state.lastError = `position_history_gap: ${symbols}; new entries paused until candle history is continuous`;
        state.lastErrorAt = Date.now();
      } else {
        state.lastError = null;
      }
      await this.saveStoredState(state);
      return {
        ok: true,
        stateVersion: state.stateVersion,
        scannedCount: state.scanMeta?.scannedCount || 0,
        signalCount: state.signals.length,
        openPositions: state.positions.length,
      };
    } catch (error) {
      state.lastError = `${error.message || error}`;
      state.lastErrorAt = Date.now();
      await this.saveStoredState(state).catch(() => {});
      throw error;
    }
  }

  async runControl(pathname, body = {}) {
    if (pathname === '/control/start') {
      const state = await this.storedState();
      applyConfig(state, body);
      state.running = true;
      state.lastError = null;
      state.updatedBy = 'start';
      await this.saveStoredState(state);
      const tick = await this.runTick({ forceScan: true, reason: 'manual-start' });
      return { ok: true, tick, state: await this.storedState() };
    }
    if (pathname === '/control/stop') {
      const state = await this.storedState();
      state.running = false;
      state.updatedBy = 'stop';
      await this.saveStoredState(state);
      return { ok: true, state };
    }
    if (pathname === '/control/reset') {
      const current = await this.storedState();
      const state = defaultState();
      state.stateVersion = current.stateVersion;
      applyConfig(state, body);
      state.updatedBy = 'reset';
      await this.saveStoredState(state);
      return { ok: true, state };
    }
    if (pathname === '/control/config') {
      const state = await this.storedState();
      applyConfig(state, body);
      state.updatedBy = 'config';
      await this.saveStoredState(state);
      return { ok: true, state };
    }
    if (pathname === '/control/scan') {
      const tick = await this.runTick({ forceScan: true, onlyScan: true, reason: 'manual-scan' });
      return { ok: true, tick, state: await this.storedState() };
    }
    if (pathname === '/control/tick') {
      const tick = await this.runTick({ forceScan: Boolean(body.forceScan), reason: 'manual-tick' });
      return { ok: true, tick, state: await this.storedState() };
    }
    return { ok: false, error: 'Unknown paper control' };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/raw-state') {
      return json({ ok: true, state: await this.storedState() });
    }
    if (request.method === 'GET' && url.pathname === '/state') {
      const state = await this.storedState();
      const status = await this.env.PAPER_STATE.get(NOTIFICATION_STATUS_KEY, 'json');
      return json({ ok: true, state: mergeNotificationStatus(state, status) });
    }
    if (request.method === 'GET' && url.pathname === '/prices') {
      const state = await this.storedState();
      return json({ ok: true, fetchedAt: Date.now(), prices: await currentPrices(state) });
    }
    if (request.method === 'GET' && url.pathname === '/snapshot') {
      const state = await this.storedState();
      const [prices, status] = await Promise.all([
        currentPrices(state),
        this.env.PAPER_STATE.get(NOTIFICATION_STATUS_KEY, 'json'),
      ]);
      return json({
        ok: true,
        fetchedAt: Date.now(),
        state: mergeNotificationStatus(state, status),
        prices,
      });
    }
    if (request.method === 'POST' && url.pathname.startsWith('/control/')) {
      const body = await request.json().catch(() => ({}));
      try {
        const result = await this.enqueue(() => this.runControl(url.pathname, body));
        return json(result, result.ok === false ? 404 : 200);
      } catch (error) {
        return json({ ok: false, error: error.message || String(error) }, 500);
      }
    }
    if (request.method === 'POST' && url.pathname === '/commit') {
      const body = await request.json();
      return this.enqueue(async () => {
        const current = await this.storedState();
        const expectedVersion = Number(body.expectedVersion || 0);
        if (expectedVersion !== Number(current.stateVersion || 0)) {
          return json({
            ok: false,
            error: 'state_version_conflict',
            stateVersion: current.stateVersion,
          }, 409);
        }
        const next = normalizeState(body.state || defaultState());
        next.stateVersion = expectedVersion;
        await this.saveStoredState(next);
        return json({ ok: true, state: next });
      });
    }
    if (request.method === 'POST' && url.pathname === '/tick') {
      const options = await request.json().catch(() => ({}));
      try {
        return json(await this.enqueue(() => this.runTick(options)));
      } catch (error) {
        return json({ ok: false, error: error.message || String(error) }, 500);
      }
    }
    return json({ ok: false, error: 'Not found' }, 404);
  }
}

function paperCoordinator(env) {
  if (!env.PAPER_COORDINATOR) return null;
  return env.PAPER_COORDINATOR.getByName(STATE_KEY);
}

async function triggerPaperTick(env, options = {}) {
  const coordinator = paperCoordinator(env);
  if (!coordinator) throw new Error('PAPER_COORDINATOR binding is unavailable');
  const response = await coordinator.fetch('https://paper-coordinator/tick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) throw new Error(payload.error || `PaperCoordinator tick ${response.status}`);
  return payload;
}

function mergeNotificationStatus(state, status) {
  const current = state.lastNotification;
  if (status && (
    status.positionId === current?.positionId ||
    Number(status.createdAt || 0) >= Number(current?.createdAt || 0)
  )) {
    state.lastNotification = status;
    state.notificationLog = [
      status,
      ...(state.notificationLog || []).filter((item) => item.positionId !== status.positionId),
    ].slice(0, 100);
  }
  return state;
}

function defaultState() {
  return {
    running: false,
    stateVersion: 0,
    forceScanRequested: false,
    manualScanOnly: false,
    initialEquity: DEFAULT_CFG.initialEquity,
    equity: DEFAULT_CFG.initialEquity,
    peakEquity: DEFAULT_CFG.initialEquity,
    pausedUntil: 0,
    consecutiveLosses: 0,
    signals: [],
    recentSignals: [],
    positions: [],
    trades: [],
    equityCurve: [],
    notificationLog: [],
    pendingNotifications: [],
    backtest: null,
    lastScanAt: 0,
    lastCoreScanAt: 0,
    okxRateLimitUntil: 0,
    gateRateLimitUntil: 0,
    scanCursor: 0,
    xyzScanCursor: 0,
    scanPlan: null,
    scanMeta: null,
    tickerSnapshot: null,
    lastRunAt: 0,
    lastError: null,
    positionHistoryGaps: [],
    marketProvider: 'okx+gate+xyz-perpetuals',
    cfg: { ...DEFAULT_CFG },
  };
}

function normalizeState(state) {
  const cfg = { ...DEFAULT_CFG, ...(state.cfg || {}) };
  cfg.maxKlineScans = Math.min(positiveInt(cfg.maxKlineScans, DEFAULT_CFG.maxKlineScans), DEFAULT_CFG.maxKlineScans);
  cfg.scanBatchSize = Math.min(positiveInt(cfg.scanBatchSize, DEFAULT_CFG.scanBatchSize), DEFAULT_CFG.scanBatchSize, cfg.maxKlineScans);
  cfg.anomalyScanLimit = Math.min(positiveInt(cfg.anomalyScanLimit, DEFAULT_CFG.anomalyScanLimit), DEFAULT_CFG.anomalyScanLimit);
  cfg.coreScanLimit = Math.min(positiveInt(cfg.coreScanLimit, DEFAULT_CFG.coreScanLimit), DEFAULT_CFG.coreScanLimit);
  cfg.extendedScanBatch = Math.min(positiveInt(cfg.extendedScanBatch, DEFAULT_CFG.extendedScanBatch), DEFAULT_CFG.extendedScanBatch);
  cfg.xyzScanLimit = Math.min(positiveInt(cfg.xyzScanLimit, DEFAULT_CFG.xyzScanLimit), DEFAULT_CFG.xyzScanLimit);
  cfg.xyzAnomalyScanLimit = Math.min(positiveInt(cfg.xyzAnomalyScanLimit, DEFAULT_CFG.xyzAnomalyScanLimit), DEFAULT_CFG.xyzAnomalyScanLimit, cfg.xyzScanLimit);
  cfg.xyzCoreScanLimit = Math.min(positiveInt(cfg.xyzCoreScanLimit, DEFAULT_CFG.xyzCoreScanLimit), DEFAULT_CFG.xyzCoreScanLimit, cfg.xyzScanLimit);
  cfg.xyzExtendedScanBatch = Math.min(positiveInt(cfg.xyzExtendedScanBatch, DEFAULT_CFG.xyzExtendedScanBatch), DEFAULT_CFG.xyzExtendedScanBatch, cfg.xyzScanLimit);
  cfg.scanRequestDelayMs = Math.max(positiveInt(cfg.scanRequestDelayMs, DEFAULT_CFG.scanRequestDelayMs), DEFAULT_CFG.scanRequestDelayMs);
  cfg.scanStaleMs = Math.max(positiveInt(cfg.scanStaleMs, DEFAULT_CFG.scanStaleMs), DEFAULT_CFG.scanStaleMs);
  // maxPositions/maxTotalRisk 不開放 /config 設定，KV 裡的舊值只是過期快取，一律以程式碼預設為準
  cfg.maxPositions = DEFAULT_CFG.maxPositions;
  cfg.maxTotalRisk = DEFAULT_CFG.maxTotalRisk;
  if (typeof state.initialEquity === 'number') cfg.initialEquity = state.initialEquity;
  if (typeof state.riskPerTrade === 'number') cfg.riskPerTrade = state.riskPerTrade;
  const normalized = {
    ...defaultState(),
    ...state,
    cfg,
    stateVersion: Math.max(0, Number(state.stateVersion || 0)),
    forceScanRequested: Boolean(state.forceScanRequested),
    manualScanOnly: Boolean(state.manualScanOnly),
    initialEquity: Number(state.initialEquity ?? cfg.initialEquity),
    equity: Number(state.equity ?? cfg.initialEquity),
    peakEquity: Number(state.peakEquity ?? state.equity ?? cfg.initialEquity),
    signals: Array.isArray(state.signals) ? state.signals : [],
    recentSignals: Array.isArray(state.recentSignals) ? state.recentSignals : [],
    positions: Array.isArray(state.positions) ? state.positions : [],
    trades: Array.isArray(state.trades) ? state.trades : [],
    equityCurve: Array.isArray(state.equityCurve) ? state.equityCurve : [],
    notificationLog: Array.isArray(state.notificationLog) ? state.notificationLog.slice(0, 100) : [],
    pendingNotifications: Array.isArray(state.pendingNotifications) ? state.pendingNotifications.slice(0, 20) : [],
    positionHistoryGaps: Array.isArray(state.positionHistoryGaps) ? state.positionHistoryGaps : [],
    gateRateLimitUntil: Math.max(0, Number(state.gateRateLimitUntil || 0)),
    scanPlan: normalizeScanPlan(state.scanPlan),
  };
  normalizeStrategyLabels(normalized.signals);
  normalizeStrategyLabels(normalized.recentSignals);
  normalizeStrategyLabels(normalized.positions);
  normalizeStrategyLabels(normalized.trades);
  normalizeMarketProviders(normalized.signals);
  normalizeMarketProviders(normalized.recentSignals);
  normalizeMarketProviders(normalized.positions);
  normalizeMarketProviders(normalized.trades);
  for (const position of normalized.positions) ensurePositionEvents(position);
  return normalized;
}

function hasActiveScanPlan(state) {
  const plan = state?.scanPlan;
  return Boolean(plan && Array.isArray(plan.tickers) && Number(plan.cursor || 0) < plan.tickers.length);
}

function gateRateLimitBackoffMs(retryCount) {
  const attempt = Math.max(1, Math.floor(Number(retryCount) || 1));
  return Math.min(
    GATE_RATE_LIMIT_BACKOFF_MAX_MS,
    GATE_RATE_LIMIT_BACKOFF_BASE_MS * (2 ** (attempt - 1)),
  );
}

function withGateRateLimitRetry(plan, now = Date.now()) {
  const retryCount = Math.max(0, Number(plan?.retryCount || 0)) + 1;
  return {
    ...plan,
    retryCount,
    nextRetryAt: now + gateRateLimitBackoffMs(retryCount),
  };
}

function scanRetryDelayMs(plan, now = Date.now()) {
  const retryAt = Number(plan?.nextRetryAt || 0);
  return retryAt > now ? retryAt - now : SCAN_CONTINUATION_DELAY_MS;
}

function scanPlanExpired(plan, cfg, now = Date.now()) {
  return Boolean(plan) && now - Number(plan.createdAt || 0) > Number(cfg?.scanStaleMs || DEFAULT_CFG.scanStaleMs);
}

function pendingScanResponse(state, retryInMs = 0) {
  const plan = state.scanPlan || {};
  return {
    ok: true,
    scanPending: true,
    stateVersion: state.stateVersion,
    scannedCount: Number(plan.cursor || 0),
    plannedScanCount: Array.isArray(plan.tickers) ? plan.tickers.length : 0,
    openPositions: state.positions.length,
    retryAt: Number(plan.nextRetryAt || 0),
    retryInMs: Math.max(0, Math.ceil(Number(retryInMs || 0))),
  };
}

function normalizeScanPlan(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.tickers)) return null;
  const maxTickers = DEFAULT_CFG.maxKlineScans;
  const tickers = plan.tickers
    .filter((ticker) => ticker?.instId && ticker?.symbol && ticker?.marketProvider)
    .slice(0, maxTickers);
  if (!tickers.length) return null;
  const cursor = Math.min(Math.max(0, Number(plan.cursor || 0)), tickers.length);
  if (cursor >= tickers.length) return null;
  return {
    id: String(plan.id || `scan_${Date.now()}`),
    createdAt: Number(plan.createdAt || Date.now()),
    cursor,
    tickers,
    meta: plan.meta && typeof plan.meta === 'object' ? plan.meta : {},
    riskOff: Boolean(plan.riskOff),
    btcContextOk: plan.btcContextOk !== false,
    signals: Array.isArray(plan.signals) ? plan.signals.slice(0, maxTickers) : [],
    successfulScanCount: Math.max(0, Number(plan.successfulScanCount || 0)),
    failedScanCount: Math.max(0, Number(plan.failedScanCount || 0)),
    failedSymbols: Array.isArray(plan.failedSymbols) ? plan.failedSymbols.slice(0, 8) : [],
    skippedSymbols: Array.isArray(plan.skippedSymbols) ? plan.skippedSymbols.slice(0, 8) : [],
    failedReasonCounts: plan.failedReasonCounts && typeof plan.failedReasonCounts === 'object' ? plan.failedReasonCounts : {},
    okxRateLimitUntil: Math.max(0, Number(plan.okxRateLimitUntil || 0)),
    gateRateLimitUntil: Math.max(0, Number(plan.gateRateLimitUntil || 0)),
    retryCount: Math.max(0, Number(plan.retryCount || 0)),
    nextRetryAt: Math.max(0, Number(plan.nextRetryAt || 0)),
    skippedScanCount: Math.max(0, Number(plan.skippedScanCount || 0)),
    rebuiltForOkxRateLimit: Boolean(plan.rebuiltForOkxRateLimit),
    onlyScan: Boolean(plan.onlyScan),
  };
}

function normalizeStrategyLabels(items) {
  for (const item of items) {
    if (item?.strategyKey && LABELS[item.strategyKey]) {
      item.strategyLabel = LABELS[item.strategyKey];
    }
  }
}

function normalizeMarketProviders(items) {
  for (const item of items) {
    if (!item?.marketProvider) item.marketProvider = providerFromInstId(item?.instId);
  }
}

function mergeRecentSignals(previousSignals, currentSignals, now = Date.now()) {
  const cutoff = now - RECENT_SIGNAL_TTL_MS;
  const bySymbol = new Map();

  for (const signal of Array.isArray(previousSignals) ? previousSignals : []) {
    if (!signal?.symbol) continue;
    const lastSeenAt = Number(signal.lastSeenAt || signal.scannedAt || 0);
    if (lastSeenAt < cutoff) continue;
    bySymbol.set(signal.symbol, {
      ...signal,
      firstSeenAt: Number(signal.firstSeenAt || signal.scannedAt || lastSeenAt),
      lastSeenAt,
    });
  }

  for (const signal of Array.isArray(currentSignals) ? currentSignals : []) {
    if (!signal?.symbol) continue;
    const previous = bySymbol.get(signal.symbol);
    bySymbol.set(signal.symbol, {
      ...previous,
      ...signal,
      firstSeenAt: Number(previous?.firstSeenAt || signal.scannedAt || now),
      lastSeenAt: now,
    });
  }

  return [...bySymbol.values()]
    .sort((a, b) => Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0) || Number(b.score || 0) - Number(a.score || 0))
    .slice(0, RECENT_SIGNAL_LIMIT);
}

function applyConfig(state, body = {}) {
  if (Number.isFinite(Number(body.initialEquity)) && Number(body.initialEquity) >= 100) {
    const next = Number(body.initialEquity);
    const previous = Number(state.initialEquity || state.cfg.initialEquity);
    const shift = next - previous;
    state.initialEquity = next;
    state.equity = Number(state.equity || previous) + shift;
    state.peakEquity = Number(state.peakEquity || previous) + shift;
    state.cfg.initialEquity = next;
  }
  if (Number.isFinite(Number(body.riskPerTrade))) {
    const value = clamp(Number(body.riskPerTrade), 0.001, 0.05);
    state.riskPerTrade = value;
    state.cfg.riskPerTrade = value;
  }
  // 策略開關（可透過 dashboard 即時切換，下一 tick 生效）
  if (typeof body.smbChaseHot === 'boolean') state.cfg.smbChaseHot = body.smbChaseHot;
  if (Number.isFinite(Number(body.smbConfirmBars))) state.cfg.smbConfirmBars = Math.max(0, Math.round(Number(body.smbConfirmBars)));
  if (Number.isFinite(Number(body.momentumStallBars))) state.cfg.momentumStallBars = clamp(Math.round(Number(body.momentumStallBars)), 3, 48);
  if (Number.isFinite(Number(body.momentumMinAtr))) state.cfg.momentumMinAtr = clamp(Number(body.momentumMinAtr), 0, 10);
  if (Number.isFinite(Number(body.momentumLowAtrStallBars))) state.cfg.momentumLowAtrStallBars = clamp(Math.round(Number(body.momentumLowAtrStallBars)), 3, 200);
  if (Number.isFinite(Number(body.scorePrevHighBreakBonus))) state.cfg.scorePrevHighBreakBonus = clamp(Math.round(Number(body.scorePrevHighBreakBonus)), 0, 20);
  // 同標的連敗封鎖：設 0 即關閉，不必重新部署
  if (Number.isFinite(Number(body.repeatLossBlockCount))) state.cfg.repeatLossBlockCount = clamp(Math.round(Number(body.repeatLossBlockCount)), 0, 10);
  if (Number.isFinite(Number(body.repeatLossBlockDays))) state.cfg.repeatLossBlockDays = clamp(Number(body.repeatLossBlockDays), 0, 90);
  // 權益熔斷門檻：0 = 關閉（現行預設），12 = 恢復舊行為。不必重新部署
  if (Number.isFinite(Number(body.equityStopDrawdownPct))) state.cfg.equityStopDrawdownPct = clamp(Number(body.equityStopDrawdownPct), 0, 90);
  // 早期保護：earlyProtectR=0 關閉；觸發點須低於 be（1.8R）才有意義，故上限 1.75
  if (Number.isFinite(Number(body.earlyProtectR))) state.cfg.earlyProtectR = clamp(Number(body.earlyProtectR), 0, 1.75);
  if (Number.isFinite(Number(body.earlyProtectLevelR))) state.cfg.earlyProtectLevelR = clamp(Number(body.earlyProtectLevelR), 0, 1);
  // 空單總開關
  if (typeof body.allowShorts === 'boolean') state.cfg.allowShorts = body.allowShorts;
  // 個幣震盪閘門：0 = 關閉
  if (Number.isFinite(Number(body.chopGateER))) state.cfg.chopGateER = clamp(Number(body.chopGateER), 0, 0.6);
  // 停用策略清單：整組取代，未知名稱忽略；[] = 全部啟用
  if (Array.isArray(body.disabledStrategies)) state.cfg.disabledStrategies = [...new Set(body.disabledStrategies.filter((key) => typeof key === 'string' && Object.hasOwn(LABELS, key)))];
  // Gate-only 掃描保留名額：可即時分階段放大（8→10）或退回 0，下一 tick 生效
  if (Number.isFinite(Number(body.gateScanMin))) state.cfg.gateScanMin = clamp(Math.round(Number(body.gateScanMin)), 0, 16);
}

async function createScanPlan(state, rankedResult = null) {
  const cfg = state.cfg;
  const { tickers, meta } = await scanUniverse(state, rankedResult);
  let riskOff = false;
  let btcContextOk = true;
  try {
    if (Date.now() >= Number(state.okxRateLimitUntil || 0)) {
      const btcRows = await marketKlines('okx', 'BTC-USDT-SWAP', '15m', 130);
      riskOff = btcRiskOff(btcRows);
    } else {
      btcContextOk = false;
    }
  } catch (error) {
    btcContextOk = false;
    if (scanFailureReason(error) === 'okx_rate_limit') {
      state.okxRateLimitUntil = Date.now() + OKX_RATE_LIMIT_COOLDOWN_MS;
    }
    console.warn('BTC risk context failed', error);
  }
  return {
    id: `scan_${Date.now()}`,
    createdAt: Date.now(),
    cursor: 0,
    tickers,
    meta,
    riskOff,
    btcContextOk,
    signals: [],
    successfulScanCount: 0,
    failedScanCount: 0,
    failedSymbols: [],
    skippedSymbols: [],
    failedReasonCounts: {},
    okxRateLimitUntil: Number(state.okxRateLimitUntil || 0),
    gateRateLimitUntil: Number(state.gateRateLimitUntil || 0),
  };
}

function assertCompleteScanUniverse(state, plan) {
  const requiredCount = positiveInt(state.cfg.maxKlineScans, DEFAULT_CFG.maxKlineScans);
  if (plan.tickers.length !== requiredCount) {
    throw new Error(`Incomplete scan universe: ${plan.tickers.length}/${requiredCount}`);
  }
}

async function advanceScanPlan(state, plan) {
  const previousFailedCount = Number(plan.failedScanCount || 0);
  const next = await scanSignalPlanBatch(plan, state.cfg, COMPLETE_SCAN_BATCH_SIZE, false);
  const okxCoolingDown = Number(next.okxRateLimitUntil || 0) > Date.now();
  const containsOkx = next.tickers.some((ticker) => ticker.marketProvider === 'okx');
  if (okxCoolingDown && containsOkx && !plan.rebuiltForOkxRateLimit) {
    state.okxRateLimitUntil = next.okxRateLimitUntil;
    const rebuilt = await createScanPlan(state);
    assertCompleteScanUniverse(state, rebuilt);
    rebuilt.onlyScan = Boolean(plan.onlyScan);
    rebuilt.rebuiltForOkxRateLimit = true;
    return rebuilt;
  }
  if (Number(next.failedScanCount || 0) > previousFailedCount) {
    const newFailureReasons = Object.entries(next.failedReasonCounts || {})
      .filter(([reason, count]) => Number(count || 0) > Number(plan.failedReasonCounts?.[reason] || 0))
      .map(([reason]) => reason);
    const newFailedCount = Number(next.failedScanCount || 0) - previousFailedCount;
    const onlyGateRateLimits = newFailureReasons.length > 0
      && newFailureReasons.every((reason) => reason === 'gate_rate_limit');
    if (onlyGateRateLimits && Number(plan.retryCount || 0) >= GATE_RATE_LIMIT_MAX_RETRIES) {
      state.gateRateLimitUntil = Date.now() + GATE_RATE_LIMIT_COOLDOWN_MS;
      next.skippedScanCount = Math.max(0, Number(plan.skippedScanCount || 0)) + newFailedCount;
      next.gateRateLimitUntil = state.gateRateLimitUntil;
      next.retryCount = 0;
      next.nextRetryAt = 0;
      next.onlyScan = Boolean(plan.onlyScan);
      next.rebuiltForOkxRateLimit = Boolean(plan.rebuiltForOkxRateLimit);
      return next;
    }
    const reasons = Object.entries(next.failedReasonCounts || {})
      .map(([reason, count]) => `${reason}:${count}`)
      .join(', ');
    throw new Error(`Scan batch failed: ${reasons || 'unknown'}`);
  }
  next.retryCount = 0;
  next.nextRetryAt = 0;
  next.onlyScan = Boolean(plan.onlyScan);
  next.rebuiltForOkxRateLimit = Boolean(plan.rebuiltForOkxRateLimit);
  return next;
}

async function scanSignals(state, options = {}) {
  const cfg = state.cfg;
  if (options.forceNewPlan || !hasActiveScanPlan(state)) {
    state.scanPlan = await createScanPlan(state);
  }

  const batchSize = Math.min(
    positiveInt(cfg.scanBatchSize, DEFAULT_CFG.scanBatchSize),
    state.scanPlan.tickers.length || DEFAULT_CFG.scanBatchSize,
  );
  state.scanPlan = await scanSignalPlanBatch(state.scanPlan, cfg, batchSize, false);
  if (state.scanPlan.cursor >= state.scanPlan.tickers.length) {
    return finalizeScanPlan(state, state.scanPlan);
  }
  return state.signals;
}

async function scanSignalPlanBatch(plan, cfg, batchSize, failOnError = true) {
  const next = {
    ...plan,
    signals: [...(plan.signals || [])],
    failedSymbols: [...(plan.failedSymbols || [])],
    skippedSymbols: [...(plan.skippedSymbols || [])],
    failedReasonCounts: { ...(plan.failedReasonCounts || {}) },
  };
  const batch = plan.tickers.slice(plan.cursor, plan.cursor + batchSize);
  for (const ticker of batch) {
    if (ticker.marketProvider === 'gate' && Number(plan.gateRateLimitUntil || 0) > Date.now()) {
      next.skippedScanCount = Math.max(0, Number(next.skippedScanCount || 0)) + 1;
      if (next.skippedSymbols.length < 8) next.skippedSymbols.push(ticker.symbol);
      continue;
    }
    try {
      const rows = await marketKlines(ticker.marketProvider, ticker.instId, '15m', 130);
      const sig = evaluateSignal(
        ticker.symbol,
        ticker.instId,
        rows,
        ticker.quoteVolumeFloat,
        Date.now(),
        ticker.marketProvider === 'xyz' ? false : plan.riskOff,
        { ...cfg, minQuoteVolume: ticker.minQuoteVolume || cfg.minQuoteVolume },
      );
      next.successfulScanCount++;
      // 停用的策略也照樣算 ER：重新啟用時，已在 state 裡的訊號才不會繞過震盪閘門
      if (sig && ticker.marketProvider !== 'xyz') await attachChopER(sig, ticker, cfg);
      if (sig && strategyDisabled(sig.strategyKey, cfg)) sig.reasons = ['策略已停用，不進場', ...(sig.reasons || [])];
      if (sig) next.signals.push({
        ...sig,
        marketProvider: ticker.marketProvider,
        universeTier: ticker.universeTier,
        universeRank: ticker.rank,
      });
    } catch (error) {
      if (failOnError) throw error;
      next.failedScanCount++;
      if (next.failedSymbols.length < 8) next.failedSymbols.push(ticker.symbol);
      const reason = scanFailureReason(error);
      next.failedReasonCounts[reason] = Number(next.failedReasonCounts[reason] || 0) + 1;
      if (reason === 'okx_rate_limit') {
        next.okxRateLimitUntil = Date.now() + OKX_RATE_LIMIT_COOLDOWN_MS;
      }
      console.warn('scan failed', ticker.instId, error);
    }
    await sleep(positiveInt(cfg.scanRequestDelayMs, DEFAULT_CFG.scanRequestDelayMs));
  }
  next.cursor += batch.length;
  return next;
}

function signalSort(a, b) {
  return Number(b.score || 0) - Number(a.score || 0)
    || Number(b.quoteVolume || 0) - Number(a.quoteVolume || 0);
}

function sortedPlanSignals(plan) {
  return [...(plan?.signals || [])].sort(signalSort);
}

function finalizeScanPlan(state, plan) {
  const requiredCount = positiveInt(state.cfg.maxKlineScans, DEFAULT_CFG.maxKlineScans);
  if (plan.tickers.length !== requiredCount) {
    throw new Error(`Incomplete scan universe: ${plan.tickers.length}/${requiredCount}`);
  }
  const skippedScanCount = Math.max(0, Number(plan.skippedScanCount || 0));
  if (plan.cursor < plan.tickers.length || plan.successfulScanCount + skippedScanCount < plan.tickers.length) {
    throw new Error(`Incomplete scan plan: ${plan.successfulScanCount}/${plan.tickers.length}`);
  }
  if (Date.now() - Number(plan.createdAt || 0) > state.cfg.scanStaleMs) {
    throw new Error('Scan plan expired before publication');
  }
  const signals = sortedPlanSignals(plan);
  const scannedTickers = plan.tickers.slice(0, plan.cursor);
  state.scanMeta = {
    ...plan.meta,
    providerMeta: {
      ...(plan.meta.providerMeta || {}),
      okxScanned: scannedTickers.filter((ticker) => ticker.marketProvider === 'okx').length,
      gateScanned: Math.max(0, scannedTickers.filter((ticker) => ticker.marketProvider === 'gate').length - skippedScanCount),
      gateSkipped: skippedScanCount,
      xyzScanned: scannedTickers.filter((ticker) => ticker.marketProvider === 'xyz').length,
      gateCoolingDown: Number(plan.gateRateLimitUntil || 0) > Date.now(),
      gateRateLimitUntil: Number(plan.gateRateLimitUntil || 0),
    },
    scannedAt: Date.now(),
    scannedCount: plan.cursor,
    plannedScanCount: plan.tickers.length,
    batchScannedCount: plan.tickers.length,
    successfulScanCount: plan.successfulScanCount,
    failedScanCount: plan.failedScanCount,
    failedSymbols: plan.failedSymbols,
    skippedScanCount,
    skippedSymbols: plan.skippedSymbols,
    failedReasonCounts: plan.failedReasonCounts,
    btcContextOk: plan.btcContextOk,
    scanComplete: true,
    scanBatchSize: COMPLETE_SCAN_BATCH_SIZE,
    signalCount: signals.length,
  };
  state.lastScanAt = state.scanMeta.scannedAt;
  state.signals = signals;
  state.recentSignals = mergeRecentSignals(state.recentSignals, signals, state.lastScanAt);
  state.scanCursor = plan.meta.nextCursor;
  state.okxRateLimitUntil = Number(plan.okxRateLimitUntil || 0);
  state.gateRateLimitUntil = Number(plan.gateRateLimitUntil || 0);
  state.scanPlan = null;
  return signals;
}

function signalPriceKey(signal) {
  return `${signal.marketProvider || providerFromInstId(signal.instId)}:${signal.instId}`;
}

// 同標的連敗封鎖（見 DEFAULT_CFG.repeatLossBlockCount 註解）。只看 now 之前已平倉的紀錄；
// 連續虧損計數遇到任何一筆獲利即歸零，因此不會像終身上限那樣誤殺「輸兩次後噴出」的尾巴。
function repeatLossBlocked(trades, symbol, now, cfg) {
  const need = Number(cfg?.repeatLossBlockCount || 0);
  if (!need) return false;
  const base = baseAsset(symbol);
  const hist = (trades || [])
    .filter((t) => baseAsset(t.symbol) === base && Number(t.exitTime) <= now)
    .sort((a, b) => a.exitTime - b.exitTime);
  let streak = 0, lastLoss = 0;
  for (const t of hist) {
    if (Number(t.pnl) < 0) { streak++; lastLoss = Number(t.exitTime); } else streak = 0;
  }
  return streak >= need && (now - lastLoss) < Number(cfg.repeatLossBlockDays || 7) * 24 * 60 * 60 * 1000;
}

// ── 個幣震盪閘門（雙實作：HTML 同名函式）──
// closes：等間距收盤價（舊→新）。回傳 |淨變動| / Σ|逐根變動|，資料不足回傳 null（＝不擋）。
function efficiencyRatio(closes) {
  const xs = (closes || []).map(Number).filter((x) => Number.isFinite(x) && x > 0);
  if (xs.length < CHOP_ER_HOURS + 1) return null;
  const h = xs.slice(-(CHOP_ER_HOURS + 1));
  let path = 0;
  for (let k = 1; k < h.length; k++) path += Math.abs(h[k] - h[k - 1]);
  return path > 0 ? Math.abs(h[h.length - 1] - h[0]) / path : 0;
}

// 停用策略（雙實作：HTML 同名函式；見 DEFAULT_CFG.disabledStrategies）
function strategyDisabled(key, cfg) {
  return Array.isArray(cfg?.disabledStrategies) && cfg.disabledStrategies.includes(key);
}

function chopBlocked(er, cfg) {
  const th = Number(cfg?.chopGateER || 0);
  return th > 0 && er != null && Number.isFinite(Number(er)) && Number(er) < th;
}

// 掃到訊號才抓該幣 97 根 1H（每批最多 2 個訊號 → 每 invocation 最多 +2 subrequests）。
// 抓失敗 fail-open：er96 留空、不擋，也不算掃描失敗（不影響 16/16 發布條件）。
async function attachChopER(sig, ticker, cfg) {
  if (!(Number(cfg?.chopGateER) > 0)) return;
  try {
    const rows = await marketKlines(ticker.marketProvider, ticker.instId, '1h', CHOP_ER_HOURS + 1);
    const er = efficiencyRatio(rows.map((row) => row[4]));
    if (er == null) return;
    sig.metrics = { ...(sig.metrics || {}), er96: er };
    if (chopBlocked(er, cfg)) {
      sig.chopBlocked = true;
      sig.reasons = [`震盪：96h ER ${er.toFixed(2)} < ${Number(cfg.chopGateER).toFixed(2)}，不進場`, ...(sig.reasons || [])];
    }
  } catch (error) {
    console.warn('chop ER fetch failed', ticker.instId, error);
  } finally {
    await sleep(positiveInt(cfg.scanRequestDelayMs, DEFAULT_CFG.scanRequestDelayMs));
  }
}

function eligibleEntrySignals(state, signals = state.signals) {
  const cfg = state.cfg;
  if (state.pausedUntil && Date.now() < state.pausedUntil) return;

  const openSymbols = new Set(state.positions.map((p) => baseAsset(p.symbol)));
  // 注意：獲利出場（trail/lock）不冷卻——連環強勢幣（US/AKE 型）是獲利來源，
  // 追高回入的風險由極端延伸罰分處理（7/16-18 重放：加 12h 冷卻淨 -42.8）
  const stoppedRecent = new Set((state.trades || [])
    .filter((t) => ['stop', 'be_stop', 'early_stop'].includes(t.reason) && Date.now() - t.exitTime < cfg.symbolStopCooldownMs)
    .map((t) => baseAsset(t.symbol)));
  return [...(signals || [])]
    .sort(signalSort)
    .filter((sig) => !openSymbols.has(baseAsset(sig.symbol))
      && !stoppedRecent.has(baseAsset(sig.symbol))
      && !repeatLossBlocked(state.trades, sig.symbol, Date.now(), cfg)
      && !chopBlocked(sig.metrics?.er96, cfg)
      && !strategyDisabled(sig.strategyKey, cfg)
      && sig.score >= cfg.paperMinScore
      && !(sig.strategyKey === 'narrative_momentum' && sig.score < cfg.paperMinScore + 8));
}

async function latestEntryPrices(state, signals = state.signals) {
  const candidates = eligibleEntrySignals(state, signals) || [];
  const results = await Promise.allSettled(candidates.map(async (signal) => [
    signalPriceKey(signal),
    await tickerPrice(signal.marketProvider || providerFromInstId(signal.instId), signal.instId),
  ]));
  return Object.fromEntries(results
    .filter((result) => result.status === 'fulfilled')
    .map((result) => result.value)
    .filter(([, price]) => Number.isFinite(price) && price > 0));
}

function repriceSignal(signal, latestPrice) {
  const signalEntry = Number(signal.entry || 0);
  const entry = Number(latestPrice || 0);
  if (!Number.isFinite(signalEntry) || signalEntry <= 0 || !Number.isFinite(entry) || entry <= 0) return null;
  const rebase = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? entry * (number / signalEntry) : undefined;
  };
  return {
    ...signal,
    signalEntry,
    entry,
    lastPrice: entry,
    stop: rebase(signal.stop),
    tp1: rebase(signal.tp1),
    beTrigger: rebase(signal.beTrigger),
    lockTrigger: rebase(signal.lockTrigger),
    lockLevel: rebase(signal.lockLevel),
    earlyTrigger: rebase(signal.earlyTrigger),
    earlyLevel: rebase(signal.earlyLevel),
    pricedAt: Date.now(),
  };
}

// Prop 日內熔斷：當日已實現從峰值回吐 ≥2.5% 或當日淨虧 ≥3%（以日起始權益計）→ 當日不再開新倉。
// 只讀 state.trades（已實現），與 pausedUntil/滑動窗口同一套資料；未涵蓋未平倉浮虧（見 LESSONS）。
function dailyRiskHalt(state, now) {
  const dayStart = Math.floor((now + 8 * 60 * 60 * 1000) / (24 * 60 * 60 * 1000)) * (24 * 60 * 60 * 1000) - 8 * 60 * 60 * 1000;
  const today = (state.trades || []).filter((t) => t.exitTime >= dayStart).sort((a, b) => a.exitTime - b.exitTime);
  if (!today.length) return false;
  let cum = 0;
  let peak = 0;
  for (const t of today) { cum += t.pnl; peak = Math.max(peak, cum); }
  const dayStartEquity = state.equity - cum;
  if (dayStartEquity <= 0) return false;
  return (peak > 0 && peak - cum >= dayStartEquity * 0.025) || (cum <= -dayStartEquity * 0.03);
}

async function openNewPositions(state, env, latestPrices = null) {
  const cfg = state.cfg;
  if (state.pausedUntil && Date.now() < state.pausedUntil) return;
  if (dailyRiskHalt(state, Date.now())) return;
  const candidates = eligibleEntrySignals(state) || [];
  const prices = latestPrices || await latestEntryPrices(state, candidates);
  const openSymbols = new Set(state.positions.map((p) => baseAsset(p.symbol)));

  let totalRisk = state.positions.reduce((sum, p) => sum + Number(p.riskUsdt || 0), 0);
  for (const originalSignal of candidates) {
    if (state.positions.length >= cfg.maxPositions) break;
    if (openSymbols.has(baseAsset(originalSignal.symbol))) continue;
    const sig = repriceSignal(originalSignal, prices[signalPriceKey(originalSignal)]);
    if (!sig) continue;

    const sized = positionSize(state.equity, sig.entry, sig.stop, cfg);
    if (totalRisk + sized.riskUsdt > state.equity * cfg.maxTotalRisk) break;

    const entryTime = Date.now();
    const position = {
      id: `p_${entryTime}_${sig.symbol}`,
      symbol: sig.symbol,
      instId: sig.instId,
      marketProvider: sig.marketProvider || providerFromInstId(sig.instId),
      strategyKey: sig.strategyKey,
      strategyLabel: sig.strategyLabel,
      side: sig.side || 'long',
      entryTime,
      lastTime: entryTime,
      signalEntry: sig.signalEntry,
      pricedAt: sig.pricedAt,
      entry: sig.entry,
      last: sig.entry,
      qty: sized.qty,
      remainingQty: sized.qty,
      stop: sig.stop,
      originalStop: sig.stop,
      tp1: sig.tp1,
      beTrigger: sig.beTrigger,
      lockTrigger: sig.lockTrigger,
      lockLevel: sig.lockLevel,
      earlyTrigger: sig.earlyTrigger,
      earlyLevel: sig.earlyLevel,
      bePartialEnabled: true,
      bePartialDone: false,
      tp1Done: false,
      trailPct: sig.trailPct,
      highest: sig.entry,
      lowest: sig.entry,
      score: sig.score,
      riskUsdt: sized.riskUsdt,
      realizedPnl: 0,
      partialExits: [],
      events: [],
      reasons: sig.reasons,
      atrPct: sig.atrPct,
      momExtreme: sig.entry,
      barsSinceExtreme: 0,
    };
    recordPositionEvent(position, {
      type: 'open',
      time: entryTime,
      price: position.entry,
      qtyDelta: position.qty,
      remainingQty: position.qty,
      stop: position.stop,
    });
    state.positions.push(position);
    totalRisk += sized.riskUsdt;
    openSymbols.add(baseAsset(sig.symbol));
    await notifyNewPosition(env, position, state);
  }
}

async function updatePositions(state, options = {}) {
  return updatePositionIds(state, state.positions.map((position) => position.id), options);
}

function applyPositionUpdateStatus(state, positionUpdate) {
  state.positionHistoryGaps = positionUpdate.historyGaps;
  return positionUpdate;
}

async function openNewPositionsAfterUpdate(state, env, onlyScan, positionUpdate) {
  if (!state.running || onlyScan || positionUpdate.historyGaps.length) return false;
  const latestPrices = await latestEntryPrices(state, state.signals);
  await openNewPositions(state, env, latestPrices);
  return true;
}

async function updatePositionIds(state, positionIds, options = {}) {
  if (!state.positions.length || !positionIds.length) return { historyGaps: [] };
  const markToMarket = options.markToMarket !== false;
  const selectedIds = new Set(positionIds);
  const closedIds = new Set();
  const historyGaps = [];

  for (const p of state.positions.filter((position) => selectedIds.has(position.id))) {
    let closed = false;
    try {
      const provider = p.marketProvider || providerFromInstId(p.instId);
      const instId = p.instId || instIdFromSymbol(p.symbol, provider);
      const recoveryMode = positionNeedsAnchoredRecovery(p);
      const fetchedRows = recoveryMode
        ? await marketKlinesFrom(provider, instId, p.lastTime || p.entryTime, '15m')
        : await marketKlines(provider, instId, '15m', positionKlineLimit(p));
      const rows = closedKlines(fetchedRows);
      const pendingRows = positionKlinesAfter(p, rows, Date.now(), { allowTrailingGap: recoveryMode });
      delete p.historyGap;
      for (const bar of pendingRows) {
        p.lastTime = kTime(bar);
        const high = kHigh(bar);
        const low = kLow(bar);
        const close = kClose(bar);
        const stopHit = stopAtBarOpen(p, high, low);
        if (stopHit) {
          p.last = stopHit.price;
          closePosition(state, p, stopHit.price, stopHit.reason, kTime(bar));
          closed = true;
          break;
        }
        p.highest = Math.max(p.highest || p.entry, high);
        p.lowest = Math.min(p.lowest || p.entry, low);
        p.last = close;
        // 動能熄火出場（見 DEFAULT_CFG 註解）：用獨立的收盤高水位計數，與 tick 更新的 p.highest 脫鉤
        const barExt = p.side === 'short' ? low : high;
        const prevExt = Number(p.momExtreme ?? p.entry);
        const madeNew = p.side === 'short' ? barExt < prevExt : barExt > prevExt;
        p.momExtreme = p.side === 'short' ? Math.min(prevExt, barExt) : Math.max(prevExt, barExt);
        p.barsSinceExtreme = madeNew ? 0 : (Number(p.barsSinceExtreme || 0) + 1);
        if (p.bePartialDone && Number(p.barsSinceExtreme || 0) >= (Number(p.atrPct || 0) >= state.cfg.momentumMinAtr ? state.cfg.momentumStallBars : state.cfg.momentumLowAtrStallBars)) {
          closePosition(state, p, close, 'momentum_exit', kTime(bar));
          closed = true;
          break;
        }
        // volume_ignition 峰值回吐保護（真空區 +4~8%）：峰值 [+4%,+8%) 且回吐掉一半即了結。
        // ⚠️ 使用者知情下要求、非乾淨 edge（實盤小幣 +5.3R vs OKX harness -48）；峰值上界=+8% 讓判定與 be 減倉互斥、不依賴迴圈順序。詳見 LESSONS 2026-07-24。
        if (p.strategyKey === 'volume_ignition') {
          const pk = p.side === 'short' ? p.lowest : p.highest;
          const armed = p.side === 'short' ? (pk <= p.entry * 0.96 && pk > p.entry * 0.92) : (pk >= p.entry * 1.04 && pk < p.entry * 1.08);
          const gaveBack = p.side === 'short' ? close >= p.entry - (p.entry - pk) * 0.5 : close <= p.entry + (pk - p.entry) * 0.5;
          if (armed && gaveBack) {
            closePosition(state, p, close, 'giveback_exit', kTime(bar));
            closed = true;
            break;
          }
        }

        recordProtectionEvents(p, kTime(bar));
        takeBreakEvenPartial(state, p, kTime(bar));
        if (!p.tp1Done && (p.side === 'short' ? low <= p.tp1 : high >= p.tp1)) {
          takeTP1(state, p, kTime(bar));
        }
        // 呆倉踢除：持有 48h 仍未達 +1% 且未觸發任何保護層 → 出場讓位給新訊號（24h 會誤殺慢熱單，見 ZEC 案例）
        const staleProfit = p.side === 'short' ? (p.entry - close) / p.entry : (close - p.entry) / p.entry;
        if (kTime(bar) >= p.entryTime + 48 * 60 * 60 * 1000 && staleProfit < 0.01 && !p.tp1Done && !p.bePartialDone) {
          closePosition(state, p, close, 'stale_exit', kTime(bar));
          closed = true;
          break;
        }
        if (kTime(bar) >= p.entryTime + state.cfg.maxHoldHours * 60 * 60 * 1000) {
          closePosition(state, p, close, 'time_exit', kTime(bar));
          closed = true;
          break;
        }
      }

      if (!closed && recoveryMode) {
        const gap = positionTrailingGap(p);
        if (gap) {
          const recoveryGap = {
            ...gap,
            symbol: p.symbol,
            provider,
            recoveryPending: true,
            detectedAt: Date.now(),
          };
          p.historyGap = recoveryGap;
          historyGaps.push(recoveryGap);
        }
      }

      if (!closed && markToMarket && !p.historyGap) {
        const price = await tickerPrice(provider, instId);
        p.last = price;
        p.highest = Math.max(p.highest || p.entry, price);
        p.lowest = Math.min(p.lowest || p.entry, price);
        recordProtectionEvents(p, Date.now());
        takeBreakEvenPartial(state, p, Date.now());
        const effectiveStop = effectiveStopFor(p);
        if (p.side === 'short' ? price >= effectiveStop : price <= effectiveStop) {
          closePosition(state, p, effectiveStop, stopReasonFor(p), Date.now());
          closed = true;
        } else if (!p.tp1Done && (p.side === 'short' ? price <= p.tp1 : price >= p.tp1)) {
          takeTP1(state, p, Date.now());
        }
      }
    } catch (error) {
      if (scanFailureReason(error) === 'okx_rate_limit') {
        state.okxRateLimitUntil = Date.now() + OKX_RATE_LIMIT_COOLDOWN_MS;
      }
      if (error.code === 'position_history_gap') {
        const gap = {
          ...error.details,
          symbol: p.symbol,
          provider: p.marketProvider || providerFromInstId(p.instId),
          detectedAt: Date.now(),
        };
        p.historyGap = gap;
        historyGaps.push(gap);
      } else if (p.historyGap) {
        historyGaps.push(p.historyGap);
      }
      console.warn('position update failed', p.symbol, error);
    }

    if (closed) closedIds.add(p.id);
    await sleep(20);
  }
  if (closedIds.size) state.positions = state.positions.filter((position) => !closedIds.has(position.id));
  return { historyGaps };
}

async function scanUniverse(state, rankedResult = null) {
  const cfg = state.cfg;
  const maxKlineScans = positiveInt(cfg.maxKlineScans || cfg.scanLimit, 35);
  const anomalyLimit = positiveInt(cfg.anomalyScanLimit, 24);
  const coreLimit = positiveInt(cfg.coreScanLimit, 10);
  const xyzScanLimit = Math.min(positiveInt(cfg.xyzScanLimit, 8), maxKlineScans);
  const xyzAnomalyLimit = Math.min(positiveInt(cfg.xyzAnomalyScanLimit, 4), xyzScanLimit);
  const xyzCoreLimit = Math.min(positiveInt(cfg.xyzCoreScanLimit, 2), xyzScanLimit);
  const xyzExtendedStart = positiveInt(cfg.xyzExtendedScanStart, 8);
  const xyzExtendedBatch = Math.min(positiveInt(cfg.xyzExtendedScanBatch, 2), xyzScanLimit);
  const coreScanEveryMs = positiveInt(cfg.coreScanEveryMs, 30 * 60 * 1000);
  const extendedStart = positiveInt(cfg.extendedScanStart, 35);
  const extendedEnd = Math.max(extendedStart, positiveInt(cfg.extendedScanEnd, 120));
  const extendedBatch = Math.max(0, positiveInt(cfg.extendedScanBatch, 8));
  let universeSource = 'live';
  let universeError = null;
  let providerMeta = {};
  let ranked;
  try {
    const result = rankedResult || await rankedInstruments(cfg, {
      skipOkx: Date.now() < Number(state.okxRateLimitUntil || 0),
      okxRateLimitUntil: Number(state.okxRateLimitUntil || 0),
      skipGate: Date.now() < Number(state.gateRateLimitUntil || 0),
      gateRateLimitUntil: Number(state.gateRateLimitUntil || 0),
    });
    ranked = result.ranked;
    providerMeta = result.providerMeta;
    if (/OKX.*(?:429|50011)/.test(String(providerMeta.okxError || ''))) {
      state.okxRateLimitUntil = Date.now() + OKX_RATE_LIMIT_COOLDOWN_MS;
      providerMeta = {
        ...providerMeta,
        okxCoolingDown: true,
        okxRateLimitUntil: state.okxRateLimitUntil,
      };
    }
    if (providerMeta.okxError || providerMeta.gateError || providerMeta.xyzError) universeSource = 'live-partial';
  } catch (error) {
    ranked = rankedFromTickerSnapshot(state.tickerSnapshot, cfg);
    if (!ranked.length) throw error;
    universeSource = 'cached';
    universeError = error.message || String(error);
    providerMeta = state.tickerSnapshot?.providerMeta || {};
  }
  const previousSnapshot = state.tickerSnapshot?.items || {};
  const scored = ranked.map((ticker) => ({
    ...ticker,
    anomalyScore: anomalyScore(ticker, previousSnapshot[ticker.instId]),
  }));
  const cryptoRanked = scored.filter((ticker) => ticker.marketProvider !== 'xyz');
  const xyzRanked = scored.filter((ticker) => ticker.marketProvider === 'xyz');
  const anomaly = cryptoRanked
    .filter((ticker) => ticker.rank > coreLimit || ticker.anomalyScore >= 20)
    .sort((a, b) => b.anomalyScore - a.anomalyScore || b.normalizedQuoteVolume - a.normalizedQuoteVolume)
    .slice(0, anomalyLimit)
    .map((ticker) => ({ ...ticker, universeTier: 'anomaly' }));

  const now = Date.now();
  const coreDue = !state.lastCoreScanAt || now - state.lastCoreScanAt >= coreScanEveryMs;
  const core = coreDue
    ? cryptoRanked.slice(0, coreLimit).map((ticker) => ({ ...ticker, universeTier: 'core' }))
    : [];

  const pool = cryptoRanked.slice(extendedStart, extendedEnd);
  const cursor = Number.isFinite(Number(state.scanCursor)) ? Number(state.scanCursor) : 0;
  const extended = rotatingSlice(pool, cursor, extendedBatch).map((ticker) => ({ ...ticker, universeTier: 'extended' }));
  const nextCursor = pool.length && extendedBatch ? (cursor + extendedBatch) % pool.length : 0;

  const xyzAnomalyBudget = coreDue
    ? xyzAnomalyLimit
    : Math.min(xyzScanLimit - xyzExtendedBatch, xyzAnomalyLimit + xyzCoreLimit);
  const xyzAnomaly = xyzRanked
    .filter((ticker) => ticker.rank > xyzCoreLimit || ticker.anomalyScore >= 20)
    .sort((a, b) => b.anomalyScore - a.anomalyScore || b.quoteVolumeFloat - a.quoteVolumeFloat)
    .slice(0, Math.max(0, xyzAnomalyBudget))
    .map((ticker) => ({ ...ticker, universeTier: 'xyz-anomaly' }));
  const xyzCore = coreDue
    ? xyzRanked.slice(0, xyzCoreLimit).map((ticker) => ({ ...ticker, universeTier: 'xyz-core' }))
    : [];
  const xyzPool = xyzRanked.slice(xyzExtendedStart);
  const xyzCursor = Number.isFinite(Number(state.xyzScanCursor)) ? Number(state.xyzScanCursor) : 0;
  const xyzExtended = rotatingSlice(xyzPool, xyzCursor, xyzExtendedBatch)
    .map((ticker) => ({ ...ticker, universeTier: 'xyz-extended' }));
  const nextXyzCursor = xyzPool.length && xyzExtendedBatch
    ? (xyzCursor + xyzExtendedBatch) % xyzPool.length
    : 0;
  const xyzPriority = new Map(
    [...xyzAnomaly, ...xyzExtended, ...xyzCore].map((ticker) => [ticker.instId, ticker]),
  );
  const xyzReserve = xyzRanked
    .filter((ticker) => !xyzPriority.has(ticker.instId))
    .map((ticker) => ({ ...ticker, universeTier: 'xyz-reserve' }));
  const xyzSelected = [...xyzPriority.values(), ...xyzReserve].slice(0, xyzScanLimit);

  const cryptoCandidates = [...new Map(
    [...anomaly, ...extended, ...core].map((ticker) => [ticker.instId, ticker]),
  ).values()];
  const cryptoBudget = Math.max(0, maxKlineScans - xyzSelected.length);
  // Gate-only 保留額度（2026-07-29 使用者決定）：目的是擴大可交易機會集——gate 掛牌 862 個
  // 合約、通過量能門檻 64 個且全部是 OKX 沒有的標的（見 mergeProviderInstruments）。
  // 先給 Gate 至少 gateScanMin 個名額、其餘給 OKX；任一邊候選不足時由另一邊回填，
  // 掃描總數仍是 cryptoBudget（不增加 subrequest，符合 PROJECT-MAP 的 ≤16 K線/tick）。
  // 依據與護欄見 .claude/docs/80-DOUBLING-PLAN.md §4A。gateScanMin=0 即回到原本的混合排序行為。
  const gateFloor = Math.min(
    Number.isFinite(Number(cfg.gateScanMin)) ? Math.max(0, Math.round(Number(cfg.gateScanMin))) : 8,
    cryptoBudget,
  );
  const cryptoSelected = fillCryptoScanBudgetByProvider(cryptoCandidates, cryptoRanked, cryptoBudget, gateFloor);
  const deduped = [...cryptoSelected, ...xyzSelected].slice(0, maxKlineScans);

  if (coreDue && deduped.some((ticker) => ticker.universeTier === 'core')) state.lastCoreScanAt = now;
  if (universeSource !== 'cached') state.tickerSnapshot = buildTickerSnapshot(ranked, providerMeta);
  state.xyzScanCursor = nextXyzCursor;

  return {
    tickers: deduped,
    meta: {
      mode: 'anomaly-first',
      universeSource,
      universeError,
      providerMeta: {
        ...providerMeta,
        okxScanned: deduped.filter((ticker) => ticker.marketProvider === 'okx').length,
        gateScanned: deduped.filter((ticker) => ticker.marketProvider === 'gate').length,
        xyzScanned: deduped.filter((ticker) => ticker.marketProvider === 'xyz').length,
        gateScanMin: gateFloor,
      },
      universeSnapshotAgeMs: universeSource === 'cached' ? Date.now() - Number(state.tickerSnapshot?.savedAt || 0) : 0,
      maxKlineScans,
      anomalyLimit,
      anomalyCandidates: anomaly.length + xyzAnomaly.length,
      coreLimit,
      coreDue,
      coreScanned: deduped.filter((ticker) => ticker.universeTier === 'core').length,
      coreScanEveryMs,
      extendedStart,
      extendedEnd,
      extendedBatch,
      extendedPoolSize: pool.length,
      cursor,
      nextCursor,
      xyzScanLimit,
      xyzAnomalyCandidates: xyzAnomaly.length,
      xyzCoreScanned: deduped.filter((ticker) => ticker.universeTier === 'xyz-core').length,
      xyzExtendedPoolSize: xyzPool.length,
      xyzCursor,
      nextXyzCursor,
    },
  };
}

// 在 cryptoBudget 內先保留 gateFloor 個 Gate-only 名額，剩下才給 OKX；任一邊候選不足時
// 由另一邊回填，回傳長度永遠是 min(budget, 可用候選數)——掃描總數不因這個分配而改變。
// gateFloor=0 時行為與保留機制引入前完全相同（單一輪次依原順序填滿）。
function fillCryptoScanBudgetByProvider(primary, ranked, budget, gateFloor = 0) {
  const isGate = (ticker) => ticker.marketProvider === 'gate';
  const pool = [...primary, ...ranked];
  const selected = new Map();
  let gateCount = 0;
  const add = (ticker) => {
    if (selected.has(ticker.instId)) return;
    selected.set(ticker.instId, ticker.universeTier ? ticker : { ...ticker, universeTier: 'reserve' });
    if (isGate(ticker)) gateCount += 1;
  };
  const gateTarget = Math.min(Math.max(0, gateFloor), budget);
  if (gateTarget > 0) {
    for (const ticker of pool) {
      if (gateCount >= gateTarget) break;
      if (isGate(ticker)) add(ticker);
    }
    const okxTarget = budget - gateTarget;
    for (const ticker of pool) {
      if (selected.size - gateCount >= okxTarget) break;
      if (!isGate(ticker)) add(ticker);
    }
  }
  for (const ticker of pool) {
    if (selected.size >= budget) break;
    add(ticker);
  }
  return [...selected.values()].slice(0, budget);
}


async function rankedInstruments(cfg, options = {}) {
  const okxCoolingDown = Boolean(options.skipOkx);
  const gateCoolingDown = Boolean(options.skipGate);
  const [okxResult, gateResult, xyzResult] = await Promise.allSettled([
    okxCoolingDown ? Promise.resolve([]) : okx('/api/v5/market/tickers', { instType: 'SWAP' }),
    gateCoolingDown ? Promise.resolve([]) : gate('/api/v4/futures/usdt/tickers', {}, 0, 1),
    hyperliquidInfo({ type: 'metaAndAssetCtxs', dex: 'xyz' }, 0, 1),
  ]);
  if (okxResult.status === 'rejected' && gateResult.status === 'rejected' && xyzResult.status === 'rejected') {
    throw new Error(`Market universe unavailable: ${okxResult.reason}; ${gateResult.reason}; ${xyzResult.reason}`);
  }

  const okxAll = okxResult.status === 'fulfilled' ? normalizeOkxTickers(okxResult.value) : [];
  const gateAll = gateResult.status === 'fulfilled' ? normalizeGateTickers(gateResult.value) : [];
  const xyzAll = xyzResult.status === 'fulfilled' ? normalizeXyzTickers(xyzResult.value) : [];
  const gateVolumeRatio = deriveGateVolumeRatio(okxAll, gateAll, cfg.minQuoteVolume);
  const gateMinQuoteVolume = Math.min(
    cfg.minQuoteVolume,
    Math.max(GATE_MIN_QUOTE_VOLUME, cfg.minQuoteVolume * gateVolumeRatio),
  );
  const effectiveGateVolumeRatio = gateMinQuoteVolume / cfg.minQuoteVolume;
  const okxEligible = okxAll
    .filter((ticker) => ticker.quoteVolumeFloat >= cfg.minQuoteVolume)
    .map((ticker) => ({
      ...ticker,
      minQuoteVolume: cfg.minQuoteVolume,
      normalizedQuoteVolume: ticker.quoteVolumeFloat,
    }));
  const gateEligible = gateAll
    .filter((ticker) => ticker.quoteVolumeFloat >= gateMinQuoteVolume)
    .map((ticker) => ({
      ...ticker,
      minQuoteVolume: gateMinQuoteVolume,
      normalizedQuoteVolume: ticker.quoteVolumeFloat / effectiveGateVolumeRatio,
    }));
  const cryptoRanked = mergeProviderInstruments(okxEligible, gateEligible, okxAll)
    .sort((a, b) => b.normalizedQuoteVolume - a.normalizedQuoteVolume)
    .map((ticker, index) => ({ ...ticker, rank: index + 1 }));
  const xyzEligible = xyzAll
    .filter((ticker) => ticker.quoteVolumeFloat >= XYZ_MIN_QUOTE_VOLUME)
    .map((ticker) => ({
      ...ticker,
      minQuoteVolume: XYZ_MIN_QUOTE_VOLUME,
      normalizedQuoteVolume: ticker.quoteVolumeFloat,
    }))
    .sort((a, b) => b.quoteVolumeFloat - a.quoteVolumeFloat)
    .map((ticker, index) => ({ ...ticker, rank: index + 1 }));
  const ranked = [...cryptoRanked, ...xyzEligible];

  return {
    ranked,
    providerMeta: {
      okxListed: okxAll.length,
      okxEligible: okxEligible.length,
      gateListed: gateAll.length,
      gateEligible: gateEligible.length,
      gateExclusive: cryptoRanked.filter((ticker) => ticker.marketProvider === 'gate').length,
      gateVolumeRatio,
      effectiveGateVolumeRatio,
      gateMinQuoteVolume,
      xyzListed: xyzAll.length,
      xyzEligible: xyzEligible.length,
      xyzMinQuoteVolume: XYZ_MIN_QUOTE_VOLUME,
      okxError: okxCoolingDown
        ? `OKX cooling down until ${new Date(Number(options.okxRateLimitUntil || 0)).toISOString()}`
        : okxResult.status === 'rejected' ? String(okxResult.reason) : null,
      okxCoolingDown,
      okxRateLimitUntil: okxCoolingDown ? Number(options.okxRateLimitUntil || 0) : 0,
      gateError: gateCoolingDown
        ? `Gate cooling down until ${new Date(Number(options.gateRateLimitUntil || 0)).toISOString()}`
        : gateResult.status === 'rejected' ? String(gateResult.reason) : null,
      gateCoolingDown,
      gateRateLimitUntil: gateCoolingDown ? Number(options.gateRateLimitUntil || 0) : 0,
      xyzError: xyzResult.status === 'rejected' ? String(xyzResult.reason) : null,
    },
  };
}

function normalizeOkxTickers(tickers) {
  return tickers
    .filter((ticker) => ticker.instId?.endsWith('-USDT-SWAP'))
    .map((ticker) => {
      const last = Number(ticker.last || 0);
      const open24h = Number(ticker.open24h || 0);
      const high24h = Number(ticker.high24h || 0);
      const low24h = Number(ticker.low24h || 0);
      const quoteVolumeFloat = last * Number(ticker.volCcy24h || 0);
      const change24h = open24h ? (last / open24h - 1) * 100 : 0;
      const range24hPosition = high24h > low24h ? (last - low24h) / (high24h - low24h) : 0.5;
      return {
        instId: ticker.instId,
        symbol: symbolFromInstId(ticker.instId),
        marketProvider: 'okx',
        last,
        open24h,
        high24h,
        low24h,
        change24h,
        range24hPosition,
        quoteVolumeFloat,
      };
    })
    .filter(validTicker);
}

function normalizeGateTickers(tickers) {
  return tickers
    .filter((ticker) => ticker.contract?.endsWith('_USDT'))
    .map((ticker) => {
      const last = Number(ticker.last || 0);
      const change24h = Number(ticker.change_percentage || 0);
      const open24h = change24h > -100 ? last / (1 + change24h / 100) : 0;
      const high24h = Number(ticker.high_24h || 0);
      const low24h = Number(ticker.low_24h || 0);
      const range24hPosition = high24h > low24h ? (last - low24h) / (high24h - low24h) : 0.5;
      return {
        instId: ticker.contract,
        symbol: symbolFromInstId(ticker.contract),
        marketProvider: 'gate',
        last,
        open24h,
        high24h,
        low24h,
        change24h,
        range24hPosition,
        quoteVolumeFloat: Number(ticker.volume_24h_quote || ticker.volume_24h_settle || 0),
      };
    })
    .filter(validTicker);
}

function normalizeXyzTickers(payload) {
  const universe = Array.isArray(payload?.[0]?.universe) ? payload[0].universe : [];
  const contexts = Array.isArray(payload?.[1]) ? payload[1] : [];
  return universe
    .map((asset, index) => {
      const context = contexts[index] || {};
      const last = Number(context.markPx || context.midPx || context.oraclePx || 0);
      const open24h = Number(context.prevDayPx || 0);
      const change24h = open24h ? (last / open24h - 1) * 100 : 0;
      return {
        instId: asset.name,
        symbol: symbolFromInstId(asset.name),
        marketProvider: 'xyz',
        last,
        open24h,
        high24h: 0,
        low24h: 0,
        change24h,
        range24hPosition: 0.5,
        quoteVolumeFloat: Number(context.dayNtlVlm || 0),
      };
    })
    .filter(validTicker);
}

function validTicker(ticker) {
  return ticker.symbol
    && Number.isFinite(ticker.last)
    && ticker.last > 0
    && Number.isFinite(ticker.quoteVolumeFloat)
    && ticker.quoteVolumeFloat > 0;
}

function deriveGateVolumeRatio(okxTickers, gateTickers, okxMinQuoteVolume) {
  const gateBySymbol = new Map(gateTickers.map((ticker) => [ticker.symbol, ticker]));
  const ratios = okxTickers
    .filter((ticker) => ticker.quoteVolumeFloat >= okxMinQuoteVolume)
    .map((ticker) => {
      const gateTicker = gateBySymbol.get(ticker.symbol);
      return gateTicker?.quoteVolumeFloat >= 1_000_000
        ? gateTicker.quoteVolumeFloat / ticker.quoteVolumeFloat
        : null;
    })
    .filter((ratio) => Number.isFinite(ratio) && ratio > 0)
    .sort((a, b) => a - b);
  if (ratios.length < 10) return GATE_FALLBACK_VOLUME_RATIO;
  const middle = Math.floor(ratios.length / 2);
  return ratios.length % 2
    ? ratios[middle]
    : (ratios[middle - 1] + ratios[middle]) / 2;
}

function mergeProviderInstruments(okxEligible, gateEligible, okxAll = okxEligible) {
  const okxListedSymbols = new Set(okxAll.map((ticker) => ticker.symbol));
  const gateExclusive = gateEligible.filter((ticker) => !okxListedSymbols.has(ticker.symbol));
  return [...okxEligible, ...gateExclusive];
}

async function tickerPrice(provider, instId) {
  let price;
  if (provider === 'gate') {
    const data = await gate('/api/v4/futures/usdt/tickers', { contract: instId }, 0, 0);
    price = Number(data?.[0]?.last || 0);
  } else if (provider === 'xyz') {
    const ticker = normalizeXyzTickers(await hyperliquidInfo({ type: 'metaAndAssetCtxs', dex: 'xyz' }, 0, 0))
      .find((item) => item.instId === instId);
    price = Number(ticker?.last || 0);
  } else {
    const data = await okx('/api/v5/market/ticker', { instId }, 0, 0);
    price = Number(data?.[0]?.last || 0);
  }
  if (!Number.isFinite(price) || price <= 0) throw new Error(`${provider} ticker price unavailable: ${instId}`);
  return price;
}

async function currentPrices(state) {
  const wantedItems = [...(state.signals || []), ...(state.recentSignals || []), ...(state.positions || [])]
    .filter((item) => item?.instId);
  if (!wantedItems.length) return {};

  const wantedByProvider = {
    okx: new Set(wantedItems.filter((item) => (item.marketProvider || providerFromInstId(item.instId)) === 'okx').map((item) => item.instId)),
    gate: new Set(wantedItems.filter((item) => (item.marketProvider || providerFromInstId(item.instId)) === 'gate').map((item) => item.instId)),
    xyz: new Set(wantedItems.filter((item) => (item.marketProvider || providerFromInstId(item.instId)) === 'xyz').map((item) => item.instId)),
  };
  const requests = [];
  if (wantedByProvider.okx.size) {
    requests.push(okx('/api/v5/market/tickers', { instType: 'SWAP' }).then((tickers) => tickers
      .filter((ticker) => wantedByProvider.okx.has(ticker.instId))
      .map((ticker) => [ticker.instId, {
        instId: ticker.instId,
        symbol: symbolFromInstId(ticker.instId),
        marketProvider: 'okx',
        last: Number(ticker.last || 0),
        timestamp: Number(ticker.ts || Date.now()),
      }])));
  }
  if (wantedByProvider.gate.size) {
    requests.push(gate('/api/v4/futures/usdt/tickers').then((tickers) => tickers
      .filter((ticker) => wantedByProvider.gate.has(ticker.contract))
      .map((ticker) => [ticker.contract, {
        instId: ticker.contract,
        symbol: symbolFromInstId(ticker.contract),
        marketProvider: 'gate',
        last: Number(ticker.last || 0),
        timestamp: Date.now(),
      }])));
  }
  if (wantedByProvider.xyz.size) {
    requests.push(hyperliquidInfo({ type: 'metaAndAssetCtxs', dex: 'xyz' }).then((payload) => normalizeXyzTickers(payload)
      .filter((ticker) => wantedByProvider.xyz.has(ticker.instId))
      .map((ticker) => [ticker.instId, {
        instId: ticker.instId,
        symbol: ticker.symbol,
        marketProvider: 'xyz',
        last: ticker.last,
        timestamp: Date.now(),
      }])));
  }
  const results = await Promise.allSettled(requests);
  return Object.fromEntries(results
    .filter((result) => result.status === 'fulfilled')
    .flatMap((result) => result.value)
    .filter(([, price]) => Number.isFinite(price.last) && price.last > 0));
}

async function marketKlines(provider, instId, interval = '15m', limit = 130) {
  if (provider === 'gate') {
    const rows = await gate('/api/v4/futures/usdt/candlesticks', { contract: instId, interval, limit }, 0, 0);
    return normalizeGateKlines(rows);
  }
  if (provider === 'xyz') {
    const intervalMs = INTERVAL_MS[interval];
    if (!intervalMs) throw new Error(`XYZ unsupported interval: ${interval}`);
    const endTime = Date.now();
    const rows = await hyperliquidInfo({
      type: 'candleSnapshot',
      req: {
        coin: instId,
        interval,
        startTime: endTime - (limit + 1) * intervalMs,
        endTime,
      },
    }, 0, 0);
    return normalizeXyzKlines(rows).slice(-limit);
  }
  // Keep K-line scans to one subrequest each. Retrying dozens of rate-limited
  // symbols in the same invocation can exceed Cloudflare's subrequest cap.
  // OKX 的小時線代號是大寫 '1H'（Gate/Hyperliquid 用 '1h'）
  const rows = await okx('/api/v5/market/history-candles', { instId, bar: interval === '1h' ? '1H' : interval, limit }, 0, 0);
  return rows
    .map((row) => [Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3]), Number(row[4]), Number(row[5])])
    .filter((row) => row.every((value) => Number.isFinite(value)))
    .sort((a, b) => a[0] - b[0]);
}

async function marketKlinesFrom(provider, instId, lastTime, interval = '15m', limit = POSITION_KLINE_LOOKBACK_MAX) {
  const intervalMs = INTERVAL_MS[interval];
  if (!intervalMs) throw new Error(`Unsupported interval: ${interval}`);
  const expectedTime = Math.floor(Number(lastTime) / intervalMs) * intervalMs + intervalMs;
  const latestClosedTime = Math.floor(Date.now() / intervalMs) * intervalMs - intervalMs;
  if (!Number.isFinite(expectedTime) || expectedTime > latestClosedTime) return [];
  const endTime = Math.min(latestClosedTime, expectedTime + (limit - 1) * intervalMs);
  let rows;
  if (provider === 'gate') {
    rows = normalizeGateKlines(await gate('/api/v4/futures/usdt/candlesticks', {
      contract: instId,
      interval,
      from: Math.floor(expectedTime / 1000),
      to: Math.floor(endTime / 1000),
    }, 0, 0));
  } else if (provider === 'xyz') {
    rows = normalizeXyzKlines(await hyperliquidInfo({
      type: 'candleSnapshot',
      req: { coin: instId, interval, startTime: expectedTime, endTime },
    }, 0, 0));
  } else {
    const rawRows = await okx('/api/v5/market/history-candles', {
      instId,
      bar: interval,
      before: expectedTime - 1,
      after: endTime + intervalMs,
      limit,
    }, 0, 0);
    rows = rawRows
      .map((row) => [Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3]), Number(row[4]), Number(row[5])])
      .filter((row) => row.every((value) => Number.isFinite(value)))
      .sort((a, b) => a[0] - b[0]);
  }
  return rows
    .filter((row) => kTime(row) >= expectedTime && kTime(row) <= endTime)
    .slice(0, limit);
}

function normalizeGateKlines(rows) {
  return rows
    .map((row) => [Number(row.t) * 1000, Number(row.o), Number(row.h), Number(row.l), Number(row.c), Number(row.v)])
    .filter((row) => row.every((value) => Number.isFinite(value)))
    .sort((a, b) => a[0] - b[0]);
}

function normalizeXyzKlines(rows) {
  return rows
    .map((row) => [Number(row.t), Number(row.o), Number(row.h), Number(row.l), Number(row.c), Number(row.v)])
    .filter((row) => row.every((value) => Number.isFinite(value)))
    .sort((a, b) => a[0] - b[0]);
}

async function okx(path, params = {}, attempt = 0, maxRetries = OKX_RETRY_DELAYS_MS.length) {
  const url = new URL(path, OKX_API);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }
  const response = await fetch(url.toString(), {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'momentum-trader-claude-runner/1.0',
    },
    cf: { cacheTtl: 0 },
  });
  if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
    await sleep(OKX_RETRY_DELAYS_MS[attempt] || OKX_RETRY_DELAYS_MS.at(-1));
    return okx(path, params, attempt + 1, maxRetries);
  }
  if (!response.ok) throw new Error(`OKX ${path} ${response.status}`);
  const payload = await response.json();
  if (payload.code && payload.code !== '0') throw new Error(`OKX ${path} ${payload.code}: ${payload.msg}`);
  return payload.data || [];
}

async function gate(path, params = {}, attempt = 0, maxRetries = 2) {
  const url = new URL(path, GATE_API);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }
  const response = await fetch(url.toString(), {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'momentum-trader-claude-runner/1.0',
    },
    cf: { cacheTtl: 0 },
  });
  if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
    await sleep(500 * (attempt + 1));
    return gate(path, params, attempt + 1, maxRetries);
  }
  if (!response.ok) throw new Error(`Gate ${path} ${response.status}`);
  return response.json();
}

async function hyperliquidInfo(body, attempt = 0, maxRetries = 2) {
  const response = await fetch(`${HYPERLIQUID_API}/info`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'momentum-trader-claude-runner/1.0',
    },
    body: JSON.stringify(body),
    cf: { cacheTtl: 0 },
  });
  if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
    await sleep(500 * (attempt + 1));
    return hyperliquidInfo(body, attempt + 1, maxRetries);
  }
  if (!response.ok) throw new Error(`XYZ info ${response.status}`);
  return response.json();
}

function scanFailureReason(error) {
  const message = String(error?.message || error || '');
  if ((message.includes('Gate') && message.includes('429')) || message.includes('gate_rate_limit')) return 'gate_rate_limit';
  if (message.includes('OKX') && (message.includes('429') || message.includes('50011'))) return 'okx_rate_limit';
  if (message.includes('XYZ')) return 'xyz_api_error';
  if (message.includes('Too many subrequests')) return 'worker_subrequest_limit';
  return 'other';
}

function evaluateSignal(symbol, instId, rows, quoteVolume, scannedAt, riskOff, cfg) {
  const c = closedKlines(rows);
  if (c.length < 110 || quoteVolume < cfg.minQuoteVolume) return null;
  const price = kClose(c[c.length - 1]);
  const prev1h = kClose(c[c.length - 5]);
  const prev4h = kClose(c[c.length - 17]);
  const prev24h = kClose(c[c.length - 97]);
  const last24h = c.slice(-96);
  const prev24hBars = c.slice(-97, -1);
  const prevHigh = Math.max(...prev24hBars.map(kHigh));
  const prevLow = Math.min(...prev24hBars.map(kLow));
  const momentum1h = pct(prev1h, price) || 0;
  const momentum4h = pct(prev4h, price) || 0;
  const momentum24h = pct(prev24h, price) || 0;
  const position24h = rangePosition(price, last24h.map(kLow), last24h.map(kHigh));
  const distancePrevHigh = pct(prevHigh, price) || 0;
  const distancePrevLow = pct(prevLow, price) || 0;
  const volumeRatio = safeDiv(kVol(c[c.length - 1]), median(c.slice(-5, -1).map(kVol)), 0);
  const atrValue = atrPct(c);
  const ema50 = ema(c.map(kClose), 50);
  const aboveEma = price > ema50;
  const emaSlope = pct(ema(c.slice(0, -8).map(kClose), 50), ema50) || 0;
  const lastBar = c[c.length - 1];
  const marketContext = classifyMarketContext(c, atrValue);
  // 結構位：近 6 小時（24 根 15m）擺動高低點
  const swingLow = Math.min(...c.slice(-24).map(kLow));
  const swingHigh = Math.max(...c.slice(-24).map(kHigh));

  // ══ 多頭分支：上升趨勢（EMA 上方且斜率為正）══
  if (aboveEma && emaSlope >= 0) {
    if (marketContext.isImpulseFollow) {
      // 不追第二棒：impulse 棒高點必須是近 8 根最高，反抽棒頭上有失敗高點不追（7/20 AKE 爆頂後追入案例；主流幣回測零成本）
      if (kHigh(lastBar) < Math.max(...c.slice(-9, -1).map(kHigh))) return null;
      const risk = buildRisk(price, atrValue, 'long', marketContext.impulseLow * 0.995);
      let score = 82;
      const reasons = [
        `24h quote volume ${Math.round(quoteVolume).toLocaleString()} USDT`,
        `fresh 15m volume impulse: +${marketContext.impulseGainPct.toFixed(2)}%, ${marketContext.impulseVolumeRatio.toFixed(2)}x volume`,
        'entry window is limited to the next 15m bar',
      ];
      if (marketContext.impulseGainPct >= 6) score += 6;
      if (marketContext.impulseVolumeRatio >= 10) score += 4;
      if (marketContext.impulseCloseLocation >= 0.70) score += 3;
      score += 4;
      reasons.push('above 50-period EMA with positive slope');
      if (riskOff) {
        score -= 12;
        reasons.push('BTC context risk-off penalty');
      }
      score = Math.round(clamp(score, 0, 100));
      if (score < cfg.minSignalScore) return null;

      const metrics = {
        momentum1h, momentum4h, momentum24h, position24h, distancePrevHigh, volumeRatio,
        atrPct: atrValue, stopPct: risk.stopPct, btcRiskOff: riskOff,
        lastKlineOpenTime: kTime(lastBar), aboveEma, emaSlope,
        marketType: marketContext.marketType,
        impulseAgeBars: marketContext.barsSinceImpulse,
        impulseGainPct: marketContext.impulseGainPct,
        impulseVolumeRatio: marketContext.impulseVolumeRatio,
        impulseRetracePct: marketContext.retracePct,
        isImpulseFollow: true,
      };
      return {
        scannedAt, symbol, instId, score,
        strategyKey: 'volume_breakout_follow',
        strategyLabel: LABELS.volume_breakout_follow,
        side: 'long', entry: price, lastPrice: price,
        stop: risk.stop, tp1: risk.tp1, beTrigger: risk.beTrigger,
        lockTrigger: risk.lockTrigger, lockLevel: risk.lockLevel,
        ...earlyProtectLevels('volume_breakout_follow', price, risk.stopPct, cfg),
        trailPct: risk.trailPct, atrPct: atrValue, quoteVolume, reasons, metrics,
      };
    }

    if (marketContext.hasRecentImpulse && !marketContext.isConfirmedPullback) return null;
    // smbChaseHot：突破成立時放行 smb 追噴出（跳過 1h≥6 通用拒絕與後面的確認），噴出中一成立就進（見 DEFAULT_CFG 註解）
    const smbBreakout = (momentum4h >= 15 && position24h >= 0.80) || (momentum24h >= 20 && distancePrevHigh >= -2);
    const smbHotEntry = cfg.smbChaseHot && smbBreakout;
    if (momentum1h >= 6 && !smbHotEntry) return null;
    if (position24h >= 0.95 && momentum1h > 0) return null;
    if (momentum24h >= 10 && momentum4h < -1 && !marketContext.isConfirmedPullback) return null;
    // 確認K線：最後一根已收盤 15m 必須收紅，避免接刀
    if (kClose(lastBar) <= kOpen(lastBar)) return null;

    const isImpulsePullback = marketContext.isConfirmedPullback;
    // 深度要求：position24h 上限 0.80，排除高位盤整假回檔（回測甜蜜點：PF 1.56 優於 0.70/0.85）
    const isPullback = isImpulsePullback
      || (momentum24h >= 5 && momentum4h >= -1 && momentum1h <= 0.5 && momentum1h >= -3 && position24h >= 0.40 && position24h <= 0.80);
    const risk = buildRisk(price, atrValue, 'long', swingLow * 0.995);
    let score = 10;
    const reasons = [`24h quote volume ${Math.round(quoteVolume).toLocaleString()} USDT`];

    if (momentum4h >= 4 || momentum24h >= 8) { score += 20; reasons.push(`momentum confirmed: 4h ${momentum4h.toFixed(2)}%, 24h ${momentum24h.toFixed(2)}%`); }
    if (momentum4h >= 8) { score += 8; reasons.push(`strong 4h momentum ${momentum4h.toFixed(2)}%`); }
    if (momentum24h >= 15) { score += 8; reasons.push(`strong 24h momentum ${momentum24h.toFixed(2)}%`); }
    if (momentum1h > 0) { score += 5; reasons.push(`1h still positive ${momentum1h.toFixed(2)}%`); }
    if (position24h >= 0.75) { score += 20; reasons.push(`price in top ${(position24h * 100).toFixed(1)}% of 24h range`); }
    if (distancePrevHigh >= -4) { score += 10; reasons.push(`within ${Math.abs(distancePrevHigh).toFixed(2)}% of prior 24h high`); }
    if (distancePrevHigh > 0) { score += cfg.scorePrevHighBreakBonus; reasons.push('breaking prior 24h high'); }
    if (volumeRatio >= 1.5) { score += 20; reasons.push(`15m volume expansion ${volumeRatio.toFixed(2)}x`); }
    if (volumeRatio >= 3) { score += 5; reasons.push('volume expansion is unusually strong'); }
    if (momentum1h <= 18) { score += 10; reasons.push('not a one-candle runaway move'); } else { score -= 15; reasons.push(`1h move ${momentum1h.toFixed(2)}% is overheated`); }
    if (riskOff) { score -= 12; reasons.push('BTC context risk-off penalty'); }
    if (isPullback) { score += 18; reasons.push('healthy pullback in uptrend'); }
    if (isImpulsePullback) {
      score += 14;
      reasons.push(`pump retraced ${marketContext.retracePct.toFixed(1)}% and printed a bullish higher-low confirmation`);
    }
    if (momentum1h >= 4 && position24h >= 0.85) { score -= 14; reasons.push('penalty: chasing the top'); }
    // 極端延伸罰分：24h 低點起漲 60% 以上的高位進場，波動區間遠寬於停損（7/18 AKE 追高案例；60% 門檻對主流幣回測零影響）
    const runup24h = pct(Math.min(...last24h.map(kClose)), price) || 0;
    if (runup24h >= 60) { score -= 15; reasons.push(`extension penalty: +${runup24h.toFixed(1)}% above 24h low`); }
    score += 5;
    reasons.push('above 50-period EMA with positive slope');
    score = Math.round(clamp(score, 0, 100));
    if (score < cfg.minSignalScore) return null;

    const metrics = {
      momentum1h, momentum4h, momentum24h, position24h, distancePrevHigh, volumeRatio,
      atrPct: atrValue, stopPct: risk.stopPct, btcRiskOff: riskOff,
      lastKlineOpenTime: kTime(c[c.length - 1]), aboveEma, emaSlope, isPullback,
      isImpulsePullback,
      marketType: marketContext.marketType,
      impulseAgeBars: marketContext.barsSinceImpulse,
      impulseGainPct: marketContext.impulseGainPct,
      impulseVolumeRatio: marketContext.impulseVolumeRatio,
      impulseRetracePct: marketContext.retracePct,
    };
    const key = strategyKey(metrics);
    // 追價策略硬性擋單：1h 已衝 4% 以上不追
    // strong_momentum_breakout 進場確認（見 DEFAULT_CFG smbConfirmBars 註解）；smbHotEntry(追噴出) 時跳過確認、一成立就進
    if (key === 'strong_momentum_breakout' && !smbHotEntry) {
      if (cfg.smbConfirmBars > 0) {
        // 需突破條件在前一根收盤也成立（1 根確認），取代等 1h<4 的追價擋單
        let smbPrevOk = false;
        if (c.length >= 98) {
          const p1 = kClose(c[c.length - 2]);
          const w1 = c.slice(-97, -1);
          const pos1 = rangePosition(p1, w1.map(kLow), w1.map(kHigh));
          const ph1 = Math.max(...c.slice(-98, -2).map(kHigh));
          const m4_1 = pct(kClose(c[c.length - 18]), p1) || 0;
          const m24_1 = pct(kClose(c[c.length - 98]), p1) || 0;
          const dph1 = pct(ph1, p1) || 0;
          smbPrevOk = (m4_1 >= 15 && pos1 >= 0.80) || (m24_1 >= 20 && dph1 >= -2);
        }
        if (!smbPrevOk) return null;
      } else if (momentum1h >= 4) {
        return null;
      }
    }
    // 餘燼單硬性擋單：量能已縮且 1h 停滯＝買在漲完後的停頓（7/18 SMSN/DRAM 三連停損型態）
    if ((key === 'volume_ignition' || key === 'narrative_momentum') && volumeRatio < 1 && momentum1h < 1) return null;
    // 回檔深度理智帶：太深（>60%）＝趨勢已破（NBIS 型），無條件擋；太淺（<15%）＝才停頓就接刀（USUSDT/BANK 型），
    // 但淺回檔只在高波動（ATR≥2%）小幣才是雜訊接刀，低波動主流幣的淺回檔是真回檔會贏，故淺尾加 ATR 條件。
    // 實盤 33 筆：此帶 -51.4→-5.9 零誤殺；OKX 主流幣回測 158.2 不變（ATR 條件豁免主流幣，見 70-STRATEGY-PLAYBOOK）
    if (key === 'pullback_uptrend') {
      const swingRetr = safeDiv(swingHigh - price, swingHigh - swingLow, 0) * 100;
      if ((swingRetr < 15 && atrValue >= 2) || swingRetr > 60) return null;
    }
    // 放量單專屬窄停損：ATR 門檻已保證標的在動，2% 停損換更高賺賠比
    if (key === 'volume_ignition') { risk.stop = price * 0.98; risk.stopPct = 2; metrics.stopPct = 2; }
    // 回檔/題材單停損上限 4%：贏單 MAE 不超過 3.5%，更寬的停損只稀釋賺賠比
    if ((key === 'pullback_uptrend' || key === 'narrative_momentum') && risk.stopPct > 4) { risk.stop = price * 0.96; risk.stopPct = 4; metrics.stopPct = 4; }
    // 回檔單專屬 +3% 早期保護：浮盈 +3% 後停損拉到 -1%（原 +4%；實盤重放 20 筆停損中 6 筆 MFE 落在 3-4%，降到 +3% 把這批從 -1R 救成 -0.25R，對贏家零影響）
    // 其餘做多策略：以 R 計的早期保護（見 DEFAULT_CFG.earlyProtectR）
    const { earlyTrigger, earlyLevel } = earlyProtectLevels(key, price, risk.stopPct, cfg);
    return { scannedAt, symbol, instId, score, strategyKey: key, strategyLabel: LABELS[key], side: 'long', entry: price, lastPrice: price, stop: risk.stop, tp1: risk.tp1, beTrigger: risk.beTrigger, lockTrigger: risk.lockTrigger, lockLevel: risk.lockLevel, earlyTrigger, earlyLevel, trailPct: risk.trailPct, atrPct: atrValue, quoteVolume, reasons, metrics };
  }

  // ══ 空頭分支：下降趨勢反彈衰竭（EMA 下方且斜率為負）══
  if (!aboveEma && emaSlope < 0) {
    // 空單總開關（見 DEFAULT_CFG.allowShorts）；用 === false 讓沒有此欄位的舊 state 維持原行為
    if (cfg?.allowShorts === false) return null;
    if (momentum1h <= -6) return null;
    if (position24h <= 0.05 && momentum1h < 0) return null;
    if (momentum24h <= -10 && momentum4h > 1) return null;

    const isRallyFade = momentum24h <= -5 && momentum4h <= 1 && momentum1h >= -0.5 && momentum1h <= 3 && position24h >= 0.15 && position24h <= 0.60;
    if (!isRallyFade) return null;
    // 確認K線：最後一根已收盤 15m 必須收綠，確認反彈開始衰竭
    if (kClose(lastBar) >= kOpen(lastBar)) return null;

    const risk = buildRisk(price, atrValue, 'short', swingHigh * 1.005);
    let score = 10;
    const reasons = [`24h quote volume ${Math.round(quoteVolume).toLocaleString()} USDT`];

    if (momentum4h <= -4 || momentum24h <= -8) { score += 20; reasons.push(`downtrend confirmed: 4h ${momentum4h.toFixed(2)}%, 24h ${momentum24h.toFixed(2)}%`); }
    if (momentum4h <= -8) { score += 8; reasons.push(`strong 4h downside ${momentum4h.toFixed(2)}%`); }
    if (momentum24h <= -15) { score += 8; reasons.push(`strong 24h downside ${momentum24h.toFixed(2)}%`); }
    if (momentum1h < 0) { score += 5; reasons.push(`rally already rolling over: 1h ${momentum1h.toFixed(2)}%`); }
    if (position24h <= 0.25) { score += 20; reasons.push(`price in bottom ${(position24h * 100).toFixed(1)}% of 24h range`); }
    if (distancePrevLow <= 4) { score += 10; reasons.push(`within ${Math.abs(distancePrevLow).toFixed(2)}% of prior 24h low`); }
    if (distancePrevLow < 0) { score += 5; reasons.push('breaking prior 24h low'); }
    if (volumeRatio >= 1.5) { score += 20; reasons.push(`15m volume expansion ${volumeRatio.toFixed(2)}x`); }
    if (volumeRatio >= 3) { score += 5; reasons.push('volume expansion is unusually strong'); }
    if (momentum1h >= -18) { score += 10; reasons.push('not a capitulation candle'); } else { score -= 15; reasons.push(`1h move ${momentum1h.toFixed(2)}% is a capitulation, bounce risk`); }
    if (riskOff) { score += 8; reasons.push('BTC risk-off supports shorts'); }
    score += 18;
    reasons.push('rally exhaustion in downtrend');
    score += 5;
    reasons.push('below 50-period EMA with negative slope');
    score = Math.round(clamp(score, 0, 100));
    if (score < cfg.minSignalScore) return null;

    const metrics = { momentum1h, momentum4h, momentum24h, position24h, distancePrevHigh, distancePrevLow, volumeRatio, atrPct: atrValue, stopPct: risk.stopPct, btcRiskOff: riskOff, lastKlineOpenTime: kTime(c[c.length - 1]), aboveEma, emaSlope, isRallyFade };
    return { scannedAt, symbol, instId, score, strategyKey: 'rally_downtrend', strategyLabel: LABELS.rally_downtrend, side: 'short', entry: price, lastPrice: price, stop: risk.stop, tp1: risk.tp1, beTrigger: risk.beTrigger, lockTrigger: risk.lockTrigger, lockLevel: risk.lockLevel, trailPct: risk.trailPct, atrPct: atrValue, quoteVolume, reasons, metrics };
  }

  return null;
}

function recordPositionEvent(position, event) {
  position.events = Array.isArray(position.events) ? position.events : [];
  const time = Number(event.time || Date.now());
  position.events.push({
    id: `${position.id || position.symbol}_${event.type}_${time}_${position.events.length}`,
    type: event.type,
    time,
    price: Number(event.price || 0),
    qtyDelta: Number(event.qtyDelta || 0),
    remainingQty: Number(event.remainingQty ?? position.remainingQty ?? 0),
    stop: Number(event.stop ?? position.stop ?? 0),
    pnl: Number(event.pnl || 0),
    reason: event.reason || '',
    note: event.note || '',
  });
  position.events = position.events.slice(-50);
}

function ensurePositionEvents(position) {
  if (Array.isArray(position.events) && position.events.length) return;
  position.events = [];
  recordPositionEvent(position, {
    type: 'open',
    time: position.entryTime,
    price: position.entry,
    qtyDelta: position.qty,
    remainingQty: position.qty,
    stop: position.originalStop || position.stop,
    note: 'reconstructed',
  });
  let remainingQty = Number(position.qty || 0);
  for (const partial of [...(position.partialExits || [])].sort((a, b) => Number(a.exitTime || 0) - Number(b.exitTime || 0))) {
    const qty = Math.max(0, Number(partial.qty || 0));
    remainingQty = Math.max(0, remainingQty - qty);
    recordPositionEvent(position, {
      type: partial.type === 'tp1' ? 'tp1' : 'partial_exit',
      time: partial.exitTime,
      price: partial.exit,
      qtyDelta: -qty,
      remainingQty,
      stop: position.entry,
      pnl: partial.pnl,
      note: 'reconstructed',
    });
  }
  const reconstructedAt = Number(position.lastTime || position.entryTime || Date.now());
  if (position.side !== 'short' && position.earlyTrigger && Number(position.highest || 0) >= position.earlyTrigger) {
    recordPositionEvent(position, {
      type: 'early_protection',
      time: reconstructedAt,
      price: position.earlyTrigger,
      remainingQty: position.remainingQty,
      stop: position.earlyLevel || position.entry * 0.99,
      note: 'reconstructed',
    });
  }
  const lockTriggered = position.side === 'short'
    ? position.lockTrigger && Number(position.lowest || position.entry) <= position.lockTrigger
    : position.lockTrigger && Number(position.highest || position.entry) >= position.lockTrigger;
  if (lockTriggered) {
    recordPositionEvent(position, {
      type: 'lock_protection',
      time: reconstructedAt,
      price: position.lockTrigger,
      remainingQty: position.remainingQty,
      stop: position.lockLevel || position.entry,
      note: 'reconstructed',
    });
  }
}

function recordProtectionEvents(position, time) {
  position.events = Array.isArray(position.events) ? position.events : [];
  const hasEvent = (type) => position.events.some((event) => event.type === type);
  const high = Number(position.highest || position.entry);
  const low = Number(position.lowest || position.entry);
  if (
    position.side !== 'short'
    && position.earlyTrigger
    && high >= position.earlyTrigger
    && !hasEvent('early_protection')
  ) {
    recordPositionEvent(position, {
      type: 'early_protection',
      time,
      price: position.earlyTrigger,
      remainingQty: position.remainingQty,
      stop: position.earlyLevel || position.entry * 0.99,
    });
  }
  const lockTriggered = position.side === 'short'
    ? position.lockTrigger && low <= position.lockTrigger
    : position.lockTrigger && high >= position.lockTrigger;
  if (lockTriggered && !hasEvent('lock_protection')) {
    recordPositionEvent(position, {
      type: 'lock_protection',
      time,
      price: position.lockTrigger,
      remainingQty: position.remainingQty,
      stop: position.lockLevel || position.entry,
    });
  }
}

function closePosition(state, p, exit, reason, exitTime) {
  const exitPnl = p.side === 'short' ? p.remainingQty * (p.entry - exit) : p.remainingQty * (exit - p.entry);
  const totalPnl = (p.realizedPnl || 0) + exitPnl;
  state.equity += exitPnl;
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  const mfePct = p.side === 'short' ? (p.entry - (p.lowest || p.entry)) / p.entry * 100 : pct(p.entry, p.highest) || 0;
  const maePct = p.side === 'short' ? (p.entry - (p.highest || p.entry)) / p.entry * 100 : pct(p.entry, p.lowest) || 0;
  recordPositionEvent(p, {
    type: 'close',
    time: exitTime,
    price: exit,
    qtyDelta: -Number(p.remainingQty || 0),
    remainingQty: 0,
    stop: effectiveStopFor(p),
    pnl: exitPnl,
    reason,
  });
  state.trades.unshift({ symbol: p.symbol, instId: p.instId, marketProvider: p.marketProvider || providerFromInstId(p.instId), strategyKey: p.strategyKey, strategyLabel: p.strategyLabel, side: p.side || 'long', entryTime: p.entryTime, exitTime, entry: p.entry, exit, qty: p.qty, pnl: totalPnl, rMultiple: safeDiv(totalPnl, p.riskUsdt, 0), reason, mfePct, maePct, score: p.score, partialExits: p.partialExits || [], events: p.events || [] });
  state.equityCurve.push({ timeMs: exitTime, equity: state.equity, drawdownPct: safeDiv(state.peakEquity - state.equity, state.peakEquity, 0) * 100 });
  state.consecutiveLosses = totalPnl < 0 ? state.consecutiveLosses + 1 : 0;
  // 滑動窗口連損暫停：6h 內 ≥3 筆虧損出場才暫停（含本筆），暫停中繼續虧會延長；
  // 連續計數會被 be_stop 小贏重置，7/18 因此吞了 3+4 筆滿停損（回測 vC5 驗證優於連續計數）
  if (totalPnl < 0) {
    const lossWindowMs = 6 * 60 * 60 * 1000;
    const recentLosses = (state.trades || []).filter((t) => t.pnl < 0 && exitTime - t.exitTime <= lossWindowMs).length;
    if (recentLosses >= 3) state.pausedUntil = Math.max(Number(state.pausedUntil || 0), exitTime + lossWindowMs);
  }
  const stopPct = Number(state.cfg?.equityStopDrawdownPct || 0);
  if (stopPct > 0 && safeDiv(state.peakEquity - state.equity, state.peakEquity, 0) >= stopPct / 100) state.running = false;
}

function takeBreakEvenPartial(state, p, exitTime) {
  if (!p.bePartialEnabled || p.bePartialDone || p.tp1Done || !p.beTrigger) return false;
  const triggered = p.side === 'short'
    ? (p.lowest || p.entry) <= p.beTrigger
    : (p.highest || p.entry) >= p.beTrigger;
  if (!triggered) return false;

  // 保本分批比例 25%（原 50%）：+8% 減倉是純犧牲上檔，保護來自停損拉保本；50→35→25→0 回測單調遞增（L2 消融），取 25% 保留機制待下窗口再驗
  const closeQty = p.remainingQty * 0.25;
  const partialPnl = p.side === 'short'
    ? closeQty * (p.entry - p.beTrigger)
    : closeQty * (p.beTrigger - p.entry);
  state.equity += partialPnl;
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  p.realizedPnl = (p.realizedPnl || 0) + partialPnl;
  p.remainingQty -= closeQty;
  p.bePartialDone = true;
  p.stop = p.entry;
  p.partialExits = p.partialExits || [];
  p.partialExits.push({ type: 'be_partial', exitTime, exit: p.beTrigger, qty: closeQty, pnl: partialPnl });
  recordPositionEvent(p, {
    type: 'partial_exit',
    time: exitTime,
    price: p.beTrigger,
    qtyDelta: -closeQty,
    remainingQty: p.remainingQty,
    stop: p.stop,
    pnl: partialPnl,
  });
  return true;
}

function takeTP1(state, p, exitTime) {
  const sellQty = p.remainingQty * 0.5;
  const tpPnl = p.side === 'short' ? sellQty * (p.entry - p.tp1) : sellQty * (p.tp1 - p.entry);
  state.equity += tpPnl;
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  p.realizedPnl = (p.realizedPnl || 0) + tpPnl;
  p.remainingQty -= sellQty;
  p.tp1Done = true;
  p.stop = p.entry;
  p.partialExits = p.partialExits || [];
  p.partialExits.push({ type: 'tp1', exitTime, exit: p.tp1, qty: sellQty, pnl: tpPnl });
  recordPositionEvent(p, {
    type: 'tp1',
    time: exitTime,
    price: p.tp1,
    qtyDelta: -sellQty,
    remainingQty: p.remainingQty,
    stop: p.stop,
    pnl: tpPnl,
  });
}

async function notifyNewPosition(env, position, state) {
  const message = positionNotificationText(position);
  const createdAt = Date.now();
  const payload = { type: 'new_position', position, equity: state.equity };
  const queueMessage = {
    id: `notification_${position.id}`,
    type: 'new_position',
    symbol: position.symbol,
    positionId: position.id,
    createdAt,
    text: message,
    payload,
  };
  let result;
  const configured = configuredNotificationChannels(env);
  if (env.NOTIFICATION_QUEUE && configured > 0) {
    try {
      await env.NOTIFICATION_QUEUE.send(queueMessage);
      result = { configured, sent: 0, queued: true, attempts: [], failures: [] };
    } catch (error) {
      result = await sendNotification(env, message, payload);
      result.queueError = String(error);
    }
  } else {
    result = await sendNotification(env, message, payload);
  }
  const record = {
    type: 'new_position',
    symbol: position.symbol,
    positionId: position.id,
    createdAt,
    pending: result.configured > 0 && result.sent === 0 && !result.queued,
    ...result,
  };
  storeNotificationRecord(state, record);
  if (record.pending) queuePositionNotification(state, position, message, record.createdAt);
  return result;
}

function positionNotificationText(position) {
  const sideText = position.side === 'short' ? '空單' : '多單';
  const providerText = position.marketProvider === 'gate'
    ? 'Gate'
    : position.marketProvider === 'xyz'
      ? 'XYZ'
      : 'OKX';
  const reasons = (position.reasons || []).slice(0, 3).join('\n- ');
  return [
    `新模擬單：${position.symbol} ${sideText}`,
    `來源：${providerText}`,
    `策略：${position.strategyLabel || position.strategyKey}`,
    `分數：${position.score}`,
    `進場：${fmtNumber(position.entry, 8)}`,
    `停損：${fmtNumber(position.stop, 8)}`,
    `TP1：${fmtNumber(position.tp1, 8)}`,
    `風險：${fmtNumber(position.riskUsdt, 2)} U`,
    reasons ? `理由：\n- ${reasons}` : '',
    `時間：${new Date(position.entryTime).toISOString()}`,
  ].filter(Boolean).join('\n');
}

function queuePositionNotification(state, position, text, createdAt) {
  const pending = {
    id: `notification_${position.id}`,
    type: 'new_position',
    symbol: position.symbol,
    positionId: position.id,
    createdAt,
    text,
    payload: { type: 'new_position', position, equity: state.equity },
    deliveryCycles: 0,
  };
  state.pendingNotifications = [
    pending,
    ...(state.pendingNotifications || []).filter((item) => item.positionId !== position.id),
  ].slice(0, 20);
}

function recoverLastFailedNotification(state) {
  const last = state.lastNotification;
  if (!last || last.type !== 'new_position' || last.sent !== 0 || last.queued || Number(last.deliveryCycles || 0) >= 12) return;
  if ((state.pendingNotifications || []).some((item) => item.positionId === last.positionId)) return;
  const position = (state.positions || []).find((item) => item.id === last.positionId);
  if (position) queuePositionNotification(state, position, positionNotificationText(position), last.createdAt || Date.now());
}

function storeNotificationRecord(state, record) {
  state.lastNotification = record;
  state.notificationLog = [
    record,
    ...(state.notificationLog || []).filter((item) => item.positionId !== record.positionId),
  ].slice(0, 100);
}

async function flushPendingNotifications(state, env) {
  const pending = state.pendingNotifications || [];
  if (!pending.length) return false;

  const remaining = [];
  for (const item of pending.slice(0, 2)) {
    const result = await sendNotification(env, item.text, item.payload);
    const deliveryCycles = Number(item.deliveryCycles || 0) + 1;
    const record = {
      type: item.type,
      symbol: item.symbol,
      positionId: item.positionId,
      createdAt: item.createdAt,
      retriedAt: Date.now(),
      deliveryCycles,
      pending: result.configured > 0 && result.sent === 0 && deliveryCycles < 12,
      ...result,
    };
    storeNotificationRecord(state, record);
    if (record.pending) remaining.push({ ...item, deliveryCycles });
  }
  state.pendingNotifications = [...remaining, ...pending.slice(2)].slice(0, 20);
  return true;
}

async function handleNotificationQueue(batch, env) {
  for (const message of batch.messages) {
    const item = message.body || {};
    const result = await sendNotification(env, item.text || '', item.payload || {});
    const delivered = result.sent > 0 || result.configured === 0;
    const record = {
      type: item.type || 'new_position',
      symbol: item.symbol,
      positionId: item.positionId,
      createdAt: item.createdAt || Date.now(),
      updatedAt: Date.now(),
      queueAttempts: message.attempts,
      queued: !delivered,
      pending: false,
      ...result,
    };
    if (item.type === 'new_position') await saveNotificationStatus(env, record);
    if (delivered) {
      message.ack();
    } else {
      message.retry({ delaySeconds: 60 });
    }
  }
}

async function handleNotificationDeadLetters(batch, env) {
  for (const message of batch.messages) {
    const item = message.body || {};
    if (item.type === 'new_position') {
      await saveNotificationStatus(env, {
        type: item.type,
        symbol: item.symbol,
        positionId: item.positionId,
        createdAt: item.createdAt || Date.now(),
        updatedAt: Date.now(),
        queueAttempts: message.attempts,
        configured: configuredNotificationChannels(env),
        sent: 0,
        queued: false,
        pending: true,
        attempts: [],
        failures: [{ channel: 'queue', error: 'Queue retries exhausted; message moved to the dead-letter queue.' }],
      });
    }
    message.ack();
  }
}

async function saveNotificationStatus(env, record) {
  await env.PAPER_STATE.put(NOTIFICATION_STATUS_KEY, JSON.stringify(record));
}

function configuredNotificationChannels(env) {
  return Number(Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)) +
    Number(Boolean(env.DISCORD_WEBHOOK_URL)) +
    Number(Boolean(env.NOTIFY_WEBHOOK_URL));
}

async function sendNotification(env, text, payload = {}) {
  const tasks = [];

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    tasks.push({
      channel: 'telegram',
      send: () => sendTelegramNotification(env, text, payload),
    });
  }

  if (env.DISCORD_WEBHOOK_URL) {
    tasks.push({
      channel: 'discord',
      send: () => fetch(env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
      }),
    });
  }

  if (env.NOTIFY_WEBHOOK_URL) {
    tasks.push({
      channel: 'webhook',
      send: () => fetch(env.NOTIFY_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, ...payload }),
      }),
    });
  }

  if (!tasks.length) return { configured: 0, sent: 0, failures: [] };

  const results = await Promise.all(tasks.map(sendNotificationWithRetry));
  const failures = results.filter((result) => !result.ok);
  return {
    configured: tasks.length,
    sent: tasks.length - failures.length,
    attempts: results.map(({ channel, attempts }) => ({ channel, attempts })),
    failures: failures.map(({ channel, attempts, status, error, body }) => ({ channel, attempts, status, error, body })),
    warnings: results.filter((result) => result.warning).map(({ channel, warning }) => ({ channel, ...warning })),
  };
}

async function sendTelegramNotification(env, text, payload) {
  const sendResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
      disable_web_page_preview: true,
    }),
  });
  if (!sendResponse.ok || payload.type !== 'new_position') return sendResponse;

  let sentMessage;
  try {
    sentMessage = await sendResponse.json();
  } catch (error) {
    return { ok: true, warning: { action: 'pin', error: `Telegram send response was not JSON: ${error}` } };
  }

  const messageId = sentMessage?.result?.message_id;
  if (!messageId) {
    return { ok: true, warning: { action: 'pin', error: 'Telegram send response did not include message_id.' } };
  }

  const pinResult = await pinTelegramMessage(env, messageId);
  if (!pinResult.ok) {
    console.warn('telegram pin failed', pinResult);
    return { ok: true, warning: { action: 'pin', ...pinResult } };
  }
  return { ok: true };
}

async function pinTelegramMessage(env, messageId) {
  const maxAttempts = 3;
  let lastFailure = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/pinChatMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: env.TELEGRAM_CHAT_ID,
          message_id: messageId,
          disable_notification: true,
        }),
      });
      if (response.ok) return { ok: true, attempts: attempt };

      const body = (await response.text().catch(() => '')).slice(0, 500);
      lastFailure = { ok: false, attempts: attempt, status: response.status, body };
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      lastFailure = { ok: false, attempts: attempt, error: String(error) };
      if (lastFailure.error.includes('Too many subrequests')) break;
    }

    if (attempt < maxAttempts) await sleep(500 * (2 ** (attempt - 1)));
  }

  return lastFailure || { ok: false, attempts: 0, error: 'Telegram pin failed without a response.' };
}

async function sendNotificationWithRetry(task) {
  const maxAttempts = 3;
  let lastFailure = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await task.send();
      if (response.ok) return { ok: true, channel: task.channel, attempts: attempt, warning: response.warning };

      const body = (await response.text().catch(() => '')).slice(0, 500);
      lastFailure = { ok: false, channel: task.channel, attempts: attempt, status: response.status, body };
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      lastFailure = { ok: false, channel: task.channel, attempts: attempt, error: String(error) };
      if (lastFailure.error.includes('Too many subrequests')) break;
    }

    if (attempt < maxAttempts) await sleep(500 * (2 ** (attempt - 1)));
  }

  console.warn('notification failed', task.channel, lastFailure);
  return lastFailure;
}

// 獲利目標以 R（＝停損寬度）計價，不是固定 %。
// 舊版寫死 tp1/be/lockTrigger/lockLevel = entry*1.20/1.08/1.15/1.05，等於在 3% 停損上是
// 6.7R/2.7R/5.0R/1.7R、在 10% 停損上只剩 2.0R/0.8R/1.5R/0.5R——同一組數字在不同標的
// 代表完全不同的報酬比，寬停損標的的上檔被結構性壓縮（見 90-POSTMORTEM-2026-08 §3.2：
// lock_stop 平均 R 1.52→0.58、9-11% 停損那桶 55 筆淨賺 $1）。
// 下面維持舊版 20:8:15:5 的相對結構不變，只把計價單位換成 R，以 beTrigger = 1.8R 為錨
// （1.9R 以上會把 12% 權益熔斷帶進場，見回測掃描）。
// 回退方式：把這四個乘數換回 1.20/1.08/1.15/1.05 的固定 % 寫法（兩檔都要）。
function buildRisk(entry, atrValue, side = 'long', structStop = null) {
  const atrStopPct = Math.max(3, Math.min(8, 1.2 * atrValue));
  const trailPct = Math.max(8, 1.5 * atrValue);
  const R = { tp1: 4.5, be: 1.8, lockTrigger: 3.375, lockLevel: 1.125 };
  if (side === 'short') {
    // 結構停損：放在近期擺動高點上方，取較寬者，寬度上限 10%
    let stop = entry * (1 + atrStopPct / 100);
    if (structStop && structStop > stop) stop = Math.min(structStop, entry * 1.10);
    const stopPct = (stop / entry - 1) * 100;
    return { stop, tp1: entry * (1 - R.tp1 * stopPct / 100), beTrigger: entry * (1 - R.be * stopPct / 100), lockTrigger: entry * (1 - R.lockTrigger * stopPct / 100), lockLevel: entry * (1 - R.lockLevel * stopPct / 100), trailPct, stopPct };
  }
  // 結構停損：放在近期擺動低點下方，取較寬者，寬度上限 10%
  let stop = entry * (1 - atrStopPct / 100);
  if (structStop && structStop < stop) stop = Math.max(structStop, entry * 0.90);
  const stopPct = (1 - stop / entry) * 100;
  return { stop, tp1: entry * (1 + R.tp1 * stopPct / 100), beTrigger: entry * (1 + R.be * stopPct / 100), lockTrigger: entry * (1 + R.lockTrigger * stopPct / 100), lockLevel: entry * (1 + R.lockLevel * stopPct / 100), trailPct, stopPct };
}

// 早期保護價位（見 DEFAULT_CFG.earlyProtectR 註解）。只給做多；stopPct 必須是覆寫後的實際停損寬度。
function earlyProtectLevels(strategyKey, entry, stopPct, cfg) {
  if (strategyKey === 'pullback_uptrend') return { earlyTrigger: entry * 1.03, earlyLevel: entry * 0.99 };
  const r = Number(cfg?.earlyProtectR || 0);
  if (!(r > 0) || !(stopPct > 0)) return { earlyTrigger: undefined, earlyLevel: undefined };
  return { earlyTrigger: entry * (1 + r * stopPct / 100), earlyLevel: entry * (1 - Number(cfg.earlyProtectLevelR || 0) * stopPct / 100) };
}

function effectiveStopFor(p) {
  if (p.side === 'short') {
    const low = p.lowest || p.entry;
    if (p.tp1Done) return Math.min(p.lockLevel || p.entry, low * (1 + p.trailPct / 100));
    if (p.lockTrigger && low <= p.lockTrigger) return Math.min(p.stop, p.lockLevel || p.entry);
    if (p.beTrigger && low <= p.beTrigger) return Math.min(p.stop, p.entry);
    return p.stop;
  }
  const high = p.highest || p.entry;
  if (p.tp1Done) return Math.max(p.lockLevel || p.entry, high * (1 - p.trailPct / 100));
  if (p.lockTrigger && high >= p.lockTrigger) return Math.max(p.stop, p.lockLevel || p.entry);
  if (p.beTrigger && high >= p.beTrigger) return Math.max(p.stop, p.entry);
  if (p.earlyTrigger && high >= p.earlyTrigger) return Math.max(p.stop, p.earlyLevel || p.entry * 0.99);
  return p.stop;
}

function stopReasonFor(p) {
  if (p.tp1Done) return 'trail_stop';
  if (p.side === 'short') {
    const low = p.lowest || p.entry;
    if (p.lockTrigger && low <= p.lockTrigger) return 'lock_stop';
    if (p.beTrigger && low <= p.beTrigger) return 'be_stop';
    return 'stop';
  }
  const high = p.highest || p.entry;
  if (p.lockTrigger && high >= p.lockTrigger) return 'lock_stop';
  if (p.beTrigger && high >= p.beTrigger) return 'be_stop';
  if (p.earlyTrigger && high >= p.earlyTrigger) return 'early_stop';
  return 'stop';
}

function stopAtBarOpen(p, high, low) {
  const price = effectiveStopFor(p);
  const touched = p.side === 'short' ? high >= price : low <= price;
  return touched ? { price, reason: stopReasonFor(p) } : null;
}

function positionSize(equity, entry, stop, cfg) {
  const riskUsdt = equity * cfg.riskPerTrade;
  const perUnitRisk = Math.max(Math.abs(entry - stop), entry * 0.001);
  return { qty: riskUsdt / perUnitRisk, riskUsdt };
}

function closedKlines(rows) {
  if (!rows.length) return [];
  const currentOpen = Math.floor(Date.now() / INTERVAL_MS['15m']) * INTERVAL_MS['15m'];
  return Number(rows[rows.length - 1][0]) >= currentOpen ? rows.slice(0, -1) : rows.slice();
}

function positionKlineLimit(position) {
  const lastTime = Number(position?.lastTime || position?.entryTime || 0);
  if (!lastTime) return POSITION_KLINE_LOOKBACK_MAX;
  const missingBars = Math.ceil(Math.max(0, Date.now() - lastTime) / INTERVAL_MS['15m']);
  return clamp(missingBars + 4, POSITION_KLINE_LOOKBACK_MIN, POSITION_KLINE_LOOKBACK_MAX);
}

function positionNeedsAnchoredRecovery(position, now = Date.now()) {
  const lastTime = Number(position?.lastTime || position?.entryTime || 0);
  if (!lastTime) return true;
  const missingBars = Math.ceil(Math.max(0, now - lastTime) / INTERVAL_MS['15m']);
  return missingBars + 4 > POSITION_KLINE_LOOKBACK_MAX;
}

function positionTrailingGap(position, now = Date.now()) {
  const intervalMs = INTERVAL_MS['15m'];
  const lastTime = Number(position?.lastTime || position?.entryTime || 0);
  const latestClosedTime = Math.floor(now / intervalMs) * intervalMs - intervalMs;
  const expectedTime = Math.floor(lastTime / intervalMs) * intervalMs + intervalMs;
  if (!lastTime || expectedTime > latestClosedTime) return null;
  return {
    lastTime,
    expectedTime,
    firstAvailableTime: null,
    missingBars: Math.floor((latestClosedTime - expectedTime) / intervalMs) + 1,
  };
}

function positionKlinesAfter(position, rows, now = Date.now(), options = null) {
  const lastTime = Number(position?.lastTime || position?.entryTime || 0);
  const pendingRows = rows.filter((row, index) => (
    kTime(row) > lastTime && (!index || kTime(row) !== kTime(rows[index - 1]))
  ));
  if (!lastTime) return pendingRows;

  const intervalMs = INTERVAL_MS['15m'];
  const expectedTime = Math.floor(lastTime / intervalMs) * intervalMs + intervalMs;
  const latestClosedTime = Math.floor(now / intervalMs) * intervalMs - intervalMs;
  const firstMismatch = pendingRows.find((row, index) => kTime(row) !== expectedTime + index * intervalMs);
  const trailingGap = !options?.allowTrailingGap
    && pendingRows.length
    && kTime(pendingRows[pendingRows.length - 1]) < latestClosedTime;
  if (expectedTime <= latestClosedTime && (!pendingRows.length || firstMismatch || trailingGap)) {
    const firstAvailableTime = firstMismatch ? kTime(firstMismatch) : null;
    const mismatchIndex = firstMismatch ? pendingRows.indexOf(firstMismatch) : pendingRows.length;
    const missingStartTime = expectedTime + mismatchIndex * intervalMs;
    const missingEndTime = firstAvailableTime ? firstAvailableTime - intervalMs : latestClosedTime;
    const missingBars = Math.floor((missingEndTime - missingStartTime) / intervalMs) + 1;
    const error = new Error(
      `position_history_gap: expected ${new Date(missingStartTime).toISOString()}, `
      + `first available ${firstAvailableTime ? new Date(firstAvailableTime).toISOString() : 'none'}`,
    );
    error.code = 'position_history_gap';
    error.details = { lastTime, expectedTime: missingStartTime, firstAvailableTime, missingBars };
    throw error;
  }
  return pendingRows;
}

function atrPct(rows, period = 14) {
  if (rows.length < period + 1) return 4;
  const sub = rows.slice(-(period + 1));
  const trs = [];
  for (let i = 1; i < sub.length; i++) {
    const prevClose = kClose(sub[i - 1]);
    trs.push(Math.max(kHigh(sub[i]) - kLow(sub[i]), Math.abs(kHigh(sub[i]) - prevClose), Math.abs(kLow(sub[i]) - prevClose)));
  }
  return safeDiv(mean(trs), kClose(rows[rows.length - 1]), 0.04) * 100;
}

function btcRiskOff(rows) {
  const c = closedKlines(rows);
  if (c.length < 17) return false;
  const last = kClose(c[c.length - 1]);
  const oneH = pct(kClose(c[c.length - 5]), last) || 0;
  const fourH = pct(kClose(c[c.length - 17]), last) || 0;
  return oneH <= -1.5 && fourH <= -3;
}

function classifyMarketContext(rows, atrValue) {
  const lastIndex = rows.length - 1;
  const firstIndex = Math.max(8, lastIndex - 48);
  let impulse = null;

  for (let i = firstIndex; i <= lastIndex; i++) {
    const priorVolumes = rows.slice(i - 8, i).map(kVol);
    const baseVolume = median(priorVolumes);
    const open = kOpen(rows[i]);
    const high = kHigh(rows[i]);
    const low = kLow(rows[i]);
    const close = kClose(rows[i]);
    const gainPct = pct(open, close) || 0;
    const rangePct = pct(open, high) || 0;
    const volumeRatio = safeDiv(kVol(rows[i]), baseVolume, 0);
    const closeLocation = safeDiv(close - low, high - low, 0.5);
    const minImpulseRange = Math.max(5, atrValue * 1.5);

    if (gainPct >= 4 && rangePct >= minImpulseRange && volumeRatio >= 5 && closeLocation >= 0.50) {
      impulse = { index: i, gainPct, volumeRatio, closeLocation, low };
    }
  }

  if (!impulse) {
    return {
      marketType: 'normal_trend',
      hasRecentImpulse: false,
      isImpulseFollow: false,
      isConfirmedPullback: false,
      barsSinceImpulse: null,
      impulseGainPct: null,
      impulseVolumeRatio: null,
      impulseCloseLocation: null,
      impulseLow: null,
      retracePct: null,
    };
  }

  const barsSinceImpulse = lastIndex - impulse.index;
  const baseStart = Math.max(0, impulse.index - 8);
  const impulseBase = Math.min(...rows.slice(baseStart, impulse.index + 1).map(kLow));
  const impulseHigh = Math.max(...rows.slice(impulse.index).map(kHigh));
  const currentClose = kClose(rows[lastIndex]);
  const impulseRange = impulseHigh - impulseBase;
  const retracePct = clamp(safeDiv(impulseHigh - currentClose, impulseRange, 0) * 100, 0, 100);
  const previousBar = rows[lastIndex - 1];
  const lastBar = rows[lastIndex];
  const bullishHigherLow = barsSinceImpulse > 0
    && kClose(lastBar) > kOpen(lastBar)
    && kLow(lastBar) > kLow(previousBar)
    && kClose(lastBar) > kClose(previousBar);
  const isConfirmedPullback = barsSinceImpulse > 0
    && retracePct >= 35
    && retracePct <= 60
    && bullishHigherLow;

  let marketType = 'pump_exhaustion';
  if (barsSinceImpulse === 0) marketType = 'volume_impulse';
  else if (retracePct < 35) marketType = 'high_range_consolidation';
  else if (retracePct <= 60) marketType = isConfirmedPullback ? 'confirmed_pump_pullback' : 'pump_pullback_wait';

  return {
    marketType,
    hasRecentImpulse: true,
    isImpulseFollow: barsSinceImpulse === 0,
    isConfirmedPullback,
    barsSinceImpulse,
    impulseGainPct: impulse.gainPct,
    impulseVolumeRatio: impulse.volumeRatio,
    impulseCloseLocation: impulse.closeLocation,
    impulseLow: impulse.low,
    retracePct,
  };
}

function strategyKey(m) {
  if (m.isImpulsePullback) return 'impulse_pullback_reclaim';
  if (m.isPullback) return 'pullback_uptrend';
  if ((m.momentum4h >= 15 && m.position24h >= 0.80) || (m.momentum24h >= 20 && m.distancePrevHigh >= -2)) return 'strong_momentum_breakout';
  if (m.momentum24h >= 8 && m.position24h >= 0.75 && m.position24h < 0.92 && m.momentum4h >= -3 && m.momentum4h <= 8) return 'high_range_continuation';
  // ATR 門檻：擋掉低波動標的（美股代幣隔夜死水）的單根量能假觸發
  if (m.volumeRatio >= 2 && m.position24h >= 0.65 && m.momentum1h > -1 && m.atrPct >= 0.8) return 'volume_ignition';
  return 'narrative_momentum';
}

function sideForStrategy(key) {
  return STRATEGY_SIDES[key] || 'long';
}

function symbolFromInstId(instId) {
  const provider = providerFromInstId(instId);
  if (provider === 'xyz') {
    return String(instId).replace(/^xyz:/, '');
  }
  if (provider === 'gate') {
    return instId.slice(0, -'_USDT'.length).replaceAll('_', '') + 'USDT';
  }
  return instId.replace('-USDT-SWAP', 'USDT').replaceAll('-', '');
}

// 跨市場同資產識別：DRAM(xyz) 與 DRAMUSDT(gate) 是同一標的，去掉 USDT 後綴比對，
// 防止同一資產在多個市場重複開倉（7/18 DRAM 雙倉雙停損 -24 案例）。
// 後綴比對抓不到的「不同代號同一資產」用別名表歸一；觀察到新別名對就加在這裡
// （判準：同一家公司/同一資產，計價單位可以不同；WTI 的 CL 與 BRENTOIL 是不同資產，不併）
const SYMBOL_ALIASES = {
  SMSN: 'SAMSUNG', // 三星：xyz SMSN vs gate/okx SAMSUNG
  SKHY: 'SKHYNIX', // SK 海力士美股掛牌（~165）：xyz SKHY vs okx SKHY-USDT-SWAP
  SKHX: 'SKHYNIX', // SK 海力士韓股掛牌（~1400）：xyz SKHX vs okx SKHYNIX-USDT-SWAP
};
function baseAsset(symbol) {
  const s = String(symbol || '').toUpperCase();
  const base = s.endsWith('USDT') ? s.slice(0, -4) : s;
  return SYMBOL_ALIASES[base] || base || s;
}

function providerFromInstId(instId) {
  if (String(instId || '').startsWith('xyz:')) return 'xyz';
  return String(instId || '').endsWith('_USDT') ? 'gate' : 'okx';
}

function instIdFromSymbol(symbol, provider = 'okx') {
  if (provider === 'xyz') return `xyz:${String(symbol).replace(/^xyz:/i, '')}`;
  const base = symbol.replace(/USDT$/, '');
  return provider === 'gate' ? `${base}_USDT` : `${base}-USDT-SWAP`;
}

function anomalyScore(ticker, previous) {
  const positiveChange = Math.max(0, ticker.change24h || 0);
  const rangePressure = Math.max(0, (ticker.range24hPosition || 0.5) - 0.65) * 100;
  const rankJump = previous?.rank ? Math.max(0, previous.rank - ticker.rank) : 0;
  const quoteVolumeGrowthPct = previous?.quoteVolumeFloat
    ? Math.max(0, (ticker.quoteVolumeFloat / previous.quoteVolumeFloat - 1) * 100)
    : 0;
  const liquidityWeight = Math.max(0, Math.log10(Math.max(ticker.normalizedQuoteVolume || ticker.quoteVolumeFloat, 1) / 1_000_000));
  // 短期動能：與上次 snapshot 相比的即時價格漲幅。剛起漲的幣 24h 漲幅還沒累積，
  // 但此項馬上反映，讓新鮮突破更快插進 anomaly 掃描優先層（純計算、不增 subrequest）。
  const recentMovePct = previous?.last ? Math.max(0, (ticker.last / previous.last - 1) * 100) : 0;

  return positiveChange * 2
    + rangePressure * 1.2
    + Math.min(rankJump, 50) * 1.5
    + Math.min(quoteVolumeGrowthPct, 250) * 0.35
    + Math.min(recentMovePct, 30) * 4
    + liquidityWeight * 2;
}

function buildTickerSnapshot(ranked, providerMeta = {}) {
  const items = {};
  for (const ticker of ranked.slice(0, 240)) {
    items[ticker.instId] = {
      rank: ticker.rank,
      symbol: ticker.symbol,
      marketProvider: ticker.marketProvider,
      minQuoteVolume: ticker.minQuoteVolume,
      normalizedQuoteVolume: ticker.normalizedQuoteVolume,
      last: ticker.last,
      change24h: ticker.change24h,
      range24hPosition: ticker.range24hPosition,
      quoteVolumeFloat: ticker.quoteVolumeFloat,
    };
  }
  return { savedAt: Date.now(), providerMeta, items };
}

function rankedFromTickerSnapshot(snapshot, cfg, now = Date.now()) {
  const savedAt = Number(snapshot?.savedAt || 0);
  if (!savedAt || now - savedAt > TICKER_SNAPSHOT_MAX_AGE_MS || !snapshot?.items) return [];
  return Object.entries(snapshot.items)
    .map(([instId, ticker]) => ({
      instId,
      symbol: ticker.symbol || symbolFromInstId(instId),
      marketProvider: ticker.marketProvider || providerFromInstId(instId),
      last: Number(ticker.last || 0),
      change24h: Number(ticker.change24h || 0),
      range24hPosition: Number(ticker.range24hPosition ?? 0.5),
      quoteVolumeFloat: Number(ticker.quoteVolumeFloat || 0),
      minQuoteVolume: Number(ticker.minQuoteVolume || (
        (ticker.marketProvider || providerFromInstId(instId)) === 'gate'
          ? snapshot.providerMeta?.gateMinQuoteVolume || GATE_MIN_QUOTE_VOLUME
          : (ticker.marketProvider || providerFromInstId(instId)) === 'xyz'
            ? snapshot.providerMeta?.xyzMinQuoteVolume || XYZ_MIN_QUOTE_VOLUME
            : cfg.minQuoteVolume
      )),
      normalizedQuoteVolume: Number(ticker.normalizedQuoteVolume || ticker.quoteVolumeFloat || 0),
      rank: Number(ticker.rank || 0),
    }))
    .filter((ticker) => (
      ticker.marketProvider === 'gate'
        ? ticker.quoteVolumeFloat >= Number(snapshot.providerMeta?.gateMinQuoteVolume || GATE_MIN_QUOTE_VOLUME)
        : ticker.marketProvider === 'xyz'
          ? ticker.quoteVolumeFloat >= Number(snapshot.providerMeta?.xyzMinQuoteVolume || XYZ_MIN_QUOTE_VOLUME)
          : ticker.quoteVolumeFloat >= cfg.minQuoteVolume
    ))
    .sort((a, b) => a.rank - b.rank || b.quoteVolumeFloat - a.quoteVolumeFloat);
}

function rotatingSlice(items, cursor, size) {
  if (!items.length || !size) return [];
  const out = [];
  for (let i = 0; i < Math.min(size, items.length); i++) {
    out.push(items[(cursor + i) % items.length]);
  }
  return out;
}

function positiveInt(value, fallback) {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function kOpen(k) { return Number(k[1]); }
function kHigh(k) { return Number(k[2]); }
function kLow(k) { return Number(k[3]); }
function kClose(k) { return Number(k[4]); }
function kVol(k) { return Number(k[5]); }
function kTime(k) { return Number(k[0]); }
function pct(a, b) { return !a || b === null || b === undefined ? null : (b / a - 1) * 100; }
function safeDiv(a, b, def = 0) { return !b || a === null || a === undefined ? def : a / b; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function fmtNumber(value, digits = 4) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '');
  return number.toLocaleString('en-US', { maximumFractionDigits: digits });
}
function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; }
function median(xs) {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((x, y) => x - y);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function rangePosition(price, lows, highs) {
  const lo = Math.min(...lows);
  const hi = Math.max(...highs);
  return hi === lo ? 0.5 : (price - lo) / (hi - lo);
}
function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

async function readJson(request) {
  if (!request.headers.get('content-type')?.includes('application/json')) return {};
  return request.json().catch(() => ({}));
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}
