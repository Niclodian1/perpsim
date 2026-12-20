// apps/perpsim-mobile/js/sim-core.js
// 永续合约模拟交易核心引擎（纯计算 UMD，零 DOM 依赖，100% Node 可测）
// 功能:
//   1) 统一模拟账本（自定义初始本金 / 逐仓保证金 / 综合手续费+滑点 / 资金费率流水 / 账本守恒校验）
//   2) 以损定仓反算器（含往返摩擦费、可用现金截断、强平早于止损红字预警）
//   3) 前台实时 Tick 撮合 + 离屏 1m K 线 & 历史资金费率保守回放补算（强平 > 止损/保本 > 止盈，完全幂等）
//   4) R 倍数锁定、≥+1.5R 绿光一键推保本（支持含手续费真保本/精确均价保本）、MA20/60 乖离档位、MA120 自动环境判定
//   5) 多维复盘绩效统计、类型化导入消毒（防原型污染/脏值）与 CSV 导出
(function (root) {
  'use strict';

  const VERSION = 'perpsim/1';
  const SCHEMA_VERSION = 1;
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  const EXCHANGES = {
    hyperliquid: { id: 'hyperliquid', name: 'Hyperliquid', short: 'HL', fundingHours: 1, defaultFeeSlipBps: 5.5, maxLevCap: 50 },
    okx: { id: 'okx', name: 'OKX', short: 'OKX', fundingHours: 8, defaultFeeSlipBps: 7.0, maxLevCap: 100 },
    binance: { id: 'binance', name: 'Binance', short: 'BN', fundingHours: 8, defaultFeeSlipBps: 7.0, maxLevCap: 125 },
  };
  const EXCHANGE_IDS = Object.keys(EXCHANGES);

  const DEFAULT_WATCHLIST = [
    { exchange: 'hyperliquid', symbol: 'BTC' },
    { exchange: 'hyperliquid', symbol: 'ETH' },
    { exchange: 'hyperliquid', symbol: 'SOL' },
    { exchange: 'hyperliquid', symbol: 'HYPE' },
    { exchange: 'hyperliquid', symbol: 'xyz:NVDA' },
    { exchange: 'hyperliquid', symbol: 'xyz:TSLA' },
    { exchange: 'hyperliquid', symbol: 'xyz:SP500' },
    { exchange: 'okx', symbol: 'BTC-USDT-SWAP' },
    { exchange: 'okx', symbol: 'ETH-USDT-SWAP' },
    { exchange: 'okx', symbol: 'NVDA-USDT-SWAP' },
    { exchange: 'okx', symbol: 'TSLA-USDT-SWAP' },
    { exchange: 'binance', symbol: 'BTCUSDT' },
    { exchange: 'binance', symbol: 'ETHUSDT' },
    { exchange: 'binance', symbol: 'NVDAUSDT' },
    { exchange: 'binance', symbol: 'TSLAUSDT' },
  ];

  const DEFAULT_CFG = {
    initialCapital: 5000,
    feeSlipBps: {
      hyperliquid: 5.5, // 0.055% 单边（约 0.035% Taker + 0.02% 滑点）
      okx: 7.0,         // 0.070% 单边（约 0.05% Taker + 0.02% 滑点）
      binance: 7.0,     // 0.070% 单边（约 0.05% Taker + 0.02% 滑点）
    },
    useGlobalFeeSlip: false,
    globalFeeSlipBps: 8.0,
    fundingEnabled: true,
    beCoverFees: true,  // 一键推保本默认覆盖往返手续费+滑点（净盈亏≈0），可切为精确均价保本
    mmr: 0.005,         // 逐仓维持保证金率近似值 0.5%
    defaultLeverage: 5,
    defaultRiskMode: 'pct', // 'pct' | 'usd'
    defaultRiskPct: 1.0,
    defaultRiskUsd: 50,
    proxyBaseUrl: '',
    maPeriods: '20,60,120',
    autoPostTag: false, // 平仓后是否自动弹出复盘打标卡（默认关闭，改由 Toast 一键呼出）
  };

  // 平仓后复盘标签组（与练习/复盘模式对齐）
  const EXIT_TAG_GROUPS = [
    {
      id: 'exec',
      label: '止盈止损',
      tags: ['严格执行', '提前止损', '提前止盈', '拿不住', '推保本被打', '移损锁利', '恐慌平仓'],
    },
    {
      id: 'hold',
      label: '持仓波动',
      tags: ['利润回吐', '大幅回吐', '浮盈转亏', '扛单', '加仓成功', '加仓拖累'],
    },
    {
      id: 'review',
      label: '机会复盘',
      tags: ['典型好机会', '值得复盘', '经典错题', '噪音单', '买点完美'],
    },
  ];

  const BIAS_CFG = {
    l1: 20, l2: 30, rb: -20,
    p1: 0.97, p2: 0.99, pr: 0.02,
    b60Confirm: 30,
    lookback: { '1W': 52, '1D': 365, '4H': 360, '1H': 360, '15m': 360, '5m': 360, '1m': 360 },
  };

  // 三线止损参数（与练习模式 QuickCore 严格一致：本根极值 / 前波段分型 / 1.5×ATR14）
  const STOP_CFG = {
    swingLookback: 20,
    atrPeriod: 14,
    atrStopMult: 1.5,
  };

  const SUB_DIGITS = '₀₁₂₃₄₅₆₇₈₉';

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }
  function r2(v) { return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0; }
  function r4(v) { return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0; }
  function r6(v) { return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0; }
  function r8(v) { return Number.isFinite(v) ? Math.round(v * 1e8) / 1e8 : 0; }

  function roundSig(n, sig = 7) {
    const x = Number(n);
    if (!Number.isFinite(x) || x === 0) return 0;
    return Number(x.toPrecision(sig));
  }

  function calcPriceEps(px) {
    const a = Math.abs(Number(px) || 0);
    return a > 0 ? a * 1e-6 : 1e-12;
  }

  function formatGrouped(absVal, minFrac, maxFrac) {
    const fixed = absVal.toFixed(maxFrac);
    let intPart = fixed;
    let fracPart = '';
    if (maxFrac > 0) {
      const dot = fixed.indexOf('.');
      if (dot >= 0) {
        intPart = fixed.slice(0, dot);
        let end = fixed.length;
        const minEnd = dot + 1 + minFrac;
        while (end > minEnd && fixed.charCodeAt(end - 1) === 48) end--;
        if (end > dot + 1) fracPart = fixed.slice(dot, end);
      }
    }
    const len = intPart.length;
    if (len <= 3) return fracPart ? intPart + fracPart : intPart;
    const rem = len % 3 || 3;
    let out = intPart.slice(0, rem);
    for (let i = rem; i < len; i += 3) {
      out += ',' + intPart.slice(i, i + 3);
    }
    return fracPart ? out + fracPart : out;
  }

  function formatPrice(n) {
    const x = Number(n);
    if (!Number.isFinite(x)) return '—';
    const sign = x < 0 ? '-' : '';
    const a = Math.abs(x);
    if (a === 0) return '0';
    if (a >= 1000) return sign + formatGrouped(a, 0, 1);
    if (a >= 1) return sign + formatGrouped(a, 1, 3);
    if (a >= 0.01) return sign + formatGrouped(a, 0, 4);
    if (a < 1e-12) return sign + a.toExponential(2);
    const exp = Math.floor(Math.log10(a));
    const lead = -exp - 1;
    const mantissa = a / Math.pow(10, exp);
    const sig = mantissa.toFixed(3).replace('.', '').replace(/0+$/, '') || '0';
    if (lead >= 3) {
      const sub = String(lead).replace(/\d/g, d => SUB_DIGITS[d]);
      return `${sign}0.0${sub}${sig}`;
    }
    return sign + a.toFixed(lead + 4).replace(/0+$/, '').replace(/\.$/, '');
  }

  function formatQty(q) {
    const x = Number(q);
    if (!Number.isFinite(x) || x === 0) return '0';
    const sign = x < 0 ? '-' : '';
    const a = Math.abs(x);
    if (a >= 1000) return sign + formatGrouped(a, 0, 1);
    if (a >= 1) return sign + formatGrouped(a, 0, 4);
    return x.toPrecision(4);
  }

  function formatUsd(v, signed = false) {
    const x = Number(v);
    if (!Number.isFinite(x)) return '—';
    const pre = x < 0 ? '-' : (signed && x > 0 ? '+' : '');
    return `${pre}${formatGrouped(Math.abs(x), 2, 2)}U`;
  }

  function formatR(r) {
    const x = Number(r);
    if (r === null || r === undefined || r === '' || !Number.isFinite(x)) return '—';
    return `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`;
  }

  function normalizeCfg(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const num = (v, fb, lo, hi) => {
      const n = Number(v);
      return Number.isFinite(n) ? clamp(n, lo, hi) : fb;
    };
    const fs = src.feeSlipBps && typeof src.feeSlipBps === 'object' ? src.feeSlipBps : {};
    return {
      initialCapital: r2(num(src.initialCapital, DEFAULT_CFG.initialCapital, 100, 10000000)),
      feeSlipBps: {
        hyperliquid: r2(num(fs.hyperliquid, DEFAULT_CFG.feeSlipBps.hyperliquid, 0, 200)),
        okx: r2(num(fs.okx, DEFAULT_CFG.feeSlipBps.okx, 0, 200)),
        binance: r2(num(fs.binance, DEFAULT_CFG.feeSlipBps.binance, 0, 200)),
      },
      useGlobalFeeSlip: src.useGlobalFeeSlip === true,
      globalFeeSlipBps: r2(num(src.globalFeeSlipBps, DEFAULT_CFG.globalFeeSlipBps, 0, 200)),
      fundingEnabled: src.fundingEnabled !== false,
      beCoverFees: src.beCoverFees !== false,
      mmr: r4(num(src.mmr, DEFAULT_CFG.mmr, 0.001, 0.1)),
      defaultLeverage: Math.round(num(src.defaultLeverage, DEFAULT_CFG.defaultLeverage, 1, 100)),
      defaultRiskMode: src.defaultRiskMode === 'usd' ? 'usd' : 'pct',
      defaultRiskPct: r2(num(src.defaultRiskPct, DEFAULT_CFG.defaultRiskPct, 0.1, 20)),
      defaultRiskUsd: r2(num(src.defaultRiskUsd, DEFAULT_CFG.defaultRiskUsd, 1, 1000000)),
      proxyBaseUrl: typeof src.proxyBaseUrl === 'string' ? src.proxyBaseUrl.trim().replace(/\/+$/, '').slice(0, 240) : '',
      maPeriods: typeof src.maPeriods === 'string' && src.maPeriods.trim() ? src.maPeriods.trim().slice(0, 40) : DEFAULT_CFG.maPeriods,
      autoPostTag: src.autoPostTag === true,
    };
  }

  function effectiveFeeSlipBps(cfg, exchange) {
    if (!cfg || typeof cfg !== 'object') {
      return DEFAULT_CFG.feeSlipBps[exchange] ?? DEFAULT_CFG.globalFeeSlipBps;
    }
    if (cfg.useGlobalFeeSlip === true) {
      const g = Number(cfg.globalFeeSlipBps);
      return Number.isFinite(g) ? r2(clamp(g, 0, 200)) : DEFAULT_CFG.globalFeeSlipBps;
    }
    const fs = cfg.feeSlipBps;
    if (fs && typeof fs === 'object' && fs[exchange] !== undefined) {
      const n = Number(fs[exchange]);
      if (Number.isFinite(n)) return r2(clamp(n, 0, 200));
    }
    const defEx = DEFAULT_CFG.feeSlipBps[exchange];
    if (defEx !== undefined) return defEx;
    const g = Number(cfg.globalFeeSlipBps);
    return Number.isFinite(g) ? r2(clamp(g, 0, 200)) : DEFAULT_CFG.globalFeeSlipBps;
  }

  function effectiveFeeRate(cfg, exchange) {
    return effectiveFeeSlipBps(cfg, exchange) / 10000;
  }

  function fastMmr(cfg) {
    if (!cfg || typeof cfg !== 'object') return DEFAULT_CFG.mmr;
    const n = Number(cfg.mmr);
    return Number.isFinite(n) ? r4(clamp(n, 0.001, 0.1)) : DEFAULT_CFG.mmr;
  }

  function fastBeCoverFees(cfg) {
    return cfg && typeof cfg === 'object' ? cfg.beCoverFees !== false : DEFAULT_CFG.beCoverFees;
  }

  function fastFundingEnabled(cfg) {
    return cfg && typeof cfg === 'object' ? cfg.fundingEnabled !== false : DEFAULT_CFG.fundingEnabled;
  }

  function normalizeSymbol(exchange, symbol) {
    const raw = String(symbol || '').trim();
    if (!raw) return '';
    if (String(exchange || '').toLowerCase() === 'hyperliquid' && raw.includes(':')) {
      const idx = raw.indexOf(':');
      const dex = raw.slice(0, idx).toLowerCase();
      const coin = raw.slice(idx + 1).toUpperCase();
      return `${dex}:${coin}`;
    }
    return raw.toUpperCase();
  }

  function marketKey(exchange, symbol) {
    const ex = String(exchange || '').toLowerCase();
    return `${ex}:${normalizeSymbol(ex, symbol)}`;
  }

  function displayCoin(exchange, symbol) {
    const s = normalizeSymbol(exchange, symbol);
    if (exchange === 'okx') return s.replace(/-USDT-SWAP$/i, '').replace(/-USD-SWAP$/i, '');
    if (exchange === 'binance') return s.replace(/USDT$/i, '');
    if (exchange === 'hyperliquid' && s.includes(':')) return s.slice(s.indexOf(':') + 1);
    return s;
  }

  function makeId(prefix = 'p') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  // 结构共享轻量浅拷贝：避免每次 Tick/操作把 2000 笔 trades 与 1000 条 fundingLedger 整包 JSON 深拷贝
  function clonePosShallow(pos, cloneEntries = false) {
    if (!pos) return pos;
    return cloneEntries && Array.isArray(pos.entries)
      ? { ...pos, entries: pos.entries.slice() }
      : { ...pos };
  }

  function cloneStateShallow(prevState, opts = {}) {
    const next = { ...prevState };
    if (opts.positions) {
      next.positions = Array.isArray(prevState.positions) ? prevState.positions.slice() : [];
    }
    if (opts.equityCurve) {
      next.equityCurve = Array.isArray(prevState.equityCurve) ? prevState.equityCurve.slice() : [];
    }
    if (opts.trades) {
      next.trades = Array.isArray(prevState.trades) ? prevState.trades.slice() : [];
    }
    if (opts.fundingLedger) {
      next.fundingLedger = Array.isArray(prevState.fundingLedger) ? prevState.fundingLedger.slice() : [];
    }
    if (opts.pendingFunding) {
      next.pendingFunding = Array.isArray(prevState.pendingFunding) ? prevState.pendingFunding.slice() : [];
    }
    return next;
  }

  function createInitialState(cfgInput = {}, nowMs = Date.now()) {
    const cfg = normalizeCfg(cfgInput);
    return {
      schemaVersion: SCHEMA_VERSION,
      engineVersion: VERSION,
      persistRev: 1,
      updatedAt: nowMs,
      createdAt: nowMs,
      cfg,
      cashBalance: cfg.initialCapital,
      posSeq: 1,
      positions: [],
      trades: [],
      fundingLedger: [],
      pendingFunding: [],
      equityCurve: [{ ts: nowMs, equity: cfg.initialCapital }],
      watchlist: DEFAULT_WATCHLIST.map(x => ({ ...x })),
    };
  }

  function resetAccountState(prevState, nextCfgInput, nowMs = Date.now()) {
    const patch = typeof nextCfgInput === 'number'
      ? { initialCapital: nextCfgInput }
      : (nextCfgInput && typeof nextCfgInput === 'object' ? nextCfgInput : {});
    const mergedCfg = normalizeCfg({ ...(prevState?.cfg || {}), ...patch });
    const fresh = createInitialState(mergedCfg, nowMs);
    fresh.persistRev = (Number(prevState?.persistRev) || 0) + 1;
    if (Array.isArray(prevState?.watchlist) && prevState.watchlist.length) {
      fresh.watchlist = prevState.watchlist.map(x => ({ exchange: x.exchange, symbol: x.symbol }));
    }
    return fresh;
  }

  // ---- 持仓估值、逐仓强平与账户守恒 ----
  function posAvgEntry(pos) {
    if (!pos) return 0;
    if (Number.isFinite(pos.avgEntry) && pos.avgEntry > 0) return pos.avgEntry;
    const entries = Array.isArray(pos.entries) ? pos.entries : [];
    let num = 0, den = 0;
    for (const e of entries) {
      num += e.price * e.qty;
      den += e.qty;
    }
    return den > 0 ? num / den : 0;
  }

  function posUnrealizedPnl(pos, price) {
    const px = Number(price);
    if (!pos || !Number.isFinite(px) || !(px > 0) || !(pos.qty > 0)) return 0;
    const dir = pos.side === '空' ? -1 : 1;
    return dir * (px - posAvgEntry(pos)) * pos.qty;
  }

  function posNotional(pos, price) {
    const px = Number(price) || posAvgEntry(pos);
    return (pos?.qty || 0) * px;
  }

  // 逐仓预估强平价: 亏损触及 (cashMargin - notional * mmr) 即强平（包含近似平仓手续费缓冲）
  function estimateLiqPrice(pos, mmr = 0.005, feeSlipRate = 0) {
    if (!pos || !(pos.qty > 0)) return null;
    const entry = posAvgEntry(pos);
    if (!(entry > 0)) return null;
    const margin = Math.max(0, Number(pos.cashMargin) || 0);
    const dir = pos.side === '空' ? -1 : 1;
    const buf = clamp(Number(mmr) || 0.005, 0.001, 0.1) + Math.max(0, Number(feeSlipRate) || 0);
    // 多头: (liq - entry) * qty = -(margin - liq * qty * buf) => liq * qty * (1 - buf) = entry * qty - margin
    // 空头: (entry - liq) * qty = -(margin - liq * qty * buf) => liq * qty * (1 + buf) = entry * qty + margin
    if (dir === 1) {
      const denom = pos.qty * (1 - buf);
      if (denom <= 0) return 0;
      return Math.max(0, roundSig((entry * pos.qty - margin) / denom, 7));
    }
    const denom = pos.qty * (1 + buf);
    return roundSig((entry * pos.qty + margin) / denom, 7);
  }

  function accountSummary(state, priceMap = {}) {
    const positions = Array.isArray(state?.positions) ? state.positions : [];
    const cash = Number(state?.cashBalance) || 0;
    const initCap = Number(state?.cfg?.initialCapital) || DEFAULT_CFG.initialCapital;
    if (!positions.length) {
      const totalPnl = cash - initCap;
      const totalPnlPct = initCap > 0 ? (totalPnl / initCap) * 100 : 0;
      return {
        initialCapital: r2(initCap),
        cashBalance: r2(cash),
        marginUsed: 0,
        unrealizedPnl: 0,
        equity: r2(cash),
        grossNotional: 0,
        effLeverage: 0,
        totalPnl: r2(totalPnl),
        totalPnlPct: r2(totalPnlPct),
        positionCount: 0,
      };
    }
    let marginUsed = 0;
    let unrealizedPnl = 0;
    let grossNotional = 0;
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      const k = marketKey(p.exchange, p.symbol);
      const pxObj = priceMap[k];
      const px = Number(pxObj?.markPx || pxObj?.lastPx || pxObj || p.lastPrice || posAvgEntry(p));
      marginUsed += Math.max(0, Number(p.cashMargin) || 0);
      unrealizedPnl += posUnrealizedPnl(p, px);
      grossNotional += posNotional(p, px);
    }
    const equity = cash + marginUsed + unrealizedPnl;
    const totalPnl = equity - initCap;
    const totalPnlPct = initCap > 0 ? (totalPnl / initCap) * 100 : 0;
    const effLeverage = equity > 1e-6 ? grossNotional / equity : (grossNotional > 0 ? Infinity : 0);
    return {
      initialCapital: r2(initCap),
      cashBalance: r2(cash),
      marginUsed: r2(marginUsed),
      unrealizedPnl: r2(unrealizedPnl),
      equity: r2(equity),
      grossNotional: r2(grossNotional),
      effLeverage: Number.isFinite(effLeverage) ? r2(effLeverage) : Infinity,
      totalPnl: r2(totalPnl),
      totalPnlPct: r2(totalPnlPct),
      positionCount: positions.length,
    };
  }

  // ---- 以损定仓 & 保证金开仓测算器 ----
  function validateStopTp(side, entry, stop, tp, curPrice = null) {
    if (stop != null) {
      const canProtect = curPrice != null && (side === '多' ? curPrice > entry : curPrice < entry);
      if (side === '多') {
        if (!(canProtect ? stop < curPrice : stop < entry)) return '多单止损须低于开仓价（浮盈锁利须低于现价）';
      } else {
        if (!(canProtect ? stop > curPrice : stop > entry)) return '空单止损须高于开仓价（浮盈锁利须高于现价）';
      }
    }
    if (tp != null) {
      if (side === '多' && !(tp > entry)) return '多单止盈须高于开仓价';
      if (side === '空' && !(tp < entry)) return '空单止盈须低于开仓价';
    }
    if (stop != null && tp != null) {
      if (side === '多' && !(stop < tp)) return '多单止损须低于止盈';
      if (side === '空' && !(stop > tp)) return '空单止损须高于止盈';
    }
    return '';
  }

  function calcRiskSizedOrder({
    equity, cashAvailable, side, entryPrice, stopPrice,
    leverage = 5, feeSlipRate = 0.0007, riskMode = 'pct', riskValue = 1.0, mmr = 0.005,
  }) {
    const entry = Number(entryPrice);
    const stop = Number(stopPrice);
    const eq = Math.max(0, Number(equity) || 0);
    const cash = Math.max(0, Number(cashAvailable) || 0);
    const lev = clamp(Number(leverage) || 5, 1, 125);
    const fee = Math.max(0, Number(feeSlipRate) || 0);
    if (!(entry > 0)) return { ok: false, error: '当前报价无效' };
    if (!(stop > 0)) return { ok: false, error: '以损定仓必须先填写止损价' };
    const err = validateStopTp(side, entry, stop, null);
    if (err) return { ok: false, error: err };

    const riskBudgetU = riskMode === 'usd'
      ? Math.max(0, Number(riskValue) || 0)
      : eq * (clamp(Number(riskValue) || 0, 0.05, 50) / 100);
    if (!(riskBudgetU > 0)) return { ok: false, error: '风险金额须大于 0' };

    const stopDist = Math.abs(entry - stop);
    const stopDistPct = (stopDist / entry) * 100;
    // 每 1 单位合约触损总亏损 = 价差 + 开仓摩擦费 + 平仓摩擦费
    const lossPerUnit = stopDist + (entry + stop) * fee;
    let qty = riskBudgetU / lossPerUnit;
    let notional = qty * entry;
    let margin = notional / lev;
    let openFee = notional * fee;
    let cappedByCash = false;

    // 若所需保证金+开仓费超过可用余额，给出按可用余额封顶的最大可开仓位
    const costFactor = entry * (1 / lev + fee);
    const maxQtyByCash = costFactor > 0 ? (cash / costFactor) * 0.9999 : 0;
    if (margin + openFee > cash) {
      cappedByCash = true;
      qty = Math.max(0, maxQtyByCash);
      notional = qty * entry;
      margin = notional / lev;
      openFee = notional * fee;
    }

    const estCloseFeeAtStop = qty * stop * fee;
    const estLossAtStop = qty * stopDist + openFee + estCloseFeeAtStop;
    const estLiqPrice = estimateLiqPrice({ side, avgEntry: entry, qty, cashMargin: margin }, mmr, fee);
    const liqBeforeStop = estLiqPrice != null && (side === '多' ? estLiqPrice >= stop : estLiqPrice <= stop);

    return {
      ok: qty > 0,
      error: qty > 0 ? '' : '可用余额不足以开仓',
      mode: 'risk',
      side,
      entryPrice: entry,
      stopPrice: stop,
      stopDistPct: r2(stopDistPct),
      leverage: lev,
      riskBudgetU: r2(riskBudgetU),
      qty: r8(qty),
      notional: r2(notional),
      margin: r2(margin),
      openFee: r4(openFee),
      estCloseFeeAtStop: r4(estCloseFeeAtStop),
      estTotalFeeAtStop: r4(openFee + estCloseFeeAtStop),
      estLossAtStop: r2(estLossAtStop),
      estRiskPct: eq > 0 ? r2((estLossAtStop / eq) * 100) : 0,
      estLiqPrice,
      liqBeforeStop,
      cappedByCash,
      maxQtyByCash: r8(maxQtyByCash),
    };
  }

  function calcMarginSizedOrder({
    equity, cashAvailable, side, entryPrice, stopPrice = null,
    margin = 500, leverage = 5, feeSlipRate = 0.0007, mmr = 0.005,
  }) {
    const entry = Number(entryPrice);
    const stop = stopPrice != null && stopPrice !== '' ? Number(stopPrice) : null;
    const eq = Math.max(0, Number(equity) || 0);
    const cash = Math.max(0, Number(cashAvailable) || 0);
    const lev = clamp(Number(leverage) || 5, 1, 125);
    const fee = Math.max(0, Number(feeSlipRate) || 0);
    const reqMargin = Number(margin);
    if (!(entry > 0)) return { ok: false, error: '当前报价无效' };
    if (!(reqMargin > 0)) return { ok: false, error: '保证金须大于 0' };
    if (stop != null) {
      const err = validateStopTp(side, entry, stop, null);
      if (err) return { ok: false, error: err };
    }
    const maxMargin = cash / (1 + lev * fee) * 0.9999;
    const cappedByCash = reqMargin * (1 + lev * fee) > cash;
    const useMargin = cappedByCash ? Math.max(0, maxMargin) : reqMargin;
    const notional = useMargin * lev;
    const qty = notional / entry;
    const openFee = notional * fee;
    const estCloseFeeAtStop = stop != null ? qty * stop * fee : notional * fee;
    const estLossAtStop = stop != null ? (qty * Math.abs(entry - stop) + openFee + estCloseFeeAtStop) : null;
    const estLiqPrice = estimateLiqPrice({ side, avgEntry: entry, qty, cashMargin: useMargin }, mmr, fee);
    const liqBeforeStop = stop != null && estLiqPrice != null && (side === '多' ? estLiqPrice >= stop : estLiqPrice <= stop);

    return {
      ok: qty > 0,
      error: qty > 0 ? '' : '可用余额不足以覆盖保证金与开仓手续费',
      mode: 'margin',
      side,
      entryPrice: entry,
      stopPrice: stop,
      stopDistPct: stop != null ? r2((Math.abs(entry - stop) / entry) * 100) : null,
      leverage: lev,
      qty: r8(qty),
      notional: r2(notional),
      margin: r2(useMargin),
      openFee: r4(openFee),
      estCloseFeeAtStop: r4(estCloseFeeAtStop),
      estTotalFeeAtStop: r4(openFee + estCloseFeeAtStop),
      estLossAtStop: estLossAtStop != null ? r2(estLossAtStop) : null,
      estRiskPct: estLossAtStop != null && eq > 0 ? r2((estLossAtStop / eq) * 100) : null,
      estLiqPrice,
      liqBeforeStop,
      cappedByCash,
    };
  }

  // ---- R 倍数与一键推保本 ----
  function ensureRBasis(pos) {
    if (!pos || pos.rStop != null) return;
    if (pos.stop == null) return;
    const entry = pos.entries?.[0]?.price ?? posAvgEntry(pos);
    const dir = pos.side === '空' ? -1 : 1;
    if (!(dir * (entry - pos.stop) > 0)) return;
    pos.rEntry = entry;
    pos.rStop = pos.stop;
  }

  function rMultiple(pos, price) {
    const px = Number(price);
    if (!pos || !Number.isFinite(px)) return null;
    ensureRBasis(pos);
    if (pos.rEntry == null || pos.rStop == null) return null;
    const dir = pos.side === '空' ? -1 : 1;
    const risk = dir * (pos.rEntry - pos.rStop);
    if (!(risk > 0)) return null;
    return dir * (px - pos.rEntry) / risk;
  }

  function touchPosR(pos, curPx, favPx = null) {
    if (!pos) return;
    ensureRBasis(pos);
    const nowR = rMultiple(pos, curPx);
    const bestR = favPx != null ? rMultiple(pos, favPx) : nowR;
    if (nowR != null) pos.curR = r2(nowR);
    const peak = bestR != null ? Math.max(nowR ?? -Infinity, bestR) : nowR;
    if (peak != null) pos.maxR = pos.maxR == null ? r2(peak) : r2(Math.max(pos.maxR, peak));
  }

  function posBeState(pos, curPrice, cfg) {
    const px = Number(curPrice);
    if (!pos || !Number.isFinite(px) || !(px > 0)) {
      return { avg: 0, bePrice: 0, ok: false, protected: false, canBe: false, ready: false, r: null };
    }
    const avgRaw = posAvgEntry(pos);
    const avg = roundSig(avgRaw, 7);
    const exitFeeRate = clamp(effectiveFeeRate(cfg, pos.exchange), 0, 0.2);
    const isLong = pos.side !== '空';
    // 精确解算净盈亏为 0 的真保本价：
    //   多单: (P - avg)*qty - openFeePaid - P*qty*exitFeeRate = 0 => P = (avg + openFeePaid/qty) / (1 - exitFeeRate)
    //   空单: (avg - P)*qty - openFeePaid - P*qty*exitFeeRate = 0 => P = (avg - openFeePaid/qty) / (1 + exitFeeRate)
    let targetRaw = avgRaw;
    if (fastBeCoverFees(cfg)) {
      const qty = Number(pos.qty);
      const openFeePerUnit = qty > 0 && Number.isFinite(Number(pos.openFeePaid))
        ? Math.max(0, Number(pos.openFeePaid)) / qty
        : avgRaw * exitFeeRate;
      targetRaw = isLong
        ? (avgRaw + openFeePerUnit) / Math.max(1e-6, 1 - exitFeeRate)
        : Math.max(1e-12, (avgRaw - openFeePerUnit) / (1 + exitFeeRate));
    }
    const bePrice = roundSig(targetRaw, 7);
    const eps = calcPriceEps(bePrice);
    // 已处于精确均价保本/覆盖费用保本/锁利保护位均视为已保本
    const avgEps = calcPriceEps(avg);
    const isProt = pos.stop != null && (isLong ? pos.stop >= avg - avgEps : pos.stop <= avg + avgEps);
    const isFullBe = pos.stop != null && (isLong ? pos.stop >= bePrice - eps : pos.stop <= bePrice + eps);
    const inProfit = isLong ? px > bePrice + eps : px < bePrice - eps;
    const canBe = inProfit && !isFullBe;
    const r = rMultiple(pos, px);
    const ready = canBe && r != null && r >= 1.5;
    return {
      avg,
      bePrice,
      ok: true,
      protected: isFullBe,
      costProtected: isProt,
      canBe,
      ready,
      r: r != null ? r2(r) : null,
    };
  }

  // ---- 开仓 / 加仓 / 改止盈止损 / 推保本 / 平仓 ----
  function openMarketPosition(prevState, order, cfgOverride) {
    const cfg = normalizeCfg(cfgOverride || prevState.cfg);
    const exchange = EXCHANGE_IDS.includes(order?.exchange) ? order.exchange : 'hyperliquid';
    const symbol = normalizeSymbol(exchange, order?.symbol);
    const side = order?.side === '空' ? '空' : '多';
    const price = Number(order?.fillPrice);
    const qty = Number(order?.qty);
    const lev = clamp(Number(order?.leverage) || cfg.defaultLeverage, 1, EXCHANGES[exchange].maxLevCap);
    const rawStop = order?.stop != null && order.stop !== '' ? Number(order.stop) : null;
    const rawTp = order?.tp != null && order.tp !== '' ? Number(order.tp) : null;
    const stop = rawStop != null && Number.isFinite(rawStop) ? roundSig(rawStop, 7) : rawStop;
    const tp = rawTp != null && Number.isFinite(rawTp) ? roundSig(rawTp, 7) : rawTp;
    const entryRounded = Number.isFinite(price) && price > 0 ? roundSig(price, 7) : price;
    const ts = Number.isFinite(Number(order?.ts)) ? Number(order.ts) : Date.now();

    if (!symbol) return { ok: false, error: '未选择交易对', state: prevState };
    if (!(price > 0) || !(qty > 0)) return { ok: false, error: '开仓价格或数量无效', state: prevState };
    if (stop != null && !(stop > 0)) return { ok: false, error: '止损价无效', state: prevState };
    if (tp != null && !(tp > 0)) return { ok: false, error: '止盈价无效', state: prevState };
    const lvlErr = validateStopTp(side, entryRounded, stop, tp);
    if (lvlErr) return { ok: false, error: lvlErr, state: prevState };

    const feeRate = effectiveFeeRate(cfg, exchange);
    const notional = qty * price;
    const margin = notional / lev;
    const openFee = notional * feeRate;
    if (margin + openFee > prevState.cashBalance + 1e-4) {
      return { ok: false, error: `可用余额不足（需 ${r2(margin + openFee)}U，当前可用 ${r2(prevState.cashBalance)}U）`, state: prevState };
    }

    const state = cloneStateShallow(prevState, { positions: true, equityCurve: true });
    state.cfg = cfg;
    state.cashBalance = Math.max(0, r6(state.cashBalance - margin - openFee));
    const pid = state.posSeq++;
    const safeTags = order?.tags && typeof order.tags === 'object' ? {
      market: Array.isArray(order.tags.market) ? order.tags.market.slice() : [],
      entry: Array.isArray(order.tags.entry) ? order.tags.entry.slice() : [],
    } : null;
    const pos = {
      id: pid,
      uid: makeId('pos'),
      exchange,
      symbol,
      coin: displayCoin(exchange, symbol),
      tf: String(order?.tf || '1H'),
      side,
      leverage: lev,
      qty: r8(qty),
      avgEntry: roundSig(price, 7),
      cashMargin: r6(margin),
      floatAddMargin: 0,
      openFeePaid: r6(openFee),
      fundingPnl: 0,
      feeSlipBps: effectiveFeeSlipBps(cfg, exchange),
      stop: stop != null ? roundSig(stop, 7) : null,
      tp: tp != null ? roundSig(tp, 7) : null,
      rEntry: null,
      rStop: null,
      curR: 0,
      maxR: 0,
      openedAt: ts,
      reconciledThroughTs: ts,
      lastTickTs: ts,
      lastSyncedTs: ts,
      lastFundedTs: ts,
      lastPrice: price,
      lastMarkPx: Number(order?.markPx) || price,
      logic: String(order?.logic || '').trim().slice(0, 240),
      note: String(order?.note || '').trim().slice(0, 300),
      tags: safeTags,
      entries: [{
        ts, price: roundSig(price, 7), qty: r8(qty), margin: r6(margin), leverage: lev,
        openFee: r6(openFee), logic: String(order?.logic || '').trim().slice(0, 160), isFloatAdd: false,
      }],
    };
    ensureRBasis(pos);
    touchPosR(pos, price);
    pos.liqPrice = estimateLiqPrice(pos, cfg.mmr, feeRate);

    state.positions.push(pos);
    state.updatedAt = ts;
    const eqMap = { ...(order?.priceMap && typeof order.priceMap === 'object' ? order.priceMap : {}), [marketKey(exchange, symbol)]: price };
    appendEquityPoint(state, eqMap, ts);
    return { ok: true, state, position: pos };
  }

  function addBudgetForPosition(pos, curPrice) {
    if (!pos) return { u: 0, used: 0, avail: 0 };
    const u = posUnrealizedPnl(pos, curPrice);
    const used = Number(pos.floatAddMargin) || 0;
    return { u: r2(u), used: r2(used), avail: r2(Math.max(0, u - used)) };
  }

  function addToPosition(prevState, posId, opts = {}, cfgOverride) {
    const idx = prevState?.positions?.findIndex(p => p.id === posId) ?? -1;
    if (idx < 0) return { ok: false, error: '未找到持仓', state: prevState };
    const pos0 = prevState.positions[idx];
    const cfg = cfgOverride || prevState.cfg;
    const price = Number(opts.fillPrice);
    if (!(price > 0)) return { ok: false, error: '加仓价格无效', state: prevState };
    const useFloat = opts.useFloatProfit === true;
    const lev = clamp(Number(opts.leverage) || pos0.leverage, 1, EXCHANGES[pos0.exchange]?.maxLevCap || 100);
    const feeRate = effectiveFeeRate(cfg, pos0.exchange);
    const mmr = fastMmr(cfg);
    const ts = Number.isFinite(Number(opts.ts)) ? Number(opts.ts) : Date.now();

    let addMargin = Number(opts.addMargin);
    if (useFloat) {
      const bd = addBudgetForPosition(pos0, price);
      if (!(bd.avail > 0.01)) return { ok: false, error: '当前无可用浮盈加仓额度', state: prevState };
      addMargin = Number.isFinite(addMargin) && addMargin > 0 ? Math.min(addMargin, bd.avail) : bd.avail;
    }
    if (!(addMargin > 0)) return { ok: false, error: '加仓保证金须大于 0', state: prevState };

    const addNotional = addMargin * lev;
    const addQty = addNotional / price;
    const addFee = addNotional * feeRate;

    if (useFloat) {
      if (addFee > prevState.cashBalance + 1e-4) {
        return { ok: false, error: '可用余额不足以支付本次浮盈加仓手续费', state: prevState };
      }
    } else if (addMargin + addFee > prevState.cashBalance + 1e-4) {
      return { ok: false, error: '可用余额不足以覆盖加仓保证金与手续费', state: prevState };
    }

    const state = cloneStateShallow(prevState, { positions: true, equityCurve: true });
    const pos = clonePosShallow(pos0, true);
    state.positions[idx] = pos;

    if (useFloat) {
      state.cashBalance = Math.max(0, r6(state.cashBalance - addFee));
      pos.floatAddMargin = r6((pos.floatAddMargin || 0) + addMargin);
    } else {
      state.cashBalance = Math.max(0, r6(state.cashBalance - addMargin - addFee));
      pos.cashMargin = r6((pos.cashMargin || 0) + addMargin);
    }

    const oldQty = pos.qty;
    const newQty = oldQty + addQty;
    pos.avgEntry = roundSig((posAvgEntry(pos) * oldQty + price * addQty) / newQty, 7);
    pos.qty = r8(newQty);
    pos.openFeePaid = r6((pos.openFeePaid || 0) + addFee);
    if (!Array.isArray(pos.entries)) pos.entries = [];
    pos.entries.push({
      ts, price: roundSig(price, 7), qty: r8(addQty), margin: r6(addMargin), leverage: lev,
      openFee: r6(addFee), logic: String(opts.logic || (useFloat ? '浮盈加仓' : '手动加仓')).slice(0, 160),
      isFloatAdd: useFloat,
    });
    pos.lastPrice = price;
    pos.liqPrice = estimateLiqPrice(pos, mmr, feeRate);
    touchPosR(pos, price);
    state.updatedAt = ts;
    const eqMap = { ...(opts?.priceMap && typeof opts.priceMap === 'object' ? opts.priceMap : {}), [marketKey(pos.exchange, pos.symbol)]: price };
    appendEquityPoint(state, eqMap, ts);
    return { ok: true, state, position: pos };
  }

  function updatePositionLevels(prevState, posId, { stop, tp, curPrice }, cfgOverride) {
    const idx = prevState?.positions?.findIndex(p => p.id === posId) ?? -1;
    if (idx < 0) return { ok: false, error: '未找到持仓', state: prevState };
    const pos0 = prevState.positions[idx];
    const nextStop = stop === '' || stop === null || stop === undefined ? null : roundSig(Number(stop), 7);
    const nextTp = tp === '' || tp === null || tp === undefined ? null : roundSig(Number(tp), 7);
    if (nextStop !== null && !(nextStop > 0)) return { ok: false, error: '止损价须大于 0', state: prevState };
    if (nextTp !== null && !(nextTp > 0)) return { ok: false, error: '止盈价须大于 0', state: prevState };
    const err = validateStopTp(pos0.side, posAvgEntry(pos0), nextStop, nextTp, curPrice ?? pos0.lastPrice);
    if (err) return { ok: false, error: err, state: prevState };

    const state = cloneStateShallow(prevState, { positions: true });
    const pos = clonePosShallow(pos0);
    pos.stop = nextStop != null ? nextStop : null;
    pos.tp = nextTp != null ? nextTp : null;
    ensureRBasis(pos);
    if (curPrice != null) touchPosR(pos, curPrice);
    state.positions[idx] = pos;
    state.updatedAt = Date.now();
    return { ok: true, state, position: pos };
  }

  function pushPosBreakeven(prevState, posId, curPrice, cfgOverride) {
    const idx = prevState?.positions?.findIndex(p => p.id === posId) ?? -1;
    if (idx < 0) return { ok: false, reason: 'missing', state: prevState };
    const pos0 = prevState.positions[idx];
    const cfg = cfgOverride || prevState.cfg;
    const st = posBeState(pos0, curPrice ?? pos0.lastPrice, cfg);
    if (st.protected) return { ok: false, reason: 'already_protected', st, state: prevState };
    if (!st.canBe) return { ok: false, reason: 'not_in_profit', st, state: prevState };

    const state = cloneStateShallow(prevState, { positions: true });
    const pos = clonePosShallow(pos0);
    ensureRBasis(pos);
    pos.stop = st.bePrice;
    touchPosR(pos, curPrice ?? pos.lastPrice);
    state.positions[idx] = pos;
    state.updatedAt = Date.now();
    return { ok: true, st, state, position: pos };
  }

  function pushAllBreakeven(prevState, priceMap = {}, cfgOverride) {
    const cfg = cfgOverride || prevState.cfg;
    const positions0 = Array.isArray(prevState?.positions) ? prevState.positions : [];
    const pushed = [];
    let nextPositions = null;
    for (let i = 0; i < positions0.length; i++) {
      const pos0 = positions0[i];
      const k = marketKey(pos0.exchange, pos0.symbol);
      const pxObj = priceMap[k];
      const px = Number(pxObj?.lastPx || pxObj?.markPx || pxObj || pos0.lastPrice);
      const st = posBeState(pos0, px, cfg);
      if (st.canBe) {
        if (!nextPositions) nextPositions = positions0.slice();
        const pos = clonePosShallow(pos0);
        ensureRBasis(pos);
        pos.stop = st.bePrice;
        touchPosR(pos, px);
        nextPositions[i] = pos;
        pushed.push({ id: pos.id, symbol: pos.symbol, coin: pos.coin, bePrice: st.bePrice });
      }
    }
    if (!pushed.length) return { ok: false, pushed: [], state: prevState };
    return {
      ok: true,
      pushed,
      state: { ...prevState, positions: nextPositions, updatedAt: Date.now() },
    };
  }

  function closePosition(prevState, posId, opts = {}, cfgOverride) {
    const idx = prevState?.positions?.findIndex(p => p.id === posId) ?? -1;
    if (idx < 0) return { ok: false, error: '未找到持仓', state: prevState };
    const pos0 = prevState.positions[idx];
    const fillPrice = Number(opts.fillPrice);
    if (!(fillPrice > 0)) return { ok: false, error: '平仓价格无效', state: prevState };

    const cfg = cfgOverride || prevState.cfg;
    const ratio = clamp(Number(opts.ratio ?? 1), 0.01, 1);
    const isFull = ratio >= 0.9999;
    const effRatio = isFull ? 1 : ratio;
    const ts = Number.isFinite(Number(opts.ts)) ? Number(opts.ts) : Date.now();
    const isLiq = opts.isLiquidation === true;
    const feeRate = effectiveFeeRate(cfg, pos0.exchange);
    const mmr = fastMmr(cfg);

    const state = cloneStateShallow(prevState, { positions: true, equityCurve: true });
    const pos = clonePosShallow(pos0);

    const closeQty = isFull ? pos.qty : pos.qty * effRatio;
    const closedMargin = isFull ? pos.cashMargin : pos.cashMargin * effRatio;
    const closedOpenFee = isFull ? pos.openFeePaid : pos.openFeePaid * effRatio;
    const closedFunding = isFull ? pos.fundingPnl : pos.fundingPnl * effRatio;
    const closedFloatAdd = isFull ? (pos.floatAddMargin || 0) : (pos.floatAddMargin || 0) * effRatio;

    const dir = pos.side === '空' ? -1 : 1;
    const rawGrossPnl = dir * (fillPrice - posAvgEntry(pos)) * closeQty;
    const closeFee = isLiq ? 0 : closeQty * fillPrice * feeRate;

    // 逐仓爆仓亏损封顶：保证金归零不穿仓
    let cashReturned;
    let effectiveGrossPnl;
    if (isLiq || closedMargin + rawGrossPnl - closeFee <= 0) {
      cashReturned = 0;
      effectiveGrossPnl = -closedMargin + closeFee;
    } else {
      cashReturned = closedMargin + rawGrossPnl - closeFee;
      effectiveGrossPnl = rawGrossPnl;
    }

    const netPnl = effectiveGrossPnl - closedOpenFee - closeFee + closedFunding;
    touchPosR(pos, fillPrice);
    const exitR = rMultiple(pos, fillPrice);

    state.cashBalance = r6(state.cashBalance + cashReturned);

    const trade = {
      id: makeId('tr'),
      pid: pos.id,
      exchange: pos.exchange,
      symbol: pos.symbol,
      coin: pos.coin,
      tf: pos.tf,
      side: pos.side,
      leverage: pos.leverage,
      qty: r8(closeQty),
      ratio: r2(effRatio),
      partial: !isFull,
      avgEntry: posAvgEntry(pos),
      exitPrice: roundSig(fillPrice, 7),
      margin: r2(closedMargin),
      grossPnl: r2(effectiveGrossPnl),
      openFee: r4(closedOpenFee),
      closeFee: r4(closeFee),
      totalFee: r4(closedOpenFee + closeFee),
      fundingPnl: r4(closedFunding),
      netPnl: r2(netPnl),
      netPnlPctMargin: closedMargin > 0 ? r2((netPnl / closedMargin) * 100) : 0,
      rMult: exitR != null ? r2(exitR) : null,
      maxR: pos.maxR != null ? r2(pos.maxR) : null,
      stop: pos.stop,
      tp: pos.tp,
      rStop: pos.rStop,
      openedAt: pos.openedAt,
      closedAt: ts,
      holdMin: Math.max(0, Math.round((ts - pos.openedAt) / 60000)),
      adds: Math.max(0, (pos.entries?.length || 1) - 1),
      logic: pos.logic || '',
      note: pos.note || '',
      tags: pos.tags || null,
      exitReason: String(opts.reason || (isLiq ? '逐仓强平' : '手动平仓')).slice(0, 48),
      exitLogic: String(opts.exitLogic || '').trim().slice(0, 200),
      exitTags: sanitizeExitTags(opts.exitTags),
      reviewNote: String(opts.reviewNote || '').trim().slice(0, 300),
      reconciledOffline: opts.reconciledOffline === true,
    };

    const prevTrades = Array.isArray(prevState.trades) ? prevState.trades : [];
    state.trades = prevTrades.length >= 2000
      ? [trade, ...prevTrades.slice(0, 1999)]
      : [trade, ...prevTrades];

    if (isFull) {
      state.positions.splice(idx, 1);
    } else {
      pos.qty = r8(pos.qty - closeQty);
      pos.cashMargin = r6(pos.cashMargin - closedMargin);
      pos.openFeePaid = r6(pos.openFeePaid - closedOpenFee);
      pos.fundingPnl = r6(pos.fundingPnl - closedFunding);
      pos.floatAddMargin = r6((pos.floatAddMargin || 0) - closedFloatAdd);
      pos.liqPrice = estimateLiqPrice(pos, mmr, feeRate);
      state.positions[idx] = pos;
    }

    // 若平仓前跨越了资金费率结算点且尚未补算，记录待补算项（防止实时平仓永久丢失资金费）
    if (fastFundingEnabled(cfg) && opts.enqueuePendingFunding !== false && !opts.reconciledOffline) {
      const lastF = pos.lastFundedTs || pos.openedAt || 0;
      if (hasUnsettledFundingBoundary(pos.exchange, lastF, ts)) {
        const nextPending = Array.isArray(prevState.pendingFunding) ? prevState.pendingFunding.slice() : [];
        nextPending.push({
          id: makeId('pfnd'),
          tradeId: trade.id,
          pid: pos.id,
          exchange: pos.exchange,
          symbol: pos.symbol,
          coin: pos.coin,
          side: pos.side,
          qty: r8(closeQty),
          fromMs: lastF,
          closedAt: ts,
          fallbackPx: roundSig(fillPrice, 7),
        });
        if (nextPending.length > 200) nextPending.shift();
        state.pendingFunding = nextPending;
      }
    }

    state.updatedAt = ts;
    const eqMap = { ...(opts?.priceMap && typeof opts.priceMap === 'object' ? opts.priceMap : {}), [marketKey(pos.exchange, pos.symbol)]: fillPrice };
    appendEquityPoint(state, eqMap, ts);
    return { ok: true, state, trade };
  }

  function sanitizeExitTags(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const s = String(item ?? '').trim().slice(0, 32);
      if (!s || FORBIDDEN_KEYS.has(s) || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
      if (out.length >= 16) break;
    }
    return out;
  }

  function updateTradeReview(prevState, tradeId, opts = {}) {
    if (!prevState || typeof prevState !== 'object' || !Array.isArray(prevState.trades)) {
      return { ok: false, error: '账本状态无效' };
    }
    const id = String(tradeId || '');
    const idx = prevState.trades.findIndex(t => t && t.id === id);
    if (idx < 0) return { ok: false, error: '未找到该笔成交记录' };
    const prev = prevState.trades[idx];
    const nextTrade = {
      ...prev,
      exitTags: opts.exitTags !== undefined ? sanitizeExitTags(opts.exitTags) : sanitizeExitTags(prev.exitTags),
      reviewNote: opts.reviewNote !== undefined
        ? String(opts.reviewNote ?? '').trim().slice(0, 300)
        : String(prev.reviewNote || '').trim().slice(0, 300),
    };
    const nextTrades = prevState.trades.slice();
    nextTrades[idx] = nextTrade;
    const state = {
      ...prevState,
      trades: nextTrades,
      updatedAt: Number.isFinite(Number(opts.ts)) ? Number(opts.ts) : Date.now(),
    };
    return { ok: true, state, trade: nextTrade };
  }

  function suggestExitTags(trade) {
    if (!trade || typeof trade !== 'object') return [];
    const out = [];
    const add = t => { if (t && !out.includes(t)) out.push(t); };
    const reason = String(trade.exitReason || '');
    const r = trade.rMult != null && Number.isFinite(Number(trade.rMult)) ? Number(trade.rMult) : null;
    const maxR = trade.maxR != null && Number.isFinite(Number(trade.maxR)) ? Number(trade.maxR) : null;
    const net = Number(trade.netPnl) || 0;
    const adds = Number(trade.adds) || 0;

    const hitBe = reason.includes('保本');
    if (hitBe) add('推保本被打');
    if (maxR != null && maxR >= 1.5 && r != null && (maxR - r) >= 0.8) {
      add(maxR - r >= 2.0 ? '大幅回吐' : '利润回吐');
      if (r <= -0.05) add('浮盈转亏');
    }
    if (!hitBe && (reason.includes('止盈') || reason.includes('止损')) && (r == null || r >= -1.15)) {
      add('严格执行');
    }
    if (r != null && r <= -1.5) add('扛单');
    if (adds > 0) {
      if (net > 0) add('加仓成功');
      else if (net < 0) add('加仓拖累');
    }
    if (r != null && r >= 2.0) add('典型好机会');
    return out;
  }

  function hasUnsettledFundingBoundary(exchange, fromMs, toMs) {
    const stepH = EXCHANGES[exchange]?.fundingHours || 8;
    const stepMs = stepH * 3600_000;
    if (!(toMs > fromMs) || !(fromMs > 0)) return false;
    const nextBoundary = (Math.floor(fromMs / stepMs) + 1) * stepMs;
    return nextBoundary <= toMs;
  }

  function appendEquityPoint(state, priceMap, ts = Date.now()) {
    if (!Array.isArray(state.equityCurve)) state.equityCurve = [];
    const initCap = Number(state?.cfg?.initialCapital) || DEFAULT_CFG.initialCapital;
    if (!state.equityCurve.length) {
      state.equityCurve.push({ ts: Number(state.createdAt) || ts, equity: r2(initCap) });
    }
    const eq = accountSummary(state, priceMap).equity;
    const last = state.equityCurve[state.equityCurve.length - 1];
    // 永远保留第 0 个初始本金锚点，仅在已有 >=2 个点时合并 60s 内的短时点位（不可变替换末点）
    if (state.equityCurve.length > 1 && last && Math.abs(ts - last.ts) < 60_000) {
      state.equityCurve[state.equityCurve.length - 1] = { ts, equity: eq };
    } else {
      state.equityCurve.push({ ts, equity: eq });
      if (state.equityCurve.length > 500) {
        // 裁剪时保留初始锚点后的历史，避免丢起点
        state.equityCurve.splice(1, state.equityCurve.length - 500);
      }
    }
  }

  // ---- 资金费率单事件结算（幂等 + 逐仓保证金实际扣款守恒） ----
  function applyFundingEventInPlace(state, pos, ev, cfg) {
    if (!cfg.fundingEnabled || !pos || !ev) return null;
    const evTs = Number(ev.timeMs);
    const rate = Number(ev.rate);
    const markPx = Number(ev.markPx);
    if (!Number.isFinite(evTs) || !Number.isFinite(rate) || !(markPx > 0)) return null;
    if (evTs <= (pos.lastFundedTs || pos.openedAt)) return null;

    const dir = pos.side === '空' ? -1 : 1;
    // 多头遇正费率付钱(-)，空头遇正费率收钱(+)
    const requestedCashFlow = -dir * pos.qty * markPx * rate;
    pos.lastFundedTs = evTs;

    let bookedCashFlow = requestedCashFlow;
    let unpaidShortfall = 0;

    if (requestedCashFlow >= 0) {
      state.cashBalance = r6(state.cashBalance + requestedCashFlow);
    } else {
      const need = -requestedCashFlow;
      const availCash = Math.max(0, state.cashBalance);
      const fromCash = Math.min(availCash, need);
      const spill = need - fromCash;
      const availMargin = Math.max(0, pos.cashMargin);
      const fromMargin = Math.min(availMargin, spill);
      const actualPaid = fromCash + fromMargin;
      unpaidShortfall = Math.max(0, need - actualPaid);
      bookedCashFlow = -actualPaid;

      state.cashBalance = Math.max(0, r6(state.cashBalance - fromCash));
      if (fromMargin > 0) {
        pos.cashMargin = Math.max(0, r6(pos.cashMargin - fromMargin));
        pos.liqPrice = estimateLiqPrice(pos, cfg.mmr, effectiveFeeRate(cfg, pos.exchange));
      }
    }

    pos.fundingPnl = r6((pos.fundingPnl || 0) + bookedCashFlow);

    const row = {
      id: makeId('fnd'),
      pid: pos.id,
      exchange: pos.exchange,
      symbol: pos.symbol,
      coin: pos.coin,
      side: pos.side,
      ts: evTs,
      rate,
      markPx: roundSig(markPx, 7),
      qty: pos.qty,
      cashFlow: r4(bookedCashFlow),
      ...(unpaidShortfall > 1e-6 ? { requestedCashFlow: r4(requestedCashFlow), unpaidShortfall: r4(unpaidShortfall) } : {}),
    };
    state.fundingLedger.unshift(row);
    if (state.fundingLedger.length > 1000) state.fundingLedger.length = 1000;
    return row;
  }

  // ---- 延迟资金费率补算（针对平仓瞬间跨越结算点但网络未及时入账的已平交易） ----
  function reconcilePendingFundingOnEvents(prevState, pendingId, rawFunding = [], cfgOverride) {
    const idx = prevState?.pendingFunding?.findIndex(x => x.id === pendingId) ?? -1;
    if (idx < 0) return { state: prevState, fundingCount: 0, fundingNetU: 0 };
    const cfg = cfgOverride || prevState.cfg;
    const item = prevState.pendingFunding[idx];
    const events = (Array.isArray(rawFunding) ? rawFunding : [])
      .map(f => ({
        timeMs: Number(f.timeMs ?? f.time),
        rate: Number(f.rate),
        markPx: Number(f.markPx) > 0 ? Number(f.markPx) : null,
      }))
      .filter(f => Number.isFinite(f.timeMs) && Number.isFinite(f.rate) && f.timeMs > item.fromMs && f.timeMs <= item.closedAt)
      .sort((a, b) => a.timeMs - b.timeMs);

    const hasEvents = fastFundingEnabled(cfg) && events.length > 0;
    const state = cloneStateShallow(prevState, {
      pendingFunding: true,
      fundingLedger: hasEvents,
      equityCurve: hasEvents,
    });

    let fundingCount = 0;
    let fundingNetU = 0;
    if (hasEvents) {
      const dir = item.side === '空' ? -1 : 1;
      for (const ev of events) {
        const px = ev.markPx || item.fallbackPx;
        if (!(px > 0)) continue;
        const requested = -dir * item.qty * px * ev.rate;
        let booked = requested;
        if (requested >= 0) {
          state.cashBalance = r6(state.cashBalance + requested);
        } else {
          const paid = Math.min(Math.max(0, state.cashBalance), -requested);
          state.cashBalance = Math.max(0, r6(state.cashBalance - paid));
          booked = -paid;
        }
        fundingCount++;
        fundingNetU += booked;
        state.fundingLedger.unshift({
          id: makeId('fnd'),
          pid: item.pid,
          exchange: item.exchange,
          symbol: item.symbol,
          coin: item.coin,
          side: item.side,
          ts: ev.timeMs,
          rate: ev.rate,
          markPx: roundSig(px, 7),
          qty: item.qty,
          cashFlow: r4(booked),
        });
        if (state.fundingLedger.length > 1000) state.fundingLedger.length = 1000;
      }
      const trIdx = Array.isArray(prevState.trades) ? prevState.trades.findIndex(t => t.id === item.tradeId) : -1;
      if (trIdx >= 0) {
        const nextTrades = prevState.trades.slice();
        const tr = { ...nextTrades[trIdx] };
        tr.fundingPnl = r4((Number(tr.fundingPnl) || 0) + fundingNetU);
        tr.netPnl = r2((Number(tr.netPnl) || 0) + fundingNetU);
        if (tr.margin > 0) tr.netPnlPctMargin = r2((tr.netPnl / tr.margin) * 100);
        nextTrades[trIdx] = tr;
        state.trades = nextTrades;
      }
      state.updatedAt = Date.now();
      appendEquityPoint(state, {}, state.updatedAt);
    }
    state.pendingFunding.splice(idx, 1);
    return { state, fundingCount, fundingNetU: r4(fundingNetU) };
  }

  // ---- 前台实时 Tick 撮合（显式标记价防插针强平，最新价触发止损/止盈；结构共享零全量深拷贝） ----
  function evaluateLiveTick(prevState, posId, tick, cfgOverride) {
    const positions0 = prevState?.positions;
    if (!Array.isArray(positions0) || !positions0.length) return { state: prevState, triggered: null };
    let idx = -1;
    for (let i = 0; i < positions0.length; i++) {
      if (positions0[i].id === posId) { idx = i; break; }
    }
    if (idx < 0) return { state: prevState, triggered: null };
    const pos0 = positions0[idx];
    const lastPx = Number(tick?.lastPx);
    const hasLast = lastPx > 0;
    const rawMark = Number(tick?.markPx);
    const hasMark = rawMark > 0;
    const markPx = hasMark ? rawMark : null;
    const ts = Number.isFinite(Number(tick?.ts)) ? Number(tick.ts) : Date.now();
    if (!hasLast && !hasMark) return { state: prevState, triggered: null };

    const cfg = cfgOverride || prevState.cfg;
    const feeRate = effectiveFeeRate(cfg, pos0.exchange);
    const mmr = fastMmr(cfg);
    const liqPx = estimateLiqPrice(pos0, mmr, feeRate);
    const isLong = pos0.side !== '空';

    // 仅在收到真实标记价时判断强平，绝不用成交价替代标记价防止单针误杀
    const hitLiq = hasMark && liqPx != null && (isLong ? markPx <= liqPx : markPx >= liqPx);
    const hitStop = hasLast && pos0.stop != null && (isLong ? lastPx <= pos0.stop : lastPx >= pos0.stop);
    const hitTp = hasLast && pos0.tp != null && (isLong ? lastPx >= pos0.tp : lastPx <= pos0.tp);

    if (hitLiq) {
      const res = closePosition(prevState, posId, { fillPrice: liqPx, ratio: 1, ts, reason: '逐仓强平', isLiquidation: true }, cfg);
      return { state: res.state, triggered: res.trade ? { kind: 'liq', trade: res.trade } : null };
    }
    if (hitStop) {
      const avg = posAvgEntry(pos0);
      const eps = calcPriceEps(avg);
      const isBe = isLong ? pos0.stop >= avg - eps : pos0.stop <= avg + eps;
      const reason = isBe ? '保本/锁利止损' : '触发止损';
      const fill = isLong ? Math.min(lastPx, pos0.stop) : Math.max(lastPx, pos0.stop);
      const res = closePosition(prevState, posId, { fillPrice: fill, ratio: 1, ts, reason }, cfg);
      return { state: res.state, triggered: res.trade ? { kind: 'stop', trade: res.trade } : null };
    }
    if (hitTp) {
      const fill = isLong ? Math.max(lastPx, pos0.tp) : Math.min(lastPx, pos0.tp);
      const res = closePosition(prevState, posId, { fillPrice: fill, ratio: 1, ts, reason: '触发止盈' }, cfg);
      return { state: res.state, triggered: res.trade ? { kind: 'tp', trade: res.trade } : null };
    }

    // 非触发热路径：只计算变更字段并浅替换当前单个持仓对象，绝不克隆 trades / fundingLedger / equityCurve
    const nextLastPx = hasLast ? lastPx : pos0.lastPrice;
    const nextMarkPx = hasMark ? markPx : pos0.lastMarkPx;
    const nextTickTs = Math.max(pos0.lastTickTs || 0, ts);
    let rEntry = pos0.rEntry;
    let rStop = pos0.rStop;
    let nextCurR = pos0.curR;
    let nextMaxR = pos0.maxR;
    if (hasLast) {
      if (rStop == null && pos0.stop != null) {
        const entry = pos0.entries?.[0]?.price ?? posAvgEntry(pos0);
        const dir = isLong ? 1 : -1;
        if (dir * (entry - pos0.stop) > 0) {
          rEntry = entry;
          rStop = pos0.stop;
        }
      }
      if (rEntry != null && rStop != null) {
        const dir = isLong ? 1 : -1;
        const risk = dir * (rEntry - rStop);
        if (risk > 0) {
          const nowR = dir * (lastPx - rEntry) / risk;
          nextCurR = r2(nowR);
          nextMaxR = nextMaxR == null ? nextCurR : r2(Math.max(nextMaxR, nowR));
        }
      }
    }

    if (
      nextLastPx === pos0.lastPrice
      && nextMarkPx === pos0.lastMarkPx
      && nextTickTs === pos0.lastTickTs
      && liqPx === pos0.liqPrice
      && rEntry === pos0.rEntry
      && rStop === pos0.rStop
      && nextCurR === pos0.curR
      && nextMaxR === pos0.maxR
    ) {
      return { state: prevState, triggered: null };
    }

    const nextPos = {
      ...pos0,
      lastPrice: nextLastPx,
      lastMarkPx: nextMarkPx,
      lastTickTs: nextTickTs,
      liqPrice: liqPx,
      rEntry,
      rStop,
      curR: nextCurR,
      maxR: nextMaxR,
    };
    const nextPositions = positions0.slice();
    nextPositions[idx] = nextPos;
    return { state: { ...prevState, positions: nextPositions }, triggered: null };
  }

  // ---- 离屏 1m/5m/15m K 线 & 历史资金费率回放补算 ----
  // 特性:
  //   1) 区分已封盘 K 线 (bar.endMs <= nowMs) 与形成中 K 线：仅已封盘 K 线推进 reconciledThroughTs
  //   2) 连续覆盖校验：遇到缺口不跳过空洞，返回 incompleteCoverage 与 gapRange
  //   3) 已知时序优先：先结算 <= bar.startMs 资金费 -> 检查 bar.open 跳空离场(强平/止损/止盈) -> 仅柱内未知先后才用保守优先级(标记价强平 > 止损 > 止盈) -> 柱存活后结算 (bar.startMs, bar.endMs] 资金费
  //   4) 支持可选历史标记价 K 线 (opts.markBars)，防止纯成交插针误强平；保留交易所资金费 markPx
  function normalizeBarRow(b, barStepMs = 60_000) {
    if (Array.isArray(b) && b.length >= 5) {
      const t = Number(b[0]);
      const tMs = t > 1e12 ? t : t * 1000;
      const o = Number(b[1]), h = Number(b[2]), l = Number(b[3]), c = Number(b[4]);
      if (!Number.isFinite(tMs) || !(o > 0 && h > 0 && l > 0 && c > 0) || h < l) return null;
      return { startMs: tMs, endMs: tMs + barStepMs, open: o, high: h, low: l, close: c };
    }
    if (b && typeof b === 'object') {
      const t = Number(b.timeMs ?? b.time);
      const tMs = t > 1e12 ? t : t * 1000;
      const o = Number(b.open), h = Number(b.high), l = Number(b.low), c = Number(b.close);
      if (!Number.isFinite(tMs) || !(o > 0 && h > 0 && l > 0 && c > 0) || h < l) return null;
      return { startMs: tMs, endMs: Number(b.endMs) || (tMs + barStepMs), open: o, high: h, low: l, close: c };
    }
    return null;
  }

  function reconcilePositionOnBars(prevState, posId, rawBars = [], rawFunding = [], cfgOverride, opts = {}) {
    const posIdx = prevState?.positions?.findIndex(p => p.id === posId) ?? -1;
    if (posIdx < 0) {
      return {
        state: prevState, closedTrade: null, fundingCount: 0, fundingNetU: 0,
        processedBars: 0, incompleteCoverage: false, gapRange: null,
      };
    }

    const cfg = normalizeCfg(cfgOverride || prevState.cfg);
    const barStepMs = Number(opts.barStepMs) || 60_000;
    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const allowTradeBarLiqFallback = opts.allowTradeBarLiqFallback !== false;

    const bars = (Array.isArray(rawBars) ? rawBars : [])
      .map(b => normalizeBarRow(b, barStepMs))
      .filter(Boolean)
      .sort((a, b) => a.startMs - b.startMs);

    const markBarMap = new Map();
    if (Array.isArray(opts.markBars)) {
      for (const mb of opts.markBars) {
        const norm = normalizeBarRow(mb, barStepMs);
        if (norm) markBarMap.set(norm.startMs, norm);
      }
    }

    const fundEvents = (Array.isArray(rawFunding) ? rawFunding : [])
      .map(f => ({
        timeMs: Number(f.timeMs ?? f.time),
        rate: Number(f.rate),
        markPx: Number(f.markPx) > 0 ? Number(f.markPx) : null,
      }))
      .filter(f => Number.isFinite(f.timeMs) && Number.isFinite(f.rate))
      .sort((a, b) => a.timeMs - b.timeMs);

    const state = cloneStateShallow(prevState, { positions: true });
    const pos = clonePosShallow(prevState.positions[posIdx]);
    state.positions[posIdx] = pos;
    let fundingLedgerCloned = false;
    const openedAt = pos.openedAt || 0;
    const coverageCursor = Math.max(openedAt, pos.reconciledThroughTs ?? pos.lastSyncedTs ?? openedAt);
    const isLong = pos.side !== '空';
    const feeRate = effectiveFeeRate(cfg, pos.exchange);

    let fundIdx = 0;
    while (fundIdx < fundEvents.length && fundEvents[fundIdx].timeMs <= (pos.lastFundedTs || openedAt)) {
      fundIdx++;
    }

    let fundingCount = 0;
    let fundingNetU = 0;
    let processedBars = 0;
    let incompleteCoverage = false;
    let gapRange = null;
    let expectedNextStart = null;

    const settleFundingUpTo = (limitMs, fallbackPx) => {
      while (fundIdx < fundEvents.length && fundEvents[fundIdx].timeMs <= limitMs) {
        const ev = fundEvents[fundIdx++];
        if (!fundingLedgerCloned) {
          state.fundingLedger = Array.isArray(prevState.fundingLedger) ? prevState.fundingLedger.slice() : [];
          fundingLedgerCloned = true;
        }
        const usePx = ev.markPx || fallbackPx;
        const row = applyFundingEventInPlace(state, pos, { timeMs: ev.timeMs, rate: ev.rate, markPx: usePx }, cfg);
        if (row) {
          fundingCount++;
          fundingNetU += row.cashFlow;
        }
      }
    };

    const makeExitResult = (res) => ({
      state: res.state,
      closedTrade: res.trade,
      fundingCount,
      fundingNetU: r4(fundingNetU),
      processedBars,
      incompleteCoverage,
      gapRange,
    });

    const stopLabelFor = () => {
      const avg = posAvgEntry(pos);
      const eps = calcPriceEps(avg);
      const isBe = isLong ? pos.stop >= avg - eps : pos.stop <= avg + eps;
      return isBe ? '离屏保本/锁利止损' : '离屏触发止损';
    };

    for (const bar of bars) {
      // 完全落在已覆盖游标之前的历史根直接跳过
      if (bar.endMs <= coverageCursor) continue;

      const isFinalized = bar.endMs <= nowMs;
      const mBar = markBarMap.get(bar.startMs) || null;
      const hasMarkRef = !!mBar || allowTradeBarLiqFallback;

      // 连续性校验：第一根有效柱若远超 coverageCursor，或相邻两根存在空洞，立即停在缺口前，绝不跳过未覆盖区间
      if (expectedNextStart === null) {
        if (bar.startMs > coverageCursor + barStepMs) {
          incompleteCoverage = true;
          gapRange = [coverageCursor, bar.startMs];
          break;
        }
      } else if (bar.startMs > expectedNextStart + barStepMs) {
        incompleteCoverage = true;
        gapRange = [expectedNextStart, bar.startMs];
        break;
      }

      // 情况 1: 开仓当根部分重叠柱 (bar.startMs < openedAt < bar.endMs)
      // 不能用 bar.low/bar.high 误杀开仓前影线；仅当该根已封盘时检查 bar.close（严格晚于 openedAt）
      if (bar.startMs < openedAt && bar.endMs > openedAt) {
        if (!isFinalized) break;
        processedBars++;
        settleFundingUpTo(bar.endMs, mBar ? mBar.close : bar.close);
        const liqPx = estimateLiqPrice(pos, cfg.mmr, feeRate);
        pos.liqPrice = liqPx;
        const closeMark = mBar ? mBar.close : bar.close;
        if (hasMarkRef && liqPx != null && (isLong ? closeMark <= liqPx : closeMark >= liqPx)) {
          const res = closePosition(state, posId, {
            fillPrice: liqPx, ratio: 1, ts: bar.endMs, reason: '离屏触发强平', isLiquidation: true, reconciledOffline: true,
          }, cfg);
          return makeExitResult(res);
        }
        if (pos.stop != null && (isLong ? bar.close <= pos.stop : bar.close >= pos.stop)) {
          const res = closePosition(state, posId, {
            fillPrice: bar.close, ratio: 1, ts: bar.endMs, reason: stopLabelFor(), reconciledOffline: true,
          }, cfg);
          return makeExitResult(res);
        }
        if (pos.tp != null && (isLong ? bar.close >= pos.tp : bar.close <= pos.tp)) {
          const res = closePosition(state, posId, {
            fillPrice: bar.close, ratio: 1, ts: bar.endMs, reason: '离屏触发止盈', reconciledOffline: true,
          }, cfg);
          return makeExitResult(res);
        }
        touchPosR(pos, bar.close);
        pos.lastPrice = bar.close;
        if (mBar) pos.lastMarkPx = mBar.close;
        pos.reconciledThroughTs = bar.endMs;
        pos.lastSyncedTs = Math.max(pos.lastSyncedTs || 0, bar.endMs);
        expectedNextStart = bar.endMs;
        continue;
      }

      // 情况 2: 正常持仓覆盖柱 (bar.startMs >= openedAt)
      processedBars++;

      // Step A: 先结算落在开盘时刻及之前的资金费事件 (<= bar.startMs)
      settleFundingUpTo(bar.startMs, mBar ? mBar.open : bar.open);
      const liqPx = estimateLiqPrice(pos, cfg.mmr, feeRate);
      pos.liqPrice = liqPx;

      // Step B: 已知时序——先判定开盘跳空（t = bar.startMs），避免跳空先打止损却被后续影线误判强平，且不收下一边界资金费
      const mOpen = mBar ? mBar.open : bar.open;
      if (hasMarkRef && liqPx != null && (isLong ? mOpen <= liqPx : mOpen >= liqPx)) {
        const res = closePosition(state, posId, {
          fillPrice: liqPx, ratio: 1, ts: bar.startMs, reason: '离屏触发强平', isLiquidation: true, reconciledOffline: true,
        }, cfg);
        return makeExitResult(res);
      }
      if (pos.stop != null && (isLong ? bar.open <= pos.stop : bar.open >= pos.stop)) {
        const res = closePosition(state, posId, {
          fillPrice: bar.open, ratio: 1, ts: bar.startMs, reason: stopLabelFor(), reconciledOffline: true,
        }, cfg);
        return makeExitResult(res);
      }
      if (pos.tp != null && (isLong ? bar.open >= pos.tp : bar.open <= pos.tp)) {
        const res = closePosition(state, posId, {
          fillPrice: bar.open, ratio: 1, ts: bar.startMs, reason: '离屏触发止盈', reconciledOffline: true,
        }, cfg);
        return makeExitResult(res);
      }

      // Step C: 柱内影线时序未知——按保守优先级（标记价强平 → 止损/保本 → 止盈）
      const intrabarTs = Math.min(bar.endMs, nowMs);
      const mLow = mBar ? mBar.low : bar.low;
      const mHigh = mBar ? mBar.high : bar.high;

      const hitLiq = hasMarkRef && liqPx != null && (isLong ? mLow <= liqPx : mHigh >= liqPx);
      if (hitLiq) {
        const res = closePosition(state, posId, {
          fillPrice: liqPx, ratio: 1, ts: intrabarTs, reason: '离屏触发强平', isLiquidation: true, reconciledOffline: true,
        }, cfg);
        return makeExitResult(res);
      }

      const hitStop = pos.stop != null && (isLong ? bar.low <= pos.stop : bar.high >= pos.stop);
      if (hitStop) {
        const res = closePosition(state, posId, {
          fillPrice: pos.stop, ratio: 1, ts: intrabarTs, reason: stopLabelFor(), reconciledOffline: true,
        }, cfg);
        return makeExitResult(res);
      }

      const hitTp = pos.tp != null && (isLong ? bar.high >= pos.tp : bar.low <= pos.tp);
      if (hitTp) {
        const res = closePosition(state, posId, {
          fillPrice: pos.tp, ratio: 1, ts: intrabarTs, reason: '离屏触发止盈', reconciledOffline: true,
        }, cfg);
        return makeExitResult(res);
      }

      // Step D: 本柱未触发离场
      if (isFinalized) {
        // 仅在柱封盘后，结算落在 (bar.startMs, bar.endMs] 内的资金费并推进历史覆盖游标
        settleFundingUpTo(bar.endMs, mBar ? mBar.close : bar.close);
        touchPosR(pos, bar.close, isLong ? bar.high : bar.low);
        pos.lastPrice = bar.close;
        if (mBar) pos.lastMarkPx = mBar.close;
        pos.reconciledThroughTs = bar.endMs;
        pos.lastSyncedTs = Math.max(pos.lastSyncedTs || 0, bar.endMs);
        expectedNextStart = bar.endMs;
      } else {
        // 形成中 K 线：绝不把 reconciledThroughTs 推到未来 bar.endMs，保证封盘后的新影线不会被跳过
        settleFundingUpTo(nowMs, mBar ? mBar.close : bar.close);
        touchPosR(pos, bar.close);
        pos.lastPrice = bar.close;
        if (mBar) pos.lastMarkPx = mBar.close;
        break;
      }
    }

    // 仅当覆盖完整无缺口时，结算剩余早于等于 nowMs 的历史资金费事件
    if (!incompleteCoverage) {
      const tailPx = bars.length ? bars[bars.length - 1].close : pos.lastPrice;
      settleFundingUpTo(nowMs, tailPx);
    }

    if (processedBars > 0 || fundingCount > 0) {
      state.updatedAt = Date.now();
    }
    return {
      state,
      closedTrade: null,
      fundingCount,
      fundingNetU: r4(fundingNetU),
      processedBars,
      incompleteCoverage,
      gapRange,
    };
  }

  // ---- 因果指标（MA / MACD / MA120 自动环境 / MA20-60 乖离档位） ----
  function sma(closes, period) {
    const out = new Array(closes.length).fill(null);
    let sum = 0;
    for (let i = 0; i < closes.length; i++) {
      sum += closes[i];
      if (i >= period) sum -= closes[i - period];
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  function computeMacdWithState(closes) {
    const n = closes ? closes.length : 0;
    const diff = new Array(n);
    const dea = new Array(n);
    const hist = new Array(n);
    if (!n) return { diff, dea, hist, prevEma12: null, prevEma26: null, prevDea: null };
    const k12 = 2 / 13;
    const k26 = 2 / 27;
    const k9 = 2 / 10;
    const om12 = 1 - k12;
    const om26 = 1 - k26;
    const om9 = 1 - k9;
    let e12 = closes[0];
    let e26 = closes[0];
    let d = 0;
    let de = 0;
    let prevEma12 = null;
    let prevEma26 = null;
    let prevDea = null;
    for (let i = 0; i < n; i++) {
      if (i === n - 1 && n > 1) {
        prevEma12 = e12;
        prevEma26 = e26;
        prevDea = de;
      }
      const v = closes[i];
      if (i > 0) {
        e12 = v * k12 + e12 * om12;
        e26 = v * k26 + e26 * om26;
      }
      d = e12 - e26;
      de = i === 0 ? d : d * k9 + de * om9;
      diff[i] = d;
      dea[i] = de;
      hist[i] = d - de;
    }
    return { diff, dea, hist, prevEma12, prevEma26, prevDea };
  }

  function computeMacd(closes) {
    const res = computeMacdWithState(closes);
    return { diff: res.diff, dea: res.dea, hist: res.hist };
  }

  function stepMacdPoint(prevState, closePx) {
    if (!prevState || prevState.prevEma12 == null) {
      return { ema12: closePx, ema26: closePx, diff: 0, dea: 0, hist: 0 };
    }
    const k12 = 2 / 13;
    const k26 = 2 / 27;
    const k9 = 2 / 10;
    const ema12 = closePx * k12 + prevState.prevEma12 * (1 - k12);
    const ema26 = closePx * k26 + prevState.prevEma26 * (1 - k26);
    const diff = ema12 - ema26;
    const dea = diff * k9 + prevState.prevDea * (1 - k9);
    return { ema12, ema26, diff, dea, hist: diff - dea };
  }

  function autoDetectMarketTags(candles) {
    if (!Array.isArray(candles) || candles.length < 125) return { ma120dir: null, pricepos: null };
    const n = candles.length;
    const getClose = i => {
      const c = candles[i];
      return Array.isArray(c) ? Number(c[4]) : Number(c.close);
    };
    let sCur = 0;
    for (let i = n - 120; i < n; i++) sCur += getClose(i);
    let sPrev = 0;
    for (let i = n - 125; i < n - 5; i++) sPrev += getClose(i);
    const cur = sCur / 120;
    const prev5 = sPrev / 120;
    if (!Number.isFinite(cur) || !Number.isFinite(prev5) || !(cur > 0)) return { ma120dir: null, pricepos: null };
    const slopePct = ((cur - prev5) / prev5) * 100;
    const ma120dir = slopePct > 0.25 ? 'MA120向上' : (slopePct < -0.25 ? 'MA120向下' : 'MA120走平');
    const pricepos = getClose(n - 1) >= cur ? '价格在MA120以上' : '价格在MA120以下';
    return { ma120dir, pricepos };
  }

  // ---- 三线止损（与练习模式 QuickCore 严格一致：本根极值 / 前波段分型 / 1.5×ATR14） ----
  function barHigh(c) { return Array.isArray(c) ? Number(c[2]) : Number(c?.high); }
  function barLow(c) { return Array.isArray(c) ? Number(c[3]) : Number(c?.low); }
  function barClose(c) { return Array.isArray(c) ? Number(c[4]) : Number(c?.close); }

  function atr14(candles) {
    const p = STOP_CFG.atrPeriod;
    if (!Array.isArray(candles) || candles.length < p + 1) return null;
    let sum = 0;
    for (let k = candles.length - p; k < candles.length; k++) {
      const h = barHigh(candles[k]);
      const l = barLow(candles[k]);
      const pc = barClose(candles[k - 1]);
      if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(pc)) return null;
      sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
    const val = sum / p;
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  function calcStopTier(candles, side = '多', method = 'bar', entryPx = null) {
    if (!Array.isArray(candles) || !candles.length) return null;
    const n = candles.length;
    const last = candles[n - 1];
    const isLong = side !== '空';
    const rawEntry = Number(entryPx);
    const entry = Number.isFinite(rawEntry) && rawEntry > 0 ? rawEntry : barClose(last);
    if (!Number.isFinite(entry) || !(entry > 0)) return null;

    let v = null;
    if (method === 'bar') {
      v = isLong ? barLow(last) : barHigh(last);
    } else if (method === 'atr') {
      const a = atr14(candles);
      v = a ? (isLong ? entry - STOP_CFG.atrStopMult * a : entry + STOP_CFG.atrStopMult * a) : null;
    } else if (method === 'swing') {
      // 最近一个已确认的 5 根分型极值（左右各 2 根），不含当前根；找不到时退回近 swingLookback 区间极值
      const from = Math.max(2, n - 1 - STOP_CFG.swingLookback);
      for (let k = n - 3; k >= from; k--) {
        const x = candles[k];
        const l1 = candles[k - 1], l2 = candles[k - 2];
        const r1 = candles[k + 1], r2 = candles[k + 2];
        if (!r2) continue;
        const px = isLong ? barLow(x) : barHigh(x);
        if (!Number.isFinite(px) || !(px > 0)) continue;
        const ok = isLong
          ? (barLow(l1) > px && barLow(l2) > px && barLow(r1) > px && barLow(r2) > px)
          : (barHigh(l1) < px && barHigh(l2) < px && barHigh(r1) < px && barHigh(r2) < px);
        if (ok && (isLong ? px < entry : px > entry)) {
          v = px;
          break;
        }
      }
      if (v == null) {
        const start = Math.max(0, n - 1 - STOP_CFG.swingLookback);
        let ext = isLong ? Infinity : -Infinity;
        for (let k = start; k < n; k++) {
          const p = isLong ? barLow(candles[k]) : barHigh(candles[k]);
          if (!Number.isFinite(p) || !(p > 0)) continue;
          if (isLong ? p < ext : p > ext) ext = p;
        }
        if (Number.isFinite(ext) && ext > 0) v = ext;
      }
    }

    if (!Number.isFinite(v) || !(v > 0)) return null;
    if (!(isLong ? v < entry : v > entry)) return null;
    const rounded = roundSig(v, 7);
    const entrySig = roundSig(entry, 7);
    if (!(rounded > 0) || !(isLong ? (rounded < entry && rounded < entrySig) : (rounded > entry && rounded > entrySig))) {
      return null;
    }
    return rounded;
  }

  function calcStopTiers(candles, side = '多', entryPx = null) {
    return {
      bar: calcStopTier(candles, side, 'bar', entryPx),
      swing: calcStopTier(candles, side, 'swing', entryPx),
      atr: calcStopTier(candles, side, 'atr', entryPx),
    };
  }

  // 构建历史乖离缓存（仅在 K 线数或前一根收盘价变化时构建一次，实时 Tick O(log N) 零分配查询）
  function createBiasCache(candles, tf = '1D') {
    if (!Array.isArray(candles) || candles.length < 60) return null;
    const n = candles.length;
    const getClose = i => {
      const c = candles[i];
      return Array.isArray(c) ? Number(c[4]) : Number(c.close);
    };
    let sum19 = 0;
    let sum59 = 0;
    for (let i = n - 60; i < n - 1; i++) {
      const v = getClose(i);
      sum59 += v;
      if (i >= n - 20) sum19 += v;
    }
    const lb = Math.min(n, BIAS_CFG.lookback[tf] || 360);
    const start = n - lb;
    const histCount = Math.max(0, (n - 1) - (start + 19));
    const histB20 = new Float64Array(histCount);
    let sum = 0;
    let outIdx = 0;
    for (let i = start; i < n - 1; i++) {
      const ci = getClose(i);
      sum += ci;
      if (i - 20 >= start) sum -= getClose(i - 20);
      if (i - start >= 19) {
        histB20[outIdx++] = (ci / (sum / 20) - 1) * 100;
      }
    }
    histB20.sort();
    const prevBar = candles[n - 2];
    const prevTime = Array.isArray(prevBar) ? Number(prevBar[0]) : Number(prevBar?.time);
    return {
      n,
      tf,
      prevTime,
      prevClose: getClose(n - 2),
      sum19,
      sum59,
      histB20,
      totalCnt: histCount + 1,
    };
  }

  function evalBiasFromCache(cache, liveClose) {
    if (!cache || !(liveClose > 0)) return null;
    const ma20 = (cache.sum19 + liveClose) / 20;
    const ma60 = (cache.sum59 + liveClose) / 60;
    const b20 = (liveClose / ma20 - 1) * 100;
    const b60 = (liveClose / ma60 - 1) * 100;
    // 二分统计 histB20 中 <= b20 的数量，再加上当前根本身 (+1)
    const arr = cache.histB20;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] <= b20) lo = mid + 1;
      else hi = mid;
    }
    const p20 = cache.totalCnt > 0 ? (lo + 1) / cache.totalCnt : null;
    const c = BIAS_CFG;
    let level = 'normal';
    if (b20 >= c.l2 || (p20 != null && p20 >= c.p2)) level = 'l2';
    else if (b20 >= c.l1 || (p20 != null && p20 >= c.p1)) level = 'l1';
    else if (b20 <= c.rb || (p20 != null && p20 <= c.pr)) level = 'panic';
    return { close: liveClose, ma20, ma60, b20: r2(b20), b60: r2(b60), p20, level };
  }

  function computeBiasSnapshot(candles, tf = '1D') {
    if (!Array.isArray(candles) || candles.length < 60) return null;
    const n = candles.length;
    const getClose = i => {
      const c = candles[i];
      return Array.isArray(c) ? Number(c[4]) : Number(c.close);
    };
    let s20 = 0, s60 = 0;
    for (let i = n - 60; i < n; i++) {
      const v = getClose(i);
      s60 += v;
      if (i >= n - 20) s20 += v;
    }
    const ma20 = s20 / 20, ma60 = s60 / 60;
    const last = getClose(n - 1);
    const b20 = (last / ma20 - 1) * 100;
    const b60 = (last / ma60 - 1) * 100;
    const lb = Math.min(n, BIAS_CFG.lookback[tf] || 360);
    const start = n - lb;
    let sum = 0, cnt = 0, le = 0;
    for (let i = start; i < n; i++) {
      const ci = getClose(i);
      sum += ci;
      if (i - 20 >= start) sum -= getClose(i - 20);
      if (i - start >= 19) {
        cnt++;
        if (i === n - 1 || (ci / (sum / 20) - 1) * 100 <= b20) le++;
      }
    }
    const p20 = cnt ? le / cnt : null;
    const c = BIAS_CFG;
    let level = 'normal';
    if (b20 >= c.l2 || (p20 != null && p20 >= c.p2)) level = 'l2';
    else if (b20 >= c.l1 || (p20 != null && p20 >= c.p1)) level = 'l1';
    else if (b20 <= c.rb || (p20 != null && p20 <= c.pr)) level = 'panic';
    return { close: last, ma20, ma60, b20: r2(b20), b60: r2(b60), p20, level };
  }

  // ---- 多维绩效归因统计与 CSV/JSON 导入导出 ----
  function computeMaxDrawdownPct(curve) {
    if (!Array.isArray(curve) || curve.length < 2) return 0;
    let peak = -Infinity, maxDd = 0;
    for (const pt of curve) {
      const eq = Number(pt?.equity);
      if (!Number.isFinite(eq)) continue;
      if (eq > peak) peak = eq;
      if (peak > 0) {
        const dd = ((peak - eq) / peak) * 100;
        if (dd > maxDd) maxDd = dd;
      }
    }
    return r2(maxDd);
  }

  function computePerformanceStats(state, priceMap = {}) {
    const trades = Array.isArray(state?.trades) ? state.trades : [];
    const acct = accountSummary(state, priceMap);
    const n = trades.length;
    let wins = 0, grossWin = 0, grossLoss = 0;
    let sumGrossPnl = 0, sumFees = 0, sumFunding = 0, sumNetPnl = 0;
    const rVals = [], maxRVals = [];
    const byExchange = Object.create(null);
    const bySymbol = Object.create(null);
    const byLogic = Object.create(null);
    const byExitTag = Object.create(null);

    const accGroup = (map, key, tr) => {
      if (!key || FORBIDDEN_KEYS.has(key)) return;
      const g = map[key] || (map[key] = { key, count: 0, wins: 0, netPnl: 0, fees: 0, funding: 0 });
      g.count++;
      if (tr.netPnl > 0) g.wins++;
      g.netPnl += Number(tr.netPnl) || 0;
      g.fees += Number(tr.totalFee) || 0;
      g.funding += Number(tr.fundingPnl) || 0;
    };

    for (const tr of trades) {
      const net = Number(tr.netPnl) || 0;
      if (net > 0) { wins++; grossWin += net; }
      else if (net < 0) { grossLoss += Math.abs(net); }
      sumGrossPnl += Number(tr.grossPnl) || 0;
      sumFees += Number(tr.totalFee) || 0;
      sumFunding += Number(tr.fundingPnl) || 0;
      sumNetPnl += net;
      if (tr.rMult != null && Number.isFinite(Number(tr.rMult))) rVals.push(Number(tr.rMult));
      if (tr.maxR != null && Number.isFinite(Number(tr.maxR))) maxRVals.push(Number(tr.maxR));

      accGroup(byExchange, tr.exchange, tr);
      accGroup(bySymbol, `${EXCHANGES[tr.exchange]?.short || tr.exchange}:${tr.coin || tr.symbol}`, tr);

      // 拆解入场信号标签做归因
      const tags = [];
      if (tr.tags && Array.isArray(tr.tags.entry) && tr.tags.entry.length) {
        for (const t of tr.tags.entry) tags.push(String(t));
      } else if (tr.logic) {
        tags.push(String(tr.logic).slice(0, 32));
      } else {
        tags.push('未记录逻辑');
      }
      for (const tg of new Set(tags)) accGroup(byLogic, tg, tr);

      // 平仓复盘执行标签归因
      if (Array.isArray(tr.exitTags) && tr.exitTags.length) {
        for (const et of new Set(tr.exitTags.map(x => String(x).trim()).filter(Boolean))) {
          accGroup(byExitTag, et, tr);
        }
      }
    }

    const sortGroups = map => Object.values(map)
      .map(g => ({ ...g, winRate: g.count ? r2((g.wins / g.count) * 100) : 0, netPnl: r2(g.netPnl), fees: r2(g.fees), funding: r2(g.funding) }))
      .sort((a, b) => b.count - a.count || b.netPnl - a.netPnl);

    const avgR = rVals.length ? r2(rVals.reduce((a, b) => a + b, 0) / rVals.length) : null;
    const avgMaxR = maxRVals.length ? r2(maxRVals.reduce((a, b) => a + b, 0) / maxRVals.length) : null;
    const profitFactor = grossLoss > 0 ? r2(grossWin / grossLoss) : (grossWin > 0 ? Infinity : null);

    const ddSeries = Array.isArray(state?.equityCurve) && state.equityCurve.length
      ? [...state.equityCurve, { ts: Date.now(), equity: acct.equity }]
      : [{ ts: Date.now() - 1000, equity: acct.initialCapital }, { ts: Date.now(), equity: acct.equity }];

    return {
      account: acct,
      tradeCount: n,
      winCount: wins,
      winRate: n ? r2((wins / n) * 100) : null,
      profitFactor,
      maxDrawdownPct: computeMaxDrawdownPct(ddSeries),
      avgR,
      avgMaxR,
      sumGrossPnl: r2(sumGrossPnl),
      sumFees: r2(sumFees),
      sumFunding: r2(sumFunding),
      sumNetPnl: r2(sumNetPnl),
      byExchange: sortGroups(byExchange),
      bySymbol: sortGroups(bySymbol),
      byLogic: sortGroups(byLogic),
      byExitTag: sortGroups(byExitTag),
    };
  }

  function csvCell(v) {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function buildTradesCsv(trades = []) {
    const cols = [
      'id', 'exchange', 'symbol', 'side', 'leverage', 'qty', 'ratio', 'avgEntry', 'exitPrice',
      'margin', 'grossPnl', 'openFee', 'closeFee', 'totalFee', 'fundingPnl', 'netPnl', 'netPnlPctMargin',
      'rMult', 'maxR', 'openedAt', 'closedAt', 'holdMin', 'adds', 'logic', 'note', 'exitReason', 'exitLogic',
      'exitTags', 'reviewNote',
    ];
    const header = cols.join(',');
    const rows = (Array.isArray(trades) ? trades : []).map(tr => cols.map(k => {
      if (k === 'openedAt' || k === 'closedAt') {
        const ms = Number(tr[k]);
        return csvCell(Number.isFinite(ms) ? new Date(ms).toISOString() : '');
      }
      if (k === 'exitTags') {
        return csvCell(Array.isArray(tr.exitTags) ? tr.exitTags.join('|') : '');
      }
      return csvCell(tr[k]);
    }).join(','));
    return '\ufeff' + [header, ...rows].join('\n');
  }

  // ---- 类型化导入备份消毒（防原型污染/非法数值） ----
  function sanitizeStateBackup(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const src = raw.state && typeof raw.state === 'object' ? raw.state : raw;
    const cfg = normalizeCfg(src.cfg);
    const cash = Number(src.cashBalance);
    if (!Number.isFinite(cash) || cash < 0) return null;

    const cleanPos = [];
    if (Array.isArray(src.positions)) {
      for (const p of src.positions.slice(0, 100)) {
        if (!p || typeof p !== 'object') continue;
        if (!EXCHANGE_IDS.includes(p.exchange)) continue;
        const sym = normalizeSymbol(p.exchange, p.symbol).slice(0, 32);
        const qty = Number(p.qty), avg = Number(p.avgEntry), cm = Number(p.cashMargin);
        if (!sym || !(qty > 0) || !(avg > 0) || !(cm >= 0)) continue;
        const side = p.side === '空' ? '空' : '多';
        const pos = {
          id: Math.max(1, Math.round(Number(p.id) || (cleanPos.length + 1))),
          uid: String(p.uid || makeId('pos')).slice(0, 48),
          exchange: p.exchange,
          symbol: sym,
          coin: displayCoin(p.exchange, sym),
          tf: String(p.tf || '1H').slice(0, 8),
          side,
          leverage: clamp(Number(p.leverage) || cfg.defaultLeverage, 1, 125),
          qty: r8(qty),
          avgEntry: roundSig(avg, 7),
          cashMargin: r6(cm),
          floatAddMargin: Math.max(0, r6(Number(p.floatAddMargin) || 0)),
          openFeePaid: Math.max(0, r6(Number(p.openFeePaid) || 0)),
          fundingPnl: Number.isFinite(Number(p.fundingPnl)) ? r6(Number(p.fundingPnl)) : 0,
          feeSlipBps: Number.isFinite(Number(p.feeSlipBps)) ? clamp(Number(p.feeSlipBps), 0, 200) : effectiveFeeSlipBps(cfg, p.exchange),
          stop: Number.isFinite(Number(p.stop)) && Number(p.stop) > 0 ? roundSig(Number(p.stop), 7) : null,
          tp: Number.isFinite(Number(p.tp)) && Number(p.tp) > 0 ? roundSig(Number(p.tp), 7) : null,
          rEntry: Number.isFinite(Number(p.rEntry)) && Number(p.rEntry) > 0 ? Number(p.rEntry) : null,
          rStop: Number.isFinite(Number(p.rStop)) && Number(p.rStop) > 0 ? Number(p.rStop) : null,
          curR: Number.isFinite(Number(p.curR)) ? r2(Number(p.curR)) : 0,
          maxR: Number.isFinite(Number(p.maxR)) ? r2(Number(p.maxR)) : 0,
          openedAt: Number.isFinite(Number(p.openedAt)) ? Number(p.openedAt) : Date.now(),
          reconciledThroughTs: Number.isFinite(Number(p.reconciledThroughTs))
            ? Number(p.reconciledThroughTs)
            : (Number.isFinite(Number(p.lastSyncedTs)) ? Number(p.lastSyncedTs) : (Number.isFinite(Number(p.openedAt)) ? Number(p.openedAt) : Date.now())),
          lastTickTs: Number.isFinite(Number(p.lastTickTs)) ? Number(p.lastTickTs) : Date.now(),
          lastSyncedTs: Number.isFinite(Number(p.lastSyncedTs)) ? Number(p.lastSyncedTs) : Date.now(),
          lastFundedTs: Number.isFinite(Number(p.lastFundedTs)) ? Number(p.lastFundedTs) : Date.now(),
          lastPrice: Number.isFinite(Number(p.lastPrice)) && Number(p.lastPrice) > 0 ? Number(p.lastPrice) : avg,
          lastMarkPx: Number.isFinite(Number(p.lastMarkPx)) && Number(p.lastMarkPx) > 0 ? Number(p.lastMarkPx) : avg,
          logic: String(p.logic || '').slice(0, 240),
          note: String(p.note || '').slice(0, 300),
          tags: p.tags && typeof p.tags === 'object' && !Array.isArray(p.tags) ? {
            market: Array.isArray(p.tags.market) ? p.tags.market.slice(0, 6).map(x => String(x).slice(0, 32)) : [],
            entry: Array.isArray(p.tags.entry) ? p.tags.entry.slice(0, 12).map(x => String(x).slice(0, 32)) : [],
          } : null,
          entries: Array.isArray(p.entries) ? p.entries.slice(0, 50).map(e => ({
            ts: Number.isFinite(Number(e?.ts)) ? Number(e.ts) : Date.now(),
            price: Number.isFinite(Number(e?.price)) && Number(e.price) > 0 ? Number(e.price) : avg,
            qty: Number.isFinite(Number(e?.qty)) && Number(e.qty) > 0 ? Number(e.qty) : qty,
            margin: Number.isFinite(Number(e?.margin)) && Number(e.margin) >= 0 ? Number(e.margin) : cm,
            leverage: clamp(Number(e?.leverage) || cfg.defaultLeverage, 1, 125),
            openFee: Math.max(0, Number(e?.openFee) || 0),
            logic: String(e?.logic || '').slice(0, 160),
            isFloatAdd: e?.isFloatAdd === true,
          })) : [],
        };
        pos.liqPrice = estimateLiqPrice(pos, cfg.mmr, effectiveFeeRate(cfg, pos.exchange));
        cleanPos.push(pos);
      }
    }

    const cleanTrades = [];
    if (Array.isArray(src.trades)) {
      for (const tr of src.trades.slice(0, 2000)) {
        if (!tr || typeof tr !== 'object') continue;
        if (!EXCHANGE_IDS.includes(tr.exchange)) continue;
        const sym = normalizeSymbol(tr.exchange, tr.symbol).slice(0, 32);
        const net = Number(tr.netPnl);
        if (!sym || !Number.isFinite(net)) continue;
        cleanTrades.push({
          id: String(tr.id || makeId('tr')).slice(0, 48),
          pid: Math.round(Number(tr.pid) || 0),
          exchange: tr.exchange,
          symbol: sym,
          coin: displayCoin(tr.exchange, sym),
          tf: String(tr.tf || '1H').slice(0, 8),
          side: tr.side === '空' ? '空' : '多',
          leverage: clamp(Number(tr.leverage) || 5, 1, 125),
          qty: Number.isFinite(Number(tr.qty)) ? r8(Number(tr.qty)) : 0,
          ratio: clamp(Number(tr.ratio) || 1, 0.01, 1),
          partial: tr.partial === true,
          avgEntry: Number.isFinite(Number(tr.avgEntry)) ? Number(tr.avgEntry) : 0,
          exitPrice: Number.isFinite(Number(tr.exitPrice)) ? Number(tr.exitPrice) : 0,
          margin: Number.isFinite(Number(tr.margin)) ? r2(Number(tr.margin)) : 0,
          grossPnl: Number.isFinite(Number(tr.grossPnl)) ? r2(Number(tr.grossPnl)) : r2(net),
          openFee: Number.isFinite(Number(tr.openFee)) ? r4(Number(tr.openFee)) : 0,
          closeFee: Number.isFinite(Number(tr.closeFee)) ? r4(Number(tr.closeFee)) : 0,
          totalFee: Number.isFinite(Number(tr.totalFee)) ? r4(Number(tr.totalFee)) : 0,
          fundingPnl: Number.isFinite(Number(tr.fundingPnl)) ? r4(Number(tr.fundingPnl)) : 0,
          netPnl: r2(net),
          netPnlPctMargin: Number.isFinite(Number(tr.netPnlPctMargin)) ? r2(Number(tr.netPnlPctMargin)) : 0,
          rMult: tr.rMult != null && Number.isFinite(Number(tr.rMult)) ? r2(Number(tr.rMult)) : null,
          maxR: tr.maxR != null && Number.isFinite(Number(tr.maxR)) ? r2(Number(tr.maxR)) : null,
          stop: Number.isFinite(Number(tr.stop)) ? Number(tr.stop) : null,
          tp: Number.isFinite(Number(tr.tp)) ? Number(tr.tp) : null,
          rStop: Number.isFinite(Number(tr.rStop)) ? Number(tr.rStop) : null,
          openedAt: Number.isFinite(Number(tr.openedAt)) ? Number(tr.openedAt) : Date.now(),
          closedAt: Number.isFinite(Number(tr.closedAt)) ? Number(tr.closedAt) : Date.now(),
          holdMin: Math.max(0, Math.round(Number(tr.holdMin) || 0)),
          adds: Math.max(0, Math.round(Number(tr.adds) || 0)),
          logic: String(tr.logic || '').slice(0, 240),
          note: String(tr.note || '').slice(0, 300),
          tags: tr.tags && typeof tr.tags === 'object' && !Array.isArray(tr.tags) ? {
            market: Array.isArray(tr.tags.market) ? tr.tags.market.slice(0, 6).map(x => String(x).slice(0, 32)) : [],
            entry: Array.isArray(tr.tags.entry) ? tr.tags.entry.slice(0, 12).map(x => String(x).slice(0, 32)) : [],
          } : null,
          exitReason: String(tr.exitReason || '手动平仓').slice(0, 48),
          exitLogic: String(tr.exitLogic || '').slice(0, 200),
          exitTags: sanitizeExitTags(tr.exitTags),
          reviewNote: String(tr.reviewNote || '').trim().slice(0, 300),
          reconciledOffline: tr.reconciledOffline === true,
        });
      }
    }

    const cleanFunding = [];
    if (Array.isArray(src.fundingLedger)) {
      for (const f of src.fundingLedger.slice(0, 1000)) {
        if (!f || typeof f !== 'object' || !EXCHANGE_IDS.includes(f.exchange)) continue;
        const cf = Number(f.cashFlow), ts = Number(f.ts), rate = Number(f.rate);
        if (!Number.isFinite(cf) || !Number.isFinite(ts) || !Number.isFinite(rate)) continue;
        cleanFunding.push({
          id: String(f.id || makeId('fnd')).slice(0, 48),
          pid: Math.round(Number(f.pid) || 0),
          exchange: f.exchange,
          symbol: normalizeSymbol(f.exchange, f.symbol).slice(0, 32),
          coin: String(f.coin || displayCoin(f.exchange, f.symbol)).toUpperCase().slice(0, 20),
          side: f.side === '空' ? '空' : '多',
          ts, rate,
          markPx: Number.isFinite(Number(f.markPx)) ? Number(f.markPx) : 0,
          qty: Number.isFinite(Number(f.qty)) ? Number(f.qty) : 0,
          cashFlow: r4(cf),
        });
      }
    }

    const cleanCurve = Array.isArray(src.equityCurve)
      ? src.equityCurve.slice(-500).map(pt => ({ ts: Number(pt?.ts), equity: Number(pt?.equity) }))
          .filter(pt => Number.isFinite(pt.ts) && Number.isFinite(pt.equity))
      : [];

    const cleanWatch = Array.isArray(src.watchlist)
      ? src.watchlist.slice(0, 60)
          .filter(w => w && EXCHANGE_IDS.includes(w.exchange) && String(w.symbol || '').trim())
          .map(w => ({ exchange: w.exchange, symbol: normalizeSymbol(w.exchange, w.symbol).slice(0, 32) }))
      : DEFAULT_WATCHLIST.map(x => ({ ...x }));

    const maxPid = Math.max(
      Number(src.posSeq) || 1,
      ...cleanPos.map(p => p.id + 1),
      ...cleanTrades.map(t => (t.pid || 0) + 1)
    );

    const cleanPendingFunding = Array.isArray(src.pendingFunding)
      ? src.pendingFunding.slice(0, 200)
          .filter(x => x && typeof x === 'object' && EXCHANGE_IDS.includes(x.exchange) && Number(x.qty) > 0)
          .map(x => ({
            id: String(x.id || makeId('pfnd')).slice(0, 48),
            tradeId: String(x.tradeId || '').slice(0, 48),
            pid: Math.round(Number(x.pid) || 0),
            exchange: x.exchange,
            symbol: normalizeSymbol(x.exchange, x.symbol).slice(0, 32),
            coin: String(x.coin || displayCoin(x.exchange, x.symbol)).toUpperCase().slice(0, 20),
            side: x.side === '空' ? '空' : '多',
            qty: r8(Number(x.qty)),
            fromMs: Number(x.fromMs) || 0,
            closedAt: Number(x.closedAt) || Date.now(),
            fallbackPx: Number(x.fallbackPx) || 0,
          }))
      : [];

    return {
      schemaVersion: SCHEMA_VERSION,
      engineVersion: VERSION,
      persistRev: Math.max(1, Math.round(Number(src.persistRev) || 1)),
      createdAt: Number.isFinite(Number(src.createdAt)) ? Number(src.createdAt) : Date.now(),
      updatedAt: Number.isFinite(Number(src.updatedAt)) ? Number(src.updatedAt) : Date.now(),
      cfg,
      cashBalance: r6(cash),
      posSeq: Math.max(1, Math.round(maxPid)),
      positions: cleanPos,
      trades: cleanTrades,
      fundingLedger: cleanFunding,
      pendingFunding: cleanPendingFunding,
      equityCurve: cleanCurve.length ? cleanCurve : [{ ts: Date.now(), equity: r2(cash) }],
      watchlist: cleanWatch.length ? cleanWatch : DEFAULT_WATCHLIST.map(x => ({ ...x })),
    };
  }

  const api = {
    VERSION,
    SCHEMA_VERSION,
    EXCHANGES,
    EXCHANGE_IDS,
    DEFAULT_WATCHLIST,
    DEFAULT_CFG,
    EXIT_TAG_GROUPS,
    BIAS_CFG,
    STOP_CFG,
    normalizeCfg,
    effectiveFeeSlipBps,
    effectiveFeeRate,
    normalizeSymbol,
    marketKey,
    displayCoin,
    roundSig,
    calcPriceEps,
    formatGrouped,
    formatPrice,
    formatQty,
    formatUsd,
    formatR,
    createInitialState,
    resetAccountState,
    posAvgEntry,
    posUnrealizedPnl,
    posNotional,
    estimateLiqPrice,
    accountSummary,
    validateStopTp,
    calcRiskSizedOrder,
    calcMarginSizedOrder,
    ensureRBasis,
    rMultiple,
    touchPosR,
    posBeState,
    openMarketPosition,
    addBudgetForPosition,
    addToPosition,
    updatePositionLevels,
    pushPosBreakeven,
    pushAllBreakeven,
    closePosition,
    sanitizeExitTags,
    updateTradeReview,
    suggestExitTags,
    hasUnsettledFundingBoundary,
    reconcilePendingFundingOnEvents,
    evaluateLiveTick,
    reconcilePositionOnBars,
    sma,
    computeMacd,
    computeMacdWithState,
    stepMacdPoint,
    autoDetectMarketTags,
    atr14,
    calcStopTier,
    calcStopTiers,
    createBiasCache,
    evalBiasFromCache,
    computeBiasSnapshot,
    computeMaxDrawdownPct,
    computePerformanceStats,
    buildTradesCsv,
    sanitizeStateBackup,
  };

  root.SimCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
