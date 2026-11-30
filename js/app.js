// apps/perpsim-mobile/js/app.js
// 永续模拟 · PerpSim 移动端主控逻辑（rAF 合批 + Keyed 定点 DOM Patch + Apple 级状态动效 + 极简交互与统一中文文案）
(function () {
  'use strict';

  const C = window.SimCore;
  const Hub = window.ExchangeHub;
  const Persist = window.PerpPersist;
  const ChartMod = window.PerpChart;
  const M = window.PerpMotion;

  const APP_BUILD_REV = '20261130-9';
  const MARKET_PAGE_SIZE = 20;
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

  // 开单表单态
  const orderDraft = {
    side: '多',
    mode: 'risk', // 'risk' | 'margin'
    riskUnit: 'pct', // 'pct' | 'usd'
    tpMode: 'none', // 'none' | '1.5' | '2' | '3' | 'custom'
    tagsOpen: false,
    selectedMarketTags: new Set(),
    selectedEntryTags: new Set(),
    pickingFor: null, // 'risk' | 'margin' | 'levels' | null
    stopPresetKey: '',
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
    const pre = opts.signed && x > 0 ? '+' : '';
    const digits = opts.digits != null ? opts.digits : 2;
    return `${pre}${x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}U`;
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
      }
    }
    if (dirty.positions) {
      dirty.positions = false;
      if (ui.tab === 'positions') {
        patchPositionsTab();
      } else if (ui.tab === 'trade') {
        renderTradeDock();
      } else if (ui.tab === 'review' && reviewSubtab === 'stats' && Date.now() - lastStatsLiveRefresh > 1200) {
        lastStatsLiveRefresh = Date.now();
        renderReviewTab(false);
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
      if (activeSheet === 'sheetOrder') {
        const px = getTradablePrice(ui.exchange, ui.symbol);
        $('orderLivePx').textContent = px > 0 ? C.formatPrice(px) : '等待报价';
        updateOrderPreview();
      } else {
        refreshOpenPositionSheet();
      }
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
    if (meta) meta.setAttribute('content', ui.theme === 'light' ? '#f3f6fb' : '#090d14');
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

  // ---- Tab 切换（方向轻滑入 + 清理悬空点图选价 + 同步滑块） ----
  function setTab(tab, instant = false) {
    if (!TAB_ORDER.includes(tab)) tab = 'trade';
    const prevTab = ui.tab;
    const prevIdx = TAB_ORDER.indexOf(prevTab);
    const nextIdx = TAB_ORDER.indexOf(tab);
    ui.tab = tab;
    Persist.saveUiPrefs(ui);

    // 离开交易 Tab 时自动退出点图选价，防止黄色横幅卡在其他页面
    if (tab !== 'trade' && orderDraft.pickingFor) {
      cancelPricePick();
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

  async function ensureMarketsLoaded(exchange, opts = {}) {
    const force = typeof opts === 'boolean' ? opts : !!opts.force;
    let silent = typeof opts === 'object' && !!opts.silent;
    const hasCached = (marketCatalog[exchange]?.length || 0) > 0;
    const needsMetaRetry = hasCached && typeof Hub.hasFreshMeta === 'function' && !Hub.hasFreshMeta(exchange);
    if (!force && hasCached && !needsMetaRetry) {
      if (ui.tab === 'markets' && marketExchangeTab === exchange) renderMarketList();
      return;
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
        onMetaHydrated: ex => {
          if (!marketCatalog[ex]?.length || typeof Hub.applyCachedMeta !== 'function') return;
          marketCatalog[ex] = Hub.applyCachedMeta(ex, marketCatalog[ex]);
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
      marketCatalog[exchange] = list;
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
    sentinel.insertAdjacentHTML('beforebegin', chunkHtml);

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
    attachMarketLoadObserver();
  }

  function syncMarketHeldTags() {
    const list = $('marketList');
    if (!list) return;
    const heldKeys = new Set(state.positions.map(p => C.marketKey(p.exchange, p.symbol)));
    list.querySelectorAll('.market-row[data-mkt-key]').forEach(row => {
      const k = row.dataset.mktKey;
      const isHeld = heldKeys.has(k);
      const coinLine = row.querySelector('.mkt-coin-line');
      if (!coinLine) return;
      const tag = coinLine.querySelector('.held-tag');
      if (isHeld && !tag) {
        const span = document.createElement('span');
        span.className = 'held-tag';
        span.textContent = '持仓中';
        coinLine.appendChild(span);
      } else if (!isHeld && tag) {
        tag.remove();
      }
    });
  }

  // 行情列表单行原地 patch（零销毁重排，同时维护持仓中徽标）
  function patchMarketRow(k) {
    const row = $('marketList')?.querySelector(`[data-mkt-key="${CSS.escape(k)}"]`);
    if (!row) return;
    const coinLine = row.querySelector('.mkt-coin-line');
    if (coinLine) {
      const isHeld = state.positions.some(p => C.marketKey(p.exchange, p.symbol) === k);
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
    const pxEl = row.querySelector('[data-mf="px"]');
    if (pxEl && live.lastPx > 0) {
      const prev = Number(pxEl.dataset.prev) || 0;
      const txt = C.formatPrice(live.lastPx);
      if (pxEl.textContent !== txt) {
        pxEl.textContent = txt;
        pxEl.dataset.prev = String(live.lastPx);
        if (prev > 0) M.flashNum(pxEl, live.lastPx, prev);
      }
    }
    const chgEl = row.querySelector('[data-mf="chg"]');
    if (chgEl && Number.isFinite(live.chg24hPct)) {
      chgEl.textContent = fmtPct(live.chg24hPct, true);
      chgEl.className = `mkt-chg ${live.chg24hPct >= 0 ? 'up' : 'down'}`;
    }
    const fndEl = row.querySelector('[data-mf="fnd"]');
    if (fndEl && Number.isFinite(live.fundingRate)) {
      fndEl.textContent = fmtFunding(live.fundingRate);
      fndEl.className = `mkt-fnd ${live.fundingRate > 0 ? 'warn' : (live.fundingRate < 0 ? 'up' : 'muted')}`;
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
      activeCandles = [];
      activeCandlesMeta = { exchange: ui.exchange, symbol: ui.symbol, tf: ui.tf, loaded: false };
      if (orderDraft.pickingFor) cancelPricePick();
      if (activeSheet === 'sheetOrder') closeAllSheets();
      chartCtrl?.setCandles([], ui.tf);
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

  async function loadActiveChart() {
    const seq = ++chartLoadSeq;
    const ex = ui.exchange;
    const sym = ui.symbol;
    const tf = ui.tf;
    activeCandles = [];
    activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: false };
    const overlay = $('chartEmpty');
    overlay.classList.add('hidden');
    $('chartProgress')?.classList.remove('hidden');
    $('chartLegend').textContent = `正在加载 ${C.EXCHANGES[ex]?.short || ex} ${C.displayCoin(ex, sym)} ${tf} K 线…`;
    renderTradeDock();

    try {
      const [bars, fundInfo] = await Promise.all([
        Hub.fetchCandles(ex, sym, tf, { ...apiOpts(), limit: 300 }),
        Hub.fetchCurrentFunding(ex, sym, apiOpts()).catch(() => null),
      ]);
      if (seq !== chartLoadSeq) return;
      $('chartProgress')?.classList.add('hidden');
      activeCandles = Array.isArray(bars) ? bars : [];
      activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: activeCandles.length > 0 };
      if (activeCandles.length) {
        const last = activeCandles[activeCandles.length - 1];
        const k = C.marketKey(ex, sym);
        const prev = priceMap[k] || {};
        const now = Date.now();
        priceMap[k] = {
          ...prev,
          lastPx: prev.lastPx > 0 ? prev.lastPx : last.close,
          lastTs: prev.lastPx > 0 ? (prev.lastTs || now) : now,
          markPx: fundInfo?.markPx > 0 ? fundInfo.markPx : (prev.markPx || 0),
          markTs: fundInfo?.markPx > 0 ? now : (prev.markTs || 0),
          fundingRate: Number.isFinite(fundInfo?.rate) ? fundInfo.rate : prev.fundingRate,
          nextFundingTime: fundInfo?.nextFundingTime || prev.nextFundingTime,
          ts: now,
        };
      }
      chartCtrl?.setMaPeriods(state.cfg.maPeriods);
      chartCtrl?.setCandles(activeCandles, tf);
      syncChartPositionLines();
      renderTradeHeader();
      patchSymPosMini();
      renderTradeDock();
      renderTopBar();

      if (!activeCandles.length) {
        overlay.classList.remove('hidden');
        overlay.innerHTML = '<span>该合约暂无可用 K 线数据</span>';
      }
    } catch (err) {
      if (seq !== chartLoadSeq) return;
      $('chartProgress')?.classList.add('hidden');
      activeCandles = [];
      activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: false };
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
    const el = $('chartLegend');
    if (!el) return;
    if (!bar) {
      el.textContent = '—';
      return;
    }
    const cls = bar.close >= bar.open ? 'up' : 'down';
    const maHtml = maValues.map(m => `<span style="color:${escHtml(m.color)}">MA${m.period} ${C.formatPrice(m.value)}</span>`).join(' ');
    el.innerHTML = `开 ${C.formatPrice(bar.open)} 高 ${C.formatPrice(bar.high)} 低 ${C.formatPrice(bar.low)} <span class="${cls}">收 ${C.formatPrice(bar.close)}</span> ${maHtml}`;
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
      chgEl.textContent = fmtPct(chg, true);
      chgEl.className = `ticker-chg num ${chg >= 0 ? 'up' : 'down'}`;
    } else {
      chgEl.textContent = '—';
      chgEl.className = 'ticker-chg num muted';
    }

    const rate = q?.fundingRate;
    const fndStr = Number.isFinite(rate)
      ? `资金费率 ${fmtFunding(rate)} · 每${exInfo.fundingHours}小时`
      : `资金费率 — · 每${exInfo.fundingHours}小时`;
    $('tradeFundingMeta').textContent = state.cfg.fundingEnabled ? fndStr : `${fndStr}（已关闭）`;

    // 均线偏离档位（人话文案，可点按解释）
    const bias = activeCandlesMatch(ui.exchange, ui.symbol) ? C.computeBiasSnapshot(activeCandles, ui.tf) : null;
    const pill = $('tradeBiasPill');
    if (bias) {
      const lvlMap = { normal: '正常', l1: '偏热', l2: '过热', panic: '超跌' };
      const attrMap = { normal: 'normal', l1: 'l1', l2: 'l2', panic: 'rb' };
      pill.dataset.lvl = attrMap[bias.level] || 'normal';
      pill.dataset.b20 = String(bias.b20);
      pill.dataset.b60 = String(bias.b60);
      const compact = window.innerWidth <= 359;
      pill.textContent = compact
        ? `${lvlMap[bias.level] || '正常'} ${fmtPct(bias.b20, true)}`
        : `偏离均线 ${fmtPct(bias.b20, true)} · ${lvlMap[bias.level] || '正常'}`;
    } else {
      pill.dataset.lvl = 'normal';
      pill.dataset.b20 = '';
      pill.textContent = '偏离均线 —';
    }

    document.querySelectorAll('#tfGroup .tf-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tf === ui.tf);
    });
    M.syncSegThumb($('tfGroup'), '.tf-btn.active');
    document.querySelectorAll('.ov-btn').forEach(btn => {
      btn.classList.toggle('active', !!ui.overlays[btn.dataset.ov]);
    });
  }

  function syncChartPositionLines() {
    if (!chartCtrl) return;
    const matching = state.positions.filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol);
    chartCtrl.syncPositionLines(matching, getCurrentPrice(ui.exchange, ui.symbol), state.cfg);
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

  // 当前品种持仓迷你条（支持多笔持仓聚合 + 原地定点 patch + 品种签名防串标）
  function patchSymPosMini() {
    const wrap = $('symPosMiniWrap');
    const bar = $('symPosMini');
    const symKey = `${ui.exchange}|${ui.symbol}`;
    const matching = state.positions.filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol);
    if (!matching.length) {
      setCollapse(wrap, false);
      bar.dataset.mode = '';
      bar.dataset.sig = '';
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
          <div class="sym-pos-info num">
            <span class="side-badge ${pos.side === '多' ? 'long' : 'short'}">${pos.side} ${pos.leverage}x</span>
            <span data-mf="upnl" style="font-weight:700"></span>
            <span class="muted" data-mf="r"></span>
            ${st.protected ? `<span class="pill-tag be-ok">${isLocked ? '已锁利' : '已保本'}</span>` : ''}
          </div>
          <div class="sym-pos-acts">
            ${st.canBe ? `<button type="button" class="mini-chip ${st.ready ? 'active' : ''}" data-mini-be="${pos.id}">${st.ready ? '一键保本' : '移至保本'}</button>` : ''}
            <button type="button" class="mini-chip" data-mini-close="${pos.id}">平仓</button>
          </div>
        `;
      }
      const uEl = bar.querySelector('[data-mf="upnl"]');
      if (uEl) {
        uEl.textContent = fmtU(upnl, { signed: true });
        uEl.className = upnl >= 0 ? 'up' : 'down';
      }
      const rEl = bar.querySelector('[data-mf="r"]');
      if (rEl) rEl.textContent = st.r != null ? `(${C.formatR(st.r)})` : '';
      return;
    }

    // 多笔同品种持仓聚合展示，绝不漏报第 2+ 笔；sig 含 symKey 防切品种复用旧币种名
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
        <div class="sym-pos-info num">
          <span class="pill-tag">${escHtml(C.displayCoin(ui.exchange, ui.symbol))} ${matching.length} 笔持仓</span>
          <span data-mf="upnl" style="font-weight:700"></span>
        </div>
        <div class="sym-pos-acts">
          ${anyCanBe ? `<button type="button" class="mini-chip ${anyReady ? 'active' : ''}" data-mini-be-all="1">一键保本</button>` : ''}
          <button type="button" class="mini-chip" data-mini-view-pos="1">查看</button>
        </div>
      `;
    }
    const uEl = bar.querySelector('[data-mf="upnl"]');
    if (uEl) {
      uEl.textContent = `合计 ${fmtU(sumPnl, { signed: true })}`;
      uEl.className = sumPnl >= 0 ? 'up' : 'down';
    }
  }

  function renderTradeDock() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const hasPx = px > 0;
    const pxStr = hasPx ? C.formatPrice(px) : '等待报价';
    $('dockLongPx').textContent = pxStr;
    $('dockShortPx').textContent = pxStr;
    $('btnOpenLong').disabled = !hasPx;
    $('btnOpenShort').disabled = !hasPx;

    const g = computeGlobalBeStatus();
    $('tradeDock').dataset.hasPos = g.total > 0 ? 'true' : 'false';

    const beBtn = $('btnDockBe');
    const beMain = $('dockBeMain');
    const beSub = $('dockBeSub');
    beBtn.classList.remove('can-be', 'be-ready');
    if (g.total === 0) {
      beBtn.disabled = true;
      beMain.innerHTML = `${SVG_SHIELD}<span>一键保本</span>`;
      beSub.textContent = '浮盈后可用';
    } else if (g.canCount > 0) {
      beBtn.disabled = false;
      beBtn.classList.add(g.readyCount > 0 ? 'be-ready' : 'can-be');
      beMain.innerHTML = `${SVG_SHIELD}<span>${g.readyCount > 0 ? '一键保本' : '移至保本'}</span>`;
      beSub.textContent = g.readyCount > 0 ? `${g.readyCount}笔达标` : `可保护 ${g.canCount} 笔`;
    } else if (g.protCount === g.total) {
      beBtn.disabled = true;
      beMain.innerHTML = `${SVG_CHECK}<span>已全部保本</span>`;
      beSub.textContent = `共 ${g.total} 笔`;
    } else {
      beBtn.disabled = true;
      beMain.innerHTML = `${SVG_SHIELD}<span>一键保本</span>`;
      beSub.textContent = '浮盈后可用';
    }
  }

  // ---- Tab 3: 持仓管理（Keyed DOM Patch：跳价绝不销毁卡片和按钮节点！） ----
  function ensureAcctStripMounted() {
    const strip = $('posAcctStrip');
    if (strip.dataset.mounted === '1') return;
    strip.dataset.mounted = '1';
    strip.innerHTML = `
      <div class="stat-tile"><div class="stat-k">账户净值</div><div class="stat-v num" data-stat="equity">—</div></div>
      <div class="stat-tile"><div class="stat-k">可用余额</div><div class="stat-v num" data-stat="cash">—</div></div>
      <div class="stat-tile"><div class="stat-k">总浮盈亏</div><div class="stat-v num" data-stat="upnl">—</div></div>
      <div class="stat-tile"><div class="stat-k">占用保证金</div><div class="stat-v num" data-stat="margin">—</div></div>
      <div class="stat-tile"><div class="stat-k">有效杠杆</div><div class="stat-v num" data-stat="lev">—</div></div>
      <div class="stat-tile"><div class="stat-k">手续费 / 资金费</div><div class="stat-v num" data-stat="fee">—</div></div>
    `;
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
    return el;
  }

  function updatePositionCard(el, pos) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const avg = C.posAvgEntry(pos);
    const upnl = C.posUnrealizedPnl(pos, px);
    const roe = pos.cashMargin > 0 ? (upnl / pos.cashMargin) * 100 : 0;
    const st = C.posBeState(pos, px, state.cfg);
    const eps = C.calcPriceEps(st.bePrice || avg);
    const isLocked = st.protected && (pos.side === '空' ? pos.stop < st.bePrice - eps : pos.stop > st.bePrice + eps);
    const notional = C.posNotional(pos, px);
    const exShort = C.EXCHANGES[pos.exchange]?.short || pos.exchange;

    el.dataset.posUid = String(pos.uid);
    el.dataset.posCard = String(pos.id);

    const setText = (sel, val) => {
      const node = el.querySelector(sel);
      if (node && node.textContent !== val) node.textContent = val;
      return node;
    };

    const idStr = String(pos.id);
    const jumpBtn = el.querySelector('[data-jump-pos]');
    if (jumpBtn && jumpBtn.dataset.jumpPos !== idStr) jumpBtn.dataset.jumpPos = idStr;
    const actMap = [
      ['[data-act-be]', 'actBe'],
      ['[data-act-lvl]', 'actLvl'],
      ['[data-act-add]', 'actAdd'],
      ['[data-act-close]', 'actClose'],
    ];
    for (const [sel, key] of actMap) {
      const b = el.querySelector(sel);
      if (b && b.dataset[key] !== idStr) b.dataset[key] = idStr;
    }

    setText('[data-f="ex"]', exShort);
    const sideEl = setText('[data-f="side"]', pos.side);
    if (sideEl) sideEl.className = `side-badge ${pos.side === '多' ? 'long' : 'short'}`;
    setText('[data-f="coin"]', pos.coin);
    setText('[data-f="lev"]', `${pos.leverage}x`);
    const badgeEl = el.querySelector('[data-f="beBadge"]');
    if (badgeEl) {
      badgeEl.classList.toggle('hidden', !st.protected);
      badgeEl.textContent = isLocked ? '已锁利' : '已保本';
    }

    const upnlEl = el.querySelector('[data-f="upnl"]');
    if (upnlEl) {
      const prevU = Number(upnlEl.dataset.prev);
      const nextStr = fmtU(upnl, { signed: true });
      if (upnlEl.textContent !== nextStr) {
        upnlEl.textContent = nextStr;
        if (Number.isFinite(prevU) && Math.abs(upnl - prevU) >= 0.05) M.flashNum(upnlEl, upnl, prevU);
        upnlEl.dataset.prev = String(upnl);
      }
      upnlEl.className = `pos-pnl-main ${upnl >= 0 ? 'up' : 'down'}`;
    }

    const subEl = setText('[data-f="sub"]', st.r != null ? `${fmtPct(roe, true)} · ${C.formatR(st.r)}` : fmtPct(roe, true));
    if (subEl) subEl.className = `pos-pnl-sub ${roe >= 0 ? 'up' : 'down'}`;

    setText('[data-f="avg"]', C.formatPrice(avg));
    setText('[data-f="px"]', C.formatPrice(px));
    setText('[data-f="liq"]', pos.liqPrice > 0 ? C.formatPrice(pos.liqPrice) : '—');
    setText('[data-f="qty"]', `${fmtU(notional, { digits: 0 })} · ${C.formatQty(pos.qty)}`);

    const mEl = el.querySelector('[data-f="margin"]');
    if (mEl) {
      const fndStr = `${pos.fundingPnl >= 0 ? '+' : ''}${pos.fundingPnl.toFixed(2)}`;
      const mHtml = `${fmtU(pos.cashMargin, { digits: 1 })} / <span class="${pos.fundingPnl >= 0 ? 'up' : 'down'}">${fndStr}</span>`;
      if (mEl.dataset.html !== mHtml) {
        mEl.dataset.html = mHtml;
        mEl.innerHTML = mHtml;
      }
    }

    setText('[data-f="levels"]', `${pos.stop ? C.formatPrice(pos.stop) : '未设'} / ${pos.tp ? C.formatPrice(pos.tp) : '未设'}`);

    const maxREl = el.querySelector('[data-f="maxR"]');
    if (maxREl) {
      if (pos.maxR != null && pos.rStop != null) {
        maxREl.classList.remove('hidden');
        maxREl.textContent = `最高浮盈 ${C.formatR(pos.maxR)}`;
      } else {
        maxREl.classList.add('hidden');
      }
    }
    const tagsExtra = el.querySelector('[data-f="tagsExtra"]');
    if (tagsExtra) {
      const tags = [...(pos.tags?.market || []), ...(pos.tags?.entry || [])];
      const nextTagsHtml = tags.map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')
        + (pos.note ? `<span class="muted">${escHtml(pos.note)}</span>` : '');
      if (tagsExtra.dataset.html !== nextTagsHtml) {
        tagsExtra.dataset.html = nextTagsHtml;
        tagsExtra.innerHTML = nextTagsHtml;
      }
    }
    const tagsRow = el.querySelector('[data-f="tagsRow"]');
    if (tagsRow) {
      const hasAnyTag = (pos.maxR != null && pos.rStop != null)
        || (pos.tags?.market?.length || 0) > 0
        || (pos.tags?.entry?.length || 0) > 0
        || !!pos.note;
      tagsRow.classList.toggle('hidden', !hasAnyTag);
    }

    // 原地更新保本按钮属性，绝不销毁按钮元素（保证点击不断触、呼吸光环不重播）
    const beBtn = el.querySelector('[data-act-be]');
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
    const totalFunding = state.positions.reduce((s, p) => s + (Number(p.fundingPnl) || 0), 0);
    const totalOpenFee = state.positions.reduce((s, p) => s + (Number(p.openFeePaid) || 0), 0);

    const strip = $('posAcctStrip');
    const setStat = (k, text, cls = '') => {
      const el = strip.querySelector(`[data-stat="${k}"]`);
      if (!el) return;
      if (el.textContent !== text) el.textContent = text;
      el.className = `stat-v num ${cls}`.trim();
    };
    setStat('equity', fmtU(acct.equity));
    setStat('cash', fmtU(acct.cashBalance));
    setStat('upnl', fmtU(acct.unrealizedPnl, { signed: true }), acct.unrealizedPnl >= 0 ? 'up' : 'down');
    setStat('margin', fmtU(acct.marginUsed));
    setStat('lev', Number.isFinite(acct.effLeverage) ? `${acct.effLeverage.toFixed(2)}x` : '∞');
    setStat('fee', `-${totalOpenFee.toFixed(2)} / ${totalFunding >= 0 ? '+' : ''}${totalFunding.toFixed(2)}`);

    $('posCountLabel').textContent = `当前持仓 (${state.positions.length})`;
    const g = computeGlobalBeStatus();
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

  function renderReviewTab(forceSettingsRebuild = false) {
    document.querySelectorAll('#reviewSubtabs .subtab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.sub === reviewSubtab);
    });
    M.syncSegThumb($('reviewSubtabs'), '.subtab-btn.active');
    SUBTAB_ORDER.forEach(s => {
      $(`review-${s}`).classList.toggle('hidden', s !== reviewSubtab);
    });

    if (reviewSubtab === 'stats') {
      const st = C.computePerformanceStats(state, priceMap);
      const a = st.account;
      const pfText = st.profitFactor == null ? '—' : (Number.isFinite(st.profitFactor) ? st.profitFactor.toFixed(2) : '∞');
      const attrHtml = st.tradeCount === 0
        ? '<div class="card"><div class="empty-state" style="padding:18px 8px"><span>完成第一笔平仓后，这里会自动按入场理由、交易所与品种生成复盘归因。</span></div></div>'
        : [
            renderAttrTable('按入场理由归因', '入场理由', st.byLogic),
            renderAttrTable('按交易所归因', '交易所', st.byExchange.map(x => ({ ...x, key: C.EXCHANGES[x.key]?.name || x.key }))),
            renderAttrTable('按合约品种归因', '合约品种', st.bySymbol),
          ].join('');

      $('review-stats').innerHTML = `
        <div class="card">
          <div class="card-title">
            <span>资金曲线</span>
            <span class="num ${a.totalPnl >= 0 ? 'up' : 'down'}">${fmtU(a.totalPnl, { signed: true })} (${fmtPct(a.totalPnlPct, true)})</span>
          </div>
          ${buildEquitySvg(state.equityCurve, a.initialCapital, a.equity)}
          <div class="kpi-grid num">
            <div class="kpi-box"><div class="kpi-label">账户净值 / 初始本金</div><div class="kpi-val">${fmtU(a.equity)} <span class="muted" style="font-size:11px">/ ${fmtU(a.initialCapital, { digits: 0 })}</span></div></div>
            <div class="kpi-box"><div class="kpi-label">胜率 / 成交笔数</div><div class="kpi-val">${st.winRate != null ? st.winRate.toFixed(1) + '%' : '—'} <span class="muted" style="font-size:11px">(${st.winCount}/${st.tradeCount})</span></div></div>
            <div class="kpi-box"><div class="kpi-label">盈亏比 / 最大回撤</div><div class="kpi-val">${pfText} <span class="down" style="font-size:11px">-${st.maxDrawdownPct.toFixed(2)}%</span></div></div>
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
      $('review-trades').innerHTML = trades.slice(0, 150).map(tr => `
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
          <div class="pos-tags-line">
            <span class="pill-tag">${escHtml(tr.exitReason)}</span>
            ${(tr.tags?.market || []).map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')}
            ${(tr.tags?.entry || []).map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')}
            ${tr.note ? `<span class="muted">${escHtml(tr.note)}</span>` : ''}
            ${tr.exitLogic ? `<span class="muted">离场：${escHtml(tr.exitLogic)}</span>` : ''}
          </div>
        </div>
      `).join('');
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
    Persist.saveState(state);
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
  const ALL_SHEETS = ['sheetOrder', 'sheetLevels', 'sheetAdd', 'sheetClose', 'sheetImport'];

  function openSheet(id) {
    sheetSessionSeq++;
    const backdrop = $('sheetBackdrop');
    for (const sid of ALL_SHEETS) {
      if (sid !== id) M.closeSheet($(sid), backdrop, { immediate: true, keepBackdrop: true, restoreFocus: false });
    }
    activeSheet = id;
    M.openSheet($(id), backdrop, () => {
      if (id === 'sheetOrder') {
        M.syncSegThumb($('ordDirSwitch'), '.dir-btn.active', true);
        M.syncSegThumb($('ordModeSwitch'), '.mode-btn.active', true);
      } else if (id === 'sheetAdd') {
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
  }

  // ---- 抽屉 1: 开仓流程（自适应默认止损 + 镜像翻转 + 强平一键降杠杆 + 止盈实时校验 + 折叠标签） ----
  function computeSmartDefaultStop(side, px) {
    // 1) 优先参考近 10 根 K 线结构极值（仅在 0.6%~6% 合理止损区间内采用）
    if (activeCandlesMatch(ui.exchange, ui.symbol) && activeCandles.length >= 10) {
      const recent = activeCandles.slice(-10);
      const extreme = side === '多'
        ? Math.min(...recent.map(b => b.low)) * 0.999
        : Math.max(...recent.map(b => b.high)) * 1.001;
      const distPct = Math.abs(px - extreme) / px * 100;
      const validSide = side === '多' ? extreme < px : extreme > px;
      if (validSide && distPct >= 0.6 && distPct <= 6.0) {
        return {
          stop: C.roundSig(extreme, 7),
          presetKey: 'swing',
          hint: `已参考近10根${side === '多' ? '低点' : '高点'} · 距现价 ${distPct.toFixed(1)}%`,
        };
      }
    }
    // 2) 回退为周期自适应默认止损距离
    const tfPctMap = { '15m': 1, '1H': 2, '4H': 2, '1D': 4, '1W': 4 };
    const pct = tfPctMap[ui.tf] || 2;
    const stop = side === '多' ? px * (1 - pct / 100) : px * (1 + pct / 100);
    return {
      stop: C.roundSig(stop, 7),
      presetKey: String(pct),
      hint: `已按 ${ui.tf} 周期默认预设 ${pct}% 止损距离`,
    };
  }

  function openOrderSheet(side = '多', keepDraft = false) {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    if (!(px > 0)) {
      showToast('正在等待当前合约实时报价，请稍候', { tone: 'warn' });
      return;
    }
    orderDraft.side = side === '空' ? '空' : '多';
    if (!keepDraft) {
      orderDraft.mode = ui.orderMode || 'risk';
      orderDraft.riskUnit = state.cfg.defaultRiskMode || 'pct';
      orderDraft.tpMode = 'none';
      orderDraft.tagsOpen = false;

      const maxLev = getMarketMaxLev(ui.exchange, ui.symbol);
      const defLev = Math.min(maxLev, state.cfg.defaultLeverage || 5);
      $('ordLevInput').max = String(maxLev);
      $('ordLevInput').value = String(defLev);
      $('ordRiskInput').value = String(orderDraft.riskUnit === 'usd' ? state.cfg.defaultRiskUsd : state.cfg.defaultRiskPct);

      const smart = computeSmartDefaultStop(orderDraft.side, px);
      $('ordStopInput').value = String(smart.stop);
      orderDraft.stopPresetKey = smart.presetKey;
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

    syncOrderSheetUi();
    openSheet('sheetOrder');
  }

  function flipOrderDirection(nextSide) {
    if (orderDraft.side === nextSide) return;
    const prevSide = orderDraft.side;
    const px = getTradablePrice(ui.exchange, ui.symbol);
    orderDraft.side = nextSide;

    if (px > 0) {
      // 镜像保留当前止损百分比距离（风险与保证金两种模式同步镜像）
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
      if (orderDraft.stopPresetKey === 'swing') {
        const smart = computeSmartDefaultStop(nextSide, px);
        $('ordStopInput').value = String(smart.stop);
        orderDraft.smartStopHint = smart.hint;
      } else {
        mirrorPrice($('ordStopInput'), true);
        orderDraft.smartStopHint = '';
      }
      mirrorPrice($('ordMarginStopInput'), true);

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
    $('ordTagsSummary').textContent = parts.length ? parts.join(' ｜ ') : '点击补充入场理由与备注';
  }

  function syncOrderSheetUi() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const exInfo = C.EXCHANGES[ui.exchange];
    $('orderSheetTitle').textContent = `${exInfo.short} · ${C.displayCoin(ui.exchange, ui.symbol)} 市价开仓`;
    $('orderLivePx').textContent = px > 0 ? C.formatPrice(px) : '等待报价';
    const chartReady = activeCandlesMatch(ui.exchange, ui.symbol);
    $('btnPickStopOnChart').disabled = !chartReady;
    $('btnPickMarginStop').disabled = !chartReady;

    $('ordDirSwitch').dataset.side = orderDraft.side;
    $('ordSideLong').classList.toggle('active', orderDraft.side === '多');
    $('ordSideShort').classList.toggle('active', orderDraft.side === '空');
    M.syncSegThumb($('ordDirSwitch'), '.dir-btn.active');

    $('ordModeRisk').classList.toggle('active', orderDraft.mode === 'risk');
    $('ordModeMargin').classList.toggle('active', orderDraft.mode === 'margin');
    M.syncSegThumb($('ordModeSwitch'), '.mode-btn.active');
    $('ordRiskSection').classList.toggle('hidden', orderDraft.mode !== 'risk');
    $('ordMarginSection').classList.toggle('hidden', orderDraft.mode !== 'margin');

    $('ordRiskUnitPct').classList.toggle('active', orderDraft.riskUnit === 'pct');
    $('ordRiskUnitUsd').classList.toggle('active', orderDraft.riskUnit === 'usd');

    $('btnOrdStopSwing').textContent = orderDraft.side === '多' ? '近10根低点' : '近10根高点';
    $('ordStopSmartHint').textContent = orderDraft.smartStopHint || '';
    document.querySelectorAll('#ordStopPresets .mini-chip').forEach(btn => {
      const k = btn.dataset.stopSwing ? 'swing' : btn.dataset.stopPct;
      btn.classList.toggle('active', k === orderDraft.stopPresetKey);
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

    const baseSideLabel = orderDraft.side === '多' ? '确认市价做多' : '确认市价做空';
    btn.className = `submit-btn ${orderDraft.side === '多' ? 'submit-long' : 'submit-short'}`;

    const errEl = box.querySelector('[data-op="err"]');
    const gridEl = box.querySelector('[data-op="grid"]');
    const liqWarnEl = box.querySelector('[data-op="liqWarn"]');
    const cashWarnEl = box.querySelector('[data-op="cashWarn"]');

    if (!plan.ok) {
      errEl.textContent = plan.error || '请完善下单参数';
      errEl.classList.remove('hidden');
      gridEl.classList.add('hidden');
      liqWarnEl.classList.add('hidden');
      cashWarnEl.classList.add('hidden');
      if (tpHintEl) tpHintEl.textContent = '';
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
      if (plan.safeLev) {
        liqMsgEl.textContent = '强平价将早于止损价触发，请先降低杠杆';
        levBtn.dataset.applySafeLev = String(plan.safeLev);
        levBtn.textContent = `一键降至 ${plan.safeLev}x`;
        levBtn.classList.remove('hidden');
        stopBtn.classList.add('hidden');
      } else if (plan.safeStopPrice) {
        liqMsgEl.textContent = '止损距离过大，即使 1x 也会提前强平，请收窄止损';
        levBtn.classList.add('hidden');
        stopBtn.dataset.applySafeStop = String(plan.safeStopPrice);
        stopBtn.textContent = `一键收窄至 ${C.formatPrice(plan.safeStopPrice)}`;
        stopBtn.classList.remove('hidden');
      } else {
        liqMsgEl.textContent = '强平价将早于止损价触发，请降低杠杆或收窄止损距离';
        levBtn.classList.add('hidden');
        stopBtn.classList.add('hidden');
      }
    } else {
      liqWarnEl.classList.add('hidden');
    }

    cashWarnEl.classList.toggle('hidden', !plan.cappedByCash);

    // 强平早于止损时锁定下单按钮，逼近零废单风险
    btn.disabled = !!plan.liqBeforeStop || submittingOrder;
    btn.textContent = plan.liqBeforeStop
      ? (plan.safeLev ? '请先降低杠杆以防提前强平' : '请先收窄止损以防提前强平')
      : `${baseSideLabel} · 占用 ${fmtU(plan.margin, { digits: 0 })}`;
  }

  function startPricePick(target) {
    if (!activeCandlesMatch(ui.exchange, ui.symbol)) {
      showToast('当前合约 K 线尚未加载完成，暂不可点图选价', { tone: 'warn' });
      return;
    }
    orderDraft.pickingFor = target;
    closeAllSheets({ clearPick: false, restoreFocus: false });
    const sideTxt = target === 'levels'
      ? (state.positions.find(p => p.id === sheetPosId)?.side || '持仓')
      : orderDraft.side;
    $('pickBannerText').textContent = `点击 K 线图任意价格位，设为【${sideTxt}单】止损价`;
    setCollapse($('pickBanner'), true);
    chartCtrl?.startPricePick(price => {
      setCollapse($('pickBanner'), false);
      const forTarget = orderDraft.pickingFor;
      orderDraft.pickingFor = null;
      if (forTarget === 'levels') {
        $('lvlStopInput').value = String(price);
        openLevelsSheet(sheetPosId, true);
      } else if (forTarget === 'margin') {
        $('ordMarginStopInput').value = String(price);
        syncOrderTpWithStop();
        openOrderSheet(orderDraft.side, true);
      } else {
        $('ordStopInput').value = String(price);
        orderDraft.stopPresetKey = '';
        orderDraft.smartStopHint = '已从图表选取止损价';
        syncOrderTpWithStop();
        openOrderSheet(orderDraft.side, true);
      }
      showToast(`已选取止损价 ${C.formatPrice(price)}`, { tone: 'ok' });
    });
  }

  function cancelPricePick() {
    orderDraft.pickingFor = null;
    setCollapse($('pickBanner'), false);
    chartCtrl?.cancelPricePick();
  }

  function handleConfirmOrder() {
    if (submittingOrder) return;
    const plan = calcCurrentOrderPlan();
    if (!plan.ok || plan.liqBeforeStop) {
      M.shake($('ordPreviewBox'));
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
        M.shake($('ordPreviewBox'));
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
      closeAllSheets();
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
    updateLevelsHints(pos, st);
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
    if (!activeSheet || activeSheet === 'sheetOrder' || activeSheet === 'sheetImport') return;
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
    }
    $('levelsErr').classList.add('hidden');
    renderLevelsMeta(pos);
    openSheet('sheetLevels');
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

  async function handleConfirmClose() {
    const targetId = sheetPosId;
    let pos = state.positions.find(p => p.id === targetId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已平仓或触发离场', { tone: 'info' });
      return;
    }
    const targetUid = pos.uid;
    if (closingPositionUids.has(targetUid)) return;

    // 在任何 await 前完整快照本次平仓意图与抽屉会话编号，防止期间切到另一仓位串单或误关他人抽屉
    const captured = {
      uid: targetUid,
      ratio: closeDraft.ratio,
      reason: closeDraft.reason,
      exitLogic: $('closeNoteInput').value.trim(),
      sheetSession: sheetSessionSeq,
    };
    const runEpoch = accountEpoch;
    const now = Date.now();
    closingPositionUids.add(targetUid);
    const closeBtn = $('btnConfirmClose');
    if (closeBtn) closeBtn.disabled = true;

    try {
      const lastF = pos.lastFundedTs || pos.openedAt || 0;
      if (state.cfg.fundingEnabled && C.hasUnsettledFundingBoundary(pos.exchange, lastF, now)) {
        try {
          const evs = await Hub.fetchFundingHistory(pos.exchange, pos.symbol, lastF, now, { ...apiOpts(), timeoutMs: 3500 });
          if (accountEpoch !== runEpoch) return;
          const liveNow = state.positions.find(p => p.uid === captured.uid);
          if (!liveNow) {
            if (sheetSessionSeq === captured.sheetSession) closeAllSheets();
            showToast('该持仓已在等待期间自动平仓', { tone: 'info' });
            return;
          }
          if (evs.length) {
            const rec = C.reconcilePositionOnBars(state, liveNow.id, [], evs, state.cfg, { nowMs: now });
            if (rec.fundingCount > 0) state = rec.state;
          }
        } catch {}
      }

      if (accountEpoch !== runEpoch) return;
      pos = state.positions.find(p => p.uid === captured.uid);
      if (!pos) {
        if (sheetSessionSeq === captured.sheetSession) closeAllSheets();
        showToast('该持仓已平仓或触发离场', { tone: 'info' });
        return;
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
        if (sheetSessionSeq === captured.sheetSession) {
          $('closeErr').textContent = res.error;
          $('closeErr').classList.remove('hidden');
          M.shake($('closeErr'));
        } else {
          showToast(res.error || '平仓失败', { tone: 'err' });
        }
        return;
      }
      state = res.state;
      Persist.saveState(state);
      if (sheetSessionSeq === captured.sheetSession) closeAllSheets();
      syncSubscriptions();
      syncChartPositionLines();
      syncMarketHeldTags();
      renderAllVisible();
      refreshOpenPositionSheet();
      showToast(`已平仓 ${res.trade.coin} · 净盈亏 ${fmtU(res.trade.netPnl, { signed: true })}`, {
        tone: res.trade.netPnl >= 0 ? 'ok' : 'warn',
      });
    } finally {
      closingPositionUids.delete(targetUid);
      if (closeBtn && sheetSessionSeq === captured.sheetSession) closeBtn.disabled = false;
    }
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
    markPositionsNeedOfflineReconcile(15_000);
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

  // ---- 实时 WS 订阅与前台撮合（rAF 合批刷新，绝不阻塞主线程） ----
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
    for (const w of (state.watchlist || []).slice(0, 15)) {
      if (w.exchange === ui.exchange) addEx(w.exchange).watch.add(w.symbol);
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
    const prev = priceMap[k] || {};
    const now = tick.ts || Date.now();
    const hasLast = Number(tick.lastPx) > 0;
    const hasMark = Number(tick.markPx) > 0;

    const next = {
      ...prev,
      lastPx: hasLast ? Number(tick.lastPx) : (prev.lastPx || 0),
      lastTs: hasLast ? now : (prev.lastTs || 0),
      markPx: hasMark ? Number(tick.markPx) : (prev.markPx || 0),
      markTs: hasMark ? now : (prev.markTs || 0),
      fundingRate: Number.isFinite(tick.fundingRate) ? tick.fundingRate : prev.fundingRate,
      nextFundingTime: tick.nextFundingTime || prev.nextFundingTime,
      chg24hPct: Number.isFinite(tick.chg24hPct) ? tick.chg24hPct : prev.chg24hPct,
      ts: now,
    };
    priceMap[k] = next;

    const holdMatching = reconcilingMarkets.has(k) || offlineGapMarkets.has(k);
    const matching = holdMatching ? [] : state.positions.filter(p => p.exchange === exchange && p.symbol === symbol);

    let stateDirty = false;
    const triggeredList = [];
    const evalTick = {
      ...(hasLast ? { lastPx: Number(tick.lastPx) } : {}),
      ...(hasMark ? { markPx: Number(tick.markPx) } : {}),
      ts: now,
    };

    for (const pos of matching) {
      const res = C.evaluateLiveTick(state, pos.id, evalTick);
      if (res.triggered) {
        state = res.state;
        stateDirty = true;
        triggeredList.push(res.triggered);
      } else if (res.state !== state) {
        state = res.state;
      }
    }

    if (stateDirty) {
      Persist.saveState(state);
      syncSubscriptions();
      syncChartPositionLines();
      syncMarketHeldTags();
      for (const trig of triggeredList) {
        const tr = trig.trade;
        showToast(`${tr.exitReason} · ${tr.coin} @ ${C.formatPrice(tr.exitPrice)} (${fmtU(tr.netPnl, { signed: true })})`, {
          tone: tr.netPnl >= 0 ? 'ok' : 'warn',
          duration: 3800,
        });
      }
    }

    let sheetAffected = false;
    if (activeSheet === 'sheetOrder') {
      sheetAffected = (exchange === ui.exchange && symbol === ui.symbol) || stateDirty;
    } else if (activeSheet === 'sheetLevels' || activeSheet === 'sheetAdd' || activeSheet === 'sheetClose') {
      const sp = state.positions.find(p => p.id === sheetPosId);
      sheetAffected = !sp || (sp.exchange === exchange && sp.symbol === symbol) || stateDirty;
    }

    scheduleRender({
      top: true,
      trade: (exchange === ui.exchange && symbol === ui.symbol) || matching.length > 0 || stateDirty,
      positions: matching.length > 0 || stateDirty,
      markets: ui.tab === 'markets' && exchange === marketExchangeTab,
      marketKey: ui.tab === 'markets' && exchange === marketExchangeTab ? k : null,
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
    else activeCandles.push(bar);
    activeCandlesMeta = { exchange, symbol, tf, loaded: true };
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
      renderTradeHeader();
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
      if (e.target.closest('[data-mini-view-pos]')) { setTab('positions'); return; }
      const clBtn = e.target.closest('[data-mini-close]');
      if (clBtn) { openCloseSheet(Number(clBtn.dataset.miniClose)); return; }
    });
    $('btnOpenLong').addEventListener('click', () => openOrderSheet('多'));
    $('btnOpenShort').addEventListener('click', () => openOrderSheet('空'));
    $('btnDockBe').addEventListener('click', handlePushAllBe);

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

    // Tab 4: 子 Tab
    $('reviewSubtabs').addEventListener('click', e => {
      const btn = e.target.closest('[data-sub]');
      if (!btn) return;
      reviewSubtab = btn.dataset.sub;
      renderReviewTab(false);
    });

    // 抽屉通用关闭 + 全部绑定 1:1 拖拽关闭手势 + Escape 退出
    $('sheetBackdrop').addEventListener('click', () => closeAllSheets());
    document.querySelectorAll('[data-close-sheet]').forEach(btn => {
      btn.addEventListener('click', () => closeAllSheets());
    });
    for (const sid of ALL_SHEETS) {
      M.bindSheetGesture($(sid), $('sheetBackdrop'), opts => closeAllSheets(opts));
    }
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (activeSheet) {
        e.preventDefault();
        closeAllSheets();
      } else if (orderDraft.pickingFor) {
        e.preventDefault();
        const target = orderDraft.pickingFor;
        cancelPricePick();
        if (target === 'levels' && sheetPosId != null) openLevelsSheet(sheetPosId, true);
        else openOrderSheet(orderDraft.side, true);
      }
    });

    // 抽屉 1: 开仓表单交互
    $('ordSideLong').addEventListener('click', () => flipOrderDirection('多'));
    $('ordSideShort').addEventListener('click', () => flipOrderDirection('空'));
    $('ordModeRisk').addEventListener('click', () => { orderDraft.mode = 'risk'; syncOrderTpWithStop(); syncOrderSheetUi(); });
    $('ordModeMargin').addEventListener('click', () => { orderDraft.mode = 'margin'; syncOrderTpWithStop(); syncOrderSheetUi(); });

    $('ordLevChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-lev]');
      if (!btn) return;
      $('ordLevInput').value = btn.dataset.lev;
      syncOrderSheetUi();
    });
    $('ordLevInput').addEventListener('input', () => syncOrderSheetUi());

    $('ordStopInput').addEventListener('input', () => {
      orderDraft.stopPresetKey = '';
      orderDraft.smartStopHint = '';
      $('ordStopSmartHint').textContent = '';
      document.querySelectorAll('#ordStopPresets .mini-chip').forEach(c => c.classList.remove('active'));
      syncOrderTpWithStop();
      syncOrderSheetUi();
    });
    $('ordStopPresets').addEventListener('click', e => {
      const pctBtn = e.target.closest('[data-stop-pct]');
      const swingBtn = e.target.closest('[data-stop-swing]');
      const px = getTradablePrice(ui.exchange, ui.symbol);
      if (!(px > 0)) return;
      if (pctBtn) {
        const pct = Number(pctBtn.dataset.stopPct) / 100;
        const stop = orderDraft.side === '多' ? px * (1 - pct) : px * (1 + pct);
        $('ordStopInput').value = String(C.roundSig(stop, 7));
        orderDraft.stopPresetKey = pctBtn.dataset.stopPct;
        orderDraft.smartStopHint = '';
      } else if (swingBtn && activeCandlesMatch(ui.exchange, ui.symbol)) {
        const recent = activeCandles.slice(-10);
        const extreme = orderDraft.side === '多'
          ? Math.min(...recent.map(b => b.low)) * 0.999
          : Math.max(...recent.map(b => b.high)) * 1.001;
        $('ordStopInput').value = String(C.roundSig(extreme, 7));
        orderDraft.stopPresetKey = 'swing';
        orderDraft.smartStopHint = `已填入近10根${orderDraft.side === '多' ? '低点' : '高点'}`;
      }
      syncOrderTpWithStop();
      syncOrderSheetUi();
    });
    $('btnPickStopOnChart').addEventListener('click', () => startPricePick('risk'));
    $('btnPickMarginStop').addEventListener('click', () => startPricePick('margin'));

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
      updateOrderPreview();
    });
    $('ordMarginStopInput').addEventListener('input', () => {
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

    // 强平早于止损的一键降杠杆 / 一键收窄止损按钮委托（执行后二次核验确保真安全）
    $('ordPreviewBox').addEventListener('click', e => {
      const levBtn = e.target.closest('[data-apply-safe-lev]');
      if (levBtn && levBtn.dataset.applySafeLev) {
        $('ordLevInput').value = levBtn.dataset.applySafeLev;
        syncOrderSheetUi();
        const after = calcCurrentOrderPlan();
        if (after.ok && !after.liqBeforeStop) {
          showToast(`已降至安全杠杆 ${levBtn.dataset.applySafeLev}x`, { tone: 'ok', duration: 1800 });
        } else {
          showToast('已下调杠杆，但止损距离仍偏大，请继续收窄止损', { tone: 'warn', duration: 2400 });
        }
        return;
      }
      const stopBtn = e.target.closest('[data-apply-safe-stop]');
      if (stopBtn && stopBtn.dataset.applySafeStop) {
        const stopInput = orderDraft.mode === 'risk' ? $('ordStopInput') : $('ordMarginStopInput');
        stopInput.value = stopBtn.dataset.applySafeStop;
        orderDraft.stopPresetKey = '';
        orderDraft.smartStopHint = '已按安全强平距离自动收窄止损';
        syncOrderTpWithStop();
        syncOrderSheetUi();
        const after = calcCurrentOrderPlan();
        if (after.ok && !after.liqBeforeStop) {
          showToast(`已收窄止损至 ${C.formatPrice(Number(stopBtn.dataset.applySafeStop))}`, { tone: 'ok', duration: 1800 });
        } else {
          showToast('请进一步调低杠杆或收窄止损距离', { tone: 'warn', duration: 2400 });
        }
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
    $('btnFillBeStop').addEventListener('click', () => {
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (!pos) return;
      const st = C.posBeState(pos, getCurrentPrice(pos.exchange, pos.symbol), state.cfg);
      $('lvlStopInput').value = String(st.bePrice);
      updateLevelsHints(pos, st);
    });
    $('btnClearLvlStop').addEventListener('click', () => {
      $('lvlStopInput').value = '';
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) updateLevelsHints(pos);
    });
    $('btnClearLvlTp').addEventListener('click', () => {
      $('lvlTpInput').value = '';
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) updateLevelsHints(pos);
    });
    $('lvlStopInput').addEventListener('input', () => {
      $('levelsErr').classList.add('hidden');
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (pos) updateLevelsHints(pos);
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

    // JSON 文件导入
    $('importJsonInput').addEventListener('change', e => {
      const file = e.target.files?.[0];
      handleImportJsonFile(file);
      e.target.value = '';
    });

    // 窗口变化时同步所有可见分段胶囊滑块
    window.addEventListener('resize', () => {
      requestAnimationFrame(() => {
        M.syncSegThumb($('marketExSeg'), '.seg-btn.active', true);
        M.syncSegThumb($('tfGroup'), '.tf-btn.active', true);
        M.syncSegThumb($('reviewSubtabs'), '.subtab-btn.active', true);
        if (activeSheet === 'sheetOrder') {
          M.syncSegThumb($('ordDirSwitch'), '.dir-btn.active', true);
          M.syncSegThumb($('ordModeSwitch'), '.mode-btn.active', true);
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

    bindEvents();
    setTab(ui.tab || 'trade', true);
    renderTopBar();
    renderTradeHeader();
    renderTradeDock();

    if (state.positions.length) {
      markPositionsNeedOfflineReconcile(15_000);
    }

    ensureMarketsLoaded(ui.exchange, { force: false });
    loadActiveChart();
    syncSubscriptions();
    if (state.positions.length || (state.pendingFunding?.length || 0) > 0) {
      reconcileAllPositions(false);
    }

    // 定期保底静默 REST 刷新（WS 断开时当前交易所按 10s 加速兜底，绝不清屏或重置滚动条）
    let pollTick = 0;
    pollTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      pollTick++;
      const wsAlive = wsStatus[ui.exchange] === 'open';
      if (pollTick % 3 === 0) {
        const exList = [...new Set([ui.exchange, ...state.positions.map(p => p.exchange)])];
        for (const ex of exList) ensureMarketsLoaded(ex, { force: true, silent: true });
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
    reconcileNow: force => reconcileAllPositions(!!force),
    injectTickForTest: (ex, sym, tick) => handleLiveTick(ex, sym, tick),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
