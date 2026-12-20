// apps/perpsim-mobile/js/app.js
// 永续模拟 · PerpSim 移动端主控逻辑（rAF 合批 + Keyed 定点 DOM Patch + Apple 级状态动效 + 极简交互与统一中文文案）
(function () {
  'use strict';

  const C = window.SimCore;
  const Hub = window.ExchangeHub;
  const Persist = window.PerpPersist;
  const ChartMod = window.PerpChart;
  const M = window.PerpMotion;

  const APP_BUILD_REV = '20261220-1';
  const MARKET_PAGE_SIZE = 20;
  const CANDLE_CACHE_MAX = 8;
  const CANDLE_CACHE_SOFT_MS = 15_000;
  const MARKET_CACHE_LS_PREFIX = 'perpsim_mktcat_v1:';
  const MARKET_CACHE_TTL_MS = 6 * 3600_000;
  const KLINE_CACHE_LS_KEY = 'perpsim_kline_v1';
  const KLINE_CACHE_TTL_MS = 20 * 60_000;
  const TAB_ORDER = ['markets', 'trade', 'positions', 'review'];
  const SUBTAB_ORDER = ['stats', 'trades', 'funding', 'settings'];

  const MARKET_TAGS = [
    'MA120向上', 'MA120向下', 'MA120走平',
    '价格在MA120以上', '价格在MA120以下',
  ];
  const ENTRY_TAGS = [
    '趋势延续', '回踩均线', '箱体突破', '二次测试',
    '强势裸K', 'Pinbar反转', '结构背离', '顺势加仓', '资金费套利',
  ];
  const EXIT_REASONS = [
    '按计划止盈', '保护利润', '保本离场', '趋势走弱', '打损离场', '手动平仓',
  ];

  const SVG_SUN = '<circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>';
  const SVG_MOON = '<path d="M12.8 9.8A5.2 5.2 0 1 1 6.2 3.2a4.3 4.3 0 0 0 6.6 6.6Z" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/>';
  const SVG_SHIELD = '<svg class="ui-ico" style="width:13px;height:13px" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8 3 4v3.8c0 3.2 2.1 5.6 5 6.4 2.9-.8 5-3.2 5-6.4V4L8 1.8Z" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/></svg>';
  const SVG_CHECK = '<svg class="ui-ico" style="width:13px;height:13px" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  // ---- 应用运行态 ----
  let state = C.createInitialState();
  let ui = { ...Persist.DEFAULT_UI_PREFS };
  let chartCtrl = null;
  let liveFeed = null;

  const marketCatalog = { hyperliquid: [], okx: [], binance: [] };
  const marketFromDisk = { hyperliquid: false, okx: false, binance: false };
  const marketLoading = { hyperliquid: false, okx: false, binance: false };
  const marketErrors = { hyperliquid: '', okx: '', binance: '' };
  const marketErrCodes = { hyperliquid: '', okx: '', binance: '' };
  const wsStatus = { hyperliquid: 'idle', okx: 'idle', binance: 'idle' };
  const priceMap = Object.create(null); // "ex|SYM" -> { lastPx, lastTs, markPx, markTs, fundingRate, nextFundingTime, chg24hPct, ts }
  let swRegistration = null;

  let activeCandles = [];
  let activeCandlesMeta = { exchange: '', symbol: '', tf: '', loaded: false };
  let chartLoadSeq = 0;
  let marketFetchSeq = Object.create(null);
  let reconcileInFlight = null;
  let accountEpoch = 1;
  const reconcilingMarkets = new Set();
  const offlineGapMarkets = new Set();

  let pollTimer = null;
  let resetArmTimer = null;
  let resetArmed = false;
  let toastTimer = null;
  let toastCloseTimer = null;
  let toastUndoHandler = null;
  let autoSaveTimer = null;
  let autoSaveBadgeTimer = null;
  let settingsMounted = false;
  let settingsAdvOpen = false;
  let settingsPaneGen = 0;
  let pendingSettingsSave = null;
  let pendingImportState = null;

  let reviewSubtab = 'stats';
  let marketExchangeTab = 'hyperliquid';
  let marketCategory = 'all'; // 'all' | 'crypto' | 'stock' | 'commodity'
  let marketFavOnly = false;
  let marketVisibleLimit = MARKET_PAGE_SIZE;
  let marketFilteredItems = [];
  let marketLoadObserver = null;
  let lastDiagResults = null;
  let diagRunning = false;
  let activeSheet = null;
  let orderDockOpen = false;
  let orderMoreOpen = false;
  let quickPosPopOpen = false;
  let quickPosPopAnchor = null;
  let quickPosPopSig = '';
  let postTagTradeId = null;
  const postTagSelected = new Set();
  let sheetPosId = null;
  let sheetSessionSeq = 0;
  let submittingOrder = false;
  let submittingAdd = false;
  let submittingLevels = false;
  const closingPositionUids = new Set();

  // rAF 渲染合批脏标记（杜绝单帧重复销毁重建 DOM）
  let renderRaf = 0;
  const dirty = { top: false, trade: false, positions: false, markets: false, sheet: false };
  const dirtyMarketKeys = new Set();
  let prevTopEquity = null;
  let prevTradePx = null;
  let lastStatsLiveRefresh = 0;

  // 性能缓存：K 线 LRU + 在途去重 + 邻周期预取、乖离缓存、O(1) DOM 引用池、去重签名
  const candleCache = new Map(); // "ex|sym|tf" -> { bars, ts }
  const candleInFlight = new Map(); // "ex|sym|tf" -> Promise<bars>
  let prefetchTimer = null;
  let biasCache = null;
  const marketRowRefs = new Map(); // k -> { row, coinLine, pxEl, chgEl, fndEl }
  let legendRefs = null;
  let acctStripRefs = null;
  let lastDockBeSig = '';
  let lastGlobalBeSig = '';
  let isCompactViewport = window.innerWidth <= 359;
  let cachedPerfStatic = { trades: null, funding: null, stats: null };

  // 三线止损元信息（与 chart.js / 练习模式保持同一色标与文案）
  const STOP_TIER_ORDER = ChartMod?.STOP_TIER_ORDER || ['bar', 'swing', 'atr'];
  const STOP_TIER_SPEC = ChartMod?.STOP_TIER_SPEC || {
    bar:   { label: '本根极值', short: '本根', color: '#f59e0b' },
    swing: { label: '前波段',   short: '波段', color: '#0ea5e9' },
    atr:   { label: '1.5×ATR',  short: 'ATR',  color: '#a855f7' },
  };

  // 开单表单态
  const orderDraft = {
    side: '多',
    mode: 'risk', // 'risk' | 'margin'
    riskUnit: 'pct', // 'pct' | 'usd'
    tpMode: 'none', // 'none' | '1.5' | '2' | '3' | 'custom'
    tagsOpen: false,
    selectedMarketTags: new Set(),
    selectedEntryTags: new Set(),
    pickingFor: null, // 'levels' | null
    stopPresetKey: '',
    stopMethod: '', // 'bar' | 'swing' | 'atr' | 'pct' | 'chart' | 'manual' | ''
    marginStopMethod: '', // 'bar' | 'swing' | 'atr' | 'chart' | 'manual' | ''
    lvlStopMethod: '', // 'bar' | 'swing' | 'atr' | 'chart' | 'manual' | ''
    marginPctKey: '',
    smartStopHint: '',
  };
  let closeDraft = { ratio: 1, reason: '手动平仓' };
  let addDraft = { mode: 'float', openedWithFloat: false }; // 'float' | 'cash'

  // ---- 工具函数 ----
  const $ = id => document.getElementById(id);

  function readNumericField(el, label, { required = false, round = true } = {}) {
    if (!el) return required ? { ok: false, value: null, error: `请输入${label}` } : { ok: true, value: null };
    if (el.validity && el.validity.badInput) {
      return { ok: false, value: null, error: `${label}格式无效，请输入有效数字` };
    }
    const raw = String(el.value ?? '').trim();
    if (!raw) {
      return required ? { ok: false, value: null, error: `请输入${label}` } : { ok: true, value: null };
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || !(num > 0)) {
      return { ok: false, value: null, error: `${label}须为大于 0 的有效数字` };
    }
    return { ok: true, value: round ? C.roundSig(num, 7) : num };
  }

  function clearResetArm() {
    resetArmed = false;
    clearTimeout(resetArmTimer);
    resetArmTimer = null;
    const b = $('btnResetAccount');
    if (b) {
      b.classList.remove('armed');
      b.textContent = '清空战绩并重置模拟账本';
    }
  }

  function cancelPendingSettingsSave() {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
    pendingSettingsSave?.cancel?.();
    pendingSettingsSave = null;
  }

  function flushPendingSettingsSave() {
    if (autoSaveTimer && pendingSettingsSave) {
      pendingSettingsSave.flush();
    }
  }

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtU(v, opts = {}) {
    const x = Number(v);
    if (!Number.isFinite(x)) return '—';
    const pre = x < 0 ? '-' : (opts.signed && x > 0 ? '+' : '');
    const digits = opts.digits != null ? opts.digits : 2;
    return `${pre}${C.formatGrouped(Math.abs(x), digits, digits)}U`;
  }

  function fmtPct(v, signed = true) {
    const x = Number(v);
    if (!Number.isFinite(x)) return '—';
    const pre = signed && x > 0 ? '+' : '';
    return `${pre}${x.toFixed(2)}%`;
  }

  function fmtFeePct(bps) {
    const x = Number(bps);
    if (!Number.isFinite(x)) return '0.07%';
    return `${Number((x / 100).toFixed(4))}%`;
  }

  function fmtFunding(rate) {
    const x = Number(rate);
    if (!Number.isFinite(x)) return '—';
    const pct = x * 100;
    const pre = pct > 0 ? '+' : '';
    return `${pre}${pct.toFixed(4)}%`;
  }

  function fmtVolUsd(v) {
    const x = Number(v);
    if (!Number.isFinite(x) || x <= 0) return '—';
    if (x >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
    if (x >= 1e6) return `$${(x / 1e6).toFixed(1)}M`;
    if (x >= 1e3) return `$${(x / 1e3).toFixed(0)}K`;
    return `$${x.toFixed(0)}`;
  }

  function fmtTimeShort(ms) {
    if (!Number.isFinite(Number(ms))) return '—';
    const d = new Date(Number(ms));
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtHold(min) {
    const m = Math.max(0, Math.round(Number(min) || 0));
    if (m < 60) return `${m}分`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}时${m % 60 ? (m % 60) + '分' : ''}`;
    return `${Math.floor(h / 24)}天${h % 24}时`;
  }

  // ---- 弹簧 Toast（支持 tone 与可点击撤销按钮） ----
  function hideToast() {
    const el = $('toast');
    if (!el) return;
    el.dataset.open = 'false';
    toastUndoHandler = null;
    clearTimeout(toastCloseTimer);
    toastCloseTimer = setTimeout(() => {
      if (el.dataset.open !== 'true') el.classList.add('hidden');
    }, M.prefersReduced() ? 5 : 220);
  }

  function showToast(msg, optsOrMs = 2600) {
    const el = $('toast');
    if (!el) return;
    const opts = typeof optsOrMs === 'number' ? { duration: optsOrMs } : (optsOrMs || {});
    const duration = opts.duration ?? (opts.undo ? 4200 : 2600);
    const tone = opts.tone || 'info';

    clearTimeout(toastTimer);
    clearTimeout(toastCloseTimer);

    el.dataset.tone = tone;
    $('toastMsg').textContent = String(msg || '');
    const undoBtn = $('toastUndo');
    if (opts.undo && typeof opts.undo.onUndo === 'function') {
      toastUndoHandler = opts.undo.onUndo;
      undoBtn.textContent = opts.undo.label || '撤销';
      undoBtn.classList.remove('hidden');
    } else {
      toastUndoHandler = null;
      undoBtn.classList.add('hidden');
    }

    el.classList.remove('hidden');
    requestAnimationFrame(() => {
      el.dataset.open = 'true';
    });

    toastTimer = setTimeout(hideToast, duration);
  }

  function setCollapse(el, expanded) {
    if (!el) return;
    el.dataset.expanded = expanded ? 'true' : 'false';
  }

  // 常用中文搜索别名（方便在手机端直接搜「英伟达」「特斯拉」「黄金」「纳指」等）
  const SEARCH_ALIASES = {
    '英伟达': ['NVDA'],
    '特斯拉': ['TSLA'],
    '苹果': ['AAPL'],
    '微软': ['MSFT'],
    '亚马逊': ['AMZN'],
    '谷歌': ['GOOGL', 'GOOG'],
    '脸书': ['META'],
    '奈飞': ['NFLX'],
    '超微': ['AMD'],
    '英特尔': ['INTC'],
    '博通': ['AVGO'],
    '台积电': ['TSM'],
    '阿斯麦': ['ASML'],
    '美光': ['MU'],
    '微策略': ['MSTR'],
    '阿里': ['BABA'],
    '百度': ['BIDU'],
    '纳指': ['QQQ', 'XYZ100', 'NDX'],
    '标普': ['SPY', 'SP500', 'SPX'],
    '半导体': ['SOXL', 'NVDA', 'AMD', 'TSM', 'AVGO'],
    '黄金': ['XAU', 'GOLD', 'PAXG'],
    '白银': ['XAG', 'SILVER'],
    '原油': ['CL', 'BRENTOIL', 'BZ', 'WTI'],
    '铜': ['COPPER', 'XCU'],
    '天然气': ['NG', 'NATGAS'],
    '比特币': ['BTC'],
    '以太坊': ['ETH'],
  };

  function getMarketMaxLev(exchange, symbol) {
    const sym = C.normalizeSymbol(exchange, symbol);
    const exCap = C.EXCHANGES[exchange]?.maxLevCap || 50;
    const hit = (marketCatalog[exchange] || []).find(m => m.symbol === sym);
    if (hit && Number(hit.maxLeverage) > 0) return Math.min(exCap, Math.round(Number(hit.maxLeverage)));
    return exCap;
  }

  // ---- 报价与 K 线归属校验 ----
  function getQuote(exchange, symbol) {
    const sym = C.normalizeSymbol(exchange, symbol);
    const k = C.marketKey(exchange, sym);
    const q = priceMap[k];
    if (q && q.lastPx > 0) return q;
    const list = marketCatalog[exchange] || [];
    const hit = list.find(m => m.symbol === sym);
    if (hit && hit.lastPx > 0) return hit;
    return q || null;
  }

  function activeCandlesMatch(exchange, symbol, tf = null) {
    const sym = C.normalizeSymbol(exchange, symbol);
    return activeCandlesMeta.loaded
      && activeCandlesMeta.exchange === exchange
      && activeCandlesMeta.symbol === sym
      && (tf == null || activeCandlesMeta.tf === tf)
      && activeCandles.length > 0;
  }

  function getTradablePrice(exchange, symbol) {
    const q = getQuote(exchange, symbol);
    if (q && q.lastPx > 0) return q.lastPx;
    if (activeCandlesMatch(exchange, symbol)) {
      return activeCandles[activeCandles.length - 1].close;
    }
    return 0;
  }

  function getCurrentPrice(exchange, symbol) {
    const sym = C.normalizeSymbol(exchange, symbol);
    const px = getTradablePrice(exchange, sym);
    if (px > 0) return px;
    const pos = state.positions.find(p => p.exchange === exchange && p.symbol === sym);
    return pos?.lastPrice || 0;
  }

  function markPositionsNeedOfflineReconcile(minGapMs = 15_000) {
    const now = Date.now();
    for (const pos of state.positions) {
      const covered = Math.max(pos.openedAt || 0, pos.reconciledThroughTs ?? pos.openedAt ?? 0);
      if (now - covered >= minGapMs) {
        offlineGapMarkets.add(C.marketKey(pos.exchange, pos.symbol));
      }
    }
  }

  function mapCoinToExchangeSymbol(coin, targetEx) {
    const raw = String(coin || 'BTC').replace(/^[a-z0-9]+:/i, '').replace(/-USDT-SWAP$/i, '').replace(/USDT$/i, '').toUpperCase() || 'BTC';
    const hit = (marketCatalog[targetEx] || []).find(m => m.coin === raw);
    if (hit) return hit.symbol;
    if (targetEx === 'okx') return `${raw}-USDT-SWAP`;
    if (targetEx === 'binance') return `${raw}USDT`;
    if (targetEx === 'hyperliquid' && Hub.KNOWN_STOCK_COINS?.has(raw)) return `xyz:${raw}`;
    return raw;
  }

  function isWatched(exchange, symbol) {
    const sym = C.normalizeSymbol(exchange, symbol);
    return (state.watchlist || []).some(w => w.exchange === exchange && C.normalizeSymbol(w.exchange, w.symbol) === sym);
  }

  function toggleWatch(exchange, symbol, starEl = null) {
    const sym = C.normalizeSymbol(exchange, symbol);
    const list = Array.isArray(state.watchlist) ? [...state.watchlist] : [];
    const idx = list.findIndex(w => w.exchange === exchange && C.normalizeSymbol(w.exchange, w.symbol) === sym);
    const wasWatched = idx >= 0;
    if (wasWatched) list.splice(idx, 1);
    else list.unshift({ exchange, symbol: sym });

    state = { ...state, watchlist: list.slice(0, 60), updatedAt: Date.now() };
    Persist.saveState(state);
    if (starEl && !wasWatched) M.popEl(starEl, 1.3);
    renderMarketList(false);
    syncSubscriptions();

    if (wasWatched) {
      const coin = C.displayCoin(exchange, sym);
      showToast(`已将 ${coin} 移出自选`, {
        tone: 'info',
        undo: {
          label: '撤销',
          onUndo: () => {
            if (!isWatched(exchange, sym)) {
              const next = [{ exchange, symbol: sym }, ...(state.watchlist || [])].slice(0, 60);
              state = { ...state, watchlist: next, updatedAt: Date.now() };
              Persist.saveState(state);
              renderMarketList(false);
              syncSubscriptions();
            }
          },
        },
      });
    }
  }

  function apiOpts() {
    return { proxyBaseUrl: state.cfg?.proxyBaseUrl || '' };
  }

  // ---- rAF 合批渲染调度 ----
  function scheduleRender(flags) {
    if (flags.top) dirty.top = true;
    if (flags.trade) dirty.trade = true;
    if (flags.positions) dirty.positions = true;
    if (flags.markets) dirty.markets = true;
    if (flags.sheet) dirty.sheet = true;
    if (flags.marketKey) dirtyMarketKeys.add(flags.marketKey);
    if (renderRaf) return;
    renderRaf = requestAnimationFrame(flushRender);
  }

  function flushRender() {
    renderRaf = 0;
    if (dirty.top) {
      dirty.top = false;
      renderTopBar();
    }
    if (dirty.trade) {
      dirty.trade = false;
      if (ui.tab === 'trade') {
        renderTradeHeader();
        patchSymPosMini();
        renderTradeDock();
        if (quickPosPopOpen) refreshQuickPosPop();
        if (orderDockOpen || orderDraft.pickingFor || ui.overlays.stops) {
          syncChartStopOverlay();
          if (orderDraft.pickingFor) syncPickStopTierButtons();
        }
      }
    }
    if (dirty.positions) {
      dirty.positions = false;
      if (ui.tab === 'positions') {
        patchPositionsTab();
      } else if (ui.tab === 'trade') {
        patchSymPosMini();
        renderTradeDock();
        if (quickPosPopOpen) refreshQuickPosPop();
      } else if (ui.tab === 'review' && reviewSubtab === 'stats' && Date.now() - lastStatsLiveRefresh > 1200) {
        lastStatsLiveRefresh = Date.now();
        renderReviewTab(false, true);
      }
    }
    if (dirty.markets) {
      dirty.markets = false;
      if (ui.tab === 'markets') {
        if (dirtyMarketKeys.size) {
          for (const mk of dirtyMarketKeys) patchMarketRow(mk);
        }
      }
      dirtyMarketKeys.clear();
    }
    if (dirty.sheet) {
      dirty.sheet = false;
      if (orderDockOpen) {
        const px = getTradablePrice(ui.exchange, ui.symbol);
        const liveEl = $('orderLivePx');
        if (liveEl) liveEl.textContent = px > 0 ? C.formatPrice(px) : '等待报价';
        syncOrderStopTierButtons(px);
        updateOrderPreview();
        syncChartStopOverlay();
      }
      refreshOpenPositionSheet();
    }
  }

  // ---- 主题切换（平滑过渡 + 旋转 SVG） ----
  function applyTheme(theme, animate = false) {
    ui.theme = theme === 'light' ? 'light' : 'dark';
    if (animate && !M.prefersReduced()) {
      document.documentElement.classList.add('theme-switching');
      setTimeout(() => document.documentElement.classList.remove('theme-switching'), 260);
    }
    document.documentElement.setAttribute('data-theme', ui.theme);
    const meta = $('metaThemeColor');
    if (meta) meta.setAttribute('content', ui.theme === 'light' ? '#f8fafc' : '#090c10');
    const svg = $('themeIcoSvg');
    if (svg) {
      svg.innerHTML = ui.theme === 'light' ? SVG_MOON : SVG_SUN;
      if (animate && !M.prefersReduced()) {
        svg.classList.add('spin');
        setTimeout(() => svg.classList.remove('spin'), 240);
      }
    }
    chartCtrl?.applyTheme(ui.theme);
    Persist.saveUiPrefs(ui);
  }

  // ---- Tab 切换（方向轻滑入 + 清理悬空点图选价/停靠栏/浮层 + 同步滑块） ----
  function setTab(tab, instant = false) {
    if (!TAB_ORDER.includes(tab)) tab = 'trade';
    const prevTab = ui.tab;
    const prevIdx = TAB_ORDER.indexOf(prevTab);
    const nextIdx = TAB_ORDER.indexOf(tab);
    ui.tab = tab;
    Persist.saveUiPrefs(ui);

    // 离开交易 Tab 时自动收起停靠开仓栏、快捷仓位浮层与点图选价
    if (tab !== 'trade') {
      if (orderDockOpen) closeOrderDock();
      if (quickPosPopOpen) closeQuickPosPop();
      if (orderDraft.pickingFor) cancelPricePick();
    }

    document.querySelectorAll('.tab-panel').forEach(p => {
      const isTarget = p.id === `tab-${tab}`;
      p.classList.remove('tab-enter-left', 'tab-enter-right');
      p.classList.toggle('hidden', !isTarget);
      if (isTarget && !instant && prevTab && prevTab !== tab && !M.prefersReduced()) {
        p.classList.add(nextIdx >= prevIdx ? 'tab-enter-right' : 'tab-enter-left');
      }
    });
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });

    if (tab === 'markets') {
      ensureMarketsLoaded(marketExchangeTab, { force: false });
      renderMarketList();
      requestAnimationFrame(() => M.syncSegThumb($('marketExSeg'), '.seg-btn.active', instant));
    } else if (tab === 'trade') {
      renderChartControls(instant);
      requestAnimationFrame(() => {
        chartCtrl?.alignPanes();
        M.syncSegThumb($('tfGroup'), '.tf-btn.active', instant);
      });
      renderTradeHeader();
      patchSymPosMini();
      renderTradeDock();
    } else if (tab === 'positions') {
      patchPositionsTab();
    } else if (tab === 'review') {
      renderReviewTab();
      requestAnimationFrame(() => M.syncSegThumb($('reviewSubtabs'), '.subtab-btn.active', instant));
    }

    // 进入/离开行情 Tab 时增量增删自选订阅，交易页不再处理 15 个隐藏币种的高频跳价
    if ((prevTab === 'markets') !== (tab === 'markets')) {
      syncSubscriptions();
    }
  }

  // ---- 顶部栏 & 徽标渲染 ----
  function renderTopBar() {
    const exInfo = C.EXCHANGES[ui.exchange] || C.EXCHANGES.hyperliquid;
    $('topExBadge').textContent = exInfo.short;
    $('topSymTitle').textContent = C.displayCoin(ui.exchange, ui.symbol);

    const dot = $('wsDot');
    if (dot) dot.dataset.state = wsStatus[ui.exchange] || 'idle';

    const acct = C.accountSummary(state, priceMap);
    const eqEl = $('topEquityVal');
    const nextEqStr = fmtU(acct.equity);
    if (eqEl.textContent !== nextEqStr) {
      eqEl.textContent = nextEqStr;
      if (prevTopEquity != null && Math.abs(acct.equity - prevTopEquity) >= 0.05) {
        M.flashNum(eqEl, acct.equity, prevTopEquity);
      }
      prevTopEquity = acct.equity;
    }

    const retEl = $('topEquityRet');
    retEl.textContent = fmtPct(acct.totalPnlPct, true);
    retEl.className = `eq-ret num ${acct.totalPnlPct >= 0 ? 'up' : 'down'}`;

    const badge = $('navPosBadge');
    if (acct.positionCount > 0) {
      const prevCount = Number(badge.textContent) || 0;
      badge.textContent = String(acct.positionCount);
      const wasHidden = badge.classList.contains('hidden');
      badge.classList.remove('hidden');
      if (wasHidden || prevCount !== acct.positionCount) M.popEl(badge, 1.25);
    } else {
      badge.classList.add('hidden');
    }
  }

  // ---- Tab 1: 行情列表（骨架屏 + 静默轮询不闪空 + Keyed 跳价 patch + 持仓标 + 451 一键切源） ----
  function renderMarketSkeleton(exchange = marketExchangeTab) {
    const exName = C.EXCHANGES[exchange]?.name || exchange;
    const rows = Array.from({ length: 8 }, () => `
      <div class="skeleton-row" aria-hidden="true">
        <div class="skel-bar" style="width:72%"></div>
        <div class="skel-bar" style="width:68%;justify-self:end"></div>
        <div class="skel-bar" style="width:56%;justify-self:end"></div>
      </div>
    `).join('');
    $('marketList').innerHTML = `<div class="market-loading-note">正在加载 ${escHtml(exName)} 永续与美股行情…</div>${rows}`;
  }

  // ---- 本地持久化行情与 K 线快照（二次冷启动 0ms 首屏秒开，后台静默刷新最新实盘） ----
  function loadPersistedMarketCatalog(exchange) {
    if (marketCatalog[exchange]?.length) return false;
    try {
      const raw = window.localStorage?.getItem(`${MARKET_CACHE_LS_PREFIX}${exchange}`);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || !Number.isFinite(parsed.ts) || Date.now() - parsed.ts > MARKET_CACHE_TTL_MS || !Array.isArray(parsed.rows)) {
        return false;
      }
      const list = [];
      for (let i = 0; i < parsed.rows.length; i++) {
        const r = parsed.rows[i];
        if (!Array.isArray(r) || !r[0] || !(Number(r[4]) > 0)) continue;
        list.push({
          exchange,
          symbol: String(r[0]),
          coin: String(r[1] || r[0]),
          dex: String(r[2] || ''),
          category: String(r[3] || 'crypto'),
          lastPx: Number(r[4]),
          markPx: Number(r[5]) || Number(r[4]),
          chg24hPct: Number.isFinite(Number(r[6])) ? Number(r[6]) : 0,
          vol24hUsd: Number(r[7]) || 0,
          fundingRate: r[8] != null && Number.isFinite(Number(r[8])) ? Number(r[8]) : null,
          fundingHours: Number(r[9]) || (exchange === 'hyperliquid' ? 1 : 8),
          maxLeverage: Number(r[10]) || 20,
        });
      }
      if (!list.length) return false;
      marketCatalog[exchange] = list;
      marketFromDisk[exchange] = true;
      const ts = parsed.ts;
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const k = C.marketKey(exchange, m.symbol);
        if (!priceMap[k]) {
          priceMap[k] = {
            lastPx: m.lastPx,
            lastTs: ts,
            markPx: m.markPx,
            markTs: ts,
            fundingRate: m.fundingRate != null ? m.fundingRate : undefined,
            nextFundingTime: undefined,
            chg24hPct: m.chg24hPct,
            ts,
          };
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  function savePersistedMarketCatalog(exchange, list) {
    if (!Array.isArray(list) || !list.length) return;
    try {
      const rows = list.slice(0, 650).map(m => [
        m.symbol,
        m.coin,
        m.dex || '',
        m.category || 'crypto',
        m.lastPx,
        m.markPx || m.lastPx,
        m.chg24hPct || 0,
        Math.round(m.vol24hUsd || 0),
        Number.isFinite(m.fundingRate) ? m.fundingRate : null,
        m.fundingHours || (exchange === 'hyperliquid' ? 1 : 8),
        m.maxLeverage || 20,
      ]);
      window.localStorage?.setItem(`${MARKET_CACHE_LS_PREFIX}${exchange}`, JSON.stringify({ ts: Date.now(), rows }));
    } catch {}
  }

  function hydratePersistedKlines() {
    try {
      const raw = window.localStorage?.getItem(KLINE_CACHE_LS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (!item || !item.k || !Number.isFinite(item.ts) || now - item.ts > KLINE_CACHE_TTL_MS || !Array.isArray(item.b)) continue;
        const bars = [];
        for (let i = 0; i < item.b.length; i++) {
          const r = item.b[i];
          if (Array.isArray(r) && r.length >= 6 && Number(r[4]) > 0) {
            bars.push({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] });
          }
        }
        if (bars.length) candleCache.set(item.k, { bars, ts: item.ts });
      }
    } catch {}
  }

  function persistRecentKlines() {
    try {
      const entries = [...candleCache.entries()].slice(-3);
      const compact = entries.map(([k, v]) => ({
        k,
        ts: v.ts,
        b: v.bars.slice(-260).map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]),
      }));
      window.localStorage?.setItem(KLINE_CACHE_LS_KEY, JSON.stringify(compact));
    } catch {}
  }

  async function ensureMarketsLoaded(exchange, opts = {}) {
    const force = typeof opts === 'boolean' ? opts : !!opts.force;
    let silent = typeof opts === 'object' && !!opts.silent;
    if (!marketCatalog[exchange]?.length) loadPersistedMarketCatalog(exchange);
    const isDiskStale = !!marketFromDisk[exchange];
    const hasCached = (marketCatalog[exchange]?.length || 0) > 0;
    const needsMetaRetry = hasCached && typeof Hub.hasFreshMeta === 'function' && !Hub.hasFreshMeta(exchange);
    if (!force && hasCached && !needsMetaRetry && !isDiskStale) {
      if (ui.tab === 'markets' && marketExchangeTab === exchange) renderMarketList();
      return;
    }
    if (isDiskStale) {
      // 秒出本地缓存快照，随后后台静默刷新实盘数据，用户零骨架等待
      silent = true;
      if (ui.tab === 'markets' && marketExchangeTab === exchange) renderMarketList(false);
    }
    if (!force && needsMetaRetry) silent = true;

    const seq = (marketFetchSeq[exchange] || 0) + 1;
    marketFetchSeq[exchange] = seq;
    marketLoading[exchange] = true;
    marketErrors[exchange] = '';
    marketErrCodes[exchange] = '';

    const refreshIco = $('btnRefreshMarkets')?.querySelector('.refresh-ico');
    if (!silent && ui.tab === 'markets' && marketExchangeTab === exchange) {
      refreshIco?.classList.add('spinning');
      if (!hasCached) renderMarketSkeleton(exchange);
    }

    try {
      const list = await Hub.fetchMarkets(exchange, {
        ...apiOpts(),
        onExtraMarketsHydrated: (ex, extraList) => {
          if (!Array.isArray(extraList) || !extraList.length || !marketCatalog[ex]?.length) return;
          const seen = new Set(marketCatalog[ex].map(m => m.symbol));
          const merged = marketCatalog[ex].slice();
          const nowTs = Date.now();
          for (const m of extraList) {
            if (!m?.symbol || seen.has(m.symbol)) continue;
            seen.add(m.symbol);
            merged.push(m);
            const k = C.marketKey(ex, m.symbol);
            const prev = priceMap[k];
            if (prev) {
              if (m.lastPx > 0) { prev.lastPx = m.lastPx; prev.lastTs = nowTs; }
              if (m.markPx > 0) { prev.markPx = m.markPx; prev.markTs = nowTs; }
              if (Number.isFinite(m.fundingRate)) prev.fundingRate = m.fundingRate;
              if (Number.isFinite(m.chg24hPct)) prev.chg24hPct = m.chg24hPct;
              prev.ts = nowTs;
            } else {
              priceMap[k] = {
                lastPx: m.lastPx || 0,
                lastTs: m.lastPx > 0 ? nowTs : 0,
                markPx: m.markPx || 0,
                markTs: m.markPx > 0 ? nowTs : 0,
                fundingRate: Number.isFinite(m.fundingRate) ? m.fundingRate : undefined,
                nextFundingTime: undefined,
                chg24hPct: Number.isFinite(m.chg24hPct) ? m.chg24hPct : undefined,
                ts: nowTs,
              };
            }
          }
          merged.sort((a, b) => b.vol24hUsd - a.vol24hUsd);
          marketCatalog[ex] = merged;
          savePersistedMarketCatalog(ex, merged);
          if (ui.tab === 'markets' && marketExchangeTab === ex) renderMarketList(false);
        },
        onMetaHydrated: ex => {
          if (!marketCatalog[ex]?.length || typeof Hub.applyCachedMeta !== 'function') return;
          marketCatalog[ex] = Hub.applyCachedMeta(ex, marketCatalog[ex]);
          savePersistedMarketCatalog(ex, marketCatalog[ex]);
          if (ui.tab === 'markets' && marketExchangeTab === ex) renderMarketList(false);
        },
        onFundingHydrated: (ex, pmRows) => {
          if (!Array.isArray(pmRows) || !pmRows.length) return;
          const pMap = new Map();
          for (const p of pmRows) if (p?.symbol) pMap.set(String(p.symbol).toUpperCase(), p);
          const nowTs = Date.now();
          const cat = marketCatalog[ex] || [];
          for (const m of cat) {
            const p = pMap.get(m.symbol);
            if (!p) continue;
            const mk = Number(p.markPrice);
            const fr = Number(p.lastFundingRate);
            const nf = Number(p.nextFundingTime);
            if (mk > 0) m.markPx = mk;
            if (Number.isFinite(fr)) m.fundingRate = fr;
            if (Number.isFinite(nf)) m.nextFundingTime = nf;
            const k = C.marketKey(ex, m.symbol);
            const prev = priceMap[k] || {};
            priceMap[k] = {
              ...prev,
              markPx: mk > 0 ? mk : (prev.markPx || m.lastPx || 0),
              markTs: mk > 0 ? nowTs : (prev.markTs || 0),
              fundingRate: Number.isFinite(fr) ? fr : prev.fundingRate,
              nextFundingTime: Number.isFinite(nf) ? nf : prev.nextFundingTime,
              ts: nowTs,
            };
            if (ui.tab === 'markets' && marketExchangeTab === ex) patchMarketRow(k);
          }
          if (ui.exchange === ex) scheduleRender({ trade: true });
        },
      });
      if (marketFetchSeq[exchange] !== seq) return;
      if (!Array.isArray(list) || !list.length) {
        throw new Error('接口返回空合约列表，请点「网络诊断」检查连通性');
      }
      marketLoading[exchange] = false;
      marketFromDisk[exchange] = false;
      marketCatalog[exchange] = list;
      savePersistedMarketCatalog(exchange, list);
      const heldSyms = new Set(state.positions.filter(p => p.exchange === exchange).map(p => p.symbol));
      const now = Date.now();
      for (const m of list) {
        const k = C.marketKey(exchange, m.symbol);
        const prev = priceMap[k];
        const nextMark = m.markPx > 0 ? m.markPx : prev?.markPx;
        priceMap[k] = {
          ...(prev || {}),
          lastPx: m.lastPx || prev?.lastPx || 0,
          lastTs: m.lastPx > 0 ? now : (prev?.lastTs || 0),
          markPx: nextMark || 0,
          markTs: m.markPx > 0 ? now : (prev?.markTs || 0),
          fundingRate: Number.isFinite(m.fundingRate) ? m.fundingRate : prev?.fundingRate,
          chg24hPct: Number.isFinite(m.chg24hPct) ? m.chg24hPct : prev?.chg24hPct,
          ts: now,
        };
        if (heldSyms.has(m.symbol) && m.lastPx > 0) {
          handleLiveTick(exchange, m.symbol, {
            lastPx: m.lastPx,
            ...(m.markPx > 0 ? { markPx: m.markPx } : {}),
            fundingRate: m.fundingRate,
            chg24hPct: m.chg24hPct,
            ts: now,
          });
        }
      }
      scheduleRender({ top: true, trade: ui.exchange === exchange, positions: true });
      if (ui.tab === 'markets' && marketExchangeTab === exchange) {
        renderMarketList(!hasCached);
        if (!silent && force && hasCached) showToast('已刷新最新行情', { tone: 'ok', duration: 1500 });
      }
    } catch (err) {
      if (marketFetchSeq[exchange] !== seq) return;
      marketLoading[exchange] = false;
      marketErrCodes[exchange] = err?.code || 'ERR';
      const detail = err?.detail ? ` [${err.detail}]` : '';
      marketErrors[exchange] = err?.code === 'GEO_BLOCKED_451'
        ? `当前网络地区无法直连 Binance 期货接口（HTTP 451）。${detail}`
        : `行情加载失败：${err?.message || '请检查网络连接'}${detail}`;
      if (ui.tab === 'markets' && marketExchangeTab === exchange) renderMarketList(false);
    } finally {
      if (marketFetchSeq[exchange] === seq) {
        marketLoading[exchange] = false;
        refreshIco?.classList.remove('spinning');
      }
    }
  }

  function renderMarketRowHtml(m, exInfo, heldSet) {
    const k = C.marketKey(marketExchangeTab, m.symbol);
    const live = priceMap[k] || m;
    const px = live.lastPx || m.lastPx;
    const chg = Number.isFinite(live.chg24hPct) ? live.chg24hPct : m.chg24hPct;
    const fnd = Number.isFinite(live.fundingRate) ? live.fundingRate : m.fundingRate;
    const watched = isWatched(marketExchangeTab, m.symbol);
    const selected = ui.exchange === marketExchangeTab && ui.symbol === m.symbol;
    const isHeld = heldSet.has(m.symbol);
    const catTagHtml = m.category === 'stock'
      ? '<span class="cat-tag cat-stock">美股</span>'
      : (m.category === 'commodity' ? '<span class="cat-tag cat-cmd">大宗</span>' : '');
    return `
      <div class="market-row ${selected ? 'selected' : ''}" data-mkt-key="${escHtml(k)}" data-pick-ex="${escHtml(marketExchangeTab)}" data-pick-sym="${escHtml(m.symbol)}">
        <div class="mkt-left">
          <button type="button" class="fav-star ${watched ? 'on' : ''}" data-fav-ex="${escHtml(marketExchangeTab)}" data-fav-sym="${escHtml(m.symbol)}" aria-label="${watched ? '移出自选' : '加入自选'}">${watched ? '★' : '☆'}</button>
          <div class="mkt-name-col">
            <div class="mkt-coin-line">
              <span class="mkt-coin">${escHtml(m.coin)}</span>
              ${catTagHtml}
              ${isHeld ? '<span class="held-tag">持仓中</span>' : ''}
            </div>
            <span class="mkt-sub num">${fmtVolUsd(m.vol24hUsd)} · ${escHtml(m.symbol)}</span>
          </div>
        </div>
        <div class="mkt-px-col num">
          <span class="mkt-px" data-mf="px" data-prev="${px || 0}">${C.formatPrice(px)}</span>
          <span class="mkt-chg ${Number(chg) >= 0 ? 'up' : 'down'}" data-mf="chg">${fmtPct(chg, true)}</span>
        </div>
        <div class="mkt-fnd-col num">
          <span class="mkt-fnd ${Number(fnd) > 0 ? 'warn' : (Number(fnd) < 0 ? 'up' : 'muted')}" data-mf="fnd">${fmtFunding(fnd)}</span>
          <span class="mkt-fnd-sub">/${exInfo.fundingHours}h</span>
        </div>
      </div>
    `;
  }

  function renderMarketFootHtml(shown, total) {
    if (shown < total) {
      const nextStep = Math.min(MARKET_PAGE_SIZE, total - shown);
      return `<div class="market-list-foot" id="marketLoadSentinel">
        <span class="num">已加载成交额前 ${shown} / ${total}</span>
        <button type="button" class="mini-chip" data-load-more-markets="1">再加载 ${nextStep} 个</button>
      </div>`;
    }
    return `<div class="market-list-foot done" id="marketLoadSentinel">
      <span class="num">已显示全部 ${total} 个合约（按24h成交额排序）</span>
    </div>`;
  }

  function disconnectMarketObserver() {
    if (marketLoadObserver) {
      try { marketLoadObserver.disconnect(); } catch {}
      marketLoadObserver = null;
    }
  }

  function attachMarketLoadObserver() {
    disconnectMarketObserver();
    if (marketVisibleLimit >= marketFilteredItems.length) return;
    const sentinel = $('marketLoadSentinel');
    const container = $('marketList');
    if (!sentinel || !container || typeof IntersectionObserver !== 'function') return;
    marketLoadObserver = new IntersectionObserver(entries => {
      if (entries.some(en => en.isIntersecting)) {
        loadMoreMarkets();
      }
    }, { root: container, rootMargin: '140px 0px' });
    marketLoadObserver.observe(sentinel);
  }

  function indexMarketRowNode(row) {
    const k = row?.dataset?.mktKey;
    if (!k) return;
    marketRowRefs.set(k, {
      row,
      coinLine: row.querySelector('.mkt-coin-line'),
      pxEl: row.querySelector('[data-mf="px"]'),
      chgEl: row.querySelector('[data-mf="chg"]'),
      fndEl: row.querySelector('[data-mf="fnd"]'),
    });
  }

  function rebuildMarketRowRefs(container) {
    marketRowRefs.clear();
    if (!container) return;
    const rows = container.querySelectorAll('.market-row[data-mkt-key]');
    for (let i = 0; i < rows.length; i++) indexMarketRowNode(rows[i]);
  }

  function loadMoreMarkets() {
    const total = marketFilteredItems.length;
    if (marketVisibleLimit >= total) return;
    const prevLimit = marketVisibleLimit;
    const nextLimit = Math.min(total, prevLimit + MARKET_PAGE_SIZE);
    marketVisibleLimit = nextLimit;

    const sentinel = $('marketLoadSentinel');
    if (!sentinel) {
      renderMarketList(false);
      return;
    }
    const exInfo = C.EXCHANGES[marketExchangeTab];
    const heldSet = new Set(state.positions.filter(p => p.exchange === marketExchangeTab).map(p => p.symbol));
    const chunkHtml = marketFilteredItems
      .slice(prevLimit, nextLimit)
      .map(m => renderMarketRowHtml(m, exInfo, heldSet))
      .join('');
    const prevLastEl = sentinel.previousElementSibling;
    sentinel.insertAdjacentHTML('beforebegin', chunkHtml);
    let cursor = prevLastEl ? prevLastEl.nextElementSibling : $('marketList')?.firstElementChild;
    while (cursor && cursor !== sentinel) {
      if (cursor.classList?.contains('market-row')) indexMarketRowNode(cursor);
      cursor = cursor.nextElementSibling;
    }

    if (nextLimit < total) {
      const nextStep = Math.min(MARKET_PAGE_SIZE, total - nextLimit);
      sentinel.className = 'market-list-foot';
      sentinel.innerHTML = `<span class="num">已加载成交额前 ${nextLimit} / ${total}</span><button type="button" class="mini-chip" data-load-more-markets="1">再加载 ${nextStep} 个</button>`;
    } else {
      sentinel.className = 'market-list-foot done';
      sentinel.innerHTML = `<span class="num">已显示全部 ${total} 个合约（按24h成交额排序）</span>`;
      disconnectMarketObserver();
    }
  }

  function buildDiagSummaryText(results) {
    const proxyOn = !!String(state.cfg?.proxyBaseUrl || '').trim();
    const lines = [
      `PerpSim v${APP_BUILD_REV} | 代理:${proxyOn ? '已配置' : '直连'} | UA:${navigator.userAgent.slice(0, 60)}`,
      ...(results || []).map(r => {
        const st = r.ok ? `OK 200 (${r.ms}ms)` : `FAIL ${r.status || r.code} (${r.ms}ms)`;
        return `${r.label}: ${st}`;
      }),
    ];
    return lines.join('\n');
  }

  function renderDiagInto(el) {
    if (!el) return;
    if (diagRunning) {
      el.classList.remove('hidden');
      el.innerHTML = '<div class="muted">正在并行探测 Hyperliquid / OKX / Binance 全部官方域名…</div>';
      return;
    }
    if (!lastDiagResults) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    el.classList.remove('hidden');
    const rowsHtml = lastDiagResults.map(r => {
      const tag = r.ok
        ? `<span class="up num">✓ 200 · ${r.ms}ms</span>`
        : `<span class="down num">✗ ${escHtml(r.status ? `HTTP ${r.status}` : (r.code === 'TIMEOUT' ? '超时' : (r.code === 'INVALID_JSON' ? '风控/非JSON' : '被拦截/连不通')))} · ${r.ms}ms</span>`;
      return `<div class="diag-row"><span>${escHtml(r.label)}</span>${tag}</div>`;
    }).join('');
    el.innerHTML = `${rowsHtml}<div class="diag-foot"><span>v${APP_BUILD_REV}${state.cfg?.proxyBaseUrl ? ' · 已配代理' : ' · 直连'}</span><button type="button" class="link-btn" data-copy-diag="1">复制诊断</button></div>`;
  }

  async function runConnectivityDiagnostic(targetEl) {
    if (diagRunning || typeof Hub.diagnoseConnectivity !== 'function') return;
    diagRunning = true;
    renderDiagInto(targetEl);
    try {
      lastDiagResults = await Hub.diagnoseConnectivity(apiOpts());
    } finally {
      diagRunning = false;
      renderDiagInto(targetEl);
      const other = targetEl?.id === 'marketDiagBox' ? $('settingsDiagBox') : $('marketDiagBox');
      if (other && !other.classList.contains('hidden')) renderDiagInto(other);
    }
  }

  function copyDiagResults() {
    if (!lastDiagResults) return;
    const text = buildDiagSummaryText(lastDiagResults);
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => showToast('已复制诊断结果，发给助手即可精准定位', { tone: 'ok' }))
        .catch(() => showToast(text, { tone: 'info', duration: 5000 }));
    } else {
      showToast('已生成诊断信息，可直接截图反馈', { tone: 'info' });
    }
  }

  function renderMarketList(resetPage = true) {
    document.querySelectorAll('#marketExSeg .seg-btn').forEach(btn => {
      const act = btn.dataset.ex === marketExchangeTab;
      btn.classList.toggle('active', act);
      btn.setAttribute('aria-selected', String(act));
    });
    M.syncSegThumb($('marketExSeg'), '.seg-btn.active');

    const exFavCount = (state.watchlist || []).filter(w => w.exchange === marketExchangeTab).length;
    const favBtn = $('btnFilterFav');
    favBtn.classList.toggle('active', marketFavOnly);
    favBtn.setAttribute('aria-pressed', String(marketFavOnly));
    favBtn.textContent = exFavCount > 0 ? `★ 自选 (${exFavCount})` : '★ 自选';

    const qRaw = String($('marketSearch')?.value || '');
    $('btnClearSearch')?.classList.toggle('hidden', !qRaw.length);

    const alertEl = $('marketAlert');
    const err = marketErrors[marketExchangeTab];
    if (err) {
      alertEl.className = 'inline-alert warn-box';
      const showHlBtn = marketExchangeTab !== 'hyperliquid';
      alertEl.innerHTML = `
        <span>${escHtml(err)}</span>
        <div class="alert-cta-row">
          <button type="button" class="alert-btn" data-retry-markets="1">重新加载</button>
          <button type="button" class="alert-btn" data-run-diag="1">网络诊断</button>
          ${showHlBtn ? '<button type="button" class="alert-btn" data-switch-ex="hyperliquid">切到 Hyperliquid</button>' : ''}
          <button type="button" class="link-btn" data-jump-proxy="1">配置代理 →</button>
        </div>
        <div id="marketDiagBox" class="diag-box hidden"></div>
      `;
      if (diagRunning || lastDiagResults) renderDiagInto($('marketDiagBox'));
    } else {
      alertEl.className = 'inline-alert hidden';
      alertEl.textContent = '';
    }

    const raw = marketCatalog[marketExchangeTab] || [];
    const isLoading = !!marketLoading[marketExchangeTab] && !raw.length;
    const catCounts = { all: raw.length, crypto: 0, stock: 0, commodity: 0 };
    for (const m of raw) {
      const cat = m.category || 'crypto';
      if (cat === 'stock') catCounts.stock++;
      else if (cat === 'commodity') catCounts.commodity++;
      else catCounts.crypto++;
    }
    const catLabels = { all: '全部', crypto: '加密', stock: '美股', commodity: '大宗' };
    document.querySelectorAll('#marketCatChips .cat-chip').forEach(btn => {
      const c = btn.dataset.cat || 'all';
      const act = c === marketCategory;
      btn.classList.toggle('active', act);
      btn.setAttribute('aria-selected', String(act));
      const cnt = catCounts[c] || 0;
      btn.textContent = raw.length > 0 && c !== 'all' ? `${catLabels[c]} ${cnt}` : catLabels[c];
    });

    if (isLoading) {
      disconnectMarketObserver();
      marketFilteredItems = [];
      marketRowRefs.clear();
      renderMarketSkeleton(marketExchangeTab);
      return;
    }

    const qTrim = qRaw.trim();
    const q = qTrim.toUpperCase();
    const aliasHits = [];
    if (qTrim) {
      for (const [zh, syms] of Object.entries(SEARCH_ALIASES)) {
        if (zh.includes(qTrim) || qTrim.includes(zh)) aliasHits.push(...syms);
      }
    }
    const exInfo = C.EXCHANGES[marketExchangeTab];
    const heldSet = new Set(state.positions.filter(p => p.exchange === marketExchangeTab).map(p => p.symbol));
    const items = raw.filter(m => {
      const cat = m.category || 'crypto';
      if (marketCategory !== 'all' && cat !== marketCategory) return false;
      if (marketFavOnly && !isWatched(marketExchangeTab, m.symbol)) return false;
      if (!q) return true;
      const coinUp = m.coin.toUpperCase();
      const symUp = m.symbol.toUpperCase();
      if (coinUp.includes(q) || symUp.includes(q)) return true;
      if (aliasHits.length && aliasHits.some(a => coinUp === a || coinUp.includes(a))) return true;
      return false;
    });
    marketFilteredItems = items;

    const container = $('marketList');
    if (resetPage) {
      marketVisibleLimit = MARKET_PAGE_SIZE;
      if (container) container.scrollTop = 0;
    } else if (marketVisibleLimit < MARKET_PAGE_SIZE) {
      marketVisibleLimit = MARKET_PAGE_SIZE;
    }

    if (!items.length) {
      disconnectMarketObserver();
      marketRowRefs.clear();
      if (marketFavOnly) {
        const otherFavEx = C.EXCHANGE_IDS.find(ex => ex !== marketExchangeTab && (state.watchlist || []).some(w => w.exchange === ex));
        container.innerHTML = `<div class="empty-state">
          <span>${escHtml(exInfo.name)} 当前筛选下暂无自选合约</span>
          ${otherFavEx ? `<button type="button" class="action-btn primary" data-switch-ex="${escHtml(otherFavEx)}" style="flex:0;min-width:160px">查看 ${escHtml(C.EXCHANGES[otherFavEx].name)} 自选</button>` : ''}
        </div>`;
      } else {
        container.innerHTML = `<div class="empty-state"><span>${err ? '当前交易所暂无可用列表' : '没有匹配的永续合约'}</span></div>`;
      }
      return;
    }

    const shown = Math.min(items.length, marketVisibleLimit);
    const rowsHtml = items.slice(0, shown).map(m => renderMarketRowHtml(m, exInfo, heldSet)).join('');
    container.innerHTML = rowsHtml + renderMarketFootHtml(shown, items.length);
    rebuildMarketRowRefs(container);
    attachMarketLoadObserver();
  }

  function syncMarketHeldTags() {
    if (!marketRowRefs.size) return;
    const heldKeys = new Set(state.positions.map(p => C.marketKey(p.exchange, p.symbol)));
    for (const [k, refs] of marketRowRefs.entries()) {
      const coinLine = refs.coinLine;
      if (!coinLine) continue;
      const isHeld = heldKeys.has(k);
      const tag = coinLine.querySelector('.held-tag');
      if (isHeld && !tag) {
        const span = document.createElement('span');
        span.className = 'held-tag';
        span.textContent = '持仓中';
        coinLine.appendChild(span);
      } else if (!isHeld && tag) {
        tag.remove();
      }
    }
  }

  // 行情列表单行原地 patch（O(1) 缓存节点引用，零 CSS.escape / querySelector，零销毁重排）
  function patchMarketRow(k) {
    const refs = marketRowRefs.get(k);
    if (!refs || !refs.row?.isConnected) return;
    const { coinLine, pxEl, chgEl, fndEl } = refs;
    if (coinLine) {
      const isHeld = state.positions.length > 0
        && state.positions.some(p => C.marketKey(p.exchange, p.symbol) === k);
      const tag = coinLine.querySelector('.held-tag');
      if (isHeld && !tag) {
        const span = document.createElement('span');
        span.className = 'held-tag';
        span.textContent = '持仓中';
        coinLine.appendChild(span);
      } else if (!isHeld && tag) {
        tag.remove();
      }
    }
    const live = priceMap[k];
    if (!live) return;
    if (pxEl && live.lastPx > 0) {
      const prev = Number(pxEl.dataset.prev) || 0;
      const txt = C.formatPrice(live.lastPx);
      if (pxEl.textContent !== txt) {
        pxEl.textContent = txt;
        pxEl.dataset.prev = String(live.lastPx);
        if (prev > 0) M.flashNum(pxEl, live.lastPx, prev);
      }
    }
    if (chgEl && Number.isFinite(live.chg24hPct)) {
      const chgTxt = fmtPct(live.chg24hPct, true);
      if (chgEl.textContent !== chgTxt) chgEl.textContent = chgTxt;
      const chgCls = `mkt-chg ${live.chg24hPct >= 0 ? 'up' : 'down'}`;
      if (chgEl.className !== chgCls) chgEl.className = chgCls;
    }
    if (fndEl && Number.isFinite(live.fundingRate)) {
      const fndTxt = fmtFunding(live.fundingRate);
      if (fndEl.textContent !== fndTxt) fndEl.textContent = fndTxt;
      const fndCls = `mkt-fnd ${live.fundingRate > 0 ? 'warn' : (live.fundingRate < 0 ? 'up' : 'muted')}`;
      if (fndEl.className !== fndCls) fndEl.className = fndCls;
    }
  }

  // ---- Tab 2: 交易与图表 ----
  async function selectMarket(exchange, symbol, switchToTrade = true) {
    const nextEx = C.EXCHANGE_IDS.includes(exchange) ? exchange : 'hyperliquid';
    const nextSym = C.normalizeSymbol(nextEx, symbol || 'BTC');
    const changed = nextEx !== ui.exchange || nextSym !== ui.symbol;
    ui.exchange = nextEx;
    ui.symbol = nextSym;
    marketExchangeTab = ui.exchange;
    Persist.saveUiPrefs(ui);

    if (changed) {
      prevTradePx = null;
      biasCache = null;
      const hasCachedBars = candleCache.has(`${ui.exchange}|${ui.symbol}|${ui.tf}`);
      if (!hasCachedBars) {
        activeCandles = [];
        activeCandlesMeta = { exchange: ui.exchange, symbol: ui.symbol, tf: ui.tf, loaded: false };
        chartCtrl?.setCandles([], ui.tf);
      }
      if (orderDraft.pickingFor) cancelPricePick();
      if (orderDockOpen) closeOrderDock();
      if (quickPosPopOpen) closeQuickPosPop();
      chartCtrl?.syncPositionLines([], 0, state.cfg);
    }

    if (switchToTrade) setTab('trade');
    renderTopBar();
    renderTradeHeader();
    patchSymPosMini();
    renderTradeDock();
    syncSubscriptions();
    await loadActiveChart();
  }

  function putCandleCache(key, bars, persist = true) {
    if (!Array.isArray(bars) || !bars.length) return;
    if (candleCache.has(key)) candleCache.delete(key);
    candleCache.set(key, { bars: bars.slice(-1000), ts: Date.now() });
    while (candleCache.size > CANDLE_CACHE_MAX) {
      const oldest = candleCache.keys().next().value;
      candleCache.delete(oldest);
    }
    if (persist) persistRecentKlines();
  }

  // 在途去重 K 线拉取：避免空闲预取与用户点击同一周期重复发出双份请求
  function fetchCandlesDedup(ex, sym, tf, limit = 300) {
    const key = `${ex}|${sym}|${tf}`;
    if (candleInFlight.has(key)) return candleInFlight.get(key);
    const p = Hub.fetchCandles(ex, sym, tf, { ...apiOpts(), limit })
      .then(bars => {
        const clean = Array.isArray(bars) ? bars : [];
        if (clean.length) putCandleCache(key, clean, true);
        return clean;
      })
      .finally(() => {
        if (candleInFlight.get(key) === p) candleInFlight.delete(key);
      });
    candleInFlight.set(key, p);
    return p;
  }

  // 主图渲染完成后，利用空闲已连接的 WS 静默预取 15m / 4H 等相邻周期，点击 15m 时实现 0ms 秒切
  function scheduleAdjacentTfPrefetch(ex, sym, curTf) {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      if (document.visibilityState !== 'visible') return;
      if (ui.exchange !== ex || ui.symbol !== sym || ui.tf !== curTf) return;
      const targets = curTf === '15m'
        ? ['1H']
        : (curTf === '1H' ? ['15m', '4H'] : ['15m', '1H']);
      for (const nextTf of targets) {
        const ck = `${ex}|${sym}|${nextTf}`;
        const hit = candleCache.get(ck);
        if (hit && Date.now() - hit.ts < 45_000) continue;
        if (candleInFlight.has(ck)) continue;
        fetchCandlesDedup(ex, sym, nextTf, 300).catch(() => {});
      }
    }, 350);
  }

  function setLegendPlainText(text) {
    const el = $('chartLegend');
    if (!el) return;
    legendRefs = null;
    el.textContent = text;
  }

  function ensureLegendRefs() {
    const el = $('chartLegend');
    if (!el) return null;
    if (legendRefs && legendRefs.el === el && el.firstElementChild === legendRefs.oWrap) {
      return legendRefs;
    }
    el.innerHTML =
      '<span data-lg="ow">开 <span data-lg="o">—</span></span> '
      + '高 <span data-lg="h">—</span> 低 <span data-lg="l">—</span> '
      + '<span data-lg="cw">收 <span data-lg="c">—</span></span>'
      + '<span data-lg-ma="0" class="hidden"></span>'
      + '<span data-lg-ma="1" class="hidden"></span>'
      + '<span data-lg-ma="2" class="hidden"></span>'
      + '<span data-lg-ma="3" class="hidden"></span>'
      + '<span data-lg-ma="4" class="hidden"></span>'
      + '<span data-lg-ma="5" class="hidden"></span>';
    const maEls = [];
    for (let i = 0; i < 6; i++) maEls.push(el.querySelector(`[data-lg-ma="${i}"]`));
    legendRefs = {
      el,
      oWrap: el.querySelector('[data-lg="ow"]'),
      o: el.querySelector('[data-lg="o"]'),
      h: el.querySelector('[data-lg="h"]'),
      l: el.querySelector('[data-lg="l"]'),
      cw: el.querySelector('[data-lg="cw"]'),
      c: el.querySelector('[data-lg="c"]'),
      maEls,
    };
    return legendRefs;
  }

  function getLiveBiasSnapshot() {
    if (!activeCandlesMatch(ui.exchange, ui.symbol) || activeCandles.length < 60) {
      biasCache = null;
      return null;
    }
    const n = activeCandles.length;
    const prevBar = activeCandles[n - 2];
    const prevTime = Number(prevBar?.time);
    const prevClose = Number(prevBar?.close);
    if (
      !biasCache
      || biasCache.n !== n
      || biasCache.tf !== ui.tf
      || biasCache.prevTime !== prevTime
      || biasCache.prevClose !== prevClose
    ) {
      biasCache = C.createBiasCache(activeCandles, ui.tf);
    }
    return biasCache ? C.evalBiasFromCache(biasCache, activeCandles[n - 1].close) : null;
  }

  function renderChartControls(instant = false) {
    document.querySelectorAll('#tfGroup .tf-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tf === ui.tf);
    });
    M.syncSegThumb($('tfGroup'), '.tf-btn.active', instant);
    document.querySelectorAll('.ov-btn').forEach(btn => {
      btn.classList.toggle('active', !!ui.overlays[btn.dataset.ov]);
    });
  }

  async function loadActiveChart() {
    const seq = ++chartLoadSeq;
    const ex = ui.exchange;
    const sym = ui.symbol;
    const tf = ui.tf;
    const cacheKey = `${ex}|${sym}|${tf}`;
    const overlay = $('chartEmpty');
    overlay.classList.add('hidden');
    biasCache = null;

    // 命中内存/本地持久 K 线缓存 -> 0ms 秒绘图表（超过 15s 后台静默补新，绝不白屏）
    const cached = candleCache.get(cacheKey);
    if (cached && cached.bars.length) {
      activeCandles = cached.bars.slice();
      activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: true };
      $('chartProgress')?.classList.add('hidden');
      chartCtrl?.setMaPeriods(state.cfg.maPeriods);
      chartCtrl?.setCandles(activeCandles, tf);
      syncChartPositionLines();
      syncChartStopOverlay();
      renderTradeHeader();
      patchSymPosMini();
      renderTradeDock();
      if (Date.now() - cached.ts < CANDLE_CACHE_SOFT_MS) {
        scheduleAdjacentTfPrefetch(ex, sym, tf);
        return;
      }
    } else {
      activeCandles = [];
      activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: false };
      chartCtrl?.clearDraftStopOverlay();
      $('chartProgress')?.classList.remove('hidden');
      setLegendPlainText(`正在加载 ${C.EXCHANGES[ex]?.short || ex} ${C.displayCoin(ex, sym)} ${tf} K 线…`);
      renderTradeDock();
    }

    const k = C.marketKey(ex, sym);
    const curQ = priceMap[k];
    const hasFreshFunding = curQ && Number.isFinite(curQ.fundingRate) && (Date.now() - (curQ.ts || 0) < 60_000);

    // 资金费率绝不阻塞 K 线首绘：HL 由 WS activeAssetCtx + metaAndAssetCtxs 自动供给，OKX/BN 后台异步补齐
    if (!hasFreshFunding && ex !== 'hyperliquid') {
      Hub.fetchCurrentFunding(ex, sym, apiOpts())
        .then(fundInfo => {
          if (!fundInfo) return;
          const nowF = Date.now();
          const prevF = priceMap[k];
          if (prevF) {
            if (fundInfo.markPx > 0) { prevF.markPx = fundInfo.markPx; prevF.markTs = nowF; }
            if (Number.isFinite(fundInfo.rate)) prevF.fundingRate = fundInfo.rate;
            if (fundInfo.nextFundingTime) prevF.nextFundingTime = fundInfo.nextFundingTime;
            prevF.ts = nowF;
          }
          if (ui.exchange === ex && ui.symbol === sym) scheduleRender({ trade: true });
        })
        .catch(() => {});
    }

    try {
      const bars = await fetchCandlesDedup(ex, sym, tf, 300);
      if (seq !== chartLoadSeq) return;
      $('chartProgress')?.classList.add('hidden');
      const nextBars = Array.isArray(bars) ? bars : [];
      activeCandles = nextBars.slice();
      activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: activeCandles.length > 0 };
      biasCache = null;
      if (activeCandles.length) {
        const last = activeCandles[activeCandles.length - 1];
        const prev = priceMap[k];
        const now = Date.now();
        if (prev) {
          if (!(prev.lastPx > 0)) { prev.lastPx = last.close; prev.lastTs = now; }
          prev.ts = now;
        } else {
          priceMap[k] = {
            lastPx: last.close,
            lastTs: now,
            markPx: 0,
            markTs: 0,
            fundingRate: undefined,
            nextFundingTime: undefined,
            chg24hPct: undefined,
            ts: now,
          };
        }
      }
      chartCtrl?.setMaPeriods(state.cfg.maPeriods);
      chartCtrl?.setCandles(activeCandles, tf);
      syncChartPositionLines();
      syncChartStopOverlay();
      if (orderDockOpen) {
        syncOrderStopTierButtons();
        updateOrderPreview();
      } else if (activeSheet === 'sheetLevels') {
        const p = state.positions.find(x => x.id === sheetPosId);
        if (p) syncLevelsStopTierButtons(p);
      } else if (orderDraft.pickingFor) {
        syncPickStopTierButtons();
      }
      renderTradeHeader();
      patchSymPosMini();
      renderTradeDock();
      renderTopBar();

      if (!activeCandles.length) {
        overlay.classList.remove('hidden');
        overlay.innerHTML = '<span>该合约暂无可用 K 线数据</span>';
      } else {
        scheduleAdjacentTfPrefetch(ex, sym, tf);
      }
    } catch (err) {
      if (seq !== chartLoadSeq) return;
      $('chartProgress')?.classList.add('hidden');
      if (activeCandles.length) return; // 若已有缓存 K 线，静默刷新失败不毁掉已显示图表
      activeCandles = [];
      activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: false };
      biasCache = null;
      chartCtrl?.clearDraftStopOverlay();
      overlay.classList.remove('hidden');

      if (err?.code === 'GEO_BLOCKED_451') {
        const coin = C.displayCoin(ex, sym);
        const hlSym = mapCoinToExchangeSymbol(coin, 'hyperliquid');
        overlay.innerHTML = `
          <div style="max-width:290px">当前网络无法直连 Binance 期货接口（HTTP 451）。</div>
          <div class="alert-cta-row" style="justify-content:center">
            <button type="button" class="action-btn primary" id="btnSwitchToHlChart" style="flex:0;min-width:155px">切到 Hyperliquid 看 ${escHtml(coin)}</button>
            <button type="button" class="link-btn" id="btnProxyFromChart">配置代理 →</button>
          </div>
        `;
        $('btnSwitchToHlChart')?.addEventListener('click', () => selectMarket('hyperliquid', hlSym, true));
        $('btnProxyFromChart')?.addEventListener('click', openProxySettingInReview);
      } else {
        overlay.innerHTML = `
          <div>K 线加载失败：${escHtml(err?.message || '请稍后重试')}</div>
          <button type="button" class="action-btn primary" id="btnRetryChart" style="flex:0;min-width:110px">重新加载</button>
        `;
        $('btnRetryChart')?.addEventListener('click', () => loadActiveChart());
      }
      renderTradeDock();
    }
  }

  function renderChartLegend(bar, maValues = []) {
    if (!bar) {
      setLegendPlainText('—');
      return;
    }
    const refs = ensureLegendRefs();
    if (!refs) return;
    const oTxt = C.formatPrice(bar.open);
    const hTxt = C.formatPrice(bar.high);
    const lTxt = C.formatPrice(bar.low);
    const cTxt = C.formatPrice(bar.close);
    if (refs.o.textContent !== oTxt) refs.o.textContent = oTxt;
    if (refs.h.textContent !== hTxt) refs.h.textContent = hTxt;
    if (refs.l.textContent !== lTxt) refs.l.textContent = lTxt;
    if (refs.c.textContent !== cTxt) refs.c.textContent = cTxt;
    const cls = bar.close >= bar.open ? 'up' : 'down';
    if (refs.cw.className !== cls) refs.cw.className = cls;

    const maLen = Math.min(maValues.length, refs.maEls.length);
    for (let i = 0; i < refs.maEls.length; i++) {
      const node = refs.maEls[i];
      if (i < maLen) {
        const m = maValues[i];
        const txt = ` MA${m.period} ${C.formatPrice(m.value)}`;
        if (node.classList.contains('hidden')) node.classList.remove('hidden');
        if (node.style.color !== m.color) node.style.color = m.color;
        if (node.textContent !== txt) node.textContent = txt;
      } else if (!node.classList.contains('hidden')) {
        node.classList.add('hidden');
      }
    }
  }

  function renderTradeHeader() {
    const q = getQuote(ui.exchange, ui.symbol);
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const exInfo = C.EXCHANGES[ui.exchange];
    if (px > 0) chartCtrl?.setLivePrice(px);

    const pxEl = $('tradeLastPx');
    const nextPxStr = px > 0 ? C.formatPrice(px) : '—';
    if (pxEl.textContent !== nextPxStr) {
      pxEl.textContent = nextPxStr;
      if (px > 0 && prevTradePx != null && px !== prevTradePx) {
        M.flashNum(pxEl, px, prevTradePx);
      }
      if (px > 0) prevTradePx = px;
    }

    const chg = q?.chg24hPct;
    const chgEl = $('tradeChgPct');
    if (Number.isFinite(chg)) {
      const chgTxt = fmtPct(chg, true);
      const chgCls = `ticker-chg num ${chg >= 0 ? 'up' : 'down'}`;
      if (chgEl.textContent !== chgTxt) chgEl.textContent = chgTxt;
      if (chgEl.className !== chgCls) chgEl.className = chgCls;
    } else {
      if (chgEl.textContent !== '—') chgEl.textContent = '—';
      if (chgEl.className !== 'ticker-chg num muted') chgEl.className = 'ticker-chg num muted';
    }

    const rate = q?.fundingRate;
    const fndStr = Number.isFinite(rate)
      ? `资金费率 ${fmtFunding(rate)} · 每${exInfo.fundingHours}小时`
      : `资金费率 — · 每${exInfo.fundingHours}小时`;
    const fndFull = state.cfg.fundingEnabled ? fndStr : `${fndStr}（已关闭）`;
    const fndEl = $('tradeFundingMeta');
    if (fndEl.textContent !== fndFull) fndEl.textContent = fndFull;

    // 均线偏离档位（使用 O(log N) 缓存计算，避免每 Tick 遍历 300 根 K 线）
    const bias = getLiveBiasSnapshot();
    const pill = $('tradeBiasPill');
    if (bias) {
      const lvlMap = { normal: '正常', l1: '偏热', l2: '过热', panic: '超跌' };
      const attrMap = { normal: 'normal', l1: 'l1', l2: 'l2', panic: 'rb' };
      const nextLvl = attrMap[bias.level] || 'normal';
      const nextB20 = String(bias.b20);
      const nextB60 = String(bias.b60);
      if (pill.dataset.lvl !== nextLvl) pill.dataset.lvl = nextLvl;
      if (pill.dataset.b20 !== nextB20) pill.dataset.b20 = nextB20;
      if (pill.dataset.b60 !== nextB60) pill.dataset.b60 = nextB60;
      const nextPillTxt = isCompactViewport
        ? `${lvlMap[bias.level] || '正常'} ${fmtPct(bias.b20, true)}`
        : `偏离均线 ${fmtPct(bias.b20, true)} · ${lvlMap[bias.level] || '正常'}`;
      if (pill.textContent !== nextPillTxt) pill.textContent = nextPillTxt;
    } else {
      if (pill.dataset.lvl !== 'normal') pill.dataset.lvl = 'normal';
      if (pill.dataset.b20 !== '') pill.dataset.b20 = '';
      if (pill.textContent !== '偏离均线 —') pill.textContent = '偏离均线 —';
    }
  }

  function syncChartPositionLines() {
    if (!chartCtrl) return;
    const matching = state.positions.filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol);
    chartCtrl.syncPositionLines(matching, getCurrentPrice(ui.exchange, ui.symbol), state.cfg);
  }

  // ---- 三线止损（本根极值 / 前波段 / 1.5×ATR）统一计算、按钮同步与图表叠层 ----
  function getActiveStopTiers(side, entryPx = null) {
    if (!activeCandlesMatch(ui.exchange, ui.symbol) || !activeCandles.length || typeof C.calcStopTiers !== 'function') {
      return { bar: null, swing: null, atr: null };
    }
    const px = Number(entryPx) > 0 ? Number(entryPx) : getTradablePrice(ui.exchange, ui.symbol);
    return C.calcStopTiers(activeCandles, side === '空' ? '空' : '多', px > 0 ? px : null);
  }

  function patchStopTierGroup(container, tiers, refPx, activeMethod, activeStopVal = null) {
    if (!container) return;
    const buttons = container.querySelectorAll('[data-stop-tier]');
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      const k = btn.dataset.stopTier;
      const sp = STOP_TIER_SPEC[k];
      const px = tiers?.[k];
      const ok = Number.isFinite(px) && px > 0;
      btn.disabled = !ok;
      let isActive = ok && activeMethod === k;
      if (!isActive && ok && !activeMethod && Number.isFinite(activeStopVal) && activeStopVal > 0) {
        isActive = Math.abs(px - activeStopVal) <= C.calcPriceEps(px);
      }
      btn.classList.toggle('active', isActive);
      const pctEl = btn.querySelector('[data-st-pct]');
      if (pctEl) {
        let nextTxt = '—';
        if (ok && refPx > 0) {
          const pct = ((px / refPx) - 1) * 100;
          nextTxt = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
        } else if (ok) {
          nextTxt = C.formatPrice(px);
        }
        if (pctEl.textContent !== nextTxt) pctEl.textContent = nextTxt;
      }
      const nextTitle = ok && sp ? `${sp.label}：${C.formatPrice(px)}` : `${sp?.label || k}：当前 K 线不可用`;
      if (btn.title !== nextTitle) btn.title = nextTitle;
    }
  }

  function syncOrderStopTierButtons(pxOverride = null) {
    const px = Number(pxOverride) > 0 ? Number(pxOverride) : getTradablePrice(ui.exchange, ui.symbol);
    const tiers = getActiveStopTiers(orderDraft.side, px);
    const riskStop = Number($('ordStopInput')?.value);
    const marginStop = Number($('ordMarginStopInput')?.value);
    patchStopTierGroup($('ordStopTiers'), tiers, px, orderDraft.stopMethod, riskStop);
    patchStopTierGroup($('ordMarginStopTiers'), tiers, px, orderDraft.marginStopMethod, marginStop);
    return tiers;
  }

  function syncLevelsStopTierButtons(pos) {
    const el = $('lvlStopTiers');
    if (!el || !pos) return null;
    const matched = pos.exchange === ui.exchange && pos.symbol === ui.symbol && activeCandlesMatch(ui.exchange, ui.symbol);
    el.classList.toggle('hidden', !matched);
    if (!matched) return null;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const tiers = getActiveStopTiers(pos.side, px);
    const curVal = Number($('lvlStopInput')?.value);
    patchStopTierGroup(el, tiers, px, orderDraft.lvlStopMethod, curVal);
    return tiers;
  }

  function syncPickStopTierButtons() {
    if (!orderDraft.pickingFor) return null;
    const target = orderDraft.pickingFor;
    const pos = target === 'levels' ? state.positions.find(p => p.id === sheetPosId) : null;
    const side = target === 'levels' ? (pos?.side || '多') : orderDraft.side;
    const px = target === 'levels' && pos
      ? getCurrentPrice(pos.exchange, pos.symbol)
      : getTradablePrice(ui.exchange, ui.symbol);
    const tiers = getActiveStopTiers(side, px);
    const activeMethod = target === 'levels'
      ? orderDraft.lvlStopMethod
      : (target === 'margin' ? orderDraft.marginStopMethod : orderDraft.stopMethod);
    const curVal = Number($(target === 'levels' ? 'lvlStopInput' : (target === 'margin' ? 'ordMarginStopInput' : 'ordStopInput'))?.value);
    patchStopTierGroup($('pickStopTiers'), tiers, px, activeMethod, curVal);
    return tiers;
  }

  function formatOrderDragRisk(draggedStop) {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    if (!(px > 0) || !(draggedStop > 0)) return '';
    const acct = C.accountSummary(state, priceMap);
    const feeRate = C.effectiveFeeRate(state.cfg, ui.exchange);
    const maxLev = getMarketMaxLev(ui.exchange, ui.symbol);
    const lev = Math.max(1, Math.min(maxLev, Math.round(Number($('ordLevInput')?.value) || state.cfg.defaultLeverage || 5)));
    if (orderDraft.mode === 'risk') {
      const rVal = Number($('ordRiskInput')?.value);
      if (!(rVal > 0)) return '';
      const plan = C.calcRiskSizedOrder({
        equity: acct.equity,
        cashAvailable: state.cashBalance,
        side: orderDraft.side,
        entryPrice: C.roundSig(px, 7),
        stopPrice: draggedStop,
        riskMode: orderDraft.riskUnit,
        riskValue: rVal,
        leverage: lev,
        feeSlipRate: feeRate,
        mmr: state.cfg.mmr,
      });
      if (plan.ok && plan.estLossAtStop != null) return `亏 ${fmtU(plan.estLossAtStop, { digits: 0 })}`;
      return '';
    }
    const mVal = Number($('ordMarginInput')?.value);
    if (!(mVal > 0)) return '';
    const plan = C.calcMarginSizedOrder({
      equity: acct.equity,
      cashAvailable: state.cashBalance,
      side: orderDraft.side,
      entryPrice: C.roundSig(px, 7),
      margin: mVal,
      leverage: lev,
      stopPrice: draggedStop,
      feeSlipRate: feeRate,
      mmr: state.cfg.mmr,
    });
    if (plan.ok && plan.estLossAtStop != null) return `亏 ${fmtU(plan.estLossAtStop, { digits: 0 })}`;
    return '';
  }

  function applyOrderDockStop(price, method = 'chart') {
    const rounded = C.roundSig(Number(price), 7);
    if (!(rounded > 0)) return;
    const sp = STOP_TIER_SPEC[method];
    const px = getTradablePrice(ui.exchange, ui.symbol);
    if (orderDraft.mode === 'margin') {
      $('ordMarginStopInput').value = String(rounded);
      orderDraft.marginStopMethod = sp ? method : 'chart';
    } else {
      $('ordStopInput').value = String(rounded);
      orderDraft.stopPresetKey = '';
      orderDraft.stopMethod = sp ? method : 'chart';
      orderDraft.smartStopHint = sp
        ? formatTierHint(method, rounded, px, '已选三线')
        : '已从图表直接点选/拖拽止损价';
    }
    syncOrderTpWithStop();
    syncOrderSheetUi();
  }

  function syncChartStopOverlay() {
    if (!chartCtrl) return;
    if (!activeCandlesMatch(ui.exchange, ui.symbol) || !activeCandles.length) {
      chartCtrl.clearDraftStopOverlay();
      chartCtrl.clearOrderPriceFocus();
      return;
    }

    // 1) 点图选价 / 拖拽止损态（用于改损盈抽屉点图选价）
    if (orderDraft.pickingFor) {
      const target = orderDraft.pickingFor;
      const pos = target === 'levels' ? state.positions.find(p => p.id === sheetPosId) : null;
      const side = target === 'levels' ? (pos?.side || '多') : orderDraft.side;
      const entry = target === 'levels' && pos
        ? getCurrentPrice(pos.exchange, pos.symbol)
        : getTradablePrice(ui.exchange, ui.symbol);
      const stops = getActiveStopTiers(side, entry);
      const inputId = target === 'levels' ? 'lvlStopInput' : (target === 'margin' ? 'ordMarginStopInput' : 'ordStopInput');
      const selectedStop = Number($(inputId)?.value) || 0;
      const stopMethod = target === 'levels'
        ? orderDraft.lvlStopMethod
        : (target === 'margin' ? orderDraft.marginStopMethod : orderDraft.stopMethod);
      chartCtrl.setDraftStopOverlay({
        active: true,
        side,
        entry,
        stops,
        selectedStop,
        stopMethod,
        draggable: true,
        showEntry: true,
        onSelectTier: (tierKey, tierPrice) => commitPickedStop(tierPrice, tierKey),
        onDragStop: draggedPrice => commitPickedStop(draggedPrice, 'chart'),
        onDragInvalid: (dragSide, dragEntry) => {
          showToast(`止损须在${dragSide === '空' ? '现价上方' : '现价下方'}（${C.formatPrice(dragEntry)}）`, { tone: 'warn' });
        },
      });
      return;
    }

    // 2) 非遮挡底部停靠开仓栏打开态：上方图表始终支持三线点选 + 空白点图设损 + 垂直直拖 + 价格轴聚焦
    if (orderDockOpen) {
      const entry = getTradablePrice(ui.exchange, ui.symbol);
      const stops = getActiveStopTiers(orderDraft.side, entry);
      const isRisk = orderDraft.mode === 'risk';
      const selectedStop = Number($(isRisk ? 'ordStopInput' : 'ordMarginStopInput')?.value) || 0;
      const stopMethod = isRisk ? orderDraft.stopMethod : orderDraft.marginStopMethod;
      chartCtrl.setDraftStopOverlay({
        active: true,
        side: orderDraft.side,
        entry,
        stops,
        selectedStop,
        stopMethod,
        draggable: true,
        showEntry: true,
        onSelectTier: (tierKey, tierPrice) => applyOrderDockStop(tierPrice, tierKey),
        onTapPrice: tappedPrice => {
          const curPx = getTradablePrice(ui.exchange, ui.symbol);
          const curSig = C.roundSig(curPx, 7);
          const valid = orderDraft.side === '空'
            ? (tappedPrice > curPx && tappedPrice > curSig)
            : (tappedPrice < curPx && tappedPrice < curSig);
          if (!valid) {
            showToast(`止损须在${orderDraft.side === '空' ? '现价上方' : '现价下方'}（${C.formatPrice(curPx)}）`, { tone: 'warn' });
            return;
          }
          applyOrderDockStop(tappedPrice, 'chart');
        },
        onDragStop: draggedPrice => applyOrderDockStop(draggedPrice, 'chart'),
        onDragInvalid: (dragSide, dragEntry) => {
          showToast(`止损须在${dragSide === '空' ? '现价上方' : '现价下方'}（${C.formatPrice(dragEntry)}）`, { tone: 'warn' });
        },
        formatDragRisk: formatOrderDragRisk,
      });
      chartCtrl.setOrderPriceFocus(entry, selectedStop, [stops.bar, stops.swing, stops.atr]);
      return;
    }

    chartCtrl.clearOrderPriceFocus();

    // 3) 改损盈抽屉打开且为当前图表合约
    if (activeSheet === 'sheetLevels') {
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos && pos.exchange === ui.exchange && pos.symbol === ui.symbol) {
        const entry = getCurrentPrice(pos.exchange, pos.symbol);
        const stops = getActiveStopTiers(pos.side, entry);
        const selectedStop = Number($('lvlStopInput')?.value) || 0;
        chartCtrl.setDraftStopOverlay({
          active: true,
          side: pos.side,
          entry,
          stops,
          selectedStop,
          stopMethod: orderDraft.lvlStopMethod,
          draggable: false,
          showEntry: false,
        });
        return;
      }
    }

    // 4) 主图工具栏「三线」常驻参考开关
    if (ui.overlays.stops) {
      const matching = state.positions.filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol);
      const idleSide = matching.length === 1 ? matching[0].side : orderDraft.side;
      const entry = getTradablePrice(ui.exchange, ui.symbol);
      const stops = getActiveStopTiers(idleSide, entry);
      chartCtrl.setDraftStopOverlay({
        active: true,
        side: idleSide,
        entry,
        stops,
        selectedStop: 0,
        stopMethod: '',
        draggable: false,
        showEntry: false,
        labelPrefix: `${idleSide}·`,
      });
      return;
    }

    chartCtrl.clearDraftStopOverlay();
  }

  function computeGlobalBeStatus() {
    let canCount = 0;
    let readyCount = 0;
    let protCount = 0;
    for (const pos of state.positions) {
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const st = C.posBeState(pos, px, state.cfg);
      if (st.canBe) canCount++;
      if (st.ready) readyCount++;
      if (st.protected) protCount++;
    }
    return { total: state.positions.length, canCount, readyCount, protCount };
  }

  // 当前品种持仓迷你条（点击浮盈胶囊或「减/平」直接呼出复盘同款快捷仓位浮层 #quickPosPop）
  function patchSymPosMini() {
    const wrap = $('symPosMiniWrap');
    const bar = $('symPosMini');
    const symKey = `${ui.exchange}|${ui.symbol}`;
    const matching = state.positions.filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol);
    if (!matching.length || orderDockOpen) {
      setCollapse(wrap, false);
      if (!matching.length) {
        bar.dataset.mode = '';
        bar.dataset.sig = '';
      }
      return;
    }
    setCollapse(wrap, true);

    if (matching.length === 1) {
      const pos = matching[0];
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const upnl = C.posUnrealizedPnl(pos, px);
      const st = C.posBeState(pos, px, state.cfg);
      const eps = C.calcPriceEps(st.bePrice || C.posAvgEntry(pos));
      const isLocked = st.protected && (pos.side === '空' ? pos.stop < st.bePrice - eps : pos.stop > st.bePrice + eps);
      const sig = `one:${symKey}:${pos.uid}:${pos.id}:${pos.side}:${pos.leverage}:${st.canBe}:${st.ready}:${st.protected}:${isLocked}`;

      if (bar.dataset.sig !== sig) {
        bar.dataset.sig = sig;
        bar.innerHTML = `
          <button type="button" class="sym-pos-pill num" data-open-quick-pos="1" data-mf="pill">
            <span class="side-badge ${pos.side === '多' ? 'long' : 'short'}">${pos.side} ${pos.leverage}x</span>
            <span data-mf="upnl" style="font-weight:800"></span>
            <span class="muted" data-mf="r"></span>
            ${st.protected ? `<span class="pill-tag be-ok">${isLocked ? '已锁利' : '已保本'}</span>` : ''}
          </button>
          <div class="sym-pos-acts">
            ${st.canBe ? `<button type="button" class="mini-chip ${st.ready ? 'active' : ''}" data-mini-be="${pos.id}">${st.ready ? '保本' : '移保本'}</button>` : ''}
            <button type="button" class="mini-chip active" data-open-quick-pos="1">减/平</button>
          </div>
        `;
      }
      const pillEl = bar.querySelector('[data-mf="pill"]');
      if (pillEl) {
        pillEl.classList.toggle('is-up', upnl > 0);
        pillEl.classList.toggle('is-down', upnl < 0);
      }
      const uEl = bar.querySelector('[data-mf="upnl"]');
      if (uEl) {
        uEl.textContent = fmtU(upnl, { signed: true });
        uEl.className = upnl >= 0 ? 'up' : 'down';
      }
      const rEl = bar.querySelector('[data-mf="r"]');
      if (rEl) rEl.textContent = st.r != null ? C.formatR(st.r) : '';
      return;
    }

    let sumPnl = 0;
    let anyCanBe = false;
    let anyReady = false;
    for (const p of matching) {
      const px = getCurrentPrice(p.exchange, p.symbol);
      sumPnl += C.posUnrealizedPnl(p, px);
      const st = C.posBeState(p, px, state.cfg);
      if (st.canBe) anyCanBe = true;
      if (st.ready) anyReady = true;
    }
    const sig = `multi:${symKey}:${matching.length}:${anyCanBe}:${anyReady}`;
    if (bar.dataset.sig !== sig) {
      bar.dataset.sig = sig;
      bar.innerHTML = `
        <button type="button" class="sym-pos-pill num" data-open-quick-pos="1" data-mf="pill">
          <span class="pill-tag">${escHtml(C.displayCoin(ui.exchange, ui.symbol))} ${matching.length}仓</span>
          <span data-mf="upnl" style="font-weight:800"></span>
        </button>
        <div class="sym-pos-acts">
          ${anyCanBe ? `<button type="button" class="mini-chip ${anyReady ? 'active' : ''}" data-mini-be-all="1">保本</button>` : ''}
          <button type="button" class="mini-chip active" data-open-quick-pos="1">减/平(${matching.length})</button>
        </div>
      `;
    }
    const pillEl = bar.querySelector('[data-mf="pill"]');
    if (pillEl) {
      pillEl.classList.toggle('is-up', sumPnl > 0);
      pillEl.classList.toggle('is-down', sumPnl < 0);
    }
    const uEl = bar.querySelector('[data-mf="upnl"]');
    if (uEl) {
      uEl.textContent = fmtU(sumPnl, { signed: true });
      uEl.className = sumPnl >= 0 ? 'up' : 'down';
    }
  }

  function renderTradeDock() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const hasPx = px > 0;
    const pxStr = hasPx ? C.formatPrice(px) : '等待报价';
    const longPxEl = $('dockLongPx');
    const shortPxEl = $('dockShortPx');
    if (longPxEl.textContent !== pxStr) longPxEl.textContent = pxStr;
    if (shortPxEl.textContent !== pxStr) shortPxEl.textContent = pxStr;
    $('btnOpenLong').disabled = !hasPx;
    $('btnOpenShort').disabled = !hasPx;

    const g = computeGlobalBeStatus();
    const hasPosStr = g.total > 0 ? 'true' : 'false';
    const dockEl = $('tradeDock');
    if (dockEl.dataset.hasPos !== hasPosStr) dockEl.dataset.hasPos = hasPosStr;

    const beSig = `${g.total}:${g.canCount}:${g.readyCount}:${g.protCount}`;
    if (beSig === lastDockBeSig) return;
    lastDockBeSig = beSig;

    const beBtn = $('btnDockBe');
    const beMain = $('dockBeMain');
    const beSub = $('dockBeSub');
    beBtn.classList.remove('can-be', 'be-ready', 'mode-quick');
    if (g.total === 0) {
      beBtn.disabled = true;
      beBtn.dataset.dockAction = 'none';
      beMain.innerHTML = `${SVG_SHIELD}<span>一键保本</span>`;
      beSub.textContent = '浮盈后可用';
    } else if (g.canCount > 0) {
      beBtn.disabled = false;
      beBtn.dataset.dockAction = 'be';
      beBtn.classList.add(g.readyCount > 0 ? 'be-ready' : 'can-be');
      beMain.innerHTML = `${SVG_SHIELD}<span>${g.readyCount > 0 ? '一键保本' : '移至保本'}</span>`;
      beSub.textContent = g.readyCount > 0 ? `${g.readyCount}笔达标` : `可保护 ${g.canCount} 笔`;
    } else {
      beBtn.disabled = false;
      beBtn.dataset.dockAction = 'quickpos';
      beBtn.classList.add('mode-quick');
      beMain.innerHTML = `<span>减/平 (${g.total})</span>`;
      beSub.textContent = g.protCount === g.total ? '已保本 · 快捷平' : '1键减仓/全平';
    }
  }

  // ---- 快捷仓位减/平浮层 (#quickPosPop，同步复盘模式 openQuickPosPop) ----
  function getQuickPosTargets() {
    const symMatches = state.positions
      .filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol)
      .slice()
      .reverse();
    if (symMatches.length) return { list: symMatches, scope: 'symbol' };
    return { list: state.positions.slice().reverse(), scope: 'all' };
  }

  function positionQuickPosPop(anchorEl) {
    const pop = $('quickPosPop');
    if (!pop || pop.classList.contains('hidden')) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popW = Math.min(352, vw - 16);
    pop.style.width = `${popW}px`;

    const refEl = anchorEl && anchorEl.isConnected ? anchorEl : ($('symPosMiniWrap')?.dataset.expanded === 'true' ? $('symPosMini') : $('tradeDock'));
    const rc = refEl ? refEl.getBoundingClientRect() : { left: vw / 2, right: vw / 2, top: vh - 110, width: 0 };
    const anchorCenter = rc.left + (rc.width || 0) / 2;
    const left = Math.max(8, Math.min(vw - popW - 8, Math.round(anchorCenter - popW / 2)));
    const popH = pop.offsetHeight || 180;
    const bottom = Math.max(12, Math.round(vh - rc.top + 8));
    const maxBottom = Math.max(12, vh - popH - 54);
    pop.style.left = `${left}px`;
    pop.style.bottom = `${Math.min(bottom, maxBottom)}px`;
  }

  function openQuickPosPop(anchorEl = null) {
    const { list } = getQuickPosTargets();
    if (!list.length) {
      showToast('当前暂无持仓', { tone: 'info' });
      return;
    }
    if (quickPosPopOpen && anchorEl && quickPosPopAnchor === anchorEl) {
      closeQuickPosPop();
      return;
    }
    if (orderDockOpen) closeOrderDock();
    quickPosPopOpen = true;
    quickPosPopAnchor = anchorEl;
    quickPosPopSig = '';
    const pop = $('quickPosPop');
    pop.classList.remove('hidden');
    refreshQuickPosPop();
    requestAnimationFrame(() => positionQuickPosPop(anchorEl));
  }

  function closeQuickPosPop() {
    if (!quickPosPopOpen) return;
    quickPosPopOpen = false;
    quickPosPopAnchor = null;
    quickPosPopSig = '';
    $('quickPosPop')?.classList.add('hidden');
  }

  function refreshQuickPosPop() {
    if (!quickPosPopOpen) return;
    const pop = $('quickPosPop');
    if (!pop) return;
    const { list, scope } = getQuickPosTargets();
    if (!list.length) {
      closeQuickPosPop();
      return;
    }

    // 仅在持仓集合或保本按钮可用态变化时重建结构，跳价时原地更新盈亏数字不破坏点击事件
    const structSig = scope + '|' + list.map(p => {
      const px = getCurrentPrice(p.exchange, p.symbol);
      const st = C.posBeState(p, px, state.cfg);
      return `${p.uid}:${p.id}:${p.side}:${p.leverage}:${st.canBe ? 1 : 0}:${st.protected ? 1 : 0}:${closingPositionUids.has(p.uid) ? 1 : 0}`;
    }).join(',');

    if (quickPosPopSig !== structSig) {
      quickPosPopSig = structSig;
      const scopeLabel = scope === 'symbol'
        ? `${escHtml(C.displayCoin(ui.exchange, ui.symbol))} 快捷仓位 (${list.length})`
        : `全部持仓快捷操作 (${list.length})`;
      pop.innerHTML = `
        <div class="qpp-head">
          <span class="qpp-title">${scopeLabel}</span>
          <div class="qpp-head-acts">
            <button type="button" class="qpp-link" data-qpp-all="1">持仓明细 ▸</button>
            <button type="button" class="qpp-close" data-qpp-close="1" aria-label="关闭">✕</button>
          </div>
        </div>
        <div class="qpp-list">
          ${list.map(p => {
            const px = getCurrentPrice(p.exchange, p.symbol);
            const st = C.posBeState(p, px, state.cfg);
            const busy = closingPositionUids.has(p.uid);
            const showBe = !st.protected && st.canBe;
            return `
              <div class="qpp-row" data-qpp-uid="${escHtml(p.uid)}">
                <div class="qpp-meta">
                  <div class="qpp-meta-l">
                    <span class="side-badge ${p.side === '多' ? 'long' : 'short'}">#${p.id} ${p.side} ${p.leverage}x</span>
                    <strong>${escHtml(p.coin)}</strong>
                    ${st.protected ? '<span class="pill-tag be-ok">已保本</span>' : ''}
                  </div>
                  <span class="qpp-meta-r num" data-qpp-pnl="${p.id}">—</span>
                </div>
                <div class="qpp-sub num">
                  <span>均 ${C.formatPrice(C.posAvgEntry(p))} · 保 ${fmtU(p.cashMargin, { digits: 0 })}</span>
                  <span data-qpp-stop="${p.id}">损 ${p.stop ? C.formatPrice(p.stop) : '未设'}</span>
                </div>
                <div class="qpp-acts">
                  ${showBe ? `<button type="button" class="qpp-btn be" data-qpp-be="${p.id}" ${busy ? 'disabled' : ''}>🛡 保本</button>` : ''}
                  <button type="button" class="qpp-btn" data-qpp-reduce="${p.id}" data-ratio="0.3333" ${busy ? 'disabled' : ''}>减 1/3</button>
                  <button type="button" class="qpp-btn" data-qpp-reduce="${p.id}" data-ratio="0.5" ${busy ? 'disabled' : ''}>减半</button>
                  <button type="button" class="qpp-btn close-all" data-qpp-reduce="${p.id}" data-ratio="1" ${busy ? 'disabled' : ''}>全平</button>
                </div>
                <div class="qpp-sub-acts">
                  <button type="button" class="qpp-sub-btn" data-qpp-lvl="${p.id}">改损盈</button>
                  <button type="button" class="qpp-sub-btn" data-qpp-add="${p.id}">加仓</button>
                  <button type="button" class="qpp-sub-btn" data-qpp-sheet-close="${p.id}">自定义平仓…</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
      requestAnimationFrame(() => positionQuickPosPop(quickPosPopAnchor));
    }

    for (const p of list) {
      const px = getCurrentPrice(p.exchange, p.symbol);
      const upnl = C.posUnrealizedPnl(p, px);
      const r = C.rMultiple(p, px);
      const pnlEl = pop.querySelector(`[data-qpp-pnl="${p.id}"]`);
      if (pnlEl) {
        const nextTxt = `${fmtU(upnl, { signed: true })}${r != null ? ' · ' + C.formatR(r) : ''}`;
        if (pnlEl.textContent !== nextTxt) pnlEl.textContent = nextTxt;
        const nextCls = `qpp-meta-r num ${upnl >= 0 ? 'up' : 'down'}`;
        if (pnlEl.className !== nextCls) pnlEl.className = nextCls;
      }
      const stopEl = pop.querySelector(`[data-qpp-stop="${p.id}"]`);
      if (stopEl) {
        const stTxt = `损 ${p.stop ? C.formatPrice(p.stop) : '未设'}`;
        if (stopEl.textContent !== stTxt) stopEl.textContent = stTxt;
      }
    }
  }

  // ---- Tab 3: 持仓管理（Keyed DOM Patch + 节点引用缓存：跳价零 querySelector / 零销毁重建） ----
  function ensureAcctStripMounted() {
    const strip = $('posAcctStrip');
    if (strip.dataset.mounted === '1' && acctStripRefs) return;
    strip.dataset.mounted = '1';
    strip.innerHTML = `
      <div class="stat-tile"><div class="stat-k">账户净值</div><div class="stat-v num" data-stat="equity">—</div></div>
      <div class="stat-tile"><div class="stat-k">可用余额</div><div class="stat-v num" data-stat="cash">—</div></div>
      <div class="stat-tile"><div class="stat-k">总浮盈亏</div><div class="stat-v num" data-stat="upnl">—</div></div>
      <div class="stat-tile"><div class="stat-k">占用保证金</div><div class="stat-v num" data-stat="margin">—</div></div>
      <div class="stat-tile"><div class="stat-k">有效杠杆</div><div class="stat-v num" data-stat="lev">—</div></div>
      <div class="stat-tile"><div class="stat-k">手续费 / 资金费</div><div class="stat-v num" data-stat="fee">—</div></div>
    `;
    acctStripRefs = {
      equity: strip.querySelector('[data-stat="equity"]'),
      cash: strip.querySelector('[data-stat="cash"]'),
      upnl: strip.querySelector('[data-stat="upnl"]'),
      margin: strip.querySelector('[data-stat="margin"]'),
      lev: strip.querySelector('[data-stat="lev"]'),
      fee: strip.querySelector('[data-stat="fee"]'),
    };
  }

  function resetPositionListCards() {
    const listEl = $('posList');
    if (!listEl) return;
    listEl.querySelectorAll('[data-pos-uid], [data-pos-card]').forEach(n => n.remove());
  }

  function createPositionCard(pos) {
    const el = document.createElement('article');
    el.className = 'pos-card card-enter';
    el.dataset.posUid = String(pos.uid);
    el.dataset.posCard = String(pos.id);
    const exShort = C.EXCHANGES[pos.exchange]?.short || pos.exchange;

    el.innerHTML = `
      <div class="pos-card-head">
        <button type="button" class="pos-title-wrap" data-jump-pos="${pos.id}">
          <span class="ex-pill" data-f="ex">${escHtml(exShort)}</span>
          <span class="side-badge ${pos.side === '多' ? 'long' : 'short'}" data-f="side">${pos.side}</span>
          <span class="pos-coin" data-f="coin">${escHtml(pos.coin)}</span>
          <span class="pos-lev num" data-f="lev">${pos.leverage}x</span>
          <span class="pill-tag be-ok hidden" data-f="beBadge">已保本</span>
        </button>
        <div class="pos-pnl-col num">
          <span class="pos-pnl-main" data-f="upnl">—</span>
          <span class="pos-pnl-sub" data-f="sub">—</span>
        </div>
      </div>

      <div class="pos-grid num">
        <div class="pos-kv"><span class="pos-kv-k">开仓均价</span><span class="pos-kv-v" data-f="avg">—</span></div>
        <div class="pos-kv"><span class="pos-kv-k">最新价</span><span class="pos-kv-v" data-f="px">—</span></div>
        <div class="pos-kv"><span class="pos-kv-k">预估强平</span><span class="pos-kv-v down" data-f="liq">—</span></div>
        <div class="pos-kv"><span class="pos-kv-k">仓位价值 / 数量</span><span class="pos-kv-v" data-f="qty">—</span></div>
        <div class="pos-kv"><span class="pos-kv-k">保证金 / 资金费</span><span class="pos-kv-v" data-f="margin">—</span></div>
        <div class="pos-kv"><span class="pos-kv-k">止损 / 止盈</span><span class="pos-kv-v" data-f="levels">—</span></div>
      </div>

      <div class="pos-tags-line" data-f="tagsRow">
        <span class="pill-tag num hidden" data-f="maxR"></span>
        <span data-f="tagsExtra" style="display:contents"></span>
      </div>

      <div class="pos-actions">
        <button type="button" class="card-act card-act-be" data-act-be="${pos.id}">移至保本</button>
        <button type="button" class="card-act" data-act-lvl="${pos.id}">改损盈</button>
        <button type="button" class="card-act" data-act-add="${pos.id}">加仓</button>
        <button type="button" class="card-act card-act-close" data-act-close="${pos.id}">平仓</button>
      </div>
    `;
    el._refs = {
      jumpBtn: el.querySelector('[data-jump-pos]'),
      actBe: el.querySelector('[data-act-be]'),
      actLvl: el.querySelector('[data-act-lvl]'),
      actAdd: el.querySelector('[data-act-add]'),
      actClose: el.querySelector('[data-act-close]'),
      ex: el.querySelector('[data-f="ex"]'),
      side: el.querySelector('[data-f="side"]'),
      coin: el.querySelector('[data-f="coin"]'),
      lev: el.querySelector('[data-f="lev"]'),
      beBadge: el.querySelector('[data-f="beBadge"]'),
      upnl: el.querySelector('[data-f="upnl"]'),
      sub: el.querySelector('[data-f="sub"]'),
      avg: el.querySelector('[data-f="avg"]'),
      px: el.querySelector('[data-f="px"]'),
      liq: el.querySelector('[data-f="liq"]'),
      qty: el.querySelector('[data-f="qty"]'),
      margin: el.querySelector('[data-f="margin"]'),
      levels: el.querySelector('[data-f="levels"]'),
      maxR: el.querySelector('[data-f="maxR"]'),
      tagsExtra: el.querySelector('[data-f="tagsExtra"]'),
      tagsRow: el.querySelector('[data-f="tagsRow"]'),
    };
    return el;
  }

  function updatePositionCard(el, pos) {
    const r = el._refs;
    if (!r) return;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const avg = C.posAvgEntry(pos);
    const upnl = C.posUnrealizedPnl(pos, px);
    const roe = pos.cashMargin > 0 ? (upnl / pos.cashMargin) * 100 : 0;
    const st = C.posBeState(pos, px, state.cfg);
    const eps = C.calcPriceEps(st.bePrice || avg);
    const isLocked = st.protected && (pos.side === '空' ? pos.stop < st.bePrice - eps : pos.stop > st.bePrice + eps);
    const notional = C.posNotional(pos, px);
    const exShort = C.EXCHANGES[pos.exchange]?.short || pos.exchange;

    const uidStr = String(pos.uid);
    const idStr = String(pos.id);
    if (el.dataset.posUid !== uidStr) el.dataset.posUid = uidStr;
    if (el.dataset.posCard !== idStr) el.dataset.posCard = idStr;

    const setTxt = (node, val) => {
      if (node && node.textContent !== val) node.textContent = val;
    };

    if (r.jumpBtn && r.jumpBtn.dataset.jumpPos !== idStr) r.jumpBtn.dataset.jumpPos = idStr;
    if (r.actBe && r.actBe.dataset.actBe !== idStr) r.actBe.dataset.actBe = idStr;
    if (r.actLvl && r.actLvl.dataset.actLvl !== idStr) r.actLvl.dataset.actLvl = idStr;
    if (r.actAdd && r.actAdd.dataset.actAdd !== idStr) r.actAdd.dataset.actAdd = idStr;
    if (r.actClose && r.actClose.dataset.actClose !== idStr) r.actClose.dataset.actClose = idStr;

    setTxt(r.ex, exShort);
    setTxt(r.side, pos.side);
    const sideCls = `side-badge ${pos.side === '多' ? 'long' : 'short'}`;
    if (r.side && r.side.className !== sideCls) r.side.className = sideCls;
    setTxt(r.coin, pos.coin);
    setTxt(r.lev, `${pos.leverage}x`);
    if (r.beBadge) {
      r.beBadge.classList.toggle('hidden', !st.protected);
      const badgeTxt = isLocked ? '已锁利' : '已保本';
      if (r.beBadge.textContent !== badgeTxt) r.beBadge.textContent = badgeTxt;
    }

    if (r.upnl) {
      const prevU = Number(r.upnl.dataset.prev);
      const nextStr = fmtU(upnl, { signed: true });
      if (r.upnl.textContent !== nextStr) {
        r.upnl.textContent = nextStr;
        if (Number.isFinite(prevU) && Math.abs(upnl - prevU) >= 0.05) M.flashNum(r.upnl, upnl, prevU);
        r.upnl.dataset.prev = String(upnl);
      }
      const upnlCls = `pos-pnl-main ${upnl >= 0 ? 'up' : 'down'}`;
      if (r.upnl.className !== upnlCls) r.upnl.className = upnlCls;
    }

    setTxt(r.sub, st.r != null ? `${fmtPct(roe, true)} · ${C.formatR(st.r)}` : fmtPct(roe, true));
    const subCls = `pos-pnl-sub ${roe >= 0 ? 'up' : 'down'}`;
    if (r.sub && r.sub.className !== subCls) r.sub.className = subCls;

    setTxt(r.avg, C.formatPrice(avg));
    setTxt(r.px, C.formatPrice(px));
    setTxt(r.liq, pos.liqPrice > 0 ? C.formatPrice(pos.liqPrice) : '—');
    setTxt(r.qty, `${fmtU(notional, { digits: 0 })} · ${C.formatQty(pos.qty)}`);

    if (r.margin) {
      const fndStr = `${pos.fundingPnl >= 0 ? '+' : ''}${pos.fundingPnl.toFixed(2)}`;
      const mHtml = `${fmtU(pos.cashMargin, { digits: 1 })} / <span class="${pos.fundingPnl >= 0 ? 'up' : 'down'}">${fndStr}</span>`;
      if (r.margin.dataset.html !== mHtml) {
        r.margin.dataset.html = mHtml;
        r.margin.innerHTML = mHtml;
      }
    }

    setTxt(r.levels, `${pos.stop ? C.formatPrice(pos.stop) : '未设'} / ${pos.tp ? C.formatPrice(pos.tp) : '未设'}`);

    if (r.maxR) {
      if (pos.maxR != null && pos.rStop != null) {
        if (r.maxR.classList.contains('hidden')) r.maxR.classList.remove('hidden');
        setTxt(r.maxR, `最高浮盈 ${C.formatR(pos.maxR)}`);
      } else if (!r.maxR.classList.contains('hidden')) {
        r.maxR.classList.add('hidden');
      }
    }
    if (r.tagsExtra) {
      const tags = [...(pos.tags?.market || []), ...(pos.tags?.entry || [])];
      const nextTagsHtml = tags.map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')
        + (pos.note ? `<span class="muted">${escHtml(pos.note)}</span>` : '');
      if (r.tagsExtra.dataset.html !== nextTagsHtml) {
        r.tagsExtra.dataset.html = nextTagsHtml;
        r.tagsExtra.innerHTML = nextTagsHtml;
      }
    }
    if (r.tagsRow) {
      const hasAnyTag = (pos.maxR != null && pos.rStop != null)
        || (pos.tags?.market?.length || 0) > 0
        || (pos.tags?.entry?.length || 0) > 0
        || !!pos.note;
      r.tagsRow.classList.toggle('hidden', !hasAnyTag);
    }

    // 原地更新保本按钮属性，绝不销毁按钮元素（保证点击不断触、呼吸光环不重播）
    const beBtn = r.actBe;
    if (beBtn) {
      let nextState = 'wait';
      let nextHtml = `${SVG_SHIELD}<span>移至保本</span>`;
      let disabled = true;
      if (st.protected) {
        nextState = 'prot';
        nextHtml = `${SVG_CHECK}<span>${isLocked ? '已锁利' : '已保本'}</span>`;
        disabled = true;
      } else if (st.canBe) {
        nextState = st.ready ? 'ready' : 'can';
        nextHtml = `${SVG_SHIELD}<span>${st.ready ? '一键保本' : '移至保本'}</span>`;
        disabled = false;
      }
      beBtn.disabled = disabled;
      if (beBtn.dataset.beState !== nextState || beBtn.dataset.beHtml !== nextHtml) {
        beBtn.dataset.beState = nextState;
        beBtn.dataset.beHtml = nextHtml;
        beBtn.className = 'card-act card-act-be'
          + (nextState === 'ready' ? ' be-ready' : '')
          + (nextState === 'can' ? ' can-be' : '')
          + (nextState === 'prot' ? ' is-prot' : '');
        beBtn.innerHTML = nextHtml;
      }
    }
  }

  function patchPositionsTab() {
    ensureAcctStripMounted();
    const acct = C.accountSummary(state, priceMap);
    let totalFunding = 0;
    let totalOpenFee = 0;
    for (let i = 0; i < state.positions.length; i++) {
      totalFunding += Number(state.positions[i].fundingPnl) || 0;
      totalOpenFee += Number(state.positions[i].openFeePaid) || 0;
    }

    const setStat = (k, text, cls = '') => {
      const el = acctStripRefs?.[k];
      if (!el) return;
      if (el.textContent !== text) el.textContent = text;
      const nextCls = `stat-v num ${cls}`.trim();
      if (el.className !== nextCls) el.className = nextCls;
    };
    setStat('equity', fmtU(acct.equity));
    setStat('cash', fmtU(acct.cashBalance));
    setStat('upnl', fmtU(acct.unrealizedPnl, { signed: true }), acct.unrealizedPnl >= 0 ? 'up' : 'down');
    setStat('margin', fmtU(acct.marginUsed));
    setStat('lev', Number.isFinite(acct.effLeverage) ? `${acct.effLeverage.toFixed(2)}x` : '∞');
    setStat('fee', `-${totalOpenFee.toFixed(2)} / ${totalFunding >= 0 ? '+' : ''}${totalFunding.toFixed(2)}`);

    const countTxt = `当前持仓 (${state.positions.length})`;
    const countEl = $('posCountLabel');
    if (countEl.textContent !== countTxt) countEl.textContent = countTxt;

    const g = computeGlobalBeStatus();
    const gSig = `${g.total}:${g.canCount}:${g.readyCount}:${g.protCount}`;
    if (gSig !== lastGlobalBeSig) {
      lastGlobalBeSig = gSig;
      const gBtn = $('btnPosGlobalBe');
      gBtn.classList.remove('can-be', 'be-ready');
      if (g.canCount > 0) {
        gBtn.disabled = false;
        gBtn.classList.add(g.readyCount > 0 ? 'be-ready' : 'can-be');
        gBtn.innerHTML = g.readyCount > 0
          ? `${SVG_SHIELD}<span>一键保本 (${g.readyCount}笔达标)</span>`
          : `${SVG_SHIELD}<span>全部移至保本 (${g.canCount})</span>`;
      } else {
        gBtn.disabled = true;
        gBtn.innerHTML = g.total > 0 && g.protCount === g.total
          ? `${SVG_CHECK}<span>已全部保本</span>`
          : `${SVG_SHIELD}<span>一键保本</span>`;
      }
    }

    const listEl = $('posList');
    if (!state.positions.length) {
      if (!listEl.querySelector('.empty-state')) {
        listEl.innerHTML = `
          <div class="empty-state">
            <span>当前没有模拟持仓</span>
            <button type="button" class="action-btn primary" id="btnGoTradeEmpty" style="flex:0;min-width:140px">去图表开单</button>
          </div>
        `;
        $('btnGoTradeEmpty')?.addEventListener('click', () => setTab('trade'));
      }
      return;
    }

    // 清除空态占位
    listEl.querySelector('.empty-state')?.remove();

    const aliveUids = new Set(state.positions.map(p => String(p.uid)));
    const existingMap = new Map();
    for (const card of [...listEl.querySelectorAll('[data-pos-uid]')]) {
      const uid = card.dataset.posUid;
      if (!aliveUids.has(uid)) card.remove();
      else existingMap.set(uid, card);
    }

    state.positions.forEach((pos, idx) => {
      const uidStr = String(pos.uid);
      let card = existingMap.get(uidStr);
      if (!card) {
        card = createPositionCard(pos);
        const refNode = listEl.children[idx] || null;
        listEl.insertBefore(card, refNode);
      } else if (listEl.children[idx] !== card) {
        listEl.insertBefore(card, listEl.children[idx] || null);
      }
      updatePositionCard(card, pos);
    });
  }

  // ---- Tab 4: 复盘与设置 ----
  function fmtAxisEquity(v) {
    const x = Number(v);
    if (!Number.isFinite(x)) return '—';
    if (Math.abs(x) >= 100000) return `${(x / 1000).toFixed(1)}k`;
    return x.toLocaleString('en-US', { maximumFractionDigits: 0 });
  }

  function buildEquitySvg(curve, initCap, liveEquity = null) {
    const raw = Array.isArray(curve)
      ? curve.filter(p => p && Number.isFinite(Number(p.equity)))
      : [];
    const pts = [];
    // 始终保留初始本金作为第 0 锚点
    if (!raw.length || Math.abs(Number(raw[0].equity) - initCap) > 0.01) {
      pts.push({ ts: (raw[0]?.ts || Date.now()) - 1000, equity: initCap });
    }
    for (const p of raw) pts.push({ ts: Number(p.ts) || Date.now(), equity: Number(p.equity) });

    // 追加当前实时净值（含持仓浮盈亏），确保曲线末段与右上角实时盈亏严格一致
    const curEq = Number.isFinite(Number(liveEquity)) ? Number(liveEquity) : (pts[pts.length - 1]?.equity ?? initCap);
    const lastPt = pts[pts.length - 1];
    if (!lastPt || pts.length < 2 || Math.abs(lastPt.equity - curEq) >= 0.01) {
      pts.push({ ts: Date.now(), equity: curEq });
    }
    if (pts.length < 2) {
      pts.push({ ts: Date.now(), equity: curEq });
    }

    const vals = pts.map(p => p.equity);
    const rawMin = Math.min(...vals, initCap);
    const rawMax = Math.max(...vals, initCap);
    // 设定最小纵轴刻度下限（至少初始本金 ±0.5%，合计 1%），防止刚开仓的 -0.02% 手续费被放大撑满整张图造成“断崖下跌”错觉
    const minHalfSpan = Math.max(initCap * 0.005, 10);
    const maxUp = Math.max(0, rawMax - initCap);
    const maxDn = Math.max(0, initCap - rawMin);
    const padUp = Math.max(maxUp * 1.18, maxDn * 0.22, minHalfSpan);
    const padDn = Math.max(maxDn * 1.18, maxUp * 0.22, minHalfSpan);
    const topV = initCap + padUp;
    const botV = Math.max(0, initCap - padDn);
    const span = Math.max(1, topV - botV);

    const W = 320, H = 124, padX = 6, padY = 10;
    const mapY = v => padY + (1 - (v - botV) / span) * (H - padY * 2);
    const coords = pts.map((p, i) => {
      const x = padX + (i / Math.max(1, pts.length - 1)) * (W - padX * 2);
      const y = mapY(p.equity);
      return [x, y];
    });
    const baseY = mapY(initCap);
    const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c[0].toFixed(1)},${c[1].toFixed(1)}`).join(' ');
    // 面积填充以初始本金虚线为基准（盈利向上填绿、回撤向下填红）
    const areaD = `${lineD} L${coords[coords.length - 1][0].toFixed(1)},${baseY.toFixed(1)} L${coords[0][0].toFixed(1)},${baseY.toFixed(1)} Z`;
    const isUp = curEq >= initCap;
    const stroke = isUp ? 'var(--up)' : 'var(--down)';
    const fill = isUp ? 'rgba(16,185,129,0.16)' : 'rgba(244,63,94,0.16)';
    const lastCoord = coords[coords.length - 1];
    const basePct = (baseY / H) * 100;
    const showTopLbl = basePct > 22;
    const showBotLbl = basePct < 78;

    return `
      <div class="eq-chart-wrap" data-eq-top="${topV.toFixed(2)}" data-eq-bot="${botV.toFixed(2)}" data-eq-cur="${curEq.toFixed(2)}">
        <svg class="eq-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="账户净值曲线">
          <line x1="${padX}" y1="${baseY.toFixed(1)}" x2="${W - padX}" y2="${baseY.toFixed(1)}" stroke="var(--border-strong)" stroke-dasharray="4 3" stroke-width="1" />
          <path d="${areaD}" fill="${fill}" />
          <path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
          <circle cx="${lastCoord[0].toFixed(1)}" cy="${lastCoord[1].toFixed(1)}" r="3" fill="${stroke}" />
        </svg>
        <div class="eq-axis-labels num" aria-hidden="true">
          ${showTopLbl ? `<span class="eq-axis-lbl" style="top:10%">${fmtAxisEquity(topV)}</span>` : ''}
          <span class="eq-axis-lbl base" style="top:${basePct.toFixed(1)}%">${fmtAxisEquity(initCap)}</span>
          ${showBotLbl ? `<span class="eq-axis-lbl" style="top:90%">${fmtAxisEquity(botV)}</span>` : ''}
        </div>
      </div>
      <div class="eq-caption">实时净值（含手续费、资金费与持仓浮盈亏；虚线为初始本金 ${fmtU(initCap, { digits: 0 })}）</div>
    `;
  }

  function renderAttrTable(title, colLabel, rows) {
    if (!rows.length) return '';
    return `
      <div class="card">
        <div class="card-title">${escHtml(title)}</div>
        <table class="attr-table">
          <thead><tr><th>${escHtml(colLabel)}</th><th class="num">笔数</th><th class="num">胜率</th><th class="num">净盈亏</th></tr></thead>
          <tbody>
            ${rows.slice(0, 12).map(r => `
              <tr>
                <td>${escHtml(r.key)}</td>
                <td class="num">${r.count}</td>
                <td class="num">${r.winRate.toFixed(0)}%</td>
                <td class="num ${r.netPnl >= 0 ? 'up' : 'down'}" style="font-weight:700">${fmtU(r.netPnl, { signed: true })}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderReviewTab(forceSettingsRebuild = false, fromLiveTick = false) {
    if (!fromLiveTick) {
      document.querySelectorAll('#reviewSubtabs .subtab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.sub === reviewSubtab);
      });
      M.syncSegThumb($('reviewSubtabs'), '.subtab-btn.active');
      SUBTAB_ORDER.forEach(s => {
        $(`review-${s}`).classList.toggle('hidden', s !== reviewSubtab);
      });
    }

    if (reviewSubtab === 'stats') {
      const statsHost = $('review-stats');
      const staticSame = cachedPerfStatic.trades === state.trades && cachedPerfStatic.funding === state.fundingLedger && cachedPerfStatic.stats;
      if (fromLiveTick && staticSame && statsHost.dataset.statsMounted === '1') {
        const a = C.accountSummary(state, priceMap);
        const ddSeries = Array.isArray(state.equityCurve) && state.equityCurve.length
          ? [...state.equityCurve, { ts: Date.now(), equity: a.equity }]
          : [{ ts: Date.now() - 1000, equity: a.initialCapital }, { ts: Date.now(), equity: a.equity }];
        const maxDd = C.computeMaxDrawdownPct(ddSeries);
        const headPnl = statsHost.querySelector('[data-st="headPnl"]');
        if (headPnl) {
          headPnl.textContent = `${fmtU(a.totalPnl, { signed: true })} (${fmtPct(a.totalPnlPct, true)})`;
          headPnl.className = `num ${a.totalPnl >= 0 ? 'up' : 'down'}`;
        }
        const eqSlot = statsHost.querySelector('[data-st="eqSlot"]');
        if (eqSlot) eqSlot.innerHTML = buildEquitySvg(state.equityCurve, a.initialCapital, a.equity);
        const eqKpi = statsHost.querySelector('[data-st="eqKpi"]');
        if (eqKpi) eqKpi.textContent = fmtU(a.equity);
        const ddKpi = statsHost.querySelector('[data-st="ddKpi"]');
        if (ddKpi) ddKpi.textContent = `-${maxDd.toFixed(2)}%`;
        return;
      }

      const st = C.computePerformanceStats(state, priceMap);
      cachedPerfStatic = { trades: state.trades, funding: state.fundingLedger, stats: st };
      const a = st.account;
      const pfText = st.profitFactor == null ? '—' : (Number.isFinite(st.profitFactor) ? st.profitFactor.toFixed(2) : '∞');
      const attrHtml = st.tradeCount === 0
        ? '<div class="card"><div class="empty-state" style="padding:18px 8px"><span>完成第一笔平仓后，这里会自动按入场理由、复盘标签、交易所与品种生成复盘归因。</span></div></div>'
        : [
            renderAttrTable('按入场理由归因', '入场理由', st.byLogic),
            renderAttrTable('按平仓执行标签归因', '复盘标签', st.byExitTag || []),
            renderAttrTable('按交易所归因', '交易所', st.byExchange.map(x => ({ ...x, key: C.EXCHANGES[x.key]?.name || x.key }))),
            renderAttrTable('按合约品种归因', '合约品种', st.bySymbol),
          ].join('');

      statsHost.dataset.statsMounted = '1';
      statsHost.innerHTML = `
        <div class="card">
          <div class="card-title">
            <span>资金曲线</span>
            <span data-st="headPnl" class="num ${a.totalPnl >= 0 ? 'up' : 'down'}">${fmtU(a.totalPnl, { signed: true })} (${fmtPct(a.totalPnlPct, true)})</span>
          </div>
          <div data-st="eqSlot">${buildEquitySvg(state.equityCurve, a.initialCapital, a.equity)}</div>
          <div class="kpi-grid num">
            <div class="kpi-box"><div class="kpi-label">账户净值 / 初始本金</div><div class="kpi-val"><span data-st="eqKpi">${fmtU(a.equity)}</span> <span class="muted" style="font-size:11px">/ ${fmtU(a.initialCapital, { digits: 0 })}</span></div></div>
            <div class="kpi-box"><div class="kpi-label">胜率 / 成交笔数</div><div class="kpi-val">${st.winRate != null ? st.winRate.toFixed(1) + '%' : '—'} <span class="muted" style="font-size:11px">(${st.winCount}/${st.tradeCount})</span></div></div>
            <div class="kpi-box"><div class="kpi-label">盈亏比 / 最大回撤</div><div class="kpi-val">${pfText} <span data-st="ddKpi" class="down" style="font-size:11px">-${st.maxDrawdownPct.toFixed(2)}%</span></div></div>
            <div class="kpi-box"><div class="kpi-label">平均盈亏比 / 最高浮盈</div><div class="kpi-val">${st.avgR != null ? C.formatR(st.avgR) : '—'} <span class="muted" style="font-size:11px">/ ${st.avgMaxR != null ? C.formatR(st.avgMaxR) : '—'}</span></div></div>
            <div class="kpi-box"><div class="kpi-label">累计手续费与滑点</div><div class="kpi-val down">-${fmtU(st.sumFees)}</div></div>
            <div class="kpi-box"><div class="kpi-label">累计资金费净额</div><div class="kpi-val ${st.sumFunding >= 0 ? 'up' : 'down'}">${fmtU(st.sumFunding, { signed: true })}</div></div>
          </div>
          <div class="btn-row">
            <button type="button" class="action-btn primary" id="btnExportCsvQuick">导出成交表格</button>
            <button type="button" class="action-btn" id="btnExportJsonQuick">导出账本备份</button>
          </div>
        </div>
        ${attrHtml}
      `;
      $('btnExportCsvQuick')?.addEventListener('click', handleExportCsv);
      $('btnExportJsonQuick')?.addEventListener('click', handleExportJson);
      return;
    }

    if (reviewSubtab === 'trades') {
      const trades = state.trades || [];
      if (!trades.length) {
        $('review-trades').innerHTML = '<div class="empty-state"><span>暂无已平仓成交流水</span></div>';
        return;
      }
      $('review-trades').innerHTML = trades.slice(0, 150).map(tr => {
        const exitTags = Array.isArray(tr.exitTags) ? tr.exitTags : [];
        return `
        <div class="card">
          <div class="pos-card-head">
            <div class="pos-title-wrap">
              <span class="ex-pill">${escHtml(C.EXCHANGES[tr.exchange]?.short || tr.exchange)}</span>
              <span class="side-badge ${tr.side === '多' ? 'long' : 'short'}">${tr.side}</span>
              <span class="pos-coin">${escHtml(tr.coin)}</span>
              <span class="pos-lev num">${tr.leverage}x${tr.partial ? ` · ${Math.round(tr.ratio * 100)}%` : ''}</span>
              ${tr.reconciledOffline ? '<span class="pill-tag offline-tag">离线期间触发</span>' : ''}
            </div>
            <div class="pos-pnl-col num">
              <span class="pos-pnl-main ${tr.netPnl >= 0 ? 'up' : 'down'}">${fmtU(tr.netPnl, { signed: true })}</span>
              <span class="pos-pnl-sub muted">${tr.rMult != null ? C.formatR(tr.rMult) : '—'}${tr.maxR != null ? ` · 最高 ${C.formatR(tr.maxR)}` : ''}</span>
            </div>
          </div>
          <div class="pos-grid num">
            <div class="pos-kv"><span class="pos-kv-k">均价 → 离场</span><span class="pos-kv-v">${C.formatPrice(tr.avgEntry)} → ${C.formatPrice(tr.exitPrice)}</span></div>
            <div class="pos-kv"><span class="pos-kv-k">手续费 / 资金费</span><span class="pos-kv-v">-${Number(tr.totalFee).toFixed(2)} / ${tr.fundingPnl >= 0 ? '+' : ''}${Number(tr.fundingPnl).toFixed(2)}</span></div>
            <div class="pos-kv"><span class="pos-kv-k">持仓时长</span><span class="pos-kv-v">${fmtHold(tr.holdMin)} · ${fmtTimeShort(tr.closedAt)}</span></div>
          </div>
          <div class="trade-tag-row">
            <div class="trade-exit-tags">
              <span class="pill-tag">${escHtml(tr.exitReason)}</span>
              ${exitTags.map(t => `<span class="pill-tag exit-tag">🏷 ${escHtml(t)}</span>`).join('')}
              ${(tr.tags?.market || []).map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')}
              ${(tr.tags?.entry || []).map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')}
              ${tr.note ? `<span class="muted">${escHtml(tr.note)}</span>` : ''}
              ${tr.exitLogic ? `<span class="muted">离场：${escHtml(tr.exitLogic)}</span>` : ''}
              ${tr.reviewNote ? `<span class="muted">复盘：${escHtml(tr.reviewNote)}</span>` : ''}
            </div>
            <button type="button" class="trade-tag-edit-btn" data-edit-trade-tag="${escHtml(tr.id)}">${exitTags.length ? '🏷 改标签' : '🏷 打标'}</button>
          </div>
        </div>
      `;
      }).join('');
      return;
    }

    if (reviewSubtab === 'funding') {
      const rows = state.fundingLedger || [];
      if (!rows.length) {
        $('review-funding').innerHTML = '<div class="empty-state"><span>暂无资金费率结算记录<br/>持仓跨过 Hyperliquid 整点或 OKX / Binance 每 8 小时结算点后会自动入账</span></div>';
        return;
      }
      $('review-funding').innerHTML = `
        <div class="card">
          <div class="card-title"><span>资金费率结算流水 (${rows.length})</span></div>
          <table class="attr-table">
            <thead><tr><th>时间 / 合约</th><th class="num">费率</th><th class="num">净额</th></tr></thead>
            <tbody>
              ${rows.slice(0, 120).map(f => `
                <tr>
                  <td>
                    <div><strong>${escHtml(C.EXCHANGES[f.exchange]?.short || f.exchange)} ${escHtml(f.coin)}</strong> ${escHtml(f.side)}</div>
                    <div class="muted" style="font-size:10.5px">${fmtTimeShort(f.ts)} · 标记价 ${C.formatPrice(f.markPx)}</div>
                  </td>
                  <td class="num">${fmtFunding(f.rate)}</td>
                  <td class="num ${f.cashFlow >= 0 ? 'up' : 'down'}" style="font-weight:700">${fmtU(f.cashFlow, { signed: true })}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
      return;
    }

    // 设置页：若已挂载且非强制重置，保护用户正在输入的焦点不被后台补算打断
    const settingsPane = $('review-settings');
    if (settingsMounted && !forceSettingsRebuild) {
      const activeInSettings = document.activeElement && settingsPane.contains(document.activeElement);
      if (activeInSettings || settingsPane.children.length > 0) {
        return;
      }
    }
    mountSettingsPane();
  }

  function mountSettingsPane() {
    cancelPendingSettingsSave();
    clearResetArm();
    const paneGen = ++settingsPaneGen;
    settingsMounted = true;
    const cfg = state.cfg;
    const bpsToPctVal = bps => String(Number((Number(bps) / 100).toFixed(4)));

    $('review-settings').innerHTML = `
      <div class="card">
        <div class="card-title">
          <span>交易规则</span>
          <span class="autosave-badge" id="settingsSaveBadge">已自动保存</span>
        </div>
        <div class="setting-row">
          <div class="setting-text">
            <span class="setting-title">自动结算资金费率</span>
            <span class="setting-desc">Hyperliquid 按小时、OKX / Binance 每 8 小时按真实历史费率入账</span>
          </div>
          <label class="switch">
            <input type="checkbox" id="setFundingOn" ${cfg.fundingEnabled ? 'checked' : ''} />
            <span class="switch-slider"></span>
          </label>
        </div>
        <div class="setting-row">
          <div class="setting-text">
            <span class="setting-title">一键保本包含往返手续费</span>
            <span class="setting-desc">开启：止损价覆盖开平仓手续费（净盈亏≈0）；关闭：严格等于开仓均价</span>
          </div>
          <label class="switch">
            <input type="checkbox" id="setBeCoverFees" ${cfg.beCoverFees ? 'checked' : ''} />
            <span class="switch-slider"></span>
          </label>
        </div>
        <div class="setting-row">
          <div class="setting-text">
            <span class="setting-title">平仓后自动弹出复盘打标</span>
            <span class="setting-desc">关闭时仅在底部提示条给出「🏷 打标」快捷入口，不打断连续盯盘</span>
          </div>
          <label class="switch">
            <input type="checkbox" id="setAutoPostTag" ${cfg.autoPostTag ? 'checked' : ''} />
            <span class="switch-slider"></span>
          </label>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>数据与同步</span>
          <span class="num muted" style="font-size:11px">版本 ${APP_BUILD_REV}</span>
        </div>
        <div class="btn-row">
          <button type="button" class="action-btn" id="btnExportCsvSet">导出成交表格</button>
          <button type="button" class="action-btn" id="btnExportJsonSet">导出备份</button>
          <button type="button" class="action-btn" id="btnImportJsonSet">导入恢复</button>
        </div>
        <div class="btn-row">
          <button type="button" class="action-btn" id="btnManualReconcile">同步最新行情与资金费</button>
          <button type="button" class="action-btn" id="btnDiagSettings" style="flex:0 0 auto;padding:0 11px">网络诊断</button>
          <button type="button" class="action-btn" id="btnForceReloadApp" style="flex:0 0 auto;padding:0 11px">检查更新</button>
        </div>
        <div id="settingsDiagBox" class="diag-box hidden"></div>
      </div>

      <div class="disclosure-card">
        <button type="button" class="disclosure-head" id="btnToggleAdvSettings" aria-expanded="${settingsAdvOpen ? 'true' : 'false'}">
          <div class="disclosure-title-wrap">
            <span class="disclosure-title">高级设置</span>
            <span class="disclosure-summary" id="advSettingsSummary">单边费率 · 均线周期 · Binance 行情代理</span>
          </div>
          <svg class="ui-ico disclosure-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.2 8 9.8l3.5-3.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <div id="advSettingsBody" class="collapse-wrap" data-expanded="${settingsAdvOpen ? 'true' : 'false'}">
          <div class="collapse-inner">
            <div class="disclosure-content">
              <div class="setting-row">
                <div class="setting-text">
                  <span class="setting-title">三家交易所使用统一费率</span>
                  <span class="setting-desc">包含吃单手续费与市价滑点，自动即时保存</span>
                </div>
                <label class="switch">
                  <input type="checkbox" id="setUseGlobalFee" ${cfg.useGlobalFeeSlip ? 'checked' : ''} />
                  <span class="switch-slider"></span>
                </label>
              </div>
              <div class="form-block ${cfg.useGlobalFeeSlip ? '' : 'hidden'}" id="globalFeeWrap">
                <label class="form-label" for="setGlobalFee">统一单边手续费与滑点（%）</label>
                <input type="number" id="setGlobalFee" class="field-input num" min="0" max="2" step="0.005" value="${bpsToPctVal(cfg.globalFeeSlipBps)}" />
              </div>
              <div class="fee-grid ${cfg.useGlobalFeeSlip ? 'hidden' : ''}" id="perExFeeWrap">
                <div class="form-block">
                  <label class="form-label" for="setFeeHL">HL 单边 (%)</label>
                  <input type="number" id="setFeeHL" class="field-input num" min="0" max="2" step="0.005" value="${bpsToPctVal(cfg.feeSlipBps.hyperliquid)}" />
                </div>
                <div class="form-block">
                  <label class="form-label" for="setFeeOKX">OKX 单边 (%)</label>
                  <input type="number" id="setFeeOKX" class="field-input num" min="0" max="2" step="0.005" value="${bpsToPctVal(cfg.feeSlipBps.okx)}" />
                </div>
                <div class="form-block">
                  <label class="form-label" for="setFeeBN">BN 单边 (%)</label>
                  <input type="number" id="setFeeBN" class="field-input num" min="0" max="2" step="0.005" value="${bpsToPctVal(cfg.feeSlipBps.binance)}" />
                </div>
              </div>

              <div class="form-block">
                <div class="form-row-head">
                  <label class="form-label" for="setMaPeriods">K 线均线周期</label>
                  <div class="chip-inline" id="maPresetChips">
                    <button type="button" class="mini-chip" data-map="20,60,120">20,60,120</button>
                    <button type="button" class="mini-chip" data-map="7,25,99">7,25,99</button>
                  </div>
                </div>
                <input type="text" id="setMaPeriods" class="field-input num" value="${escHtml(cfg.maPeriods)}" placeholder="20,60,120" />
              </div>

              <div class="form-block">
                <label class="form-label" for="setProxyUrl">行情加速代理地址（选填）</label>
                <input type="url" id="setProxyUrl" class="field-input" value="${escHtml(cfg.proxyBaseUrl)}" placeholder="https://your-worker.workers.dev" />
                <span class="form-hint">支持同时加速 OKX / Binance / HL，仅在直连受限时需要，留空默认直连</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="card card-danger">
        <div class="card-title">
          <span class="down">重置模拟本金（危险操作）</span>
          <span class="num muted">当前本金 ${fmtU(cfg.initialCapital, { digits: 0 })}</span>
        </div>
        <div class="form-block">
          <label class="form-label" for="setInitCap">新的初始本金 (U)</label>
          <input type="number" id="setInitCap" class="field-input num" min="100" max="100000000" step="100" value="${cfg.initialCapital}" />
          <div class="chip-row" id="initCapPresets">
            <button type="button" class="mini-chip" data-cap="1000">1,000U</button>
            <button type="button" class="mini-chip" data-cap="5000">5,000U</button>
            <button type="button" class="mini-chip" data-cap="10000">10,000U</button>
            <button type="button" class="mini-chip" data-cap="50000">50,000U</button>
          </div>
        </div>
        <button type="button" class="action-btn danger" id="btnResetAccount">清空战绩并重置模拟账本</button>
      </div>
    `;

    // 自动保存绑定（开关立即保存，输入框 280ms 防抖保存；受 paneGen 保护防覆写导入账本；支持 pagehide/reset 即时冲刷）
    const saveSettingsNow = () => {
      if (paneGen !== settingsPaneGen) return;
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
      pendingSettingsSave = null;
      const pctToBps = (id, fallbackBps) => {
        const el = $(id);
        if (!el || el.validity?.badInput) return fallbackBps;
        const raw = String(el.value ?? '').trim();
        if (!raw) return fallbackBps;
        const v = Number(raw);
        return Number.isFinite(v) && v >= 0 ? Math.round(v * 10000) / 100 : fallbackBps;
      };
      const nextCfg = C.normalizeCfg({
        ...state.cfg,
        useGlobalFeeSlip: !!$('setUseGlobalFee')?.checked,
        globalFeeSlipBps: pctToBps('setGlobalFee', state.cfg.globalFeeSlipBps),
        feeSlipBps: {
          hyperliquid: pctToBps('setFeeHL', state.cfg.feeSlipBps.hyperliquid),
          okx: pctToBps('setFeeOKX', state.cfg.feeSlipBps.okx),
          binance: pctToBps('setFeeBN', state.cfg.feeSlipBps.binance),
        },
        fundingEnabled: !!$('setFundingOn')?.checked,
        beCoverFees: !!$('setBeCoverFees')?.checked,
        autoPostTag: !!$('setAutoPostTag')?.checked,
        maPeriods: String($('setMaPeriods')?.value || '20,60,120').trim() || '20,60,120',
        proxyBaseUrl: String($('setProxyUrl')?.value || '').trim(),
      });
      state = { ...state, cfg: nextCfg, updatedAt: Date.now() };
      Persist.saveState(state);
      chartCtrl?.setMaPeriods(nextCfg.maPeriods);
      syncChartPositionLines();
      scheduleRender({ trade: true, positions: true });

      const badge = $('settingsSaveBadge');
      if (badge) {
        badge.classList.add('show');
        clearTimeout(autoSaveBadgeTimer);
        autoSaveBadgeTimer = setTimeout(() => badge.classList.remove('show'), 1800);
      }
    };
    const scheduleAutoSave = () => {
      clearTimeout(autoSaveTimer);
      pendingSettingsSave = {
        flush: () => saveSettingsNow(),
        cancel: () => {
          clearTimeout(autoSaveTimer);
          autoSaveTimer = null;
        },
      };
      autoSaveTimer = setTimeout(saveSettingsNow, 280);
    };

    $('setFundingOn')?.addEventListener('change', saveSettingsNow);
    $('setBeCoverFees')?.addEventListener('change', saveSettingsNow);
    $('setAutoPostTag')?.addEventListener('change', saveSettingsNow);
    $('setUseGlobalFee')?.addEventListener('change', e => {
      const on = e.target.checked;
      $('globalFeeWrap')?.classList.toggle('hidden', !on);
      $('perExFeeWrap')?.classList.toggle('hidden', on);
      saveSettingsNow();
    });
    ['setGlobalFee', 'setFeeHL', 'setFeeOKX', 'setFeeBN', 'setMaPeriods', 'setProxyUrl'].forEach(id => {
      $(id)?.addEventListener('input', scheduleAutoSave);
    });
    $('maPresetChips')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-map]');
      if (!btn) return;
      $('setMaPeriods').value = btn.dataset.map;
      saveSettingsNow();
    });

    $('btnToggleAdvSettings')?.addEventListener('click', () => {
      settingsAdvOpen = !settingsAdvOpen;
      $('btnToggleAdvSettings').setAttribute('aria-expanded', String(settingsAdvOpen));
      setCollapse($('advSettingsBody'), settingsAdvOpen);
    });

    // 本金预设芯片 + 修改金额时自动解除二次确认武装
    $('setInitCap')?.addEventListener('input', () => {
      clearResetArm();
      document.querySelectorAll('#initCapPresets .mini-chip').forEach(c => c.classList.remove('active'));
    });
    $('initCapPresets')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-cap]');
      if (!btn) return;
      $('setInitCap').value = btn.dataset.cap;
      clearResetArm();
      document.querySelectorAll('#initCapPresets .mini-chip').forEach(c => {
        c.classList.toggle('active', c === btn);
      });
    });

    $('btnResetAccount')?.addEventListener('click', handleResetAccountClick);
    $('btnExportCsvSet')?.addEventListener('click', handleExportCsv);
    $('btnExportJsonSet')?.addEventListener('click', handleExportJson);
    $('btnImportJsonSet')?.addEventListener('click', () => $('importJsonInput')?.click());
    $('btnManualReconcile')?.addEventListener('click', async () => {
      showToast('正在同步最新行情与资金费…', { tone: 'info' });
      const res = await reconcileAllPositions(true);
      if (!res.triggered && !res.fundingCount) {
        showToast('所有持仓已与最新实盘行情对齐', { tone: 'ok' });
      }
    });
    $('btnDiagSettings')?.addEventListener('click', () => runConnectivityDiagnostic($('settingsDiagBox')));
    $('settingsDiagBox')?.addEventListener('click', e => {
      if (e.target.closest('[data-copy-diag]')) copyDiagResults();
    });
    if (lastDiagResults) renderDiagInto($('settingsDiagBox'));
    $('btnForceReloadApp')?.addEventListener('click', async () => {
      showToast('正在刷新合约缓存与检查新版…', { tone: 'info' });
      try { Hub.resetRuntimeCaches?.(); } catch {}
      try {
        for (const ex of C.EXCHANGE_IDS) window.localStorage?.removeItem(`${MARKET_CACHE_LS_PREFIX}${ex}`);
        window.localStorage?.removeItem(KLINE_CACHE_LS_KEY);
      } catch {}
      try {
        if (swRegistration?.update) await swRegistration.update();
      } catch {}
      setTimeout(() => {
        try { location.reload(); } catch {}
      }, 350);
    });
  }

  function openProxySettingInReview() {
    reviewSubtab = 'settings';
    settingsAdvOpen = true;
    setTab('review');
    settingsMounted = false;
    renderReviewTab(true);
    requestAnimationFrame(() => {
      const input = $('setProxyUrl');
      input?.scrollIntoView({ behavior: M.prefersReduced() ? 'auto' : 'smooth', block: 'center' });
      input?.focus();
    });
  }

  function handleResetAccountClick() {
    const capEl = $('setInitCap');
    const cap = Number(capEl?.value);
    if (capEl?.validity?.badInput || !Number.isFinite(cap) || cap < 100) {
      M.shake(capEl);
      showToast('初始本金须不少于 100U', { tone: 'err' });
      return;
    }
    const btn = $('btnResetAccount');
    if (!resetArmed) {
      resetArmed = true;
      const lossParts = [];
      if (state.positions.length) lossParts.push(`${state.positions.length} 笔持仓`);
      if (state.trades.length) lossParts.push(`${state.trades.length} 笔成交`);
      const lossDesc = lossParts.length ? `清空 ${lossParts.join('和 ')}，` : '';
      if (btn) {
        btn.classList.remove('armed');
        void btn.offsetWidth;
        btn.classList.add('armed');
        btn.textContent = `再次点击确认：${lossDesc}重置为 ${fmtU(cap, { digits: 0 })}`;
      }
      clearTimeout(resetArmTimer);
      resetArmTimer = setTimeout(() => {
        clearResetArm();
      }, 5000);
      return;
    }
    // 重置前先落盘待保存的交易规则编辑，随后失效当前设置页代际并清空武装
    flushPendingSettingsSave();
    cancelPendingSettingsSave();
    settingsPaneGen++;
    clearResetArm();
    accountEpoch++;
    offlineGapMarkets.clear();
    reconcilingMarkets.clear();
    state = C.resetAccountState(state, { initialCapital: cap });
    cachedPerfStatic = { trades: null, funding: null, stats: null };
    Persist.saveState(state);
    closeOrderDock();
    closeQuickPosPop();
    closeAllSheets();
    resetPositionListCards();
    syncMarketHeldTags();
    syncChartPositionLines();
    syncSubscriptions();
    settingsMounted = false;
    renderAllVisible();
    showToast(`模拟账本已重置为 ${fmtU(cap)}`, { tone: 'ok' });
  }

  // ---- 抽屉统一开关（使用 PerpMotion 可打断弹簧过渡 + 会话版本号防异步串单） ----
  const ALL_SHEETS = ['sheetLevels', 'sheetAdd', 'sheetClose', 'sheetImport', 'sheetPostTag'];

  function openSheet(id) {
    sheetSessionSeq++;
    if (quickPosPopOpen) closeQuickPosPop();
    const backdrop = $('sheetBackdrop');
    for (const sid of ALL_SHEETS) {
      if (sid !== id) M.closeSheet($(sid), backdrop, { immediate: true, keepBackdrop: true, restoreFocus: false });
    }
    activeSheet = id;
    M.openSheet($(id), backdrop, () => {
      if (id === 'sheetAdd') {
        M.syncSegThumb($('addModeSwitch'), '.mode-btn.active', true);
      }
    });
  }

  function closeAllSheets(opts = {}) {
    sheetSessionSeq++;
    const clearPick = opts.clearPick !== false;
    const backdrop = $('sheetBackdrop');
    const closingId = activeSheet;
    activeSheet = null;
    pendingImportState = null;
    for (const sid of ALL_SHEETS) {
      const el = $(sid);
      if (sid === closingId) {
        M.closeSheet(el, backdrop, opts);
      } else {
        M.closeSheet(el, backdrop, { immediate: true, keepBackdrop: !!closingId, restoreFocus: false });
      }
    }
    if (!closingId && backdrop) {
      backdrop.dataset.open = 'false';
      backdrop.classList.add('hidden');
    }
    if (clearPick) {
      if (orderDraft.pickingFor) cancelPricePick();
      else chartCtrl?.clearPickLine();
    }
    syncChartStopOverlay();
  }

  // ---- 非遮挡底部停靠开仓栏（同步复盘模式：零遮挡图表 + 三线直点直拖 + 展开更多） ----
  function formatTierHint(tierKey, stopPx, refPx, autoLabel = '已选') {
    const sp = STOP_TIER_SPEC[tierKey];
    if (!sp || !(stopPx > 0)) return '';
    if (refPx > 0) {
      const pct = ((stopPx / refPx) - 1) * 100;
      return `${autoLabel}「${sp.label}」 · 距现价 ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    }
    return `${autoLabel}「${sp.label}」止损`;
  }

  function computeSmartDefaultStop(side, px) {
    // 1) 优先从三线止损（本根极值 / 前波段 / 1.5×ATR）选取处于合理风控距离（0.35%~10%）的档位
    if (activeCandlesMatch(ui.exchange, ui.symbol) && activeCandles.length) {
      const tiers = getActiveStopTiers(side, px);
      for (const k of STOP_TIER_ORDER) {
        const v = tiers[k];
        if (!(v > 0)) continue;
        const distPct = Math.abs(px - v) / px * 100;
        if (distPct >= 0.35 && distPct <= 10.0) {
          return {
            stop: v,
            presetKey: '',
            method: k,
            hint: formatTierHint(k, v, px, '默认参考三线'),
          };
        }
      }
      // 极窄或极宽行情下仍优先采用可用结构档（波段 -> ATR -> 本根）
      for (const k of ['swing', 'atr', 'bar']) {
        const v = tiers[k];
        if (!(v > 0)) continue;
        const distPct = Math.abs(px - v) / px * 100;
        if (distPct >= 0.1 && distPct <= 15.0) {
          return {
            stop: v,
            presetKey: '',
            method: k,
            hint: formatTierHint(k, v, px, '默认参考三线'),
          };
        }
      }
    }
    // 2) 回退为周期自适应默认止损距离
    const tfPctMap = { '15m': 1, '1H': 2, '4H': 2, '1D': 4, '1W': 4 };
    const pct = tfPctMap[ui.tf] || 2;
    const stop = side === '多' ? px * (1 - pct / 100) : px * (1 + pct / 100);
    return {
      stop: C.roundSig(stop, 7),
      presetKey: String(pct),
      method: 'pct',
      hint: `已按 ${ui.tf} 周期默认预设 ${pct}% 止损距离`,
    };
  }

  function toggleOrderMore(force = null) {
    const next = force === null ? !orderMoreOpen : !!force;
    orderMoreOpen = next;
    const dock = $('quickOrderDock');
    const drawer = $('qoMoreDrawer');
    const btn = $('btnQoMore');
    if (dock) dock.dataset.more = next ? 'true' : 'false';
    if (drawer) drawer.classList.toggle('hidden', !next);
    if (btn) {
      btn.setAttribute('aria-expanded', String(next));
      btn.textContent = next ? '收起 ▴' : '更多 ▾';
    }
    if (next) {
      requestAnimationFrame(() => {
        M.syncSegThumb($('ordModeSwitch'), '.mode-btn.active', true);
        chartCtrl?.alignPanes();
      });
    } else {
      requestAnimationFrame(() => chartCtrl?.alignPanes());
    }
  }

  function closeOrderDock() {
    if (!orderDockOpen) return;
    orderDockOpen = false;
    orderMoreOpen = false;
    const dock = $('quickOrderDock');
    if (dock) {
      dock.dataset.open = 'false';
      dock.dataset.more = 'false';
      dock.classList.add('hidden');
    }
    $('qoMoreDrawer')?.classList.add('hidden');
    const moreBtn = $('btnQoMore');
    if (moreBtn) {
      moreBtn.setAttribute('aria-expanded', 'false');
      moreBtn.textContent = '更多 ▾';
    }
    $('tradeDock')?.classList.remove('hidden');
    patchSymPosMini();
    chartCtrl?.clearOrderPriceFocus();
    chartCtrl?.setSubPanePaused(false);
    syncChartStopOverlay();
    requestAnimationFrame(() => chartCtrl?.alignPanes());
  }

  function openOrderSheet(side = '多', keepDraft = false) {
    const nextSide = side === '空' ? '空' : '多';
    // 再次点击同方向底座按钮即收起（与复盘模式 qoOpen 一致）
    if (orderDockOpen && !keepDraft && orderDraft.side === nextSide) {
      closeOrderDock();
      return;
    }
    const px = getTradablePrice(ui.exchange, ui.symbol);
    if (!(px > 0)) {
      showToast('正在等待当前合约实时报价，请稍候', { tone: 'warn' });
      return;
    }
    if (ui.tab !== 'trade') setTab('trade', true);
    if (quickPosPopOpen) closeQuickPosPop();
    if (activeSheet) closeAllSheets({ immediate: true, restoreFocus: false });

    orderDraft.side = nextSide;
    if (!keepDraft) {
      orderDraft.mode = ui.orderMode || 'risk';
      orderDraft.riskUnit = state.cfg.defaultRiskMode || 'pct';
      orderDraft.tpMode = 'none';
      orderDraft.tagsOpen = false;
      orderMoreOpen = false;

      const maxLev = getMarketMaxLev(ui.exchange, ui.symbol);
      const defLev = Math.min(maxLev, state.cfg.defaultLeverage || 5);
      $('ordLevInput').max = String(maxLev);
      $('ordLevInput').value = String(defLev);
      $('ordRiskInput').value = String(orderDraft.riskUnit === 'usd' ? state.cfg.defaultRiskUsd : state.cfg.defaultRiskPct);

      const smart = computeSmartDefaultStop(orderDraft.side, px);
      $('ordStopInput').value = String(smart.stop);
      orderDraft.stopPresetKey = smart.presetKey;
      orderDraft.stopMethod = smart.method || '';
      orderDraft.marginStopMethod = '';
      orderDraft.smartStopHint = smart.hint;

      $('ordMarginStopInput').value = '';
      $('ordTpInput').value = '';
      $('ordNoteInput').value = '';
      setCollapse($('ordTpInputWrap'), false);
      setCollapse($('ordTagsBody'), false);
      $('btnToggleOrdTags')?.setAttribute('aria-expanded', 'false');

      const feeRate = C.effectiveFeeRate(state.cfg, ui.exchange);
      const maxUsable = Math.max(0, state.cashBalance / (1 + defLev * feeRate));
      const suggestedMargin = maxUsable >= 1
        ? Math.min(maxUsable, Math.max(10, Math.floor(maxUsable * 0.1)))
        : 0;
      $('ordMarginInput').value = suggestedMargin > 0 ? String(Math.floor(suggestedMargin * 100) / 100) : '';
      orderDraft.marginPctKey = suggestedMargin > 0 ? '10' : '';

      // MA120 自动判定大趋势环境
      orderDraft.selectedMarketTags.clear();
      if (activeCandlesMatch(ui.exchange, ui.symbol)) {
        const auto = C.autoDetectMarketTags(activeCandles);
        if (auto.ma120dir) orderDraft.selectedMarketTags.add(auto.ma120dir);
        if (auto.pricepos) orderDraft.selectedMarketTags.add(auto.pricepos);
      }
      orderDraft.selectedEntryTags.clear();
    }

    orderDockOpen = true;
    const dock = $('quickOrderDock');
    if (dock) {
      dock.classList.remove('hidden');
      dock.dataset.open = 'true';
      dock.dataset.side = orderDraft.side;
      dock.dataset.more = orderMoreOpen ? 'true' : 'false';
    }
    $('qoMoreDrawer')?.classList.toggle('hidden', !orderMoreOpen);
    const moreBtn = $('btnQoMore');
    if (moreBtn) {
      moreBtn.setAttribute('aria-expanded', String(orderMoreOpen));
      moreBtn.textContent = orderMoreOpen ? '收起 ▴' : '更多 ▾';
    }
    $('tradeDock')?.classList.add('hidden');
    setCollapse($('symPosMiniWrap'), false);

    chartCtrl?.setSubPanePaused(true);
    syncOrderSheetUi();
    requestAnimationFrame(() => {
      chartCtrl?.alignPanes();
      syncChartStopOverlay();
    });
  }

  function flipOrderDirection(nextSide) {
    if (orderDraft.side === nextSide) return;
    const px = getTradablePrice(ui.exchange, ui.symbol);
    orderDraft.side = nextSide;

    if (px > 0) {
      // 镜像保留自定义/百分比止损距离；若当前选用三线档位则按新方向重算同档三线止损
      const mirrorPrice = (inputEl, isStop) => {
        const oldVal = Number(inputEl?.value);
        if (!(oldVal > 0)) return;
        const distPct = Math.abs(px - oldVal) / px;
        if (distPct <= 0 || distPct >= 0.9) return;
        const mirrored = isStop
          ? (nextSide === '多' ? px * (1 - distPct) : px * (1 + distPct))
          : (nextSide === '多' ? px * (1 + distPct) : px * (1 - distPct));
        if (mirrored > 0) inputEl.value = String(C.roundSig(mirrored, 7));
      };

      const tiers = getActiveStopTiers(nextSide, px);
      if (STOP_TIER_SPEC[orderDraft.stopMethod]) {
        const same = tiers[orderDraft.stopMethod];
        if (same > 0) {
          $('ordStopInput').value = String(same);
          orderDraft.smartStopHint = formatTierHint(orderDraft.stopMethod, same, px, '已切换三线');
        } else {
          const smart = computeSmartDefaultStop(nextSide, px);
          $('ordStopInput').value = String(smart.stop);
          orderDraft.stopPresetKey = smart.presetKey;
          orderDraft.stopMethod = smart.method || '';
          orderDraft.smartStopHint = smart.hint;
        }
      } else {
        mirrorPrice($('ordStopInput'), true);
        orderDraft.smartStopHint = '';
      }

      if (STOP_TIER_SPEC[orderDraft.marginStopMethod]) {
        const sameM = tiers[orderDraft.marginStopMethod];
        if (sameM > 0) {
          $('ordMarginStopInput').value = String(sameM);
        } else {
          const fb = STOP_TIER_ORDER.find(k => tiers[k] > 0);
          if (fb) {
            orderDraft.marginStopMethod = fb;
            $('ordMarginStopInput').value = String(tiers[fb]);
          } else {
            orderDraft.marginStopMethod = '';
            mirrorPrice($('ordMarginStopInput'), true);
          }
        }
      } else {
        mirrorPrice($('ordMarginStopInput'), true);
      }

      if (orderDraft.tpMode === '1.5' || orderDraft.tpMode === '2' || orderDraft.tpMode === '3') {
        syncOrderTpWithStop();
      } else if (orderDraft.tpMode === 'custom') {
        mirrorPrice($('ordTpInput'), false);
      }
    }
    syncOrderSheetUi();
  }

  function applyOrderTpFromRR(rr) {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const stopEl = orderDraft.mode === 'risk' ? $('ordStopInput') : $('ordMarginStopInput');
    const stopRead = readNumericField(stopEl, '止损价', { required: true });
    if (!(px > 0) || !stopRead.ok) return false;
    const stopVal = stopRead.value;
    if (C.validateStopTp(orderDraft.side, C.roundSig(px, 7), stopVal, null)) return false;
    const dist = Math.abs(px - stopVal);
    if (!(dist > 0)) return false;
    const tp = orderDraft.side === '多' ? px + dist * rr : px - dist * rr;
    if (tp > 0) {
      $('ordTpInput').value = String(C.roundSig(tp, 7));
      return true;
    }
    return false;
  }

  function syncOrderTpWithStop() {
    if (orderDraft.tpMode === '1.5' || orderDraft.tpMode === '2' || orderDraft.tpMode === '3') {
      if (!applyOrderTpFromRR(Number(orderDraft.tpMode))) {
        orderDraft.tpMode = 'none';
        $('ordTpInput').value = '';
      }
    }
  }

  function updateOrdTagsSummary() {
    const mTags = [...orderDraft.selectedMarketTags];
    const eTags = [...orderDraft.selectedEntryTags];
    const note = $('ordNoteInput')?.value.trim();
    const parts = [];
    if (mTags.length) parts.push(`已识别：${mTags.join(' · ')}`);
    if (eTags.length) parts.push(`理由：${eTags.join('、')}`);
    if (note) parts.push('含备注');
    const sumEl = $('ordTagsSummary');
    if (sumEl) sumEl.textContent = parts.length ? parts.join(' ｜ ') : '点击补充入场理由与备注';

    const tagPill = $('btnQoTagPill');
    if (tagPill) {
      const cnt = eTags.length + (note ? 1 : 0);
      tagPill.classList.toggle('has-tags', cnt > 0);
      tagPill.textContent = eTags.length
        ? (eTags.length === 1 ? `🏷 ${eTags[0]}` : `🏷 ${eTags.length}标签`)
        : (note ? '🏷 含备注' : '+ 标签');
    }
  }

  function syncOrderSheetUi() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const liveEl = $('orderLivePx');
    if (liveEl) liveEl.textContent = px > 0 ? `现价 ${C.formatPrice(px)}` : '等待报价';

    const dock = $('quickOrderDock');
    if (dock) dock.dataset.side = orderDraft.side;
    $('ordDirSwitch').dataset.side = orderDraft.side;
    $('ordSideLong').classList.toggle('active', orderDraft.side === '多');
    $('ordSideShort').classList.toggle('active', orderDraft.side === '空');

    $('ordModeRisk').classList.toggle('active', orderDraft.mode === 'risk');
    $('ordModeMargin').classList.toggle('active', orderDraft.mode === 'margin');
    if (orderMoreOpen) M.syncSegThumb($('ordModeSwitch'), '.mode-btn.active');
    $('ordRiskSection').classList.toggle('hidden', orderDraft.mode !== 'risk');
    $('ordMarginSection').classList.toggle('hidden', orderDraft.mode !== 'margin');

    $('ordRiskUnitPct').classList.toggle('active', orderDraft.riskUnit === 'pct');
    $('ordRiskUnitUsd').classList.toggle('active', orderDraft.riskUnit === 'usd');

    $('ordStopSmartHint').textContent = orderDraft.smartStopHint || '';
    syncOrderStopTierButtons(px);
    document.querySelectorAll('#ordStopPresets .mini-chip').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.stopPct === orderDraft.stopPresetKey);
    });
    document.querySelectorAll('#ordMarginPctChips .mini-chip').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mpct === orderDraft.marginPctKey);
    });

    const acct = C.accountSummary(state, priceMap);
    $('ordAvailCashHint').textContent = `可用余额 ${fmtU(acct.cashBalance)}`;

    const maxLev = getMarketMaxLev(ui.exchange, ui.symbol);
    const lev = Number($('ordLevInput').value) || state.cfg.defaultLeverage;
    const feePctStr = fmtFeePct(C.effectiveFeeSlipBps(state.cfg, ui.exchange));
    $('ordLevHint').textContent = `最高 ${maxLev}x · 单边费率 ${feePctStr}`;
    document.querySelectorAll('#ordLevChips .mini-chip').forEach(btn => {
      const chipLev = Number(btn.dataset.lev);
      btn.disabled = chipLev > maxLev;
      btn.classList.toggle('active', chipLev === lev);
    });
    document.querySelectorAll('#ordQuickLev .qo-pill').forEach(btn => {
      const chipLev = Number(btn.dataset.qlev);
      btn.disabled = chipLev > maxLev;
      btn.classList.toggle('active', chipLev === lev);
    });

    // 快捷模式胶囊（按风险 / 按保证金）
    const modePill = $('btnQoModePill');
    if (modePill) {
      if (orderDraft.mode === 'risk') {
        const rv = Number($('ordRiskInput').value);
        const rTxt = Number.isFinite(rv) && rv > 0
          ? (orderDraft.riskUnit === 'pct' ? `${rv}%风险` : `${rv}U风险`)
          : '风险算仓';
        modePill.textContent = `🎯 ${rTxt}`;
      } else {
        const mv = Number($('ordMarginInput').value);
        modePill.textContent = Number.isFinite(mv) && mv > 0 ? `💰 ${Math.round(mv)}U保` : '💰 保证金';
      }
    }

    // 风险快捷芯片
    const riskChips = orderDraft.riskUnit === 'pct'
      ? [{ v: 0.5, l: '0.5%' }, { v: 1, l: '1%' }, { v: 2, l: '2%' }, { v: 3, l: '3%' }]
      : [{ v: 25, l: '25U' }, { v: 50, l: '50U' }, { v: 100, l: '100U' }, { v: 200, l: '200U' }];
    const curRiskVal = Number($('ordRiskInput').value);
    $('ordRiskChips').innerHTML = riskChips.map(c =>
      `<button type="button" class="mini-chip ${curRiskVal === c.v ? 'active' : ''}" data-rval="${c.v}">${c.l}</button>`
    ).join('');

    // 止盈快捷胶囊状态
    document.querySelectorAll('#ordTpRRChips .mini-chip').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.rr === orderDraft.tpMode);
    });
    setCollapse($('ordTpInputWrap'), orderDraft.tpMode === 'custom');

    // 标签云
    $('ordMarketTags').innerHTML = MARKET_TAGS.map(t =>
      `<button type="button" class="tag-btn ${orderDraft.selectedMarketTags.has(t) ? 'active' : ''}" data-mtag="${escHtml(t)}">${escHtml(t)}</button>`
    ).join('');
    $('ordEntryTags').innerHTML = ENTRY_TAGS.map(t =>
      `<button type="button" class="tag-btn ${orderDraft.selectedEntryTags.has(t) ? 'active' : ''}" data-etag="${escHtml(t)}">${escHtml(t)}</button>`
    ).join('');
    updateOrdTagsSummary();

    updateOrderPreview();
    if (orderDockOpen) syncChartStopOverlay();
  }

  function calcCurrentOrderPlan() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    if (!(px > 0)) return { ok: false, error: '当前合约实时报价尚未就绪' };
    const entrySig = C.roundSig(px, 7);
    const acct = C.accountSummary(state, priceMap);
    const levRead = readNumericField($('ordLevInput'), '杠杆倍数', { required: true, round: false });
    if (!levRead.ok) return { ok: false, error: levRead.error };
    const maxLev = getMarketMaxLev(ui.exchange, ui.symbol);
    const lev = Math.max(1, Math.min(maxLev, Math.round(levRead.value)));
    const feeRate = C.effectiveFeeRate(state.cfg, ui.exchange);

    let plan;
    let riskVal = 0;
    let marginVal = 0;
    if (orderDraft.mode === 'risk') {
      const stopRead = readNumericField($('ordStopInput'), '止损价', { required: true, round: true });
      if (!stopRead.ok) return { ok: false, error: stopRead.error };
      const riskRead = readNumericField($('ordRiskInput'), '单笔最大亏损', { required: true, round: false });
      if (!riskRead.ok) return { ok: false, error: riskRead.error };
      riskVal = riskRead.value;
      plan = C.calcRiskSizedOrder({
        equity: acct.equity,
        cashAvailable: state.cashBalance,
        side: orderDraft.side,
        entryPrice: entrySig,
        stopPrice: stopRead.value,
        leverage: lev,
        feeSlipRate: feeRate,
        riskMode: orderDraft.riskUnit,
        riskValue: riskVal,
        mmr: state.cfg.mmr,
      });
    } else {
      const marginRead = readNumericField($('ordMarginInput'), '保证金', { required: true, round: false });
      if (!marginRead.ok) return { ok: false, error: marginRead.error };
      const stopRead = readNumericField($('ordMarginStopInput'), '止损价', { required: false, round: true });
      if (!stopRead.ok) return { ok: false, error: stopRead.error };
      marginVal = marginRead.value;
      plan = C.calcMarginSizedOrder({
        equity: acct.equity,
        cashAvailable: state.cashBalance,
        side: orderDraft.side,
        entryPrice: entrySig,
        stopPrice: stopRead.value,
        margin: marginVal,
        leverage: lev,
        feeSlipRate: feeRate,
        mmr: state.cfg.mmr,
      });
    }
    if (!plan.ok) return plan;

    // 实时校验止盈价与存储精度后的止损/止盈位置（包括拦截 type=number 的 badInput 如 "1e" 及舍入后撞平现价的极小偏差）
    let tp = null;
    if (orderDraft.tpMode !== 'none') {
      const tpRead = readNumericField($('ordTpInput'), '止盈价', { required: false, round: true });
      if (!tpRead.ok) return { ...plan, ok: false, error: tpRead.error };
      tp = tpRead.value;
    }
    const lvlErr = C.validateStopTp(orderDraft.side, entrySig, plan.stopPrice, tp);
    if (lvlErr) return { ...plan, ok: false, error: lvlErr };

    const estProfitAtTp = tp != null
      ? (Math.abs(tp - entrySig) * plan.qty - plan.openFee - plan.qty * tp * feeRate)
      : null;
    const tpR = (tp != null && plan.stopPrice != null && Math.abs(entrySig - plan.stopPrice) > 0)
      ? Math.abs(tp - entrySig) / Math.abs(entrySig - plan.stopPrice)
      : null;

    // 校验推荐安全杠杆：必须真能通过 calc* 检查且 !liqBeforeStop；否则提供一键收窄止损方案
    let safeLev = null;
    let safeStopPrice = null;
    if (plan.liqBeforeStop && plan.stopPrice != null) {
      const estLev = plan.stopDistPct > 0
        ? Math.min(maxLev, Math.max(1, Math.floor(0.90 / (plan.stopDistPct / 100 + state.cfg.mmr + feeRate))))
        : 1;
      const tryLevs = [...new Set([estLev, Math.max(1, estLev - 1), 1])].filter(x => x >= 1 && x < lev);
      for (const tl of tryLevs) {
        const chk = orderDraft.mode === 'risk'
          ? C.calcRiskSizedOrder({
              equity: acct.equity, cashAvailable: state.cashBalance, side: orderDraft.side,
              entryPrice: entrySig, stopPrice: plan.stopPrice, leverage: tl, feeSlipRate: feeRate,
              riskMode: orderDraft.riskUnit, riskValue: riskVal, mmr: state.cfg.mmr,
            })
          : C.calcMarginSizedOrder({
              equity: acct.equity, cashAvailable: state.cashBalance, side: orderDraft.side,
              entryPrice: entrySig, stopPrice: plan.stopPrice, margin: marginVal, leverage: tl,
              feeSlipRate: feeRate, mmr: state.cfg.mmr,
            });
        if (chk.ok && !chk.liqBeforeStop) {
          safeLev = tl;
          break;
        }
      }
      if (safeLev == null) {
        const maxDistCurLev = (1 / lev) - state.cfg.mmr - feeRate - 0.03;
        const maxDist1x = 1 - state.cfg.mmr - feeRate - 0.05;
        const targetDist = maxDistCurLev >= 0.015 ? maxDistCurLev : Math.max(0.015, maxDist1x);
        const candStop = orderDraft.side === '多' ? entrySig * (1 - targetDist) : entrySig * (1 + targetDist);
        if (candStop > 0) safeStopPrice = C.roundSig(candStop, 7);
      }
    }

    return { ...plan, entryPrice: entrySig, tpPrice: tp, estProfitAtTp, tpR, safeLev, safeStopPrice };
  }

  function ensureOrderPreviewMounted() {
    const box = $('ordPreviewBox');
    if (!box || box.dataset.mounted === '1') return box;
    box.dataset.mounted = '1';
    box.innerHTML = `
      <div class="down hidden" data-op="err" style="font-weight:700"></div>
      <div class="preview-grid num" data-op="grid">
        <div class="preview-kv"><span class="preview-k">仓位价值 / 数量</span><span class="preview-v" data-op="notional">—</span></div>
        <div class="preview-kv"><span class="preview-k">占用保证金 (含费)</span><span class="preview-v" data-op="margin">—</span></div>
        <div class="preview-kv"><span class="preview-k">触损预计总亏</span><span class="preview-v down" data-op="loss">—</span></div>
        <div class="preview-kv"><span class="preview-k">预估强平价</span><span class="preview-v down" data-op="liq">—</span></div>
      </div>
      <div class="inline-alert hidden" data-op="liqWarn">
        <span data-op="liqMsg">强平价将早于止损价触发，请先降低杠杆</span>
        <button type="button" class="alert-btn alert-btn-danger hidden" data-apply-safe-lev="">一键降至 1x</button>
        <button type="button" class="alert-btn alert-btn-danger hidden" data-apply-safe-stop="">收窄止损</button>
      </div>
      <div class="inline-alert warn-box hidden" data-op="cashWarn">
        <span>受可用余额限制，已自动调整为最大可开仓位</span>
      </div>
    `;
    return box;
  }

  function updateOrderPreview() {
    const box = ensureOrderPreviewMounted();
    const btn = $('btnConfirmOrder');
    const tpHintEl = $('ordTpHint');
    const plan = calcCurrentOrderPlan();

    const baseSideLabel = orderDraft.side === '多' ? '确认做多' : '确认做空';
    btn.className = `qo-submit-btn ${orderDraft.side === '多' ? 'long' : 'short'}`;

    const errEl = box.querySelector('[data-op="err"]');
    const gridEl = box.querySelector('[data-op="grid"]');
    const liqWarnEl = box.querySelector('[data-op="liqWarn"]');
    const cashWarnEl = box.querySelector('[data-op="cashWarn"]');

    const metaStop = $('qoMetaStop');
    const metaRisk = $('qoMetaRisk');
    const metaLiq = $('qoMetaLiq');
    const alertSlot = $('qoAlertSlot');
    const alertMsg = $('qoAlertMsg');
    const qoLevBtn = $('btnQoSafeLev');
    const qoStopBtn = $('btnQoSafeStop');

    if (!plan.ok) {
      errEl.textContent = plan.error || '请完善下单参数';
      errEl.classList.remove('hidden');
      gridEl.classList.add('hidden');
      liqWarnEl.classList.add('hidden');
      cashWarnEl.classList.add('hidden');
      if (tpHintEl) tpHintEl.textContent = '';

      if (metaStop) { metaStop.textContent = plan.error || '请完善下单参数'; metaStop.className = 'qo-meta-item is-err'; }
      if (metaRisk) { metaRisk.textContent = ''; metaRisk.className = 'qo-meta-item'; }
      if (metaLiq) { metaLiq.textContent = ''; metaLiq.className = 'qo-meta-item'; }
      if (alertSlot) alertSlot.classList.add('hidden');

      btn.disabled = true;
      btn.textContent = baseSideLabel;
      return;
    }

    errEl.classList.add('hidden');
    gridEl.classList.remove('hidden');

    if (tpHintEl) {
      if (plan.tpPrice != null) {
        const profitStr = plan.estProfitAtTp != null ? `预计 ${fmtU(plan.estProfitAtTp, { signed: true })}` : '';
        const rStr = plan.tpR != null ? ` (${plan.tpR.toFixed(1)}R)` : '';
        tpHintEl.textContent = `${C.formatPrice(plan.tpPrice)} · ${profitStr}${rStr}`;
      } else {
        tpHintEl.textContent = '';
      }
    }

    // 精简单行风控遥测条（止损 / 风险 / 强平）
    if (metaStop) {
      if (plan.stopPrice != null && plan.entryPrice > 0) {
        const spPct = ((plan.stopPrice / plan.entryPrice) - 1) * 100;
        metaStop.textContent = `损 ${C.formatPrice(plan.stopPrice)} (${spPct >= 0 ? '+' : ''}${spPct.toFixed(1)}%)`;
      } else {
        metaStop.textContent = '损 未设';
      }
      metaStop.className = 'qo-meta-item';
    }
    if (metaRisk) {
      metaRisk.textContent = plan.estLossAtStop != null
        ? `亏 ${fmtU(plan.estLossAtStop, { digits: 0 })} (${plan.estRiskPct}%)`
        : `值 ${fmtU(plan.notional, { digits: 0 })}`;
      metaRisk.className = `qo-meta-item ${plan.cappedByCash ? 'is-warn' : ''}`;
    }
    if (metaLiq) {
      metaLiq.textContent = plan.estLiqPrice > 0 ? `强平 ${C.formatPrice(plan.estLiqPrice)}` : '强平 —';
      metaLiq.className = `qo-meta-item ${plan.liqBeforeStop ? 'is-err' : ''}`;
    }

    const setOp = (k, val) => {
      const n = box.querySelector(`[data-op="${k}"]`);
      if (n && n.textContent !== val) n.textContent = val;
    };
    setOp('notional', `${fmtU(plan.notional, { digits: 0 })} / ${C.formatQty(plan.qty)}`);
    const marginEl = box.querySelector('[data-op="margin"]');
    const marginHtml = `${fmtU(plan.margin)} <span class="muted">(${plan.openFee.toFixed(2)}U)</span>`;
    if (marginEl && marginEl.dataset.html !== marginHtml) {
      marginEl.dataset.html = marginHtml;
      marginEl.innerHTML = marginHtml;
    }
    setOp('loss', plan.estLossAtStop != null ? `-${fmtU(plan.estLossAtStop)} (${plan.estRiskPct}%)` : '未设止损');
    setOp('liq', plan.estLiqPrice > 0 ? C.formatPrice(plan.estLiqPrice) : '—');

    if (plan.liqBeforeStop) {
      liqWarnEl.classList.remove('hidden');
      const liqMsgEl = box.querySelector('[data-op="liqMsg"]');
      const levBtn = box.querySelector('[data-apply-safe-lev]');
      const stopBtn = box.querySelector('[data-apply-safe-stop]');
      let msg = '强平价将早于止损价触发，请降低杠杆或收窄止损距离';
      if (plan.safeLev) {
        msg = '强平价将早于止损价触发，请先降低杠杆';
        levBtn.dataset.applySafeLev = String(plan.safeLev);
        levBtn.textContent = `一键降至 ${plan.safeLev}x`;
        levBtn.classList.remove('hidden');
        stopBtn.classList.add('hidden');
        if (qoLevBtn) {
          qoLevBtn.dataset.applySafeLev = String(plan.safeLev);
          qoLevBtn.textContent = `一键降至 ${plan.safeLev}x`;
          qoLevBtn.classList.remove('hidden');
        }
        qoStopBtn?.classList.add('hidden');
      } else if (plan.safeStopPrice) {
        msg = '止损距离过大，即使 1x 也会提前强平，请收窄止损';
        levBtn.classList.add('hidden');
        stopBtn.dataset.applySafeStop = String(plan.safeStopPrice);
        stopBtn.textContent = `一键收窄至 ${C.formatPrice(plan.safeStopPrice)}`;
        stopBtn.classList.remove('hidden');
        qoLevBtn?.classList.add('hidden');
        if (qoStopBtn) {
          qoStopBtn.dataset.applySafeStop = String(plan.safeStopPrice);
          qoStopBtn.textContent = `一键收窄至 ${C.formatPrice(plan.safeStopPrice)}`;
          qoStopBtn.classList.remove('hidden');
        }
      } else {
        levBtn.classList.add('hidden');
        stopBtn.classList.add('hidden');
        qoLevBtn?.classList.add('hidden');
        qoStopBtn?.classList.add('hidden');
      }
      liqMsgEl.textContent = msg;
      if (alertSlot && alertMsg) {
        alertSlot.classList.remove('hidden', 'is-warn');
        alertMsg.textContent = msg;
      }
    } else {
      liqWarnEl.classList.add('hidden');
      if (plan.cappedByCash && alertSlot && alertMsg) {
        alertSlot.classList.remove('hidden');
        alertSlot.classList.add('is-warn');
        alertMsg.textContent = '受可用余额限制，已自动调整为最大可开仓位';
        qoLevBtn?.classList.add('hidden');
        qoStopBtn?.classList.add('hidden');
      } else if (alertSlot) {
        alertSlot.classList.add('hidden');
      }
    }

    cashWarnEl.classList.toggle('hidden', !plan.cappedByCash);

    // 强平早于止损时锁定下单按钮，逼近零废单风险
    btn.disabled = !!plan.liqBeforeStop || submittingOrder;
    btn.textContent = plan.liqBeforeStop
      ? (plan.safeLev ? '请先降低杠杆以防提前强平' : '请先收窄止损以防提前强平')
      : `${baseSideLabel} · ${plan.leverage}x · 占 ${fmtU(plan.margin, { digits: 0 })}`;
  }

  function applySafeLevValue(safeLevVal) {
    if (!safeLevVal) return;
    $('ordLevInput').value = String(safeLevVal);
    syncOrderSheetUi();
    const after = calcCurrentOrderPlan();
    if (after.ok && !after.liqBeforeStop) {
      showToast(`已降至安全杠杆 ${safeLevVal}x`, { tone: 'ok', duration: 1800 });
    } else {
      showToast('已下调杠杆，但止损距离仍偏大，请继续收窄止损', { tone: 'warn', duration: 2400 });
    }
  }

  function applySafeStopValue(safeStopVal) {
    if (!safeStopVal) return;
    const stopInput = orderDraft.mode === 'risk' ? $('ordStopInput') : $('ordMarginStopInput');
    stopInput.value = String(safeStopVal);
    orderDraft.stopPresetKey = '';
    if (orderDraft.mode === 'risk') orderDraft.stopMethod = 'manual';
    else orderDraft.marginStopMethod = 'manual';
    orderDraft.smartStopHint = '已按安全强平距离自动收窄止损';
    syncOrderTpWithStop();
    syncOrderSheetUi();
    const after = calcCurrentOrderPlan();
    if (after.ok && !after.liqBeforeStop) {
      showToast(`已收窄止损至 ${C.formatPrice(Number(safeStopVal))}`, { tone: 'ok', duration: 1800 });
    } else {
      showToast('请进一步调低杠杆或收窄止损距离', { tone: 'warn', duration: 2400 });
    }
  }

  function commitPickedStop(price, method = 'chart') {
    const forTarget = orderDraft.pickingFor;
    if (!forTarget || !(Number(price) > 0)) return;
    const rounded = C.roundSig(Number(price), 7);
    orderDraft.pickingFor = null;
    setCollapse($('pickBanner'), false);
    chartCtrl?.cancelPricePick();
    const sp = STOP_TIER_SPEC[method];

    if (forTarget === 'levels') {
      $('lvlStopInput').value = String(rounded);
      orderDraft.lvlStopMethod = sp ? method : 'chart';
      openLevelsSheet(sheetPosId, true);
    } else {
      applyOrderDockStop(rounded, sp ? method : 'chart');
      openOrderSheet(orderDraft.side, true);
    }
    showToast(
      sp ? `已选「${sp.label}」止损 ${C.formatPrice(rounded)}` : `已选取止损价 ${C.formatPrice(rounded)}`,
      { tone: 'ok' }
    );
  }

  function startPricePick(target) {
    if (!activeCandlesMatch(ui.exchange, ui.symbol)) {
      showToast('当前合约 K 线尚未加载完成，暂不可点图选价', { tone: 'warn' });
      return;
    }
    if (ui.tab !== 'trade') setTab('trade', true);
    if (orderDockOpen) closeOrderDock();
    orderDraft.pickingFor = target;
    closeAllSheets({ clearPick: false, restoreFocus: false });
    const sideTxt = target === 'levels'
      ? (state.positions.find(p => p.id === sheetPosId)?.side || '持仓')
      : orderDraft.side;
    $('pickBannerText').textContent = `点图或拖动三线，设为【${sideTxt}单】止损价`;
    syncPickStopTierButtons();
    setCollapse($('pickBanner'), true);
    syncChartStopOverlay();
    chartCtrl?.startPricePick((price, method) => {
      commitPickedStop(price, method || 'chart');
    });
  }

  function cancelPricePick() {
    orderDraft.pickingFor = null;
    setCollapse($('pickBanner'), false);
    chartCtrl?.cancelPricePick();
    syncChartStopOverlay();
  }

  function handleConfirmOrder() {
    if (submittingOrder) return;
    const plan = calcCurrentOrderPlan();
    if (!plan.ok || plan.liqBeforeStop) {
      M.shake($('quickOrderDock'));
      showToast(plan.liqBeforeStop ? '强平价早于止损价，请先调低杠杆或收窄止损' : (plan.error || '下单参数无效'), { tone: 'err' });
      return;
    }
    submittingOrder = true;
    try {
      const marketTags = [...orderDraft.selectedMarketTags];
      const entryTags = [...orderDraft.selectedEntryTags];
      const note = $('ordNoteInput').value.trim();
      const logic = [...marketTags, ...entryTags].join(' · ') || note || (orderDraft.mode === 'risk' ? '按风险定仓' : '市价开仓');

      const q = getQuote(ui.exchange, ui.symbol);
      const res = C.openMarketPosition(state, {
        exchange: ui.exchange,
        symbol: ui.symbol,
        tf: ui.tf,
        side: orderDraft.side,
        fillPrice: plan.entryPrice,
        markPx: q?.markPx || plan.entryPrice,
        qty: plan.qty,
        leverage: plan.leverage,
        stop: plan.stopPrice,
        tp: plan.tpPrice,
        logic,
        note,
        tags: { market: marketTags, entry: entryTags },
        priceMap,
        ts: Date.now(),
      });
      if (!res.ok) {
        M.shake($('quickOrderDock'));
        showToast(res.error || '开仓失败', { tone: 'err' });
        return;
      }

      // 自学习记住用户最近使用的杠杆、风险偏好与开仓模式
      const nextCfg = C.normalizeCfg({
        ...res.state.cfg,
        defaultLeverage: plan.leverage,
        defaultRiskMode: orderDraft.riskUnit,
        defaultRiskPct: orderDraft.riskUnit === 'pct' ? (Number($('ordRiskInput').value) || res.state.cfg.defaultRiskPct) : res.state.cfg.defaultRiskPct,
        defaultRiskUsd: orderDraft.riskUnit === 'usd' ? (Number($('ordRiskInput').value) || res.state.cfg.defaultRiskUsd) : res.state.cfg.defaultRiskUsd,
      });
      state = { ...res.state, cfg: nextCfg };
      ui.orderMode = orderDraft.mode;
      Persist.saveUiPrefs(ui);
      Persist.saveState(state);
      chartCtrl?.clearPickLine();
      closeOrderDock();
      syncSubscriptions();
      syncChartPositionLines();
      syncMarketHeldTags();
      renderAllVisible();
      showToast(`已开${orderDraft.side} ${res.position.coin} ${res.position.leverage}x · 保证金 ${fmtU(res.position.cashMargin, { digits: 1 })}`, { tone: 'ok' });
    } finally {
      submittingOrder = false;
    }
  }

  // ---- 一键保本（支持 4 秒内一键撤销恢复原止损价；按实际恢复/跳过精确汇报且不覆盖用户后续修改） ----
  function restoreStopsFromSnapshot(snapshot) {
    if (!Array.isArray(snapshot) || !snapshot.length) return;
    const nextPositions = state.positions.map(p => ({ ...p }));
    let restored = 0;
    let skipped = 0;

    for (const item of snapshot) {
      const idx = nextPositions.findIndex(p => p.uid === item.uid);
      if (idx < 0) {
        skipped++;
        continue;
      }
      const livePos = nextPositions[idx];
      // 若用户已手动改过止损，绝不覆盖新止损
      if (item.pushedStop != null) {
        const eps = C.calcPriceEps(item.pushedStop);
        if (livePos.stop == null || Math.abs(livePos.stop - item.pushedStop) > eps) {
          skipped++;
          continue;
        }
      }
      const px = getCurrentPrice(livePos.exchange, livePos.symbol);
      if (item.prevStop != null) {
        // 仅校验恢复的止损位（避免因历史遗留止盈位触发误拒）
        const err = C.validateStopTp(livePos.side, C.posAvgEntry(livePos), item.prevStop, null, px);
        if (err) {
          skipped++;
          continue;
        }
      }
      const updated = { ...livePos, stop: item.prevStop != null ? item.prevStop : null };
      if (px > 0) C.touchPosR(updated, px);
      nextPositions[idx] = updated;
      restored++;
    }

    if (restored > 0) {
      state = { ...state, positions: nextPositions, updatedAt: Date.now() };
      Persist.saveState(state);
      syncChartPositionLines();
      renderAllVisible();
      if (skipped > 0) {
        showToast(`已撤销保本 ${restored} 笔，另有 ${skipped} 笔因价格变动或已修改跳过`, { tone: 'warn', duration: 3200 });
      } else {
        showToast(restored > 1 ? `已撤销 ${restored} 笔保本，恢复原有止损位` : '已撤销保本，恢复原有止损位', { tone: 'info', duration: 2200 });
      }
    } else {
      showToast('价格已变动或持仓已修改，无法恢复原有止损位', { tone: 'warn', duration: 2800 });
    }
  }

  function handlePushSingleBe(posId) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const st = C.posBeState(pos, px, state.cfg);
    if (st.protected) {
      showToast(`${pos.coin} 已处于保本或锁利保护`, { tone: 'ok' });
      return;
    }
    if (!st.canBe) {
      showToast(`${pos.coin} 浮盈暂未覆盖成本，达到 ${C.formatPrice(st.bePrice)} 后可保本`, { tone: 'warn' });
      return;
    }
    const prevStop = pos.stop;
    const res = C.pushPosBreakeven(state, posId, px);
    if (!res.ok) return;

    const snap = [{ uid: pos.uid, prevStop, pushedStop: res.position.stop }];
    state = res.state;
    Persist.saveState(state);
    syncChartPositionLines();
    renderAllVisible();
    const cardBtn = document.querySelector(`[data-act-be="${posId}"]`);
    if (cardBtn) M.popEl(cardBtn, 1.08);
    showToast(`${pos.coin} 止损已移至保本位 ${C.formatPrice(res.position.stop)}`, {
      tone: 'ok',
      undo: { label: '撤销', onUndo: () => restoreStopsFromSnapshot(snap) },
    });
  }

  function handlePushBeForPositions(posIds = null) {
    const idSet = Array.isArray(posIds) ? new Set(posIds) : null;
    const targets = idSet ? state.positions.filter(p => idSet.has(p.id)) : state.positions;
    let curState = state;
    const snaps = [];
    const pushed = [];

    for (const orig of targets) {
      const px = getCurrentPrice(orig.exchange, orig.symbol);
      const res = C.pushPosBreakeven(curState, orig.id, px);
      if (res.ok) {
        curState = res.state;
        snaps.push({ uid: orig.uid, prevStop: orig.stop, pushedStop: res.position.stop });
        pushed.push({ id: orig.id, coin: orig.coin, bePrice: res.position.stop });
      }
    }

    if (!pushed.length) {
      showToast(idSet ? '当前合约持仓浮盈尚未越过保本位' : '当前持仓浮盈尚未越过保本位', { tone: 'warn' });
      return;
    }
    state = curState;
    Persist.saveState(state);
    syncChartPositionLines();
    renderAllVisible();
    const names = pushed.map(p => `${p.coin} @ ${C.formatPrice(p.bePrice)}`).join('、');
    showToast(`已移至保本 ${pushed.length} 笔：${names}`, {
      tone: 'ok',
      undo: { label: '撤销', onUndo: () => restoreStopsFromSnapshot(snaps) },
    });
  }

  function handlePushAllBe() {
    handlePushBeForPositions(null);
  }

  // ---- 图上直接垂直拖拽持仓止损线（含 4 秒撤销） ----
  function handleDragPositionStop(posId, newStop, origStop) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const res = C.updatePositionLevels(state, posId, {
      stop: newStop,
      tp: pos.tp,
      curPrice: px,
    });
    if (!res.ok) {
      syncChartPositionLines();
      showToast(res.error || '止损价无效，已还原原止损位', { tone: 'warn' });
      return;
    }
    const snap = [{ uid: pos.uid, prevStop: origStop, pushedStop: res.position.stop }];
    state = res.state;
    Persist.saveState(state);
    syncChartPositionLines();
    renderAllVisible();
    if (quickPosPopOpen) refreshQuickPosPop();
    const st = C.posBeState(res.position, px, state.cfg);
    const label = st.protected ? '锁利/保本止损' : '止损';
    showToast(`#${pos.id} ${pos.coin} ${label}已拖改至 ${C.formatPrice(res.position.stop)}`, {
      tone: 'ok',
      undo: { label: '撤销', onUndo: () => restoreStopsFromSnapshot(snap) },
    });
  }

  // ---- 抽屉 2/3/4 实时元数据刷新（绝不覆写用户输入草稿；持仓平仓自动关闭面板） ----
  function renderLevelsMeta(pos) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const st = C.posBeState(pos, px, state.cfg);
    $('levelsPosMeta').innerHTML = `
      <div class="preview-grid num">
        <div class="preview-kv"><span class="preview-k">持仓合约</span><span class="preview-v">${escHtml(pos.coin)} (${pos.side} ${pos.leverage}x)</span></div>
        <div class="preview-kv"><span class="preview-k">开仓均价 / 最新价</span><span class="preview-v">${C.formatPrice(C.posAvgEntry(pos))} / ${C.formatPrice(px)}</span></div>
        <div class="preview-kv"><span class="preview-k">保本参考价</span><span class="preview-v up">${C.formatPrice(st.bePrice)}</span></div>
        <div class="preview-kv"><span class="preview-k">当前盈亏比</span><span class="preview-v">${st.r != null ? C.formatR(st.r) : '未设止损'}</span></div>
      </div>
    `;
    // 仅在浮盈可保本时显示「填入保本价」，避免亏损时点出报错
    $('btnFillBeStop').classList.toggle('hidden', !st.canBe);
    $('btnPickLvlStop').disabled = !(pos.exchange === ui.exchange && pos.symbol === ui.symbol && activeCandlesMatch(ui.exchange, ui.symbol));
    syncLevelsStopTierButtons(pos);
    updateLevelsHints(pos, st);
    if (activeSheet === 'sheetLevels') syncChartStopOverlay();
  }

  function updateLevelsHints(pos, stOverride = null) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const st = stOverride || C.posBeState(pos, px, state.cfg);
    const feeRate = C.effectiveFeeRate(state.cfg, pos.exchange);
    const dir = pos.side === '空' ? -1 : 1;
    const avg = C.posAvgEntry(pos);

    const stopEl = $('lvlStopInput');
    const tpEl = $('lvlTpInput');
    const stopStr = stopEl.value.trim();
    const tpStr = tpEl.value.trim();
    const stopBad = !!stopEl.validity?.badInput;
    const tpBad = !!tpEl.validity?.badInput;
    $('btnClearLvlStop').classList.toggle('hidden', !stopStr && !stopBad);
    $('btnClearLvlTp').classList.toggle('hidden', !tpStr && !tpBad);

    if (stopBad) {
      $('lvlStopHint').textContent = '止损价格式无效，请输入有效数字';
    } else if (stopStr && Number(stopStr) > 0) {
      const sp = C.roundSig(Number(stopStr), 7);
      const estNet = dir * (sp - avg) * pos.qty - pos.openFeePaid - sp * pos.qty * feeRate + pos.fundingPnl;
      $('lvlStopHint').textContent = `触发止损预计净盈亏 ${fmtU(estNet, { signed: true })}`;
    } else if (st.protected) {
      $('lvlStopHint').textContent = '当前已处于保本/锁利保护';
    } else if (!st.canBe) {
      $('lvlStopHint').textContent = `浮盈越过 ${C.formatPrice(st.bePrice)} 后可一键保本`;
    } else {
      $('lvlStopHint').textContent = '';
    }

    if (tpBad) {
      $('lvlTpHint').textContent = '止盈价格式无效，请输入有效数字';
    } else if (tpStr && Number(tpStr) > 0) {
      const tp = C.roundSig(Number(tpStr), 7);
      const estNet = dir * (tp - avg) * pos.qty - pos.openFeePaid - tp * pos.qty * feeRate + pos.fundingPnl;
      $('lvlTpHint').textContent = `触发止盈预计净盈亏 ${fmtU(estNet, { signed: true })}`;
    } else {
      $('lvlTpHint').textContent = '';
    }

    // 清除原有止损时给出轻警告
    const warnEl = $('levelsWarn');
    if (pos.stop != null && !stopStr && !stopBad) {
      warnEl.textContent = '清空止损后将无止损保护，仅剩预估强平价兜底。';
      warnEl.classList.remove('hidden');
    } else {
      warnEl.classList.add('hidden');
    }
  }

  function calcMaxAddMargin(pos, mode) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const feeRate = C.effectiveFeeRate(state.cfg, pos.exchange);
    if (mode === 'float') {
      const bd = C.addBudgetForPosition(pos, px);
      // 浮盈加仓手续费由可用余额扣，限制在两者最小值内
      const maxByFee = feeRate > 0 ? state.cashBalance / (pos.leverage * feeRate) : Infinity;
      return Math.max(0, Math.min(bd.avail, maxByFee));
    }
    return Math.max(0, state.cashBalance / (1 + pos.leverage * feeRate));
  }

  function renderAddMeta(pos, isInitialOpen = false) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const bd = C.addBudgetForPosition(pos, px);
    const hasFloat = bd.avail > 1;

    // 绝不在实时跳价中静默把「浮盈加仓」切为「余额加仓」，防止用户不知情花掉账户余额！
    const showSwitch = hasFloat || addDraft.mode === 'float' || addDraft.openedWithFloat;
    $('addModeSwitch').classList.toggle('hidden', !showSwitch);
    $('addModeNote').classList.toggle('hidden', showSwitch);

    $('addModeFloat').classList.toggle('active', addDraft.mode === 'float');
    $('addModeCash').classList.toggle('active', addDraft.mode === 'cash');
    if (showSwitch) M.syncSegThumb($('addModeSwitch'), '.mode-btn.active', isInitialOpen);

    $('addPosMeta').innerHTML = `
      <div class="preview-grid num">
        <div class="preview-kv"><span class="preview-k">持仓合约</span><span class="preview-v">${escHtml(pos.coin)} ${pos.side} ${pos.leverage}x</span></div>
        <div class="preview-kv"><span class="preview-k">开仓均价 / 最新价</span><span class="preview-v">${C.formatPrice(C.posAvgEntry(pos))} / ${C.formatPrice(px)}</span></div>
        <div class="preview-kv"><span class="preview-k">可用浮盈</span><span class="preview-v ${bd.avail > 0 ? 'up' : 'muted'}">${fmtU(bd.avail)}</span></div>
        <div class="preview-kv"><span class="preview-k">可用余额</span><span class="preview-v">${fmtU(state.cashBalance)}</span></div>
      </div>
    `;
    const budget = calcMaxAddMargin(pos, addDraft.mode);
    $('addBudgetHint').textContent = `最多可加 ${fmtU(budget)}`;

    const errEl = $('addErr');
    const confirmBtn = $('btnConfirmAdd');
    const rawInput = $('addMarginInput')?.value.trim();
    const curAmt = Number(rawInput);

    if (addDraft.mode === 'float' && budget < 0.01) {
      errEl.textContent = '当前可用浮盈已不足，请点击上方切换为「余额加仓」或等待浮盈回升';
      errEl.dataset.liveWarn = '1';
      errEl.classList.remove('hidden');
      if (confirmBtn) confirmBtn.disabled = true;
    } else if (addDraft.mode === 'float' && rawInput && Number.isFinite(curAmt) && curAmt > budget + 0.005) {
      errEl.textContent = '输入金额已超过当前可用浮盈，请调小金额或切换为「余额加仓」';
      errEl.dataset.liveWarn = '1';
      errEl.classList.remove('hidden');
      if (confirmBtn) confirmBtn.disabled = true;
    } else {
      if (errEl.dataset.liveWarn === '1') {
        errEl.dataset.liveWarn = '';
        errEl.classList.add('hidden');
      }
      if (confirmBtn) confirmBtn.disabled = submittingAdd;
    }
    return budget;
  }

  function renderCloseMeta(pos) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const estGross = C.posUnrealizedPnl(pos, px) * closeDraft.ratio;
    const feeRate = C.effectiveFeeRate(state.cfg, pos.exchange);
    const estCloseFee = pos.qty * closeDraft.ratio * px * feeRate;
    const estNet = estGross - pos.openFeePaid * closeDraft.ratio - estCloseFee + pos.fundingPnl * closeDraft.ratio;
    const r = C.rMultiple(pos, px);

    $('closePosMeta').innerHTML = `
      <div class="preview-grid num">
        <div class="preview-kv"><span class="preview-k">平仓合约</span><span class="preview-v">${escHtml(pos.coin)} ${pos.side} ${pos.leverage}x</span></div>
        <div class="preview-kv"><span class="preview-k">开仓均价 / 最新价</span><span class="preview-v">${C.formatPrice(C.posAvgEntry(pos))} / ${C.formatPrice(px)}</span></div>
        <div class="preview-kv"><span class="preview-k">预计净盈亏</span><span class="preview-v ${estNet >= 0 ? 'up' : 'down'}">${fmtU(estNet, { signed: true })}</span></div>
        <div class="preview-kv"><span class="preview-k">平仓费 / 盈亏比</span><span class="preview-v">-${estCloseFee.toFixed(2)}U / ${r != null ? C.formatR(r) : '未设止损'}</span></div>
      </div>
    `;
    const actText = closeDraft.ratio >= 0.999 ? `确认全平 ${pos.coin}` : `确认平仓 ${Math.round(closeDraft.ratio * 100)}%`;
    $('btnConfirmClose').textContent = `${actText}（预计 ${fmtU(estNet, { signed: true })}）`;
  }

  function refreshOpenPositionSheet() {
    if (!activeSheet || activeSheet === 'sheetImport' || activeSheet === 'sheetPostTag') return;
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已平仓或触发离场，操作面板已关闭', { tone: 'info' });
      return;
    }
    if (activeSheet === 'sheetLevels') renderLevelsMeta(pos);
    else if (activeSheet === 'sheetAdd') renderAddMeta(pos);
    else if (activeSheet === 'sheetClose') renderCloseMeta(pos);
  }

  // ---- 抽屉 2: 改损盈 ----
  function openLevelsSheet(posId, keepStopInput = false) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    sheetPosId = posId;
    if (!keepStopInput) {
      $('lvlStopInput').value = pos.stop != null ? String(pos.stop) : '';
      $('lvlTpInput').value = pos.tp != null ? String(pos.tp) : '';
      orderDraft.lvlStopMethod = '';
    }
    $('levelsErr').classList.add('hidden');
    renderLevelsMeta(pos);
    openSheet('sheetLevels');
    syncChartStopOverlay();
  }

  function handleSaveLevels() {
    if (submittingLevels) return;
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已不存在，无法修改止损/止盈', { tone: 'warn' });
      return;
    }
    const stopRead = readNumericField($('lvlStopInput'), '止损价', { required: false, round: true });
    if (!stopRead.ok) {
      $('levelsErr').textContent = stopRead.error;
      $('levelsErr').classList.remove('hidden');
      M.shake($('levelsErr'));
      return;
    }
    const tpRead = readNumericField($('lvlTpInput'), '止盈价', { required: false, round: true });
    if (!tpRead.ok) {
      $('levelsErr').textContent = tpRead.error;
      $('levelsErr').classList.remove('hidden');
      M.shake($('levelsErr'));
      return;
    }
    submittingLevels = true;
    try {
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const res = C.updatePositionLevels(state, sheetPosId, {
        stop: stopRead.value,
        tp: tpRead.value,
        curPrice: px,
      });
      if (!res.ok) {
        $('levelsErr').textContent = res.error;
        $('levelsErr').classList.remove('hidden');
        M.shake($('levelsErr'));
        return;
      }
      state = res.state;
      Persist.saveState(state);
      closeAllSheets();
      syncChartPositionLines();
      renderAllVisible();
      showToast(`已更新 ${pos.coin} 止损 / 止盈`, { tone: 'ok' });
    } finally {
      submittingLevels = false;
    }
  }

  // ---- 抽屉 3: 加仓 ----
  function openAddSheet(posId) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    sheetPosId = posId;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const bd = C.addBudgetForPosition(pos, px);
    const hasFloat = bd.avail > 1;
    addDraft.mode = hasFloat ? 'float' : 'cash';
    addDraft.openedWithFloat = hasFloat;
    $('addNoteInput').value = '';
    $('addErr').dataset.liveWarn = '';
    $('addErr').classList.add('hidden');
    syncAddSheetUi(true);
    openSheet('sheetAdd');
  }

  function syncAddSheetUi(isInitialOpen = false) {
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) return;
    const budget = calcMaxAddMargin(pos, addDraft.mode);
    $('addMarginInput').value = budget > 0 ? String(Math.max(0.01, Math.floor(budget * 0.5 * 100) / 100)) : '';
    document.querySelectorAll('#addPctChips .mini-chip').forEach(c => {
      c.classList.toggle('active', budget > 0 && c.dataset.apct === '50');
    });
    $('addErr').dataset.liveWarn = '';
    $('addErr').classList.add('hidden');
    renderAddMeta(pos, isInitialOpen);
  }

  function handleConfirmAdd() {
    if (submittingAdd) return;
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已平仓，无法继续加仓', { tone: 'warn' });
      return;
    }
    const amtRead = readNumericField($('addMarginInput'), '加仓保证金', { required: true, round: false });
    if (!amtRead.ok) {
      $('addErr').dataset.liveWarn = '';
      $('addErr').textContent = amtRead.error;
      $('addErr').classList.remove('hidden');
      M.shake($('addErr'));
      return;
    }
    submittingAdd = true;
    try {
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const res = C.addToPosition(state, sheetPosId, {
        fillPrice: px,
        addMargin: amtRead.value,
        useFloatProfit: addDraft.mode === 'float',
        logic: $('addNoteInput').value.trim() || (addDraft.mode === 'float' ? '浮盈加仓' : '余额加仓'),
        priceMap,
        ts: Date.now(),
      });
      if (!res.ok) {
        $('addErr').dataset.liveWarn = '';
        $('addErr').textContent = res.error;
        $('addErr').classList.remove('hidden');
        M.shake($('addErr'));
        return;
      }
      state = res.state;
      Persist.saveState(state);
      closeAllSheets();
      syncChartPositionLines();
      renderAllVisible();
      showToast(`已为 ${pos.coin} 加仓，新均价 ${C.formatPrice(res.position.avgEntry)}`, { tone: 'ok' });
    } finally {
      submittingAdd = false;
    }
  }

  // ---- 抽屉 4: 平仓（智能预选离场原因） ----
  function suggestExitReason(pos, px) {
    const upnl = C.posUnrealizedPnl(pos, px);
    const r = C.rMultiple(pos, px);
    if (r != null && r >= 1.5) return '按计划止盈';
    const st = C.posBeState(pos, px, state.cfg);
    if (Math.abs(upnl) <= Math.max(1, pos.cashMargin * 0.004) || (st.protected && Math.abs(px - st.bePrice) / st.bePrice < 0.002)) {
      return '保本离场';
    }
    if (upnl > 0) return '保护利润';
    if (upnl < 0) return '趋势走弱';
    return '手动平仓';
  }

  function openCloseSheet(posId) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    sheetPosId = posId;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    closeDraft = { ratio: 1, reason: suggestExitReason(pos, px) };
    $('closeNoteInput').value = '';
    $('closeErr').classList.add('hidden');
    const closeBtn = $('btnConfirmClose');
    if (closeBtn) closeBtn.disabled = closingPositionUids.has(pos.uid);
    syncCloseSheetUi();
    openSheet('sheetClose');
  }

  function syncCloseSheetUi() {
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) return;
    renderCloseMeta(pos);
    document.querySelectorAll('#closeRatioChips .mini-chip').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.ratio) === closeDraft.ratio);
    });
    $('closeReasonTags').innerHTML = EXIT_REASONS.map(rs =>
      `<button type="button" class="tag-btn ${closeDraft.reason === rs ? 'active' : ''}" data-creason="${escHtml(rs)}">${escHtml(rs)}</button>`
    ).join('');
  }

  function notifyTradeClosed(trade, prefix = '') {
    if (!trade) return;
    const isFull = !trade.partial;
    const baseMsg = prefix
      ? `${prefix} · ${trade.coin} (${fmtU(trade.netPnl, { signed: true })})`
      : `${isFull ? '已平仓' : `已减仓 ${Math.round((trade.ratio || 0) * 100)}%`} ${trade.coin} · 净盈亏 ${fmtU(trade.netPnl, { signed: true })}`;
    const tone = trade.netPnl >= 0 ? 'ok' : 'warn';

    if (isFull && state.cfg.autoPostTag && !activeSheet && !orderDockOpen) {
      showToast(baseMsg, { tone, duration: 2800 });
      openPostTagSheet(trade.id);
      return;
    }

    if (isFull) {
      showToast(baseMsg, {
        tone,
        duration: 5200,
        undo: { label: '🏷 打标', onUndo: () => openPostTagSheet(trade.id) },
      });
    } else {
      showToast(baseMsg, { tone });
    }
  }

  async function executeClosePosition(posId, { ratio = 1, reason = null, exitLogic = '', fromSheetSession = null } = {}) {
    let pos = state.positions.find(p => p.id === posId);
    if (!pos) {
      if (fromSheetSession != null && sheetSessionSeq === fromSheetSession) closeAllSheets();
      showToast('该持仓已平仓或触发离场', { tone: 'info' });
      return { ok: false };
    }
    const targetUid = pos.uid;
    if (closingPositionUids.has(targetUid)) return { ok: false };

    const initPx = getCurrentPrice(pos.exchange, pos.symbol);
    const effRatio = Math.min(1, Math.max(0.01, Number(ratio) || 1));
    const captured = {
      uid: targetUid,
      ratio: effRatio,
      reason: reason || (effRatio < 0.999 ? `快捷减仓 ${Math.round(effRatio * 100)}%` : suggestExitReason(pos, initPx)),
      exitLogic: String(exitLogic || '').trim(),
      sheetSession: fromSheetSession,
    };
    const runEpoch = accountEpoch;
    const now = Date.now();
    closingPositionUids.add(targetUid);
    const closeBtn = fromSheetSession != null ? $('btnConfirmClose') : null;
    if (closeBtn) closeBtn.disabled = true;
    if (quickPosPopOpen) refreshQuickPosPop();

    try {
      const lastF = pos.lastFundedTs || pos.openedAt || 0;
      if (state.cfg.fundingEnabled && C.hasUnsettledFundingBoundary(pos.exchange, lastF, now)) {
        try {
          const evs = await Hub.fetchFundingHistory(pos.exchange, pos.symbol, lastF, now, { ...apiOpts(), timeoutMs: 3500 });
          if (accountEpoch !== runEpoch) return { ok: false };
          const liveNow = state.positions.find(p => p.uid === captured.uid);
          if (!liveNow) {
            if (captured.sheetSession != null && sheetSessionSeq === captured.sheetSession) closeAllSheets();
            showToast('该持仓已在等待期间自动平仓', { tone: 'info' });
            return { ok: false };
          }
          if (evs.length) {
            const rec = C.reconcilePositionOnBars(state, liveNow.id, [], evs, state.cfg, { nowMs: now });
            if (rec.fundingCount > 0) state = rec.state;
          }
        } catch {}
      }

      if (accountEpoch !== runEpoch) return { ok: false };
      pos = state.positions.find(p => p.uid === captured.uid);
      if (!pos) {
        if (captured.sheetSession != null && sheetSessionSeq === captured.sheetSession) closeAllSheets();
        showToast('该持仓已平仓或触发离场', { tone: 'info' });
        return { ok: false };
      }
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const res = C.closePosition(state, pos.id, {
        fillPrice: px,
        ratio: captured.ratio,
        reason: captured.reason,
        exitLogic: captured.exitLogic,
        priceMap,
        ts: Date.now(),
      });
      if (!res.ok) {
        if (captured.sheetSession != null && sheetSessionSeq === captured.sheetSession) {
          $('closeErr').textContent = res.error;
          $('closeErr').classList.remove('hidden');
          M.shake($('closeErr'));
        } else {
          showToast(res.error || '平仓失败', { tone: 'err' });
        }
        return { ok: false };
      }
      state = res.state;
      Persist.saveState(state);
      if (captured.sheetSession != null && sheetSessionSeq === captured.sheetSession) closeAllSheets();
      syncSubscriptions();
      syncChartPositionLines();
      syncMarketHeldTags();
      renderAllVisible();
      if (quickPosPopOpen) refreshQuickPosPop();
      refreshOpenPositionSheet();
      notifyTradeClosed(res.trade);
      return { ok: true, trade: res.trade };
    } finally {
      closingPositionUids.delete(targetUid);
      if (closeBtn && captured.sheetSession != null && sheetSessionSeq === captured.sheetSession) closeBtn.disabled = false;
      if (quickPosPopOpen) refreshQuickPosPop();
    }
  }

  async function handleConfirmClose() {
    await executeClosePosition(sheetPosId, {
      ratio: closeDraft.ratio,
      reason: closeDraft.reason,
      exitLogic: $('closeNoteInput').value.trim(),
      fromSheetSession: sheetSessionSeq,
    });
  }

  // ---- 抽屉 6: 平仓后复盘打标卡（同步练习模式平仓多维标签） ----
  function renderPostTagGroups(suggestedSet) {
    const host = $('postTagGroups');
    if (!host) return;
    const groups = C.EXIT_TAG_GROUPS || [];
    host.innerHTML = groups.map(g => `
      <div class="post-tag-group">
        <span class="post-tag-group-lbl">${escHtml(g.label)}</span>
        <div class="tag-cloud">
          ${g.tags.map(t => {
            const isAct = postTagSelected.has(t);
            const isSug = suggestedSet.has(t);
            return `<button type="button" class="tag-btn ${isAct ? 'active' : ''} ${isSug ? 'suggested' : ''}" data-ptag="${escHtml(t)}">${escHtml(t)}</button>`;
          }).join('')}
        </div>
      </div>
    `).join('');
  }

  function openPostTagSheet(tradeId) {
    const tr = (state.trades || []).find(t => t && t.id === tradeId);
    if (!tr) {
      showToast('未找到该笔成交记录', { tone: 'warn' });
      return;
    }
    postTagTradeId = tr.id;
    postTagSelected.clear();
    for (const t of (tr.exitTags || [])) postTagSelected.add(t);
    const suggested = new Set(typeof C.suggestExitTags === 'function' ? C.suggestExitTags(tr) : []);

    const meta = $('postTagMeta');
    if (meta) {
      const rTxt = tr.rMult != null ? C.formatR(tr.rMult) : '—';
      const maxRTxt = tr.maxR != null ? ` / 最高 ${C.formatR(tr.maxR)}` : '';
      meta.innerHTML = `
        <div class="preview-grid num">
          <div class="preview-kv"><span class="preview-k">成交合约</span><span class="preview-v">${escHtml(tr.coin)} ${tr.side} ${tr.leverage}x</span></div>
          <div class="preview-kv"><span class="preview-k">净盈亏 / R 倍数</span><span class="preview-v ${tr.netPnl >= 0 ? 'up' : 'down'}">${fmtU(tr.netPnl, { signed: true })} (${rTxt}${maxRTxt})</span></div>
          <div class="preview-kv"><span class="preview-k">离场原因</span><span class="preview-v">${escHtml(tr.exitReason || '手动平仓')}</span></div>
          <div class="preview-kv"><span class="preview-k">均价 → 离场</span><span class="preview-v">${C.formatPrice(tr.avgEntry)} → ${C.formatPrice(tr.exitPrice)}</span></div>
        </div>
      `;
    }
    $('postTagSuggestHint')?.classList.toggle('hidden', suggested.size === 0);
    renderPostTagGroups(suggested);
    const noteEl = $('postTagNoteInput');
    if (noteEl) noteEl.value = tr.reviewNote || '';
    openSheet('sheetPostTag');
  }

  function handleSavePostTag() {
    if (!postTagTradeId) {
      closeAllSheets();
      return;
    }
    const res = C.updateTradeReview(state, postTagTradeId, {
      exitTags: [...postTagSelected],
      reviewNote: $('postTagNoteInput')?.value || '',
    });
    if (!res.ok) {
      showToast(res.error || '保存复盘标签失败', { tone: 'err' });
      return;
    }
    state = res.state;
    cachedPerfStatic = { trades: null, funding: null, stats: null };
    Persist.saveState(state);
    closeAllSheets();
    if (ui.tab === 'review') renderReviewTab(false);
    const cnt = res.trade.exitTags?.length || 0;
    showToast(cnt > 0 ? `已保存 ${cnt} 个复盘标签` : '已更新成交复盘记录', { tone: 'ok' });
  }

  // ---- 导出 / 导入（带二次对比确认抽屉，防误覆盖当前账本） ----
  async function handleExportCsv() {
    if (!state.trades.length) {
      showToast('暂无已平仓交易记录可导出', { tone: 'warn' });
      return;
    }
    const csv = C.buildTradesCsv(state.trades);
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await Persist.exportFile(`perpsim-trades-${stamp}.csv`, csv, 'text/csv;charset=utf-8');
    if (res.ok) showToast(`已导出 ${state.trades.length} 笔成交明细`, { tone: 'ok' });
    else if (!res.cancelled) showToast(res.error || '导出失败', { tone: 'err' });
  }

  async function handleExportJson() {
    flushPendingSettingsSave();
    const json = Persist.buildJsonBackup(state);
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await Persist.exportFile(`perpsim-backup-${stamp}.json`, json, 'application/json;charset=utf-8');
    if (res.ok) showToast('已导出账本备份文件', { tone: 'ok' });
    else if (!res.cancelled) showToast(res.error || '导出失败', { tone: 'err' });
  }

  function handleImportJsonFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = Persist.parseJsonBackup(reader.result);
      if (!parsed.ok) {
        showToast(parsed.error || '备份文件无效', { tone: 'err' });
        return;
      }
      pendingImportState = parsed.state;
      const curAcct = C.accountSummary(state, priceMap);
      const nextAcct = C.accountSummary(pendingImportState, {});
      $('importCompareBox').innerHTML = `
        <div class="preview-grid num">
          <div class="preview-kv"><span class="preview-k">当前账本净值</span><span class="preview-v">${fmtU(curAcct.equity)}</span></div>
          <div class="preview-kv"><span class="preview-k">备份账本余额</span><span class="preview-v up">${fmtU(nextAcct.cashBalance)}</span></div>
          <div class="preview-kv"><span class="preview-k">当前持仓 / 成交</span><span class="preview-v">${state.positions.length} 笔 / ${state.trades.length} 笔</span></div>
          <div class="preview-kv"><span class="preview-k">备份持仓 / 成交</span><span class="preview-v">${pendingImportState.positions.length} 笔 / ${pendingImportState.trades.length} 笔</span></div>
        </div>
      `;
      openSheet('sheetImport');
    };
    reader.readAsText(file);
  }

  async function applyPendingImport() {
    if (!pendingImportState) return;
    const imported = pendingImportState;
    pendingImportState = null;

    // 立即终止所有旧设置页待自动保存定时器、推进设置页代际并解除重置武装，防止旧编辑覆写导入账本或一键清空导入账本
    cancelPendingSettingsSave();
    settingsPaneGen++;
    clearResetArm();
    accountEpoch++;
    offlineGapMarkets.clear();
    reconcilingMarkets.clear();
    state = imported;
    cachedPerfStatic = { trades: null, funding: null, stats: null };
    markPositionsNeedOfflineReconcile(15_000);
    closeOrderDock();
    closeQuickPosPop();
    closeAllSheets();
    resetPositionListCards();
    syncSubscriptions();
    syncChartPositionLines();
    syncMarketHeldTags();
    settingsMounted = false;
    renderAllVisible();

    const saved = await Persist.saveState(state, { forceFreshTimestamp: true });
    if (!saved.lsOk && !saved.idbOk) {
      showToast('备份已载入，但本地存储写入失败（请检查浏览器隐私模式/配额）', { tone: 'warn', duration: 4200 });
    } else if (!saved.idbOk) {
      showToast(`已恢复备份（仅写入临时存储）：余额 ${fmtU(state.cashBalance)}`, { tone: 'warn', duration: 3400 });
    } else {
      showToast(`已恢复备份：可用余额 ${fmtU(state.cashBalance)}，持仓 ${state.positions.length} 笔`, { tone: 'ok' });
    }
  }

  // ---- 实时 WS 订阅与前台撮合（按 Tab 按需订阅 + 原地 priceMap 零分配 + rAF 合批刷新） ----
  function syncSubscriptions() {
    if (!liveFeed) return;
    const plan = Object.create(null);
    const addEx = ex => (plan[ex] || (plan[ex] = { chart: null, watch: new Set(), held: new Set() }));

    const cur = addEx(ui.exchange);
    cur.chart = { symbol: ui.symbol, tf: ui.tf };
    cur.watch.add(ui.symbol);

    for (const pos of state.positions) {
      const exSpec = addEx(pos.exchange);
      exSpec.watch.add(pos.symbol);
      exSpec.held.add(pos.symbol);
    }
    // 仅在行情 Tab 订阅额外自选列表跳价，避免在交易/持仓页空耗 CPU 解析隐藏币种行情
    if (ui.tab === 'markets') {
      const mktEx = marketExchangeTab || ui.exchange;
      for (const w of (state.watchlist || []).slice(0, 15)) {
        if (w.exchange === mktEx) addEx(w.exchange).watch.add(w.symbol);
      }
    }

    const serialized = {};
    for (const [ex, spec] of Object.entries(plan)) {
      serialized[ex] = { chart: spec.chart, watch: [...spec.watch], held: [...spec.held] };
    }
    liveFeed.setSubscriptions(serialized);
  }

  function handleLiveTick(exchange, rawSymbol, tick) {
    const symbol = C.normalizeSymbol(exchange, rawSymbol);
    const k = C.marketKey(exchange, symbol);
    const now = tick.ts || Date.now();
    const lastPxNum = Number(tick.lastPx);
    const markPxNum = Number(tick.markPx);
    const hasLast = lastPxNum > 0;
    const hasMark = markPxNum > 0;

    // 原地更新 priceMap[k]，消除每秒数十次的临时对象复制与 GC 压力
    let entry = priceMap[k];
    if (!entry) {
      entry = {
        lastPx: 0, lastTs: 0, markPx: 0, markTs: 0,
        fundingRate: undefined, nextFundingTime: undefined, chg24hPct: undefined, ts: now,
      };
      priceMap[k] = entry;
    }
    if (hasLast) { entry.lastPx = lastPxNum; entry.lastTs = now; }
    if (hasMark) { entry.markPx = markPxNum; entry.markTs = now; }
    if (Number.isFinite(tick.fundingRate)) entry.fundingRate = tick.fundingRate;
    if (tick.nextFundingTime) entry.nextFundingTime = tick.nextFundingTime;
    if (Number.isFinite(tick.chg24hPct)) entry.chg24hPct = tick.chg24hPct;
    entry.ts = now;

    const hasPositions = state.positions.length > 0;
    let matching = null;
    if (hasPositions && !reconcilingMarkets.has(k) && !offlineGapMarkets.has(k)) {
      for (let i = 0; i < state.positions.length; i++) {
        const p = state.positions[i];
        if (p.exchange === exchange && p.symbol === symbol) {
          if (!matching) matching = [];
          matching.push(p);
        }
      }
    }

    let stateDirty = false;
    let triggeredList = null;
    if (matching) {
      const evalTick = {
        ...(hasLast ? { lastPx: lastPxNum } : {}),
        ...(hasMark ? { markPx: markPxNum } : {}),
        ts: now,
      };
      for (let i = 0; i < matching.length; i++) {
        const res = C.evaluateLiveTick(state, matching[i].id, evalTick);
        if (res.triggered) {
          state = res.state;
          stateDirty = true;
          if (!triggeredList) triggeredList = [];
          triggeredList.push(res.triggered);
        } else if (res.state !== state) {
          state = res.state;
        }
      }
    }

    if (stateDirty) {
      Persist.saveState(state);
      syncSubscriptions();
      syncChartPositionLines();
      syncMarketHeldTags();
      for (const trig of triggeredList) {
        const tr = trig.trade;
        notifyTradeClosed(tr, `${tr.exitReason} @ ${C.formatPrice(tr.exitPrice)}`);
      }
    }

    const isActiveSym = exchange === ui.exchange && symbol === ui.symbol;
    const matchedPos = !!matching;
    let sheetAffected = false;
    if (orderDockOpen) {
      sheetAffected = isActiveSym || stateDirty;
    } else if (activeSheet === 'sheetLevels' || activeSheet === 'sheetAdd' || activeSheet === 'sheetClose') {
      const sp = state.positions.find(p => p.id === sheetPosId);
      sheetAffected = !sp || (sp.exchange === exchange && sp.symbol === symbol) || stateDirty;
    }

    const onVisibleMarketRow = ui.tab === 'markets' && exchange === marketExchangeTab && marketRowRefs.has(k);
    const needTop = matchedPos || stateDirty || (hasPositions && isActiveSym);
    const needTrade = isActiveSym || matchedPos || stateDirty;
    const needPositions = matchedPos || stateDirty;
    if (!needTop && !needTrade && !needPositions && !onVisibleMarketRow && !sheetAffected) return;

    scheduleRender({
      top: needTop,
      trade: needTrade,
      positions: needPositions,
      markets: onVisibleMarketRow,
      marketKey: onVisibleMarketRow ? k : null,
      sheet: sheetAffected,
    });
  }

  function handleLiveCandle(exchange, rawSymbol, tf, bar) {
    const symbol = C.normalizeSymbol(exchange, rawSymbol);
    if (!activeCandlesMatch(exchange, symbol, tf)) {
      if (exchange !== ui.exchange || symbol !== ui.symbol || tf !== ui.tf) return;
    }
    if (!bar || !(bar.close > 0)) return;
    const n = activeCandles.length;
    if (n && bar.time < activeCandles[n - 1].time) return;
    if (n && bar.time === activeCandles[n - 1].time) activeCandles[n - 1] = bar;
    else {
      activeCandles.push(bar);
      if (activeCandles.length > 1000) activeCandles.shift();
      biasCache = null;
    }
    activeCandlesMeta = { exchange, symbol, tf, loaded: true };
    const ck = `${exchange}|${symbol}|${tf}`;
    const cached = candleCache.get(ck);
    if (cached) {
      const cn = cached.bars.length;
      if (cn && bar.time === cached.bars[cn - 1].time) cached.bars[cn - 1] = bar;
      else if (!cn || bar.time > cached.bars[cn - 1].time) {
        cached.bars.push(bar);
        if (cached.bars.length > 1000) cached.bars.shift();
      }
      cached.ts = Date.now();
    }
    chartCtrl?.updateLiveBar(bar);
    handleLiveTick(exchange, symbol, { lastPx: bar.close, ts: Date.now() });
  }

  // ---- 离线行情与资金费自动同步 ----
  async function reconcileAllPositions(force = false) {
    const hasPendingFnd = Array.isArray(state.pendingFunding) && state.pendingFunding.length > 0;
    if (!state.positions.length && !hasPendingFnd) {
      offlineGapMarkets.clear();
      return { triggered: 0, fundingCount: 0, fundingNetU: 0, incomplete: false };
    }
    if (reconcileInFlight) return reconcileInFlight;

    reconcileInFlight = (async () => {
      const runEpoch = accountEpoch;
      const now = Date.now();
      const triggeredTrades = [];
      let totalFundingCount = 0;
      let totalFundingNet = 0;
      let changed = false;
      let anyIncomplete = false;

      const targets = state.positions.map(p => ({
        id: p.id, uid: p.uid, exchange: p.exchange, symbol: p.symbol,
      }));

      for (const item of targets) {
        if (accountEpoch !== runEpoch) break;
        const pos = state.positions.find(p => p.uid === item.uid);
        if (!pos) continue;
        const k = C.marketKey(pos.exchange, pos.symbol);
        const fromMs = Math.max(pos.openedAt || 0, pos.reconciledThroughTs ?? pos.openedAt ?? 0);
        const fundFromMs = Math.max(pos.openedAt || 0, pos.lastFundedTs ?? pos.openedAt ?? 0);
        const hasGapFlag = offlineGapMarkets.has(k);
        if (!force && !hasGapFlag && now - fromMs < 45_000 && !C.hasUnsettledFundingBoundary(pos.exchange, fundFromMs, now)) {
          continue;
        }

        reconcilingMarkets.add(k);
        try {
          const [barRes, fundEvents] = await Promise.all([
            Hub.fetchReconcileBars(pos.exchange, pos.symbol, fromMs, now, apiOpts()),
            state.cfg.fundingEnabled
              ? Hub.fetchFundingHistory(pos.exchange, pos.symbol, fundFromMs, now, apiOpts()).catch(() => [])
              : Promise.resolve([]),
          ]);
          if (accountEpoch !== runEpoch) break;
          const livePos = state.positions.find(p => p.uid === item.uid);
          if (!livePos) {
            offlineGapMarkets.delete(k);
            continue;
          }
          const rec = C.reconcilePositionOnBars(
            state,
            livePos.id,
            barRes.bars,
            fundEvents,
            state.cfg,
            { barStepMs: barRes.stepMs, markBars: barRes.markBars, nowMs: Date.now() }
          );
          if (rec.closedTrade || rec.fundingCount > 0 || rec.processedBars > 0) {
            state = rec.state;
            changed = true;
          }
          if (rec.closedTrade) triggeredTrades.push(rec.closedTrade);
          totalFundingCount += rec.fundingCount;
          totalFundingNet += rec.fundingNetU;
          if (rec.incompleteCoverage) anyIncomplete = true;
          else offlineGapMarkets.delete(k);
        } catch {
        } finally {
          reconcilingMarkets.delete(k);
        }
      }

      if (accountEpoch === runEpoch && Array.isArray(state.pendingFunding) && state.pendingFunding.length) {
        const pfItems = state.pendingFunding.map(x => ({ ...x }));
        for (const pf of pfItems) {
          if (accountEpoch !== runEpoch) break;
          try {
            const evs = await Hub.fetchFundingHistory(pf.exchange, pf.symbol, pf.fromMs, pf.closedAt, apiOpts());
            if (accountEpoch !== runEpoch) break;
            const res = C.reconcilePendingFundingOnEvents(state, pf.id, evs, state.cfg);
            if (res.state !== state) {
              state = res.state;
              changed = true;
              totalFundingCount += res.fundingCount;
              totalFundingNet += res.fundingNetU;
            }
          } catch {}
        }
      }

      if (accountEpoch === runEpoch && changed) {
        Persist.saveState(state);
        syncSubscriptions();
        syncChartPositionLines();
        syncMarketHeldTags();
        refreshOpenPositionSheet();
        renderAllVisible();
      }

      if (accountEpoch === runEpoch && (triggeredTrades.length || totalFundingCount > 0 || anyIncomplete)) {
        const parts = [];
        if (triggeredTrades.length) {
          parts.push(`触发成交 ${triggeredTrades.length} 笔（${triggeredTrades.map(t => `${t.coin} ${t.exitReason} ${fmtU(t.netPnl, { signed: true })}`).join('；')}）`);
        }
        if (totalFundingCount > 0) {
          parts.push(`结算资金费 ${totalFundingCount} 次（净 ${fmtU(totalFundingNet, { signed: true })}）`);
        }
        if (anyIncomplete) {
          parts.push('部分历史 K 线暂缺，稍后自动续补');
        }
        $('reconcileBannerText').textContent = `已同步离线行情：${parts.join('；')}`;
        setCollapse($('reconcileBanner'), true);
      }
      return {
        triggered: triggeredTrades.length,
        fundingCount: totalFundingCount,
        fundingNetU: totalFundingNet,
        incomplete: anyIncomplete,
      };
    })().finally(() => {
      reconcileInFlight = null;
    });

    return reconcileInFlight;
  }

  function renderAllVisible() {
    renderTopBar();
    if (ui.tab === 'markets') renderMarketList(false);
    if (ui.tab === 'trade') {
      renderTradeHeader();
      patchSymPosMini();
      renderTradeDock();
    }
    if (ui.tab === 'positions') patchPositionsTab();
    if (ui.tab === 'review') renderReviewTab(false);
  }

  // ---- 事件绑定 ----
  function bindEvents() {
    $('btnSymTrigger').addEventListener('click', () => {
      marketExchangeTab = ui.exchange;
      setTab('markets');
    });
    $('btnTopEquity').addEventListener('click', () => {
      reviewSubtab = 'stats';
      setTab('review');
    });
    $('btnThemeToggle').addEventListener('click', () => {
      applyTheme(ui.theme === 'dark' ? 'light' : 'dark', true);
    });
    $('btnDismissReconcile').addEventListener('click', () => {
      setCollapse($('reconcileBanner'), false);
    });
    $('btnCancelPick').addEventListener('click', () => {
      const target = orderDraft.pickingFor;
      cancelPricePick();
      if (target === 'levels' && sheetPosId != null) openLevelsSheet(sheetPosId, true);
      else openOrderSheet(orderDraft.side, true);
    });
    $('pickStopTiers')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-stop-tier]');
      if (!btn || btn.disabled || !orderDraft.pickingFor) return;
      const tierKey = btn.dataset.stopTier;
      const target = orderDraft.pickingFor;
      const pos = target === 'levels' ? state.positions.find(p => p.id === sheetPosId) : null;
      const side = target === 'levels' ? (pos?.side || '多') : orderDraft.side;
      const px = target === 'levels' && pos
        ? getCurrentPrice(pos.exchange, pos.symbol)
        : getTradablePrice(ui.exchange, ui.symbol);
      const tiers = getActiveStopTiers(side, px);
      if (tiers[tierKey] > 0) commitPickedStop(tiers[tierKey], tierKey);
    });

    $('tradeBiasPill').addEventListener('click', () => {
      const b20 = $('tradeBiasPill').dataset.b20;
      const b60 = $('tradeBiasPill').dataset.b60;
      if (!b20) {
        showToast('K 线不足 60 根，暂无法计算均线偏离度', { tone: 'info' });
        return;
      }
      showToast(`当前收盘偏离 MA20 ${fmtPct(Number(b20), true)}，偏离 MA60 ${fmtPct(Number(b60), true)}（偏高注意追高风险）`, { tone: 'info', duration: 3200 });
    });

    $('toastUndo').addEventListener('click', () => {
      const fn = toastUndoHandler;
      hideToast();
      fn?.();
    });

    // 底部导航
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.addEventListener('click', () => setTab(btn.dataset.tab));
    });

    // Tab 1: 行情交互
    $('marketExSeg').addEventListener('click', e => {
      const btn = e.target.closest('[data-ex]');
      if (!btn) return;
      marketExchangeTab = btn.dataset.ex;
      ensureMarketsLoaded(marketExchangeTab, { force: false });
      renderMarketList();
      syncSubscriptions();
    });
    $('marketSearch').addEventListener('input', () => renderMarketList());
    $('btnClearSearch').addEventListener('click', () => {
      $('marketSearch').value = '';
      renderMarketList();
      $('marketSearch').focus();
    });
    $('btnFilterFav').addEventListener('click', () => {
      marketFavOnly = !marketFavOnly;
      renderMarketList();
    });
    $('marketCatChips')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-cat]');
      if (!btn) return;
      marketCategory = btn.dataset.cat || 'all';
      renderMarketList();
    });
    $('btnRefreshMarkets').addEventListener('click', () => ensureMarketsLoaded(marketExchangeTab, { force: true, silent: false }));
    $('marketAlert').addEventListener('click', e => {
      if (e.target.closest('[data-copy-diag]')) {
        copyDiagResults();
        return;
      }
      if (e.target.closest('[data-run-diag]')) {
        runConnectivityDiagnostic($('marketDiagBox'));
        return;
      }
      if (e.target.closest('[data-retry-markets]')) {
        ensureMarketsLoaded(marketExchangeTab, { force: true, silent: false });
        return;
      }
      const sw = e.target.closest('[data-switch-ex]');
      if (sw) {
        marketExchangeTab = sw.dataset.switchEx;
        ensureMarketsLoaded(marketExchangeTab, { force: false });
        renderMarketList();
        return;
      }
      if (e.target.closest('[data-jump-proxy]')) {
        openProxySettingInReview();
      }
    });
    $('marketList').addEventListener('click', e => {
      if (e.target.closest('[data-load-more-markets]')) {
        loadMoreMarkets();
        return;
      }
      const sw = e.target.closest('[data-switch-ex]');
      if (sw) {
        marketExchangeTab = sw.dataset.switchEx;
        ensureMarketsLoaded(marketExchangeTab, { force: false });
        renderMarketList();
        return;
      }
      const favBtn = e.target.closest('[data-fav-ex]');
      if (favBtn) {
        e.stopPropagation();
        toggleWatch(favBtn.dataset.favEx, favBtn.dataset.favSym, favBtn);
        return;
      }
      const row = e.target.closest('[data-pick-ex]');
      if (row) {
        selectMarket(row.dataset.pickEx, row.dataset.pickSym, true);
      }
    });
    // 滚动触底自动追加 20 条（配合 IntersectionObserver 双保险，兼容各类移动端 WebView）
    let mktScrollRaf = 0;
    $('marketList').addEventListener('scroll', () => {
      if (mktScrollRaf || marketVisibleLimit >= marketFilteredItems.length) return;
      mktScrollRaf = requestAnimationFrame(() => {
        mktScrollRaf = 0;
        const box = $('marketList');
        if (!box) return;
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 140) {
          loadMoreMarkets();
        }
      });
    }, { passive: true });

    // Tab 2: 周期 / 叠加 / 迷你持仓条 / 交易底座
    $('tfGroup').addEventListener('click', e => {
      const btn = e.target.closest('[data-tf]');
      if (!btn || btn.dataset.tf === ui.tf) return;
      ui.tf = btn.dataset.tf;
      Persist.saveUiPrefs(ui);
      renderChartControls(false);
      renderTradeHeader();
      syncSubscriptions();
      loadActiveChart();
    });
    document.querySelector('.ov-group').addEventListener('click', e => {
      const btn = e.target.closest('[data-ov]');
      if (!btn) return;
      const k = btn.dataset.ov;
      ui.overlays[k] = !ui.overlays[k];
      Persist.saveUiPrefs(ui);
      chartCtrl?.setOverlays(ui.overlays);
      if (k === 'stops') {
        syncChartStopOverlay();
        if (ui.overlays.stops) {
          const matching = state.positions.filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol);
          const sideLbl = matching.length === 1 ? matching[0].side : orderDraft.side;
          showToast(`已显示${sideLbl}单三线止损参考（本根 / 波段 / 1.5×ATR）`, { tone: 'info', duration: 2200 });
        }
      }
      renderChartControls(false);
    });
    $('symPosMini').addEventListener('click', e => {
      const beBtn = e.target.closest('[data-mini-be]');
      if (beBtn) { handlePushSingleBe(Number(beBtn.dataset.miniBe)); return; }
      if (e.target.closest('[data-mini-be-all]')) {
        const symIds = state.positions
          .filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol)
          .map(p => p.id);
        handlePushBeForPositions(symIds);
        return;
      }
      const qppTrigger = e.target.closest('[data-open-quick-pos]');
      if (qppTrigger) { openQuickPosPop(qppTrigger); return; }
      if (e.target.closest('[data-mini-view-pos]')) { setTab('positions'); return; }
      const clBtn = e.target.closest('[data-mini-close]');
      if (clBtn) { openCloseSheet(Number(clBtn.dataset.miniClose)); return; }
    });
    $('btnOpenLong').addEventListener('click', () => openOrderSheet('多'));
    $('btnOpenShort').addEventListener('click', () => openOrderSheet('空'));
    $('btnDockBe').addEventListener('click', () => {
      const act = $('btnDockBe')?.dataset.dockAction;
      if (act === 'quickpos') openQuickPosPop($('btnDockBe'));
      else if (act === 'be') handlePushAllBe();
    });

    // 快捷仓位浮层 (#quickPosPop)：1 键保本 / 减 1/3 / 减半 / 全平 + 外部点击收起
    $('quickPosPop')?.addEventListener('click', e => {
      if (e.target.closest('[data-qpp-close]')) { closeQuickPosPop(); return; }
      if (e.target.closest('[data-qpp-all]')) { closeQuickPosPop(); setTab('positions'); return; }
      const be = e.target.closest('[data-qpp-be]');
      if (be) { handlePushSingleBe(Number(be.dataset.qppBe)); refreshQuickPosPop(); return; }
      const red = e.target.closest('[data-qpp-reduce]');
      if (red) {
        const pid = Number(red.dataset.qppReduce);
        const ratio = Number(red.dataset.ratio) || 1;
        executeClosePosition(pid, { ratio });
        return;
      }
      const lvl = e.target.closest('[data-qpp-lvl]');
      if (lvl) { closeQuickPosPop(); openLevelsSheet(Number(lvl.dataset.qppLvl)); return; }
      const add = e.target.closest('[data-qpp-add]');
      if (add) { closeQuickPosPop(); openAddSheet(Number(add.dataset.qppAdd)); return; }
      const cl = e.target.closest('[data-qpp-sheet-close]');
      if (cl) { closeQuickPosPop(); openCloseSheet(Number(cl.dataset.qppSheetClose)); return; }
    });
    document.addEventListener('pointerdown', e => {
      if (!quickPosPopOpen) return;
      const pop = $('quickPosPop');
      if (pop && pop.contains(e.target)) return;
      if (e.target.closest?.('[data-open-quick-pos], #btnDockBe')) return;
      closeQuickPosPop();
    }, true);

    // Tab 3: 持仓操作委托
    $('btnPosGlobalBe').addEventListener('click', handlePushAllBe);
    $('posList').addEventListener('click', e => {
      const jump = e.target.closest('[data-jump-pos]');
      if (jump) {
        const pos = state.positions.find(p => p.id === Number(jump.dataset.jumpPos));
        if (pos) selectMarket(pos.exchange, pos.symbol, true);
        return;
      }
      const be = e.target.closest('[data-act-be]');
      if (be) { handlePushSingleBe(Number(be.dataset.actBe)); return; }
      const lvl = e.target.closest('[data-act-lvl]');
      if (lvl) { openLevelsSheet(Number(lvl.dataset.actLvl)); return; }
      const add = e.target.closest('[data-act-add]');
      if (add) { openAddSheet(Number(add.dataset.actAdd)); return; }
      const cl = e.target.closest('[data-act-close]');
      if (cl) { openCloseSheet(Number(cl.dataset.actClose)); return; }
    });

    // Tab 4: 子 Tab & 成交列表补标/改标签
    $('reviewSubtabs').addEventListener('click', e => {
      const btn = e.target.closest('[data-sub]');
      if (!btn) return;
      reviewSubtab = btn.dataset.sub;
      renderReviewTab(false);
    });
    $('review-trades')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-edit-trade-tag]');
      if (!btn) return;
      openPostTagSheet(btn.dataset.editTradeTag);
    });

    // 抽屉通用关闭 + 全部绑定 1:1 拖拽关闭手势 + 快捷键（对齐复盘模式 B/S/L/P/A/H/Enter/Esc）
    $('sheetBackdrop').addEventListener('click', () => closeAllSheets());
    document.querySelectorAll('[data-close-sheet]').forEach(btn => {
      btn.addEventListener('click', () => closeAllSheets());
    });
    for (const sid of ALL_SHEETS) {
      M.bindSheetGesture($(sid), $('sheetBackdrop'), opts => closeAllSheets(opts));
    }
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (quickPosPopOpen) {
          e.preventDefault();
          closeQuickPosPop();
        } else if (activeSheet) {
          e.preventDefault();
          closeAllSheets();
        } else if (orderDockOpen) {
          e.preventDefault();
          closeOrderDock();
        } else if (orderDraft.pickingFor) {
          e.preventDefault();
          const target = orderDraft.pickingFor;
          cancelPricePick();
          if (target === 'levels' && sheetPosId != null) openLevelsSheet(sheetPosId, true);
          else openOrderSheet(orderDraft.side, true);
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ui.tab !== 'trade' || activeSheet) return;

      const k = e.key.toLowerCase();
      if (k === 'b') {
        e.preventDefault();
        openOrderSheet('多');
      } else if (k === 's') {
        e.preventDefault();
        openOrderSheet('空');
      } else if (orderDockOpen) {
        if (k === 'l' || k === 'p' || k === 'a') {
          const tierMap = { l: 'bar', p: 'swing', a: 'atr' };
          const tk = tierMap[k];
          const px = getTradablePrice(ui.exchange, ui.symbol);
          const tiers = getActiveStopTiers(orderDraft.side, px);
          if (tiers[tk] > 0) {
            e.preventDefault();
            applyOrderDockStop(tiers[tk], tk);
          }
        } else if (k === 'h') {
          e.preventDefault();
          toggleOrderMore();
        } else if (e.key === 'Enter' && !$('btnConfirmOrder')?.disabled) {
          e.preventDefault();
          handleConfirmOrder();
        }
      }
    });

    // 非遮挡底部停靠开仓栏 (#quickOrderDock) 交互
    $('btnQoCancel')?.addEventListener('click', closeOrderDock);
    $('btnQoMore')?.addEventListener('click', () => toggleOrderMore());
    $('btnQoModePill')?.addEventListener('click', () => {
      if (!orderMoreOpen) {
        toggleOrderMore(true);
      } else {
        orderDraft.mode = orderDraft.mode === 'risk' ? 'margin' : 'risk';
        syncOrderTpWithStop();
        syncOrderSheetUi();
      }
    });
    $('btnQoTagPill')?.addEventListener('click', () => {
      if (!orderMoreOpen) toggleOrderMore(true);
      orderDraft.tagsOpen = true;
      $('btnToggleOrdTags')?.setAttribute('aria-expanded', 'true');
      setCollapse($('ordTagsBody'), true);
      requestAnimationFrame(() => {
        $('ordTagsCard')?.scrollIntoView({ behavior: M.prefersReduced() ? 'auto' : 'smooth', block: 'nearest' });
      });
    });

    // 停靠栏顶部下滑把手手势（先收起「更多」，精简态下滑直接收起开仓栏）
    let qoSwipe = null;
    $('qoHandleBar')?.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      qoSwipe = { id: e.pointerId, startY: e.clientY };
      try { $('qoHandleBar').setPointerCapture(e.pointerId); } catch {}
    });
    $('qoHandleBar')?.addEventListener('pointerup', e => {
      if (!qoSwipe || e.pointerId !== qoSwipe.id) return;
      const dy = e.clientY - qoSwipe.startY;
      qoSwipe = null;
      if (dy >= 34) {
        if (orderMoreOpen) toggleOrderMore(false);
        else closeOrderDock();
      }
    });
    $('qoHandleBar')?.addEventListener('pointercancel', () => { qoSwipe = null; });

    $('ordSideLong').addEventListener('click', () => flipOrderDirection('多'));
    $('ordSideShort').addEventListener('click', () => flipOrderDirection('空'));
    $('ordModeRisk').addEventListener('click', () => { orderDraft.mode = 'risk'; syncOrderTpWithStop(); syncOrderSheetUi(); });
    $('ordModeMargin').addEventListener('click', () => { orderDraft.mode = 'margin'; syncOrderTpWithStop(); syncOrderSheetUi(); });

    $('ordQuickLev')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-qlev]');
      if (!btn || btn.disabled) return;
      $('ordLevInput').value = btn.dataset.qlev;
      syncOrderSheetUi();
    });
    $('ordLevChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-lev]');
      if (!btn || btn.disabled) return;
      $('ordLevInput').value = btn.dataset.lev;
      syncOrderSheetUi();
    });
    $('ordLevInput').addEventListener('input', () => syncOrderSheetUi());

    $('ordStopInput').addEventListener('input', () => {
      orderDraft.stopPresetKey = '';
      orderDraft.stopMethod = 'manual';
      orderDraft.smartStopHint = '';
      $('ordStopSmartHint').textContent = '';
      document.querySelectorAll('#ordStopPresets .mini-chip').forEach(c => c.classList.remove('active'));
      syncOrderTpWithStop();
      syncOrderSheetUi();
    });
    $('ordStopTiers')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-stop-tier]');
      if (!btn || btn.disabled) return;
      const tierKey = btn.dataset.stopTier;
      const px = getTradablePrice(ui.exchange, ui.symbol);
      const tiers = getActiveStopTiers(orderDraft.side, px);
      const v = tiers[tierKey];
      if (!(v > 0)) return;
      applyOrderDockStop(v, tierKey);
    });
    $('ordStopPresets').addEventListener('click', e => {
      const pctBtn = e.target.closest('[data-stop-pct]');
      const px = getTradablePrice(ui.exchange, ui.symbol);
      if (!(px > 0) || !pctBtn) return;
      const pct = Number(pctBtn.dataset.stopPct) / 100;
      const stop = orderDraft.side === '多' ? px * (1 - pct) : px * (1 + pct);
      $('ordStopInput').value = String(C.roundSig(stop, 7));
      orderDraft.stopPresetKey = pctBtn.dataset.stopPct;
      orderDraft.stopMethod = 'pct';
      orderDraft.smartStopHint = '';
      syncOrderTpWithStop();
      syncOrderSheetUi();
    });

    $('ordRiskUnitPct').addEventListener('click', () => {
      orderDraft.riskUnit = 'pct';
      $('ordRiskInput').value = String(state.cfg.defaultRiskPct || 1);
      syncOrderSheetUi();
    });
    $('ordRiskUnitUsd').addEventListener('click', () => {
      orderDraft.riskUnit = 'usd';
      $('ordRiskInput').value = String(state.cfg.defaultRiskUsd || 50);
      syncOrderSheetUi();
    });
    $('ordRiskInput').addEventListener('input', () => syncOrderSheetUi());
    $('ordRiskChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-rval]');
      if (!btn) return;
      $('ordRiskInput').value = btn.dataset.rval;
      syncOrderSheetUi();
    });

    $('ordMarginInput').addEventListener('input', () => {
      orderDraft.marginPctKey = '';
      document.querySelectorAll('#ordMarginPctChips .mini-chip').forEach(c => c.classList.remove('active'));
      syncOrderSheetUi();
    });
    $('ordMarginStopInput').addEventListener('input', () => {
      orderDraft.marginStopMethod = $('ordMarginStopInput').value.trim() ? 'manual' : '';
      syncOrderTpWithStop();
      syncOrderSheetUi();
    });
    $('ordMarginStopTiers')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-stop-tier]');
      if (!btn || btn.disabled) return;
      const tierKey = btn.dataset.stopTier;
      const px = getTradablePrice(ui.exchange, ui.symbol);
      const tiers = getActiveStopTiers(orderDraft.side, px);
      const v = tiers[tierKey];
      if (!(v > 0)) return;
      $('ordMarginStopInput').value = String(v);
      orderDraft.marginStopMethod = tierKey;
      syncOrderTpWithStop();
      syncOrderSheetUi();
    });
    $('ordMarginPctChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-mpct]');
      if (!btn) return;
      const pct = Number(btn.dataset.mpct) / 100;
      const lev = Number($('ordLevInput').value) || 5;
      const feeRate = C.effectiveFeeRate(state.cfg, ui.exchange);
      const maxM = state.cashBalance / (1 + lev * feeRate);
      $('ordMarginInput').value = maxM > 0 ? String(Math.max(0.01, Math.floor(maxM * pct * 100) / 100)) : '';
      orderDraft.marginPctKey = btn.dataset.mpct;
      syncOrderSheetUi();
    });

    // 强平早于止损的一键降杠杆 / 一键收窄止损按钮委托（同时覆盖精简预警槽位与更多内预估框）
    $('quickOrderDock')?.addEventListener('click', e => {
      const levBtn = e.target.closest('[data-apply-safe-lev]');
      if (levBtn && levBtn.dataset.applySafeLev) {
        applySafeLevValue(levBtn.dataset.applySafeLev);
        return;
      }
      const stopBtn = e.target.closest('[data-apply-safe-stop]');
      if (stopBtn && stopBtn.dataset.applySafeStop) {
        applySafeStopValue(stopBtn.dataset.applySafeStop);
      }
    });

    // 轻止盈胶囊（支持再次点击取消）
    $('ordTpRRChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-rr]');
      if (!btn) return;
      const mode = btn.dataset.rr;
      if (mode === 'none' || (orderDraft.tpMode === mode && mode !== 'custom')) {
        orderDraft.tpMode = 'none';
        $('ordTpInput').value = '';
        syncOrderSheetUi();
        return;
      }
      if (mode === 'custom') {
        orderDraft.tpMode = 'custom';
        syncOrderSheetUi();
        requestAnimationFrame(() => $('ordTpInput')?.focus());
        return;
      }
      const ok = applyOrderTpFromRR(Number(mode));
      if (!ok) {
        showToast('请先填写止损价，再按盈亏比自动计算止盈', { tone: 'warn' });
        return;
      }
      orderDraft.tpMode = mode;
      syncOrderSheetUi();
    });
    $('ordTpInput').addEventListener('input', () => updateOrderPreview());

    // 折叠复盘标签与备注
    $('btnToggleOrdTags').addEventListener('click', () => {
      orderDraft.tagsOpen = !orderDraft.tagsOpen;
      $('btnToggleOrdTags').setAttribute('aria-expanded', String(orderDraft.tagsOpen));
      setCollapse($('ordTagsBody'), orderDraft.tagsOpen);
    });
    $('ordMarketTags').addEventListener('click', e => {
      const btn = e.target.closest('[data-mtag]');
      if (!btn) return;
      const t = btn.dataset.mtag;
      if (orderDraft.selectedMarketTags.has(t)) orderDraft.selectedMarketTags.delete(t);
      else orderDraft.selectedMarketTags.add(t);
      btn.classList.toggle('active', orderDraft.selectedMarketTags.has(t));
      updateOrdTagsSummary();
    });
    $('ordEntryTags').addEventListener('click', e => {
      const btn = e.target.closest('[data-etag]');
      if (!btn) return;
      const t = btn.dataset.etag;
      if (orderDraft.selectedEntryTags.has(t)) orderDraft.selectedEntryTags.delete(t);
      else orderDraft.selectedEntryTags.add(t);
      btn.classList.toggle('active', orderDraft.selectedEntryTags.has(t));
      updateOrdTagsSummary();
    });
    $('ordNoteInput').addEventListener('input', updateOrdTagsSummary);
    $('btnConfirmOrder').addEventListener('click', handleConfirmOrder);

    // 抽屉 2: 改损盈
    $('btnPickLvlStop').addEventListener('click', () => startPricePick('levels'));
    $('lvlStopTiers')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-stop-tier]');
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (!btn || btn.disabled || !pos) return;
      const tierKey = btn.dataset.stopTier;
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const tiers = getActiveStopTiers(pos.side, px);
      const v = tiers[tierKey];
      if (!(v > 0)) return;
      $('lvlStopInput').value = String(v);
      $('levelsErr').classList.add('hidden');
      orderDraft.lvlStopMethod = tierKey;
      syncLevelsStopTierButtons(pos);
      updateLevelsHints(pos);
      syncChartStopOverlay();
    });
    $('btnFillBeStop').addEventListener('click', () => {
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (!pos) return;
      const st = C.posBeState(pos, getCurrentPrice(pos.exchange, pos.symbol), state.cfg);
      $('lvlStopInput').value = String(st.bePrice);
      orderDraft.lvlStopMethod = '';
      syncLevelsStopTierButtons(pos);
      updateLevelsHints(pos, st);
      syncChartStopOverlay();
    });
    $('btnClearLvlStop').addEventListener('click', () => {
      $('lvlStopInput').value = '';
      orderDraft.lvlStopMethod = '';
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) {
        syncLevelsStopTierButtons(pos);
        updateLevelsHints(pos);
        syncChartStopOverlay();
      }
    });
    $('btnClearLvlTp').addEventListener('click', () => {
      $('lvlTpInput').value = '';
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) updateLevelsHints(pos);
    });
    $('lvlStopInput').addEventListener('input', () => {
      $('levelsErr').classList.add('hidden');
      orderDraft.lvlStopMethod = $('lvlStopInput').value.trim() ? 'manual' : '';
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) {
        syncLevelsStopTierButtons(pos);
        updateLevelsHints(pos);
        syncChartStopOverlay();
      }
    });
    $('lvlTpInput').addEventListener('input', () => {
      $('levelsErr').classList.add('hidden');
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) updateLevelsHints(pos);
    });
    $('lvlTpRRChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-lrr]');
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (!btn || !pos) return;
      const rr = Number(btn.dataset.lrr);
      const entry = pos.rEntry || C.posAvgEntry(pos);
      const stopRef = pos.rStop || Number($('lvlStopInput').value) || pos.stop;
      if (!(stopRef > 0) || Math.abs(entry - stopRef) <= 0) {
        showToast('请先填写止损价，再按 R 倍数计算止盈', { tone: 'warn' });
        return;
      }
      const dist = Math.abs(entry - stopRef);
      const tp = pos.side === '多' ? entry + dist * rr : entry - dist * rr;
      if (tp > 0) {
        $('lvlTpInput').value = String(C.roundSig(tp, 7));
        updateLevelsHints(pos);
      }
    });
    $('btnSaveLevels').addEventListener('click', handleSaveLevels);

    // 抽屉 3: 加仓
    $('addModeFloat').addEventListener('click', () => { addDraft.mode = 'float'; syncAddSheetUi(false); });
    $('addModeCash').addEventListener('click', () => { addDraft.mode = 'cash'; syncAddSheetUi(false); });
    $('addMarginInput').addEventListener('input', () => {
      document.querySelectorAll('#addPctChips .mini-chip').forEach(c => c.classList.remove('active'));
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) renderAddMeta(pos, false);
    });
    $('addPctChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-apct]');
      if (!btn) return;
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (!pos) return;
      const pct = Number(btn.dataset.apct) / 100;
      const budget = calcMaxAddMargin(pos, addDraft.mode);
      $('addMarginInput').value = budget > 0 ? String(Math.max(0.01, Math.floor(budget * pct * 100) / 100)) : '';
      document.querySelectorAll('#addPctChips .mini-chip').forEach(c => c.classList.toggle('active', c === btn));
      renderAddMeta(pos, false);
    });
    $('btnConfirmAdd').addEventListener('click', handleConfirmAdd);

    // 抽屉 4: 平仓
    $('closeRatioChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-ratio]');
      if (!btn) return;
      closeDraft.ratio = Number(btn.dataset.ratio);
      syncCloseSheetUi();
    });
    $('closeReasonTags').addEventListener('click', e => {
      const btn = e.target.closest('[data-creason]');
      if (!btn) return;
      closeDraft.reason = btn.dataset.creason;
      syncCloseSheetUi();
    });
    $('btnConfirmClose').addEventListener('click', handleConfirmClose);

    // 抽屉 5: 导入确认
    $('btnExportBeforeImport').addEventListener('click', handleExportJson);
    $('btnConfirmImport').addEventListener('click', applyPendingImport);

    // 抽屉 6: 平仓后复盘打标卡
    $('postTagGroups')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-ptag]');
      if (!btn) return;
      const t = btn.dataset.ptag;
      if (postTagSelected.has(t)) postTagSelected.delete(t);
      else postTagSelected.add(t);
      btn.classList.toggle('active', postTagSelected.has(t));
    });
    $('btnPostTagSkip')?.addEventListener('click', () => closeAllSheets());
    $('btnPostTagSave')?.addEventListener('click', handleSavePostTag);

    // JSON 文件导入
    $('importJsonInput').addEventListener('change', e => {
      const file = e.target.files?.[0];
      handleImportJsonFile(file);
      e.target.value = '';
    });

    // 窗口变化时同步所有可见分段胶囊滑块、停靠开仓栏与快捷仓位浮层定位
    window.addEventListener('resize', () => {
      isCompactViewport = window.innerWidth <= 359;
      requestAnimationFrame(() => {
        M.syncSegThumb($('marketExSeg'), '.seg-btn.active', true);
        M.syncSegThumb($('tfGroup'), '.tf-btn.active', true);
        M.syncSegThumb($('reviewSubtabs'), '.subtab-btn.active', true);
        if (orderDockOpen && orderMoreOpen) {
          M.syncSegThumb($('ordModeSwitch'), '.mode-btn.active', true);
        }
        if (quickPosPopOpen) {
          positionQuickPosPop(quickPosPopAnchor);
        }
        if (activeSheet === 'sheetAdd') {
          M.syncSegThumb($('addModeSwitch'), '.mode-btn.active', true);
        }
      });
    });

    // 切回前台 / 恢复网络自动同步离线行情；隐藏/离页时立即冲刷防抖设置保存
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        markPositionsNeedOfflineReconcile(15_000);
        reconcileAllPositions(false);
        syncSubscriptions();
        swRegistration?.update?.().catch(() => {});
      } else {
        flushPendingSettingsSave();
        Persist.saveState(state);
      }
    });
    window.addEventListener('online', () => {
      markPositionsNeedOfflineReconcile(15_000);
      reconcileAllPositions(false);
      syncSubscriptions();
    });
    window.addEventListener('pagehide', () => {
      flushPendingSettingsSave();
      Persist.saveState(state);
    });
  }

  // ---- 启动初始化 ----
  async function boot() {
    M.initViewportSync();
    const [loadedState, loadedUi] = await Promise.all([
      Persist.loadState(),
      Persist.loadUiPrefs(),
    ]);
    state = loadedState || C.createInitialState();
    ui = loadedUi || { ...Persist.DEFAULT_UI_PREFS };
    ui.symbol = C.normalizeSymbol(ui.exchange, ui.symbol || 'BTC');
    marketExchangeTab = ui.exchange;

    applyTheme(ui.theme, false);

    chartCtrl = new ChartMod.PerpChartController({
      mainEl: $('chartMain'),
      volEl: $('chartVol'),
      macdEl: $('chartMacd'),
      theme: ui.theme,
      tf: ui.tf,
      overlays: ui.overlays,
      maPeriods: state.cfg.maPeriods,
      onCrosshair: (bar, mas) => renderChartLegend(bar, mas),
    });
    chartCtrl.setPositionDragHandlers({
      onDragPosStop: (pid, newStop, origStop) => handleDragPositionStop(pid, newStop, origStop),
      onDragPosStopInvalid: (side, curPx) => {
        showToast(`止损须在${side === '空' ? '现价上方' : '现价下方'}（${C.formatPrice(curPx)}）`, { tone: 'warn' });
      },
    });

    liveFeed = new Hub.LiveFeedClient({
      onTick: handleLiveTick,
      onCandle: handleLiveCandle,
      onStatus: (ex, status) => {
        const prevStatus = wsStatus[ex];
        wsStatus[ex] = status;
        if (ex === ui.exchange) scheduleRender({ top: true });
        if (status === 'open' && (prevStatus === 'reconnecting' || prevStatus === 'error')) {
          markPositionsNeedOfflineReconcile(15_000);
          reconcileAllPositions(false);
        }
      },
    });
    Hub.setHyperliquidRpcClient?.(liveFeed);

    // 冷启动同步回填本地行情/K 线缓存（<5ms 首屏秒开，零骨架等待）
    hydratePersistedKlines();
    loadPersistedMarketCatalog(ui.exchange);

    bindEvents();
    renderChartControls(true);
    setTab(ui.tab || 'trade', true);
    renderTopBar();
    renderTradeHeader();
    renderTradeDock();

    if (state.positions.length) {
      markPositionsNeedOfflineReconcile(15_000);
    }

    // 先起 WebSocket 连接（使 HL post RPC 隧道与实时订阅零等待接入），再并行拉取主图 K 线与行情列表
    syncSubscriptions();
    loadActiveChart();
    ensureMarketsLoaded(ui.exchange, { force: false });
    if (state.positions.length || (state.pendingFunding?.length || 0) > 0) {
      reconcileAllPositions(false);
    }

    // 定期保底静默 REST 刷新：仅在行情页或 WS 断线时拉全市场，杜绝交易页后台每 30 秒白拉 500 合约大包
    let pollTick = 0;
    pollTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      pollTick++;
      const wsAlive = wsStatus[ui.exchange] === 'open';
      if (pollTick % 3 === 0) {
        if (ui.tab === 'markets') {
          ensureMarketsLoaded(marketExchangeTab, { force: true, silent: true });
        } else {
          const exList = [...new Set([ui.exchange, ...state.positions.map(p => p.exchange)])];
          for (const ex of exList) {
            if (wsStatus[ex] !== 'open') ensureMarketsLoaded(ex, { force: true, silent: true });
          }
        }
        if (state.positions.length || (state.pendingFunding?.length || 0) > 0) {
          reconcileAllPositions(false);
        }
      } else if (!wsAlive) {
        ensureMarketsLoaded(ui.exchange, { force: true, silent: true });
      }
    }, 10_000);

    if ('serviceWorker' in navigator && !location.protocol.startsWith('file')) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) return;
        try {
          if (sessionStorage.getItem('perpsim_sw_reloaded') === APP_BUILD_REV) return;
          sessionStorage.setItem('perpsim_sw_reloaded', APP_BUILD_REV);
        } catch {}
        location.reload();
      });
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then(reg => {
          swRegistration = reg;
          reg.update?.().catch(() => {});
        })
        .catch(() => {});
    }
  }

  window.PerpSimApp = {
    getState: () => state,
    getUi: () => ui,
    getPriceMap: () => priceMap,
    getChartController: () => chartCtrl,
    reconcileNow: force => reconcileAllPositions(!!force),
    injectTickForTest: (ex, sym, tick) => handleLiveTick(ex, sym, tick),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
