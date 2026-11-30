// apps/perpsim-mobile/js/app.js
// 永续模拟 · PerpSim 移动端主控逻辑
// 串联 SimCore + ExchangeHub + PerpPersist + PerpChart，驱动 4 Tab 终端、实时 WS 撮合、离屏 1m/资金费补算与完整复盘设置
(function () {
  'use strict';

  const C = window.SimCore;
  const Hub = window.ExchangeHub;
  const Persist = window.PerpPersist;
  const ChartMod = window.PerpChart;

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

  // ---- 应用运行态 ----
  let state = C.createInitialState();
  let ui = { ...Persist.DEFAULT_UI_PREFS };
  let chartCtrl = null;
  let liveFeed = null;

  const marketCatalog = { hyperliquid: [], okx: [], binance: [] };
  const marketErrors = { hyperliquid: '', okx: '', binance: '' };
  const wsStatus = { hyperliquid: 'idle', okx: 'idle', binance: 'idle' };
  const priceMap = Object.create(null); // "ex|SYM" -> { lastPx, lastTs, markPx, markTs, fundingRate, nextFundingTime, chg24hPct, ts }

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
  let reviewSubtab = 'stats';
  let marketExchangeTab = 'hyperliquid';
  let marketFavOnly = false;
  let activeSheet = null;
  let sheetPosId = null;

  // 开单表单态
  const orderDraft = {
    side: '多',
    mode: 'risk', // 'risk' | 'margin'
    riskUnit: 'pct', // 'pct' | 'usd'
    selectedMarketTags: new Set(),
    selectedEntryTags: new Set(),
    pickingFor: null, // 'risk' | 'margin' | null
  };
  let closeDraft = { ratio: 1, reason: '手动平仓' };
  let addDraft = { mode: 'float' }; // 'float' | 'cash'

  // ---- 工具函数 ----
  const $ = id => document.getElementById(id);

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, ms = 2600) {
    const el = $('toast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function fmtPct(v, signed = true) {
    const x = Number(v);
    if (!Number.isFinite(x)) return '—';
    const pre = signed && x > 0 ? '+' : '';
    return `${pre}${x.toFixed(2)}%`;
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

  function activeKey() {
    return C.marketKey(ui.exchange, ui.symbol);
  }

  function getQuote(exchange, symbol) {
    const k = C.marketKey(exchange, symbol);
    const q = priceMap[k];
    if (q && q.lastPx > 0) return q;
    const list = marketCatalog[exchange] || [];
    const hit = list.find(m => m.symbol === String(symbol).toUpperCase());
    if (hit && hit.lastPx > 0) return hit;
    return q || null;
  }

  function activeCandlesMatch(exchange, symbol, tf = null) {
    return activeCandlesMeta.loaded
      && activeCandlesMeta.exchange === exchange
      && activeCandlesMeta.symbol === String(symbol || '').toUpperCase()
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
    const px = getTradablePrice(exchange, symbol);
    if (px > 0) return px;
    const pos = state.positions.find(p => p.exchange === exchange && p.symbol === symbol);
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

  function isWatched(exchange, symbol) {
    const sym = String(symbol).toUpperCase();
    return (state.watchlist || []).some(w => w.exchange === exchange && w.symbol === sym);
  }

  function toggleWatch(exchange, symbol) {
    const sym = String(symbol).toUpperCase();
    const list = Array.isArray(state.watchlist) ? [...state.watchlist] : [];
    const idx = list.findIndex(w => w.exchange === exchange && w.symbol === sym);
    if (idx >= 0) list.splice(idx, 1);
    else list.unshift({ exchange, symbol: sym });
    state = { ...state, watchlist: list.slice(0, 60), updatedAt: Date.now() };
    Persist.saveState(state);
    renderMarketList();
    syncSubscriptions();
  }

  function apiOpts() {
    return { proxyBaseUrl: state.cfg?.proxyBaseUrl || '' };
  }

  // ---- 主题切换 ----
  function applyTheme(theme) {
    ui.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', ui.theme);
    const meta = $('metaThemeColor');
    if (meta) meta.setAttribute('content', ui.theme === 'light' ? '#f3f6fb' : '#090d14');
    const btn = $('btnThemeToggle');
    if (btn) btn.textContent = ui.theme === 'light' ? '☾' : '☀';
    chartCtrl?.applyTheme(ui.theme);
    Persist.saveUiPrefs(ui);
  }

  // ---- Tab 切换 ----
  function setTab(tab) {
    if (!['markets', 'trade', 'positions', 'review'].includes(tab)) tab = 'trade';
    ui.tab = tab;
    Persist.saveUiPrefs(ui);

    document.querySelectorAll('.tab-panel').forEach(p => {
      p.classList.toggle('hidden', p.id !== `tab-${tab}`);
    });
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });

    if (tab === 'markets') {
      ensureMarketsLoaded(marketExchangeTab, false);
      renderMarketList();
    } else if (tab === 'trade') {
      requestAnimationFrame(() => chartCtrl?.alignPanes());
      renderTradeHeader();
      renderSymPosMini();
      renderTradeDock();
    } else if (tab === 'positions') {
      renderPositionsTab();
    } else if (tab === 'review') {
      renderReviewTab();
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
    $('topEquityVal').textContent = C.formatUsd(acct.equity);
    const retEl = $('topEquityRet');
    retEl.textContent = fmtPct(acct.totalPnlPct, true);
    retEl.className = `eq-ret num ${acct.totalPnlPct >= 0 ? 'up' : 'down'}`;

    const badge = $('navPosBadge');
    if (acct.positionCount > 0) {
      badge.textContent = String(acct.positionCount);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  // ---- Tab 1: 行情列表 ----
  async function ensureMarketsLoaded(exchange, force = false) {
    if (!force && (marketCatalog[exchange]?.length || 0) > 0) {
      renderMarketList();
      return;
    }
    const seq = (marketFetchSeq[exchange] || 0) + 1;
    marketFetchSeq[exchange] = seq;
    marketErrors[exchange] = '';
    if (ui.tab === 'markets' && marketExchangeTab === exchange) {
      $('marketList').innerHTML = '<div class="empty-state">加载实盘永续合约行情中…</div>';
    }
    try {
      const list = await Hub.fetchMarkets(exchange, apiOpts());
      if (marketFetchSeq[exchange] !== seq) return;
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
        // 当 WS 未建立/降级时，让 REST 轮询报价也进入实时风控撮合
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
      renderTopBar();
      if (ui.tab === 'markets' && marketExchangeTab === exchange) renderMarketList();
      if (ui.exchange === exchange) {
        renderTradeHeader();
        renderTradeDock();
      }
    } catch (err) {
      if (marketFetchSeq[exchange] !== seq) return;
      marketErrors[exchange] = err?.code === 'GEO_BLOCKED_451'
        ? 'Binance 期货接口在当前网络地区返回 HTTP 451 受限。可在「复盘 → 设置」中填入免费 Cloudflare Worker 代理，或先切换 Hyperliquid / OKX 实盘数据。'
        : `行情加载失败：${err?.message || '请检查网络'}`;
      if (ui.tab === 'markets' && marketExchangeTab === exchange) renderMarketList();
    }
  }

  function renderMarketList() {
    document.querySelectorAll('#marketExSeg .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.ex === marketExchangeTab);
    });
    const favBtn = $('btnFilterFav');
    favBtn.classList.toggle('active', marketFavOnly);
    favBtn.setAttribute('aria-pressed', String(marketFavOnly));

    const alertEl = $('marketAlert');
    const err = marketErrors[marketExchangeTab];
    if (err) {
      alertEl.className = 'inline-alert warn-box';
      alertEl.innerHTML = `${escHtml(err)} ${
        marketExchangeTab === 'binance'
          ? '<button type="button" class="link-btn" data-jump-proxy="1">去配置代理 →</button>'
          : ''
      }`;
    } else {
      alertEl.className = 'inline-alert hidden';
      alertEl.textContent = '';
    }

    const q = String($('marketSearch')?.value || '').trim().toUpperCase();
    const raw = marketCatalog[marketExchangeTab] || [];
    const exInfo = C.EXCHANGES[marketExchangeTab];
    const items = raw.filter(m => {
      if (marketFavOnly && !isWatched(marketExchangeTab, m.symbol)) return false;
      if (!q) return true;
      return m.coin.toUpperCase().includes(q) || m.symbol.toUpperCase().includes(q);
    });

    const container = $('marketList');
    if (!items.length) {
      container.innerHTML = `<div class="empty-state"><span class="empty-ico">∅</span><span>${
        err ? '当前交易所暂无可用列表' : (marketFavOnly ? '该交易所还没有自选合约' : '没有匹配的永续合约')
      }</span></div>`;
      return;
    }

    const html = items.slice(0, 120).map(m => {
      const live = priceMap[C.marketKey(marketExchangeTab, m.symbol)] || m;
      const px = live.lastPx || m.lastPx;
      const chg = Number.isFinite(live.chg24hPct) ? live.chg24hPct : m.chg24hPct;
      const fnd = Number.isFinite(live.fundingRate) ? live.fundingRate : m.fundingRate;
      const watched = isWatched(marketExchangeTab, m.symbol);
      const selected = ui.exchange === marketExchangeTab && ui.symbol === m.symbol;
      return `
        <div class="market-row ${selected ? 'selected' : ''}" data-pick-ex="${escHtml(marketExchangeTab)}" data-pick-sym="${escHtml(m.symbol)}">
          <div class="mkt-left">
            <button type="button" class="fav-star ${watched ? 'on' : ''}" data-fav-ex="${escHtml(marketExchangeTab)}" data-fav-sym="${escHtml(m.symbol)}" aria-label="收藏">${watched ? '★' : '☆'}</button>
            <div class="mkt-name-col">
              <span class="mkt-coin">${escHtml(m.coin)}</span>
              <span class="mkt-sub num">${escHtml(m.symbol)} · ${fmtVolUsd(m.vol24hUsd)}</span>
            </div>
          </div>
          <div class="mkt-px-col num">
            <span class="mkt-px">${C.formatPrice(px)}</span>
            <span class="mkt-chg ${Number(chg) >= 0 ? 'up' : 'down'}">${fmtPct(chg, true)}</span>
          </div>
          <div class="mkt-fnd-col num">
            <span class="mkt-fnd ${Number(fnd) > 0 ? 'warn' : (Number(fnd) < 0 ? 'up' : 'muted')}">${fmtFunding(fnd)}</span>
            <span class="mkt-fnd-sub">/${exInfo.fundingHours}h</span>
          </div>
        </div>
      `;
    }).join('');
    container.innerHTML = html;
  }

  // ---- Tab 2: 交易与图表 ----
  async function selectMarket(exchange, symbol, switchToTrade = true) {
    const nextEx = C.EXCHANGE_IDS.includes(exchange) ? exchange : 'hyperliquid';
    const nextSym = String(symbol || 'BTC').trim().toUpperCase();
    const changed = nextEx !== ui.exchange || nextSym !== ui.symbol;
    ui.exchange = nextEx;
    ui.symbol = nextSym;
    marketExchangeTab = ui.exchange;
    Persist.saveUiPrefs(ui);

    if (changed) {
      // 切换品种时立即作废旧 K 线并取消旧点图选价，防止用上一品种的价格下单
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
    renderSymPosMini();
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
    $('chartLegend').textContent = `加载 ${C.EXCHANGES[ex]?.short || ex} ${C.displayCoin(ex, sym)} ${tf} K 线…`;
    renderTradeDock();

    try {
      const [bars, fundInfo] = await Promise.all([
        Hub.fetchCandles(ex, sym, tf, { ...apiOpts(), limit: 300 }),
        Hub.fetchCurrentFunding(ex, sym, apiOpts()).catch(() => null),
      ]);
      if (seq !== chartLoadSeq) return;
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
      renderSymPosMini();
      renderTradeDock();
      renderTopBar();

      if (!activeCandles.length) {
        overlay.classList.remove('hidden');
        overlay.innerHTML = '<span>该合约暂无 K 线数据</span>';
      }
    } catch (err) {
      if (seq !== chartLoadSeq) return;
      activeCandles = [];
      activeCandlesMeta = { exchange: ex, symbol: sym, tf, loaded: false };
      overlay.classList.remove('hidden');
      const msg = err?.code === 'GEO_BLOCKED_451'
        ? 'Binance 在当前地区返回 451 受限，请在「复盘 → 设置」填写 Cloudflare Worker 代理，或切换 Hyperliquid / OKX。'
        : `K 线加载失败：${err?.message || '请稍后重试'}`;
      overlay.innerHTML = `<div>${escHtml(msg)}</div><button type="button" class="action-btn primary" id="btnRetryChart" style="flex:0;min-width:110px">重新加载</button>`;
      $('btnRetryChart')?.addEventListener('click', () => loadActiveChart());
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
    el.innerHTML = `O ${C.formatPrice(bar.open)} H ${C.formatPrice(bar.high)} L ${C.formatPrice(bar.low)} <span class="${cls}">C ${C.formatPrice(bar.close)}</span> ${maHtml}`;
  }

  function renderTradeHeader() {
    const q = getQuote(ui.exchange, ui.symbol);
    const px = getCurrentPrice(ui.exchange, ui.symbol);
    const exInfo = C.EXCHANGES[ui.exchange];

    const pxEl = $('tradeLastPx');
    pxEl.textContent = px > 0 ? C.formatPrice(px) : '—';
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
      ? `资金费 ${fmtFunding(rate)}/${exInfo.fundingHours}h`
      : `资金费 —/${exInfo.fundingHours}h`;
    $('tradeFundingMeta').textContent = state.cfg.fundingEnabled ? fndStr : `${fndStr} (已关闭)`;
    $('tradeFeeMeta').textContent = `单边 ${C.effectiveFeeSlipBps(state.cfg, ui.exchange)} bps`;

    // MA20/60 乖离档位
    const bias = C.computeBiasSnapshot(activeCandles, ui.tf);
    const pill = $('tradeBiasPill');
    if (bias) {
      const lvlMap = { normal: '正常', l1: '偏高 L1', l2: '过热 L2', panic: '超跌' };
      const attrMap = { normal: 'normal', l1: 'l1', l2: 'l2', panic: 'rb' };
      pill.dataset.lvl = attrMap[bias.level] || 'normal';
      pill.textContent = `B20 ${fmtPct(bias.b20, true)} · ${lvlMap[bias.level] || '正常'}`;
    } else {
      pill.dataset.lvl = 'normal';
      pill.textContent = '乖离 —';
    }

    // 周期 & 叠加按钮激活状态
    document.querySelectorAll('#tfGroup .tf-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tf === ui.tf);
    });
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

  function renderSymPosMini() {
    const bar = $('symPosMini');
    const matching = state.positions.filter(p => p.exchange === ui.exchange && p.symbol === ui.symbol);
    if (!matching.length) {
      bar.classList.add('hidden');
      return;
    }
    const pos = matching[0];
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const upnl = C.posUnrealizedPnl(pos, px);
    const st = C.posBeState(pos, px, state.cfg);
    const rText = st.r != null ? C.formatR(st.r) : '无R';
    bar.classList.remove('hidden');
    bar.innerHTML = `
      <div class="sym-pos-info num">
        <span class="side-badge ${pos.side === '多' ? 'long' : 'short'}">${pos.side} ${pos.leverage}x</span>
        <span class="${upnl >= 0 ? 'up' : 'down'}" style="font-weight:700">${C.formatUsd(upnl, true)}</span>
        <span class="muted">(${escHtml(rText)})</span>
        ${st.protected ? '<span class="pill-tag be-ok">已保本</span>' : ''}
      </div>
      <div class="sym-pos-acts">
        ${st.canBe ? `<button type="button" class="mini-chip ${st.ready ? 'active' : ''}" data-mini-be="${pos.id}">🛡保本</button>` : ''}
        <button type="button" class="mini-chip" data-mini-close="${pos.id}">平仓</button>
      </div>
    `;
  }

  function renderTradeDock() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const hasPx = px > 0;
    const pxStr = hasPx ? C.formatPrice(px) : '等待报价';
    $('dockLongPx').textContent = pxStr;
    $('dockShortPx').textContent = pxStr;
    $('btnOpenLong').disabled = !hasPx;
    $('btnOpenShort').disabled = !hasPx;

    const beBtn = $('btnDockBe');
    const beSub = $('dockBeSub');
    const g = computeGlobalBeStatus();
    beBtn.classList.remove('can-be', 'be-ready');
    if (g.total === 0) {
      beBtn.disabled = true;
      beSub.textContent = '无持仓';
    } else if (g.canCount > 0) {
      beBtn.disabled = false;
      beBtn.classList.add(g.readyCount > 0 ? 'be-ready' : 'can-be');
      beSub.textContent = g.readyCount > 0 ? `${g.readyCount}笔≥1.5R!` : `可推 ${g.canCount} 笔`;
    } else if (g.protCount === g.total) {
      beBtn.disabled = true;
      beSub.textContent = '已全部保本';
    } else {
      beBtn.disabled = true;
      beSub.textContent = '待浮盈达标';
    }
  }

  // ---- Tab 3: 持仓管理 ----
  function renderPositionsTab() {
    const acct = C.accountSummary(state, priceMap);
    const totalFunding = state.positions.reduce((s, p) => s + (Number(p.fundingPnl) || 0), 0);
    const totalOpenFee = state.positions.reduce((s, p) => s + (Number(p.openFeePaid) || 0), 0);

    $('posAcctStrip').innerHTML = `
      <div class="stat-tile"><div class="stat-k">账户净值</div><div class="stat-v num">${C.formatUsd(acct.equity)}</div></div>
      <div class="stat-tile"><div class="stat-k">可用保证金</div><div class="stat-v num">${C.formatUsd(acct.cashBalance)}</div></div>
      <div class="stat-tile"><div class="stat-k">总浮盈亏</div><div class="stat-v num ${acct.unrealizedPnl >= 0 ? 'up' : 'down'}">${C.formatUsd(acct.unrealizedPnl, true)}</div></div>
      <div class="stat-tile"><div class="stat-k">占用保证金</div><div class="stat-v num">${C.formatUsd(acct.marginUsed)}</div></div>
      <div class="stat-tile"><div class="stat-k">有效杠杆</div><div class="stat-v num">${Number.isFinite(acct.effLeverage) ? acct.effLeverage.toFixed(2) + 'x' : '∞'}</div></div>
      <div class="stat-tile"><div class="stat-k">持仓费/资金费</div><div class="stat-v num">-${totalOpenFee.toFixed(2)} / ${totalFunding >= 0 ? '+' : ''}${totalFunding.toFixed(2)}</div></div>
    `;

    $('posCountLabel').textContent = `当前持仓 (${state.positions.length})`;
    const g = computeGlobalBeStatus();
    const gBtn = $('btnPosGlobalBe');
    gBtn.classList.remove('can-be', 'be-ready');
    if (g.canCount > 0) {
      gBtn.disabled = false;
      gBtn.classList.add(g.readyCount > 0 ? 'be-ready' : 'can-be');
      gBtn.textContent = g.readyCount > 0 ? `🛡 一键保本 (${g.readyCount}笔≥1.5R)` : `🛡 全部推保本 (${g.canCount})`;
    } else {
      gBtn.disabled = true;
      gBtn.textContent = g.total > 0 && g.protCount === g.total ? '🛡 已全部保本' : '🛡 全部推保本';
    }

    const listEl = $('posList');
    if (!state.positions.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <span class="empty-ico">▤</span>
          <span>当前没有模拟持仓</span>
          <button type="button" class="action-btn primary" id="btnGoTradeEmpty" style="flex:0;min-width:140px">去图表开单</button>
        </div>
      `;
      $('btnGoTradeEmpty')?.addEventListener('click', () => setTab('trade'));
      return;
    }

    listEl.innerHTML = state.positions.map(pos => {
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const avg = C.posAvgEntry(pos);
      const upnl = C.posUnrealizedPnl(pos, px);
      const roe = pos.cashMargin > 0 ? (upnl / pos.cashMargin) * 100 : 0;
      const st = C.posBeState(pos, px, state.cfg);
      const eps = C.calcPriceEps(st.bePrice || avg);
      const isLocked = st.protected && (pos.side === '空' ? pos.stop < st.bePrice - eps : pos.stop > st.bePrice + eps);
      const notional = C.posNotional(pos, px);
      const exShort = C.EXCHANGES[pos.exchange]?.short || pos.exchange;
      const tags = [
        ...(pos.tags?.market || []),
        ...(pos.tags?.entry || []),
      ];

      let beBtnText = '🛡 推保本';
      let beBtnCls = 'card-act card-act-be';
      let beDisabled = '';
      if (st.protected) {
        beBtnText = isLocked ? '🔒 已锁利' : '🛡 已保本';
        beDisabled = 'disabled';
      } else if (st.canBe) {
        beBtnCls += st.ready ? ' be-ready' : ' can-be';
        beBtnText = st.ready ? '🛡 推保本!' : '🛡 推保本';
      } else {
        beDisabled = 'disabled';
      }

      return `
        <article class="pos-card" data-pos-card="${pos.id}">
          <div class="pos-card-head">
            <button type="button" class="pos-title-wrap" data-jump-pos="${pos.id}">
              <span class="ex-pill">${escHtml(exShort)}</span>
              <span class="side-badge ${pos.side === '多' ? 'long' : 'short'}">${pos.side}</span>
              <span class="pos-coin">${escHtml(pos.coin)}</span>
              <span class="pos-lev num">${pos.leverage}x</span>
              ${st.protected ? `<span class="pill-tag be-ok">${isLocked ? '锁利保护' : '保本保护'}</span>` : ''}
            </button>
            <div class="pos-pnl-col num">
              <span class="pos-pnl-main ${upnl >= 0 ? 'up' : 'down'}">${C.formatUsd(upnl, true)}</span>
              <span class="pos-pnl-sub ${roe >= 0 ? 'up' : 'down'}">${fmtPct(roe, true)} · ${st.r != null ? C.formatR(st.r) : '无R'}</span>
            </div>
          </div>

          <div class="pos-grid num">
            <div class="pos-kv"><span class="pos-kv-k">持仓均价</span><span class="pos-kv-v">${C.formatPrice(avg)}</span></div>
            <div class="pos-kv"><span class="pos-kv-k">最新报价</span><span class="pos-kv-v">${C.formatPrice(px)}</span></div>
            <div class="pos-kv"><span class="pos-kv-k">预估强平</span><span class="pos-kv-v down">${pos.liqPrice > 0 ? C.formatPrice(pos.liqPrice) : '—'}</span></div>
            <div class="pos-kv"><span class="pos-kv-k">数量 / 名义</span><span class="pos-kv-v">${C.formatQty(pos.qty)} / ${notional.toFixed(0)}U</span></div>
            <div class="pos-kv"><span class="pos-kv-k">保证金 / 资金费</span><span class="pos-kv-v">${pos.cashMargin.toFixed(1)}U / <span class="${pos.fundingPnl >= 0 ? 'up' : 'down'}">${pos.fundingPnl >= 0 ? '+' : ''}${pos.fundingPnl.toFixed(2)}</span></span></div>
            <div class="pos-kv"><span class="pos-kv-k">止损 / 止盈</span><span class="pos-kv-v">${pos.stop ? C.formatPrice(pos.stop) : '—'} / ${pos.tp ? C.formatPrice(pos.tp) : '—'}</span></div>
          </div>

          ${(tags.length || pos.note || pos.maxR != null) ? `
            <div class="pos-tags-line">
              ${pos.maxR != null ? `<span class="pill-tag num">峰值 ${C.formatR(pos.maxR)}</span>` : ''}
              ${tags.map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')}
              ${pos.note ? `<span class="muted">${escHtml(pos.note)}</span>` : ''}
            </div>
          ` : ''}

          <div class="pos-actions">
            <button type="button" class="${beBtnCls}" data-act-be="${pos.id}" ${beDisabled}>${beBtnText}</button>
            <button type="button" class="card-act" data-act-lvl="${pos.id}">改损盈</button>
            <button type="button" class="card-act" data-act-add="${pos.id}">加仓</button>
            <button type="button" class="card-act card-act-close" data-act-close="${pos.id}">平仓</button>
          </div>
        </article>
      `;
    }).join('');
  }

  // ---- Tab 4: 复盘与设置 ----
  function buildEquitySvg(curve, initCap) {
    const pts = (Array.isArray(curve) && curve.length >= 2)
      ? curve
      : [{ ts: Date.now() - 1000, equity: initCap }, { ts: Date.now(), equity: initCap }];
    const vals = pts.map(p => Number(p.equity) || initCap);
    const minV = Math.min(...vals, initCap);
    const maxV = Math.max(...vals, initCap);
    const span = Math.max(1, maxV - minV);
    const W = 320, H = 116, padX = 8, padY = 12;
    const coords = pts.map((p, i) => {
      const x = padX + (i / Math.max(1, pts.length - 1)) * (W - padX * 2);
      const y = padY + (1 - ((Number(p.equity) || initCap) - minV) / span) * (H - padY * 2);
      return [x, y];
    });
    const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c[0].toFixed(1)},${c[1].toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${coords[coords.length - 1][0].toFixed(1)},${(H - padY).toFixed(1)} L${coords[0][0].toFixed(1)},${(H - padY).toFixed(1)} Z`;
    const baseY = padY + (1 - (initCap - minV) / span) * (H - padY * 2);
    const isUp = vals[vals.length - 1] >= initCap;
    const stroke = isUp ? 'var(--up)' : 'var(--down)';
    const fill = isUp ? 'rgba(16,185,129,0.16)' : 'rgba(244,63,94,0.16)';

    return `
      <svg class="eq-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="账户净值曲线">
        <line x1="${padX}" y1="${baseY.toFixed(1)}" x2="${W - padX}" y2="${baseY.toFixed(1)}" stroke="var(--border-strong)" stroke-dasharray="4 3" stroke-width="1" />
        <path d="${areaD}" fill="${fill}" />
        <path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
      </svg>
    `;
  }

  function renderAttrTable(title, rows) {
    if (!rows.length) {
      return `<div class="card"><div class="card-title">${escHtml(title)}</div><div class="muted" style="font-size:12px">暂无已平仓归因数据</div></div>`;
    }
    return `
      <div class="card">
        <div class="card-title">${escHtml(title)}</div>
        <table class="attr-table">
          <thead><tr><th>维度</th><th class="num">笔数</th><th class="num">胜率</th><th class="num">净盈亏</th></tr></thead>
          <tbody>
            ${rows.slice(0, 12).map(r => `
              <tr>
                <td>${escHtml(r.key)}</td>
                <td class="num">${r.count}</td>
                <td class="num">${r.winRate.toFixed(0)}%</td>
                <td class="num ${r.netPnl >= 0 ? 'up' : 'down'}" style="font-weight:700">${C.formatUsd(r.netPnl, true)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderReviewTab() {
    document.querySelectorAll('#reviewSubtabs .subtab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.sub === reviewSubtab);
    });
    ['stats', 'trades', 'funding', 'settings'].forEach(s => {
      $(`review-${s}`).classList.toggle('hidden', s !== reviewSubtab);
    });

    if (reviewSubtab === 'stats') {
      const st = C.computePerformanceStats(state, priceMap);
      const a = st.account;
      const pfText = st.profitFactor == null ? '—' : (Number.isFinite(st.profitFactor) ? st.profitFactor.toFixed(2) : '∞');
      $('review-stats').innerHTML = `
        <div class="card">
          <div class="card-title">
            <span>资金曲线</span>
            <span class="num ${a.totalPnl >= 0 ? 'up' : 'down'}">${C.formatUsd(a.totalPnl, true)} (${fmtPct(a.totalPnlPct, true)})</span>
          </div>
          ${buildEquitySvg(state.equityCurve, a.initialCapital)}
          <div class="kpi-grid num">
            <div class="kpi-box"><div class="kpi-label">总净值 / 初始本金</div><div class="kpi-val">${C.formatUsd(a.equity)} <span class="muted" style="font-size:11px">/ ${a.initialCapital}U</span></div></div>
            <div class="kpi-box"><div class="kpi-label">胜率 / 笔数</div><div class="kpi-val">${st.winRate != null ? st.winRate.toFixed(1) + '%' : '—'} <span class="muted" style="font-size:11px">(${st.winCount}/${st.tradeCount})</span></div></div>
            <div class="kpi-box"><div class="kpi-label">盈亏比 / 最大回撤</div><div class="kpi-val">${pfText} <span class="down" style="font-size:11px">-${st.maxDrawdownPct.toFixed(2)}%</span></div></div>
            <div class="kpi-box"><div class="kpi-label">期望 R / 均值峰值 R</div><div class="kpi-val">${st.avgR != null ? C.formatR(st.avgR) : '—'} <span class="muted" style="font-size:11px">/ ${st.avgMaxR != null ? C.formatR(st.avgMaxR) : '—'}</span></div></div>
            <div class="kpi-box"><div class="kpi-label">累计手续费+滑点</div><div class="kpi-val down">-${st.sumFees.toFixed(2)}U</div></div>
            <div class="kpi-box"><div class="kpi-label">累计资金费净额</div><div class="kpi-val ${st.sumFunding >= 0 ? 'up' : 'down'}">${C.formatUsd(st.sumFunding, true)}</div></div>
          </div>
          <div class="btn-row">
            <button type="button" class="action-btn primary" id="btnExportCsvQuick">导出成交 CSV</button>
            <button type="button" class="action-btn" id="btnExportJsonQuick">导出 JSON 备份</button>
          </div>
        </div>
        ${renderAttrTable('按开单逻辑标签归因', st.byLogic)}
        ${renderAttrTable('按交易所归因', st.byExchange.map(x => ({ ...x, key: C.EXCHANGES[x.key]?.name || x.key })))}
        ${renderAttrTable('按品种归因', st.bySymbol)}
      `;
      $('btnExportCsvQuick')?.addEventListener('click', handleExportCsv);
      $('btnExportJsonQuick')?.addEventListener('click', handleExportJson);
      return;
    }

    if (reviewSubtab === 'trades') {
      const trades = state.trades || [];
      if (!trades.length) {
        $('review-trades').innerHTML = '<div class="empty-state"><span class="empty-ico">◎</span><span>暂无已平仓成交流水</span></div>';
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
              ${tr.reconciledOffline ? '<span class="pill-tag offline-tag">离屏补算</span>' : ''}
            </div>
            <div class="pos-pnl-col num">
              <span class="pos-pnl-main ${tr.netPnl >= 0 ? 'up' : 'down'}">${C.formatUsd(tr.netPnl, true)}</span>
              <span class="pos-pnl-sub muted">${tr.rMult != null ? C.formatR(tr.rMult) : '—'} · 峰值 ${tr.maxR != null ? C.formatR(tr.maxR) : '—'}</span>
            </div>
          </div>
          <div class="pos-grid num">
            <div class="pos-kv"><span class="pos-kv-k">均价 → 离场</span><span class="pos-kv-v">${C.formatPrice(tr.avgEntry)} → ${C.formatPrice(tr.exitPrice)}</span></div>
            <div class="pos-kv"><span class="pos-kv-k">摩擦费 / 资金费</span><span class="pos-kv-v">-${Number(tr.totalFee).toFixed(2)} / ${tr.fundingPnl >= 0 ? '+' : ''}${Number(tr.fundingPnl).toFixed(2)}</span></div>
            <div class="pos-kv"><span class="pos-kv-k">持仓时长</span><span class="pos-kv-v">${fmtHold(tr.holdMin)} · ${fmtTimeShort(tr.closedAt)}</span></div>
          </div>
          <div class="pos-tags-line">
            <span class="pill-tag">${escHtml(tr.exitReason)}</span>
            ${(tr.tags?.market || []).map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')}
            ${(tr.tags?.entry || []).map(t => `<span class="pill-tag">${escHtml(t)}</span>`).join('')}
            ${tr.note ? `<span class="muted">${escHtml(tr.note)}</span>` : ''}
            ${tr.exitLogic ? `<span class="muted">离场: ${escHtml(tr.exitLogic)}</span>` : ''}
          </div>
        </div>
      `).join('');
      return;
    }

    if (reviewSubtab === 'funding') {
      const rows = state.fundingLedger || [];
      if (!rows.length) {
        $('review-funding').innerHTML = '<div class="empty-state"><span class="empty-ico">⏱</span><span>暂无资金费率结算记录<br/>持仓跨过 Hyperliquid 整点或 OKX/Binance 8小时结算点后自动记账</span></div>';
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
                  <td class="num ${f.cashFlow >= 0 ? 'up' : 'down'}" style="font-weight:700">${C.formatUsd(f.cashFlow, true)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
      return;
    }

    // settings
    const cfg = state.cfg;
    $('review-settings').innerHTML = `
      <div class="card">
        <div class="card-title"><span>初始模拟本金与账本重置</span><span class="num muted">当前设定 ${cfg.initialCapital}U</span></div>
        <div class="form-block">
          <label class="form-label" for="setInitCap">初始交易金额 (USDT)</label>
          <input type="number" id="setInitCap" class="field-input num" min="100" max="100000000" step="100" value="${cfg.initialCapital}" />
          <div class="chip-row" id="initCapPresets">
            <button type="button" class="mini-chip" data-cap="1000">1,000U</button>
            <button type="button" class="mini-chip" data-cap="5000">5,000U</button>
            <button type="button" class="mini-chip" data-cap="10000">10,000U</button>
            <button type="button" class="mini-chip" data-cap="50000">50,000U</button>
          </div>
        </div>
        <button type="button" class="action-btn danger ${resetArmed ? 'armed' : ''}" id="btnResetAccount">
          ${resetArmed ? '⚠ 再次点击确认清空持仓与战绩并重置本金' : '应用新本金并重置模拟账本'}
        </button>
      </div>

      <div class="card">
        <div class="card-title"><span>综合单边费率（手续费 + 滑点）</span><span class="muted" style="font-size:11px">1 bps = 0.01%</span></div>
        <div class="setting-row">
          <div class="setting-text">
            <span class="setting-title">使用统一综合费率</span>
            <span class="setting-desc">开启后三家交易所统一按下方全局 bps 扣费</span>
          </div>
          <label class="switch">
            <input type="checkbox" id="setUseGlobalFee" ${cfg.useGlobalFeeSlip ? 'checked' : ''} />
            <span class="switch-slider"></span>
          </label>
        </div>
        <div class="form-block ${cfg.useGlobalFeeSlip ? '' : 'hidden'}" id="globalFeeWrap">
          <label class="form-label" for="setGlobalFee">全局单边综合费率 (bps，如 8 = 0.08%)</label>
          <input type="number" id="setGlobalFee" class="field-input num" min="0" max="100" step="0.5" value="${cfg.globalFeeSlipBps}" />
        </div>
        <div class="fee-grid ${cfg.useGlobalFeeSlip ? 'hidden' : ''}" id="perExFeeWrap">
          <div class="form-block">
            <label class="form-label" for="setFeeHL">HL (bps)</label>
            <input type="number" id="setFeeHL" class="field-input num" min="0" max="100" step="0.5" value="${cfg.feeSlipBps.hyperliquid}" />
          </div>
          <div class="form-block">
            <label class="form-label" for="setFeeOKX">OKX (bps)</label>
            <input type="number" id="setFeeOKX" class="field-input num" min="0" max="100" step="0.5" value="${cfg.feeSlipBps.okx}" />
          </div>
          <div class="form-block">
            <label class="form-label" for="setFeeBN">BN (bps)</label>
            <input type="number" id="setFeeBN" class="field-input num" min="0" max="100" step="0.5" value="${cfg.feeSlipBps.binance}" />
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>撮合、保本与图表偏好</span></div>
        <div class="setting-row">
          <div class="setting-text">
            <span class="setting-title">自动资金费率结算</span>
            <span class="setting-desc">Hyperliquid 按小时、OKX/Binance 按 8h 真实历史费率补算</span>
          </div>
          <label class="switch">
            <input type="checkbox" id="setFundingOn" ${cfg.fundingEnabled ? 'checked' : ''} />
            <span class="switch-slider"></span>
          </label>
        </div>
        <div class="setting-row">
          <div class="setting-text">
            <span class="setting-title">推保本覆盖往返手续费</span>
            <span class="setting-desc">开启：净盈亏≈0 真保本；关闭：严格等于开仓均价</span>
          </div>
          <label class="switch">
            <input type="checkbox" id="setBeCoverFees" ${cfg.beCoverFees ? 'checked' : ''} />
            <span class="switch-slider"></span>
          </label>
        </div>
        <div class="form-block">
          <label class="form-label" for="setMaPeriods">均线周期（逗号分隔）</label>
          <input type="text" id="setMaPeriods" class="field-input num" value="${escHtml(cfg.maPeriods)}" placeholder="20,60,120" />
        </div>
        <div class="form-block">
          <label class="form-label" for="setProxyUrl">可选 CORS 代理地址（用于解决 Binance HTTP 451）</label>
          <input type="url" id="setProxyUrl" class="field-input" value="${escHtml(cfg.proxyBaseUrl)}" placeholder="https://your-worker.workers.dev" />
          <span class="form-hint">支持仓库内置 tools/cf-proxy-worker.js，留空则直连官方接口</span>
        </div>
        <button type="button" class="action-btn primary" id="btnSaveSettings">保存设置</button>
      </div>

      <div class="card">
        <div class="card-title"><span>数据备份与导出</span></div>
        <div class="btn-row">
          <button type="button" class="action-btn" id="btnExportCsvSet">导出 CSV</button>
          <button type="button" class="action-btn" id="btnExportJsonSet">导出 JSON</button>
          <button type="button" class="action-btn" id="btnImportJsonSet">导入恢复</button>
        </div>
        <button type="button" class="action-btn" id="btnManualReconcile">立即拉取历史 K 线并补算持仓</button>
      </div>
    `;

    $('initCapPresets')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-cap]');
      if (!btn) return;
      $('setInitCap').value = btn.dataset.cap;
    });
    $('setUseGlobalFee')?.addEventListener('change', e => {
      const on = e.target.checked;
      $('globalFeeWrap').classList.toggle('hidden', !on);
      $('perExFeeWrap').classList.toggle('hidden', on);
    });
    $('btnSaveSettings')?.addEventListener('click', handleSaveSettings);
    $('btnResetAccount')?.addEventListener('click', handleResetAccountClick);
    $('btnExportCsvSet')?.addEventListener('click', handleExportCsv);
    $('btnExportJsonSet')?.addEventListener('click', handleExportJson);
    $('btnImportJsonSet')?.addEventListener('click', () => $('importJsonInput')?.click());
    $('btnManualReconcile')?.addEventListener('click', async () => {
      showToast('正在向交易所拉取 1m K 线与资金费补算…');
      const res = await reconcileAllPositions(true);
      if (!res.triggered && !res.fundingCount) showToast('所有持仓已与最新实盘行情对齐');
    });
  }

  function handleSaveSettings() {
    const nextCfg = C.normalizeCfg({
      ...state.cfg,
      useGlobalFeeSlip: !!$('setUseGlobalFee')?.checked,
      globalFeeSlipBps: Number($('setGlobalFee')?.value),
      feeSlipBps: {
        hyperliquid: Number($('setFeeHL')?.value),
        okx: Number($('setFeeOKX')?.value),
        binance: Number($('setFeeBN')?.value),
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
    renderTradeHeader();
    renderTradeDock();
    showToast('设置已保存');
  }

  function handleResetAccountClick() {
    const cap = Number($('setInitCap')?.value);
    if (!Number.isFinite(cap) || cap < 100) {
      showToast('初始金额须在 100U 以上');
      return;
    }
    const btn = $('btnResetAccount');
    if (!resetArmed) {
      resetArmed = true;
      if (btn) {
        btn.classList.add('armed');
        btn.textContent = `⚠ 再次点击确认清空战绩并重置为 ${C.formatUsd(cap)}`;
      }
      clearTimeout(resetArmTimer);
      resetArmTimer = setTimeout(() => {
        resetArmed = false;
        const b = $('btnResetAccount');
        if (b) {
          b.classList.remove('armed');
          b.textContent = '应用新本金并重置模拟账本';
        }
      }, 5000);
      return;
    }
    clearTimeout(resetArmTimer);
    resetArmed = false;
    accountEpoch++;
    offlineGapMarkets.clear();
    reconcilingMarkets.clear();
    state = C.resetAccountState(state, { initialCapital: cap });
    Persist.saveState(state);
    closeAllSheets();
    syncChartPositionLines();
    syncSubscriptions();
    renderAllVisible();
    showToast(`模拟账本已重置为 ${C.formatUsd(cap)}`);
  }

  // ---- 抽屉开关 ----
  function openSheet(id) {
    closeAllSheets(false);
    activeSheet = id;
    $('sheetBackdrop').classList.remove('hidden');
    $(id)?.classList.remove('hidden');
  }

  function closeAllSheets(clearPick = true) {
    activeSheet = null;
    $('sheetBackdrop').classList.add('hidden');
    ['sheetOrder', 'sheetLevels', 'sheetAdd', 'sheetClose'].forEach(id => {
      $(id)?.classList.add('hidden');
    });
    if (clearPick && orderDraft.pickingFor) cancelPricePick();
  }

  // ---- 抽屉 1: 开仓流程（以损定仓 + 保证金开仓 + 开单逻辑标签） ----
  function openOrderSheet(side = '多', keepDraft = false) {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    if (!(px > 0)) {
      showToast('正在等待当前合约实时报价，请稍后再试');
      return;
    }
    orderDraft.side = side === '空' ? '空' : '多';
    if (!keepDraft) {
      orderDraft.mode = ui.orderMode || 'risk';
      orderDraft.riskUnit = state.cfg.defaultRiskMode || 'pct';
      $('ordLevInput').value = String(state.cfg.defaultLeverage || 5);
      $('ordRiskInput').value = String(orderDraft.riskUnit === 'usd' ? state.cfg.defaultRiskUsd : state.cfg.defaultRiskPct);
      // 默认预填 2% 止损位，方便用户单手直接微调或点图选价
      const defStop = orderDraft.side === '多' ? px * 0.98 : px * 1.02;
      $('ordStopInput').value = String(C.roundSig(defStop, 7));
      $('ordMarginStopInput').value = '';
      $('ordTpInput').value = '';
      $('ordNoteInput').value = '';
      const acct = C.accountSummary(state, priceMap);
      $('ordMarginInput').value = String(Math.max(10, Math.round(acct.cashBalance * 0.1)));

      // MA120 自动判定行情环境标签（仅当 K 线属于当前合约时判定）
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

  function syncOrderSheetUi() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    const exInfo = C.EXCHANGES[ui.exchange];
    $('orderSheetTitle').textContent = `${exInfo.short} · ${C.displayCoin(ui.exchange, ui.symbol)} 市价开仓`;
    $('orderLivePx').textContent = px > 0 ? C.formatPrice(px) : '等待报价';
    const chartReady = activeCandlesMatch(ui.exchange, ui.symbol);
    $('btnPickStopOnChart').disabled = !chartReady;
    $('btnPickMarginStop').disabled = !chartReady;

    $('ordSideLong').classList.toggle('active', orderDraft.side === '多');
    $('ordSideShort').classList.toggle('active', orderDraft.side === '空');
    $('ordModeRisk').classList.toggle('active', orderDraft.mode === 'risk');
    $('ordModeMargin').classList.toggle('active', orderDraft.mode === 'margin');
    $('ordRiskSection').classList.toggle('hidden', orderDraft.mode !== 'risk');
    $('ordMarginSection').classList.toggle('hidden', orderDraft.mode !== 'margin');

    $('ordRiskUnitPct').classList.toggle('active', orderDraft.riskUnit === 'pct');
    $('ordRiskUnitUsd').classList.toggle('active', orderDraft.riskUnit === 'usd');

    const acct = C.accountSummary(state, priceMap);
    $('ordAvailCashHint').textContent = `可用 ${C.formatUsd(acct.cashBalance)}`;

    // 杠杆高亮
    const lev = Number($('ordLevInput').value) || state.cfg.defaultLeverage;
    $('ordLevHint').textContent = `上限 ${exInfo.maxLevCap}x · 单边费 ${C.effectiveFeeSlipBps(state.cfg, ui.exchange)} bps`;
    document.querySelectorAll('#ordLevChips .mini-chip').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.lev) === lev);
    });

    // 风险快捷芯片
    const riskChips = orderDraft.riskUnit === 'pct'
      ? [{ v: 0.5, l: '0.5%' }, { v: 1, l: '1%' }, { v: 2, l: '2%' }, { v: 3, l: '3%' }]
      : [{ v: 25, l: '25U' }, { v: 50, l: '50U' }, { v: 100, l: '100U' }, { v: 200, l: '200U' }];
    const curRiskVal = Number($('ordRiskInput').value);
    $('ordRiskChips').innerHTML = riskChips.map(c =>
      `<button type="button" class="mini-chip ${curRiskVal === c.v ? 'active' : ''}" data-rval="${c.v}">${c.l}</button>`
    ).join('');

    // 标签云
    $('ordMarketTags').innerHTML = MARKET_TAGS.map(t =>
      `<button type="button" class="tag-btn ${orderDraft.selectedMarketTags.has(t) ? 'active' : ''}" data-mtag="${escHtml(t)}">${escHtml(t)}</button>`
    ).join('');
    $('ordEntryTags').innerHTML = ENTRY_TAGS.map(t =>
      `<button type="button" class="tag-btn ${orderDraft.selectedEntryTags.has(t) ? 'active' : ''}" data-etag="${escHtml(t)}">${escHtml(t)}</button>`
    ).join('');

    const subBtn = $('btnConfirmOrder');
    subBtn.className = `submit-btn ${orderDraft.side === '多' ? 'submit-long' : 'submit-short'}`;
    subBtn.textContent = orderDraft.side === '多' ? '确认市价做多' : '确认市价做空';

    updateOrderPreview();
  }

  function calcCurrentOrderPlan() {
    const px = getTradablePrice(ui.exchange, ui.symbol);
    if (!(px > 0)) return { ok: false, error: '当前合约实时报价尚未就绪' };
    const acct = C.accountSummary(state, priceMap);
    const lev = Math.max(1, Math.min(C.EXCHANGES[ui.exchange].maxLevCap, Number($('ordLevInput').value) || 5));
    const feeRate = C.effectiveFeeRate(state.cfg, ui.exchange);

    if (orderDraft.mode === 'risk') {
      return C.calcRiskSizedOrder({
        equity: acct.equity,
        cashAvailable: state.cashBalance,
        side: orderDraft.side,
        entryPrice: px,
        stopPrice: Number($('ordStopInput').value),
        leverage: lev,
        feeSlipRate: feeRate,
        riskMode: orderDraft.riskUnit,
        riskValue: Number($('ordRiskInput').value),
        mmr: state.cfg.mmr,
      });
    }
    const rawStop = $('ordMarginStopInput').value.trim();
    return C.calcMarginSizedOrder({
      equity: acct.equity,
      cashAvailable: state.cashBalance,
      side: orderDraft.side,
      entryPrice: px,
      stopPrice: rawStop ? Number(rawStop) : null,
      margin: Number($('ordMarginInput').value),
      leverage: lev,
      feeSlipRate: feeRate,
      mmr: state.cfg.mmr,
    });
  }

  function updateOrderPreview() {
    const box = $('ordPreviewBox');
    const btn = $('btnConfirmOrder');
    const plan = calcCurrentOrderPlan();

    if (!plan.ok) {
      box.innerHTML = `<div class="down" style="font-weight:700">${escHtml(plan.error || '请完善下单参数')}</div>`;
      btn.disabled = true;
      return;
    }
    btn.disabled = false;

    const warns = [];
    if (plan.liqBeforeStop) {
      warns.push('<div class="inline-alert">⚠ 预估强平价将早于止损价触发，请降低杠杆或收窄止损距离！</div>');
    }
    if (plan.cappedByCash) {
      warns.push('<div class="inline-alert warn-box">提示：受当前可用余额限制，已按最大可开仓位自动截断。</div>');
    }

    box.innerHTML = `
      <div class="preview-grid num">
        <div class="preview-kv"><span class="preview-k">开仓数量</span><span class="preview-v">${C.formatQty(plan.qty)} ${escHtml(C.displayCoin(ui.exchange, ui.symbol))}</span></div>
        <div class="preview-kv"><span class="preview-k">名义价值</span><span class="preview-v">${C.formatUsd(plan.notional)}</span></div>
        <div class="preview-kv"><span class="preview-k">占用保证金</span><span class="preview-v">${C.formatUsd(plan.margin)}</span></div>
        <div class="preview-kv"><span class="preview-k">开仓摩擦费</span><span class="preview-v warn">${plan.openFee.toFixed(2)}U</span></div>
        <div class="preview-kv"><span class="preview-k">触损预计总亏</span><span class="preview-v down">${plan.estLossAtStop != null ? `-${plan.estLossAtStop.toFixed(2)}U (${plan.estRiskPct}%)` : '未设止损'}</span></div>
        <div class="preview-kv"><span class="preview-k">预估强平价</span><span class="preview-v down">${plan.estLiqPrice > 0 ? C.formatPrice(plan.estLiqPrice) : '—'}</span></div>
      </div>
      ${warns.join('')}
    `;
  }

  function startPricePick(target) {
    if (!activeCandlesMatch(ui.exchange, ui.symbol)) {
      showToast('当前合约 K 线尚未加载完成，暂不可点图选价');
      return;
    }
    orderDraft.pickingFor = target;
    closeAllSheets(false);
    $('pickBannerText').textContent = `点击 K 线图任意价格位，设为【${orderDraft.side}单】止损价`;
    $('pickBanner').classList.remove('hidden');
    chartCtrl?.startPricePick(price => {
      $('pickBanner').classList.add('hidden');
      const forTarget = orderDraft.pickingFor;
      orderDraft.pickingFor = null;
      if (forTarget === 'margin') $('ordMarginStopInput').value = String(price);
      else $('ordStopInput').value = String(price);
      openOrderSheet(orderDraft.side, true);
      showToast(`已选取止损价 ${C.formatPrice(price)}`);
    });
  }

  function cancelPricePick() {
    orderDraft.pickingFor = null;
    $('pickBanner').classList.add('hidden');
    chartCtrl?.cancelPricePick();
  }

  function handleConfirmOrder() {
    const plan = calcCurrentOrderPlan();
    if (!plan.ok) {
      showToast(plan.error || '参数无效');
      return;
    }
    const rawTp = $('ordTpInput').value.trim();
    const tp = rawTp ? Number(rawTp) : null;
    const marketTags = [...orderDraft.selectedMarketTags];
    const entryTags = [...orderDraft.selectedEntryTags];
    const note = $('ordNoteInput').value.trim();
    const logic = [...marketTags, ...entryTags].join(' · ') || note || (orderDraft.mode === 'risk' ? '以损定仓' : '市价开仓');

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
      tp,
      logic,
      note,
      tags: { market: marketTags, entry: entryTags },
      ts: Date.now(),
    });
    if (!res.ok) {
      showToast(res.error || '开仓失败');
      return;
    }
    state = res.state;
    ui.orderMode = orderDraft.mode;
    Persist.saveUiPrefs(ui);
    Persist.saveState(state);
    chartCtrl?.clearPickLine();
    closeAllSheets();
    syncSubscriptions();
    syncChartPositionLines();
    renderAllVisible();
    showToast(`已开${orderDraft.side} ${res.position.coin} ${res.position.leverage}x · 保证金 ${res.position.cashMargin.toFixed(1)}U`);
  }

  // ---- 一键推保本（单笔 & 全局） ----
  function handlePushSingleBe(posId) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const res = C.pushPosBreakeven(state, posId, px);
    if (!res.ok) {
      if (res.reason === 'already_protected') showToast(`${pos.coin} 已处于保本/锁利保护`);
      else showToast(`${pos.coin} 当前浮盈尚未越过保本位`);
      return;
    }
    state = res.state;
    Persist.saveState(state);
    syncChartPositionLines();
    renderAllVisible();
    showToast(`🛡 ${pos.coin} 止损已推至保本位 ${C.formatPrice(res.position.stop)}`);
  }

  function handlePushAllBe() {
    const res = C.pushAllBreakeven(state, priceMap);
    if (!res.ok) {
      showToast('当前没有满足浮盈条件且未保本的持仓');
      return;
    }
    state = res.state;
    Persist.saveState(state);
    syncChartPositionLines();
    renderAllVisible();
    const names = res.pushed.map(p => `${p.coin}@${C.formatPrice(p.bePrice)}`).join('、');
    showToast(`🛡 已推保本 ${res.pushed.length} 笔：${names}`, 3200);
  }

  // ---- 抽屉 2/3/4 实时报价元数据刷新（绝不覆写用户输入草稿；若持仓已平仓则自动收起并提示） ----
  function renderLevelsMeta(pos) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const st = C.posBeState(pos, px, state.cfg);
    $('levelsPosMeta').innerHTML = `
      <div class="preview-grid num">
        <div class="preview-kv"><span class="preview-k">合约</span><span class="preview-v">${escHtml(pos.coin)} (${pos.side} ${pos.leverage}x)</span></div>
        <div class="preview-kv"><span class="preview-k">均价 / 现价</span><span class="preview-v">${C.formatPrice(C.posAvgEntry(pos))} / ${C.formatPrice(px)}</span></div>
        <div class="preview-kv"><span class="preview-k">保本参考价</span><span class="preview-v up">${C.formatPrice(st.bePrice)}</span></div>
        <div class="preview-kv"><span class="preview-k">当前 R</span><span class="preview-v">${st.r != null ? C.formatR(st.r) : '—'}</span></div>
      </div>
    `;
  }

  function renderAddMeta(pos) {
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const bd = C.addBudgetForPosition(pos, px);
    $('addModeFloat').classList.toggle('active', addDraft.mode === 'float');
    $('addModeCash').classList.toggle('active', addDraft.mode === 'cash');
    $('addPosMeta').innerHTML = `
      <div class="preview-grid num">
        <div class="preview-kv"><span class="preview-k">持仓</span><span class="preview-v">${escHtml(pos.coin)} ${pos.side} ${pos.leverage}x</span></div>
        <div class="preview-kv"><span class="preview-k">现价 / 均价</span><span class="preview-v">${C.formatPrice(px)} / ${C.formatPrice(C.posAvgEntry(pos))}</span></div>
        <div class="preview-kv"><span class="preview-k">可用浮盈额度</span><span class="preview-v up">${C.formatUsd(bd.avail)}</span></div>
        <div class="preview-kv"><span class="preview-k">账户可用现金</span><span class="preview-v">${C.formatUsd(state.cashBalance)}</span></div>
      </div>
    `;
    const budget = addDraft.mode === 'float' ? bd.avail : state.cashBalance;
    $('addBudgetHint').textContent = `上限 ${C.formatUsd(budget)}`;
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
        <div class="preview-kv"><span class="preview-k">市价 / 均价</span><span class="preview-v">${C.formatPrice(px)} / ${C.formatPrice(C.posAvgEntry(pos))}</span></div>
        <div class="preview-kv"><span class="preview-k">预计净盈亏</span><span class="preview-v ${estNet >= 0 ? 'up' : 'down'}">${C.formatUsd(estNet, true)}</span></div>
        <div class="preview-kv"><span class="preview-k">平仓费 / 当前R</span><span class="preview-v">-${estCloseFee.toFixed(2)}U / ${r != null ? C.formatR(r) : '—'}</span></div>
      </div>
    `;
  }

  function refreshOpenPositionSheet() {
    if (!activeSheet || activeSheet === 'sheetOrder') return;
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已平仓或触发离场，操作面板已自动关闭');
      return;
    }
    if (activeSheet === 'sheetLevels') renderLevelsMeta(pos);
    else if (activeSheet === 'sheetAdd') renderAddMeta(pos);
    else if (activeSheet === 'sheetClose') renderCloseMeta(pos);
  }

  // ---- 抽屉 2: 改损盈 ----
  function openLevelsSheet(posId) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    sheetPosId = posId;
    renderLevelsMeta(pos);
    $('lvlStopInput').value = pos.stop != null ? String(pos.stop) : '';
    $('lvlTpInput').value = pos.tp != null ? String(pos.tp) : '';
    $('levelsErr').classList.add('hidden');
    openSheet('sheetLevels');
  }

  function handleSaveLevels() {
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已不存在，无法修改止损/止盈');
      return;
    }
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const res = C.updatePositionLevels(state, sheetPosId, {
      stop: $('lvlStopInput').value.trim(),
      tp: $('lvlTpInput').value.trim(),
      curPrice: px,
    });
    if (!res.ok) {
      $('levelsErr').textContent = res.error;
      $('levelsErr').classList.remove('hidden');
      return;
    }
    state = res.state;
    Persist.saveState(state);
    closeAllSheets();
    syncChartPositionLines();
    renderAllVisible();
    showToast(`已更新 ${pos.coin} 止损 / 止盈`);
  }

  // ---- 抽屉 3: 加仓 ----
  function openAddSheet(posId) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    sheetPosId = posId;
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const bd = C.addBudgetForPosition(pos, px);
    addDraft.mode = bd.avail > 1 ? 'float' : 'cash';
    syncAddSheetUi();
    openSheet('sheetAdd');
  }

  function syncAddSheetUi() {
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) return;
    const budget = renderAddMeta(pos);
    $('addMarginInput').value = budget > 0 ? String(Math.max(1, Math.floor(budget * 0.5 * 100) / 100)) : '';
    $('addErr').classList.add('hidden');
  }

  function handleConfirmAdd() {
    const pos = state.positions.find(p => p.id === sheetPosId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已平仓，无法继续加仓');
      return;
    }
    const px = getCurrentPrice(pos.exchange, pos.symbol);
    const res = C.addToPosition(state, sheetPosId, {
      fillPrice: px,
      addMargin: Number($('addMarginInput').value),
      useFloatProfit: addDraft.mode === 'float',
      logic: $('addNoteInput').value.trim() || (addDraft.mode === 'float' ? '浮盈加仓' : '现金加仓'),
      ts: Date.now(),
    });
    if (!res.ok) {
      $('addErr').textContent = res.error;
      $('addErr').classList.remove('hidden');
      return;
    }
    state = res.state;
    Persist.saveState(state);
    closeAllSheets();
    syncChartPositionLines();
    renderAllVisible();
    showToast(`已为 ${pos.coin} 加仓，新均价 ${C.formatPrice(res.position.avgEntry)}`);
  }

  // ---- 抽屉 4: 平仓 ----
  function openCloseSheet(posId) {
    const pos = state.positions.find(p => p.id === posId);
    if (!pos) return;
    sheetPosId = posId;
    closeDraft = { ratio: 1, reason: '手动平仓' };
    $('closeNoteInput').value = '';
    $('closeErr').classList.add('hidden');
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
    $('btnConfirmClose').textContent = closeDraft.ratio >= 0.999 ? '确认全部市价平仓' : `确认平仓 ${Math.round(closeDraft.ratio * 100)}%`;
  }

  async function handleConfirmClose() {
    const targetId = sheetPosId;
    let pos = state.positions.find(p => p.id === targetId);
    if (!pos) {
      closeAllSheets();
      showToast('该持仓已平仓或触发离场');
      return;
    }
    const targetUid = pos.uid;
    const runEpoch = accountEpoch;
    const now = Date.now();
    const closeBtn = $('btnConfirmClose');
    if (closeBtn) closeBtn.disabled = true;

    try {
      // 平仓前若已跨越资金费结算点且未结算，尝试拉取真实资金费先行入账；网络失败则由 closePosition 自动入 pendingFunding 兜底
      const lastF = pos.lastFundedTs || pos.openedAt || 0;
      if (state.cfg.fundingEnabled && C.hasUnsettledFundingBoundary(pos.exchange, lastF, now)) {
        try {
          const evs = await Hub.fetchFundingHistory(pos.exchange, pos.symbol, lastF, now, { ...apiOpts(), timeoutMs: 3500 });
          if (accountEpoch !== runEpoch) return;
          const liveNow = state.positions.find(p => p.uid === targetUid);
          if (!liveNow) {
            closeAllSheets();
            showToast('该持仓已在等待期间自动平仓');
            return;
          }
          if (evs.length) {
            const rec = C.reconcilePositionOnBars(state, liveNow.id, [], evs, state.cfg, { nowMs: now });
            if (rec.fundingCount > 0) state = rec.state;
          }
        } catch {
          // 离线或超时交由 pendingFunding 延迟补算
        }
      }

      pos = state.positions.find(p => p.uid === targetUid);
      if (!pos) {
        closeAllSheets();
        showToast('该持仓已平仓或触发离场');
        return;
      }
      const px = getCurrentPrice(pos.exchange, pos.symbol);
      const res = C.closePosition(state, pos.id, {
        fillPrice: px,
        ratio: closeDraft.ratio,
        reason: closeDraft.reason,
        exitLogic: $('closeNoteInput').value.trim(),
        ts: Date.now(),
      });
      if (!res.ok) {
        $('closeErr').textContent = res.error;
        $('closeErr').classList.remove('hidden');
        return;
      }
      state = res.state;
      Persist.saveState(state);
      closeAllSheets();
      syncSubscriptions();
      syncChartPositionLines();
      renderAllVisible();
      showToast(`已平仓 ${res.trade.coin} · 净盈亏 ${C.formatUsd(res.trade.netPnl, true)}`);
    } finally {
      if (closeBtn) closeBtn.disabled = false;
    }
  }

  // ---- 导出 / 导入 ----
  async function handleExportCsv() {
    if (!state.trades.length) {
      showToast('暂无已平仓交易记录可导出');
      return;
    }
    const csv = C.buildTradesCsv(state.trades);
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await Persist.exportFile(`perpsim-trades-${stamp}.csv`, csv, 'text/csv;charset=utf-8');
    if (res.ok) showToast(`已导出 ${state.trades.length} 笔成交明细 CSV`);
    else if (!res.cancelled) showToast(res.error || '导出失败');
  }

  async function handleExportJson() {
    const json = Persist.buildJsonBackup(state);
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await Persist.exportFile(`perpsim-backup-${stamp}.json`, json, 'application/json;charset=utf-8');
    if (res.ok) showToast('已导出账本 JSON 备份');
    else if (!res.cancelled) showToast(res.error || '导出失败');
  }

  function handleImportJsonFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const parsed = Persist.parseJsonBackup(reader.result);
      if (!parsed.ok) {
        showToast(parsed.error || '备份文件无效');
        return;
      }
      accountEpoch++;
      offlineGapMarkets.clear();
      reconcilingMarkets.clear();
      state = parsed.state;
      // 分配新的单调 persistRev 与时间戳，防止旧 IndexedDB 副本在刷新后覆盖刚导入的备份
      const saved = await Persist.saveState(state, { forceFreshTimestamp: true });
      markPositionsNeedOfflineReconcile(15_000);
      closeAllSheets();
      syncSubscriptions();
      syncChartPositionLines();
      renderAllVisible();
      if (!saved.lsOk && !saved.idbOk) {
        showToast('⚠ 备份已载入内存，但本地存储写入失败（请检查浏览器隐私模式/配额）', 4200);
      } else if (!saved.idbOk) {
        showToast(`已恢复备份（仅写入 localStorage）：余额 ${C.formatUsd(state.cashBalance)}`, 3400);
      } else {
        showToast(`已恢复备份：余额 ${C.formatUsd(state.cashBalance)}，持仓 ${state.positions.length} 笔`);
      }
    };
    reader.readAsText(file);
  }

  // ---- 实时 WS 订阅与前台撮合 ----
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

  function handleLiveTick(exchange, symbol, tick) {
    const k = C.marketKey(exchange, symbol);
    const prev = priceMap[k] || {};
    const now = tick.ts || Date.now();
    const hasLast = Number(tick.lastPx) > 0;
    const hasMark = Number(tick.markPx) > 0;

    // 独立维护成交价与标记价新鲜度，绝不用成交价伪造标记价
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

    // 若该市场正处于离屏补算或存在未补算历史缺口，仅刷新报价展示，暂缓实时撮合直到缺口回放完成
    const holdMatching = reconcilingMarkets.has(k) || offlineGapMarkets.has(k);
    const matching = holdMatching ? [] : state.positions.filter(p => p.exchange === exchange && p.symbol === symbol);

    let stateDirty = false;
    const triggeredList = [];
    // 仅把本次 tick 实际更新的字段传给撮合引擎，避免复用陈旧 markPx 或以 lastPx 冒充 markPx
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
      for (const trig of triggeredList) {
        const tr = trig.trade;
        showToast(`${tr.exitReason} · ${tr.coin} @ ${C.formatPrice(tr.exitPrice)} (${C.formatUsd(tr.netPnl, true)})`, 3800);
      }
    }

    renderTopBar();
    if (exchange === ui.exchange && symbol === ui.symbol) {
      if (ui.tab === 'trade') {
        renderTradeHeader();
        renderSymPosMini();
        renderTradeDock();
      }
      if (activeSheet === 'sheetOrder') {
        $('orderLivePx').textContent = next.lastPx > 0 ? C.formatPrice(next.lastPx) : '等待报价';
        updateOrderPreview();
      }
    }
    refreshOpenPositionSheet();
    if (ui.tab === 'positions') renderPositionsTab();
    else if (ui.tab === 'trade') renderTradeDock();
  }

  function handleLiveCandle(exchange, symbol, tf, bar) {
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

  // ---- 离屏 1m/5m/15m K 线 & 历史资金费率自动补算（锁屏/重进幂等 + 身份复核 + 延迟资金费补记） ----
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

      // 1) 补算当前所有未平持仓的离屏 K 线（含 OKX/Binance 历史标记价 K 线）与资金费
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
          // 异步返回后严格复核账本世代与持仓 UID，防止中途重置/导入/手动平仓引发错写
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
          if (rec.incompleteCoverage) {
            anyIncomplete = true;
          } else {
            offlineGapMarkets.delete(k);
          }
        } catch {
          // 单笔拉取失败不阻塞其他持仓补算，保持该市场在 gap 集里下次重试
        } finally {
          reconcilingMarkets.delete(k);
        }
      }

      // 2) 补算平仓瞬间尚未入账的延迟资金费队列 (pendingFunding)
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
          } catch {
            // 下次在线继续重试
          }
        }
      }

      if (accountEpoch === runEpoch && changed) {
        Persist.saveState(state);
        syncSubscriptions();
        syncChartPositionLines();
        refreshOpenPositionSheet();
        renderAllVisible();
      }

      if (accountEpoch === runEpoch && (triggeredTrades.length || totalFundingCount > 0 || anyIncomplete)) {
        const parts = [];
        if (triggeredTrades.length) {
          parts.push(`离屏触发成交 ${triggeredTrades.length} 笔（${triggeredTrades.map(t => `${t.coin} ${t.exitReason} ${C.formatUsd(t.netPnl, true)}`).join('；')}）`);
        }
        if (totalFundingCount > 0) {
          parts.push(`结算资金费 ${totalFundingCount} 次（净 ${C.formatUsd(totalFundingNet, true)}）`);
        }
        if (anyIncomplete) {
          parts.push('部分历史 K 线存在缺口，将在下次刷新继续补齐');
        }
        $('reconcileBannerText').textContent = `离屏补算完成：${parts.join('；')}`;
        $('reconcileBanner').classList.remove('hidden');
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
    if (ui.tab === 'markets') renderMarketList();
    if (ui.tab === 'trade') {
      renderTradeHeader();
      renderSymPosMini();
      renderTradeDock();
    }
    if (ui.tab === 'positions') renderPositionsTab();
    if (ui.tab === 'review') renderReviewTab();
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
      applyTheme(ui.theme === 'dark' ? 'light' : 'dark');
    });
    $('btnDismissReconcile').addEventListener('click', () => {
      $('reconcileBanner').classList.add('hidden');
    });
    $('btnCancelPick').addEventListener('click', () => {
      cancelPricePick();
      openOrderSheet(orderDraft.side, true);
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
      ensureMarketsLoaded(marketExchangeTab, false);
      renderMarketList();
    });
    $('marketSearch').addEventListener('input', () => renderMarketList());
    $('btnFilterFav').addEventListener('click', () => {
      marketFavOnly = !marketFavOnly;
      renderMarketList();
    });
    $('btnRefreshMarkets').addEventListener('click', () => ensureMarketsLoaded(marketExchangeTab, true));
    $('marketAlert').addEventListener('click', e => {
      if (e.target.closest('[data-jump-proxy]')) {
        reviewSubtab = 'settings';
        setTab('review');
      }
    });
    $('marketList').addEventListener('click', e => {
      const favBtn = e.target.closest('[data-fav-ex]');
      if (favBtn) {
        e.stopPropagation();
        toggleWatch(favBtn.dataset.favEx, favBtn.dataset.favSym);
        return;
      }
      const row = e.target.closest('[data-pick-ex]');
      if (row) {
        selectMarket(row.dataset.pickEx, row.dataset.pickSym, true);
      }
    });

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
      renderReviewTab();
    });

    // 抽屉通用关闭
    $('sheetBackdrop').addEventListener('click', () => closeAllSheets());
    document.querySelectorAll('[data-close-sheet]').forEach(btn => {
      btn.addEventListener('click', () => closeAllSheets());
    });

    // 抽屉 1: 开仓表单交互
    $('ordSideLong').addEventListener('click', () => {
      if (orderDraft.side === '多') return;
      orderDraft.side = '多';
      const px = getTradablePrice(ui.exchange, ui.symbol);
      if (px > 0) $('ordStopInput').value = String(C.roundSig(px * 0.98, 7));
      syncOrderSheetUi();
    });
    $('ordSideShort').addEventListener('click', () => {
      if (orderDraft.side === '空') return;
      orderDraft.side = '空';
      const px = getTradablePrice(ui.exchange, ui.symbol);
      if (px > 0) $('ordStopInput').value = String(C.roundSig(px * 1.02, 7));
      syncOrderSheetUi();
    });
    $('ordModeRisk').addEventListener('click', () => { orderDraft.mode = 'risk'; syncOrderSheetUi(); });
    $('ordModeMargin').addEventListener('click', () => { orderDraft.mode = 'margin'; syncOrderSheetUi(); });

    $('ordLevChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-lev]');
      if (!btn) return;
      $('ordLevInput').value = btn.dataset.lev;
      syncOrderSheetUi();
    });
    $('ordLevInput').addEventListener('input', () => syncOrderSheetUi());

    $('ordStopInput').addEventListener('input', () => updateOrderPreview());
    $('ordStopPresets').addEventListener('click', e => {
      const pctBtn = e.target.closest('[data-stop-pct]');
      const swingBtn = e.target.closest('[data-stop-swing]');
      const px = getTradablePrice(ui.exchange, ui.symbol);
      if (!(px > 0)) return;
      if (pctBtn) {
        const pct = Number(pctBtn.dataset.stopPct) / 100;
        const stop = orderDraft.side === '多' ? px * (1 - pct) : px * (1 + pct);
        $('ordStopInput').value = String(C.roundSig(stop, 7));
        updateOrderPreview();
      } else if (swingBtn && activeCandlesMatch(ui.exchange, ui.symbol)) {
        const recent = activeCandles.slice(-10);
        const extreme = orderDraft.side === '多'
          ? Math.min(...recent.map(b => b.low)) * 0.999
          : Math.max(...recent.map(b => b.high)) * 1.001;
        $('ordStopInput').value = String(C.roundSig(extreme, 7));
        updateOrderPreview();
      }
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

    $('ordMarginInput').addEventListener('input', () => updateOrderPreview());
    $('ordMarginStopInput').addEventListener('input', () => updateOrderPreview());
    $('ordMarginPctChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-mpct]');
      if (!btn) return;
      const pct = Number(btn.dataset.mpct) / 100;
      const lev = Number($('ordLevInput').value) || 5;
      const feeRate = C.effectiveFeeRate(state.cfg, ui.exchange);
      const maxM = state.cashBalance / (1 + lev * feeRate);
      $('ordMarginInput').value = String(Math.max(1, Math.floor(maxM * pct * 100) / 100));
      updateOrderPreview();
    });

    $('ordTpRRChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-rr]');
      if (!btn) return;
      const rr = Number(btn.dataset.rr);
      const px = getTradablePrice(ui.exchange, ui.symbol);
      const stopVal = Number(orderDraft.mode === 'risk' ? $('ordStopInput').value : $('ordMarginStopInput').value);
      if (!(px > 0) || !(stopVal > 0)) {
        showToast('请先输入止损价，再按 R 倍数计算止盈');
        return;
      }
      const dist = Math.abs(px - stopVal);
      const tp = orderDraft.side === '多' ? px + dist * rr : px - dist * rr;
      if (tp > 0) $('ordTpInput').value = String(C.roundSig(tp, 7));
    });

    $('ordMarketTags').addEventListener('click', e => {
      const btn = e.target.closest('[data-mtag]');
      if (!btn) return;
      const t = btn.dataset.mtag;
      if (orderDraft.selectedMarketTags.has(t)) orderDraft.selectedMarketTags.delete(t);
      else orderDraft.selectedMarketTags.add(t);
      btn.classList.toggle('active', orderDraft.selectedMarketTags.has(t));
    });
    $('ordEntryTags').addEventListener('click', e => {
      const btn = e.target.closest('[data-etag]');
      if (!btn) return;
      const t = btn.dataset.etag;
      if (orderDraft.selectedEntryTags.has(t)) orderDraft.selectedEntryTags.delete(t);
      else orderDraft.selectedEntryTags.add(t);
      btn.classList.toggle('active', orderDraft.selectedEntryTags.has(t));
    });
    $('btnConfirmOrder').addEventListener('click', handleConfirmOrder);

    // 抽屉 2: 改损盈
    $('btnFillBeStop').addEventListener('click', () => {
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (!pos) return;
      const st = C.posBeState(pos, getCurrentPrice(pos.exchange, pos.symbol), state.cfg);
      $('lvlStopInput').value = String(st.bePrice);
    });
    $('btnSaveLevels').addEventListener('click', handleSaveLevels);

    // 抽屉 3: 加仓
    $('addModeFloat').addEventListener('click', () => { addDraft.mode = 'float'; syncAddSheetUi(); });
    $('addModeCash').addEventListener('click', () => { addDraft.mode = 'cash'; syncAddSheetUi(); });
    $('addPctChips').addEventListener('click', e => {
      const btn = e.target.closest('[data-apct]');
      if (!btn) return;
      const pos = state.positions.find(p => p.id === sheetPosId);
      if (!pos) return;
      const pct = Number(btn.dataset.apct) / 100;
      const budget = addDraft.mode === 'float'
        ? C.addBudgetForPosition(pos, getCurrentPrice(pos.exchange, pos.symbol)).avail
        : state.cashBalance / (1 + pos.leverage * C.effectiveFeeRate(state.cfg, pos.exchange));
      $('addMarginInput').value = String(Math.max(0, Math.floor(budget * pct * 100) / 100));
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

    // JSON 文件导入
    $('importJsonInput').addEventListener('change', e => {
      const file = e.target.files?.[0];
      handleImportJsonFile(file);
      e.target.value = '';
    });

    // 切回前台 / 恢复网络自动触发离屏补算（先标记缺口，暂缓实时 tick 抢跑覆盖窗口）
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        markPositionsNeedOfflineReconcile(15_000);
        reconcileAllPositions(false);
        syncSubscriptions();
      } else {
        Persist.saveState(state);
      }
    });
    window.addEventListener('online', () => {
      markPositionsNeedOfflineReconcile(15_000);
      reconcileAllPositions(false);
      syncSubscriptions();
    });
    window.addEventListener('pagehide', () => {
      Persist.saveState(state);
    });
  }

  // ---- 启动初始化 ----
  async function boot() {
    const [loadedState, loadedUi] = await Promise.all([
      Persist.loadState(),
      Persist.loadUiPrefs(),
    ]);
    state = loadedState || C.createInitialState();
    ui = loadedUi || { ...Persist.DEFAULT_UI_PREFS };
    marketExchangeTab = ui.exchange;

    applyTheme(ui.theme);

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
        if (ex === ui.exchange) renderTopBar();
        if (status === 'open' && (prevStatus === 'reconnecting' || prevStatus === 'error')) {
          markPositionsNeedOfflineReconcile(15_000);
          reconcileAllPositions(false);
        }
      },
    });

    bindEvents();
    setTab(ui.tab || 'trade');
    renderTopBar();
    renderTradeHeader();
    renderTradeDock();

    // 若启动时已有持久化持仓，先锁定缺口避免首条 WS tick 跳过离屏 K 线补算
    if (state.positions.length) {
      markPositionsNeedOfflineReconcile(15_000);
    }

    // 并行拉取当前市场列表、当前主图 K 线、开启 WS 并补算已有持仓
    ensureMarketsLoaded(ui.exchange, false);
    loadActiveChart();
    syncSubscriptions();
    if (state.positions.length || (state.pendingFunding?.length || 0) > 0) {
      reconcileAllPositions(false);
    }

    // 定期保底 REST 刷新（每 30 秒刷新当前交易所及所有持仓交易所报价与资金费，并将报价送入风控撮合）
    pollTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const exList = [...new Set([ui.exchange, ...state.positions.map(p => p.exchange)])];
      for (const ex of exList) ensureMarketsLoaded(ex, true);
      if (state.positions.length || (state.pendingFunding?.length || 0) > 0) {
        reconcileAllPositions(false);
      }
    }, 30_000);

    // 注册只缓存静态壳的 Service Worker
    if ('serviceWorker' in navigator && !location.protocol.startsWith('file')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  // 暴露只读与受控测试钩子（便于 E2E 断言，不污染全局命名空间）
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
