// apps/perpsim-mobile/js/chart.js
// Lightweight Charts v4 封装：主 K 线 + 成交量 + MACD + 动态均线 + 实时形成棒更新 + 持仓价格线 + 点击图表选止损价
(function (root) {
  'use strict';

  const MA_COLORS = ['#f5a623', '#60a5fa', '#a78bfa', '#26c485', '#f2647d', '#8c97a8'];
  const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif';
  const STOP_TIER_ORDER = ['bar', 'swing', 'atr'];
  const STOP_TIER_SPEC = {
    bar:   { label: '本根极值', short: '本根', color: '#f59e0b' },
    swing: { label: '前波段',   short: '波段', color: '#0ea5e9' },
    atr:   { label: '1.5×ATR',  short: 'ATR',  color: '#a855f7' },
  };
  const CUSTOM_STOP_COLOR = '#f23645';

  const THEMES = {
    dark: {
      bg: '#090c10',
      text: '#aeb9cc',
      muted: '#6d788c',
      grid: '#131923',
      border: '#1e2635',
      up: '#0d9f86',
      down: '#ef4452',
      upVol: 'rgba(13, 159, 134, 0.36)',
      downVol: 'rgba(239, 68, 82, 0.36)',
      entryLong: '#3b82f6',
      entryShort: '#e879f9',
      stop: '#ef4452',
      be: '#0d9f86',
      tp: '#22c55e',
      liq: '#fb7185',
      pick: '#3b82f6',
      draftEntry: '#94a3b8',
    },
    light: {
      bg: '#ffffff',
      text: '#334155',
      muted: '#64748b',
      grid: '#edf1f7',
      border: '#e2e8f0',
      up: '#089981',
      down: '#e11d48',
      upVol: 'rgba(8, 153, 129, 0.30)',
      downVol: 'rgba(225, 29, 72, 0.30)',
      entryLong: '#2563eb',
      entryShort: '#c026d3',
      stop: '#e11d48',
      be: '#089981',
      tp: '#059669',
      liq: '#dc2626',
      pick: '#2563eb',
      draftEntry: '#64748b',
    },
  };

  function computeStopFocusBounds(entry, selectedStop, candidateStops) {
    const e = Number(entry);
    if (!Number.isFinite(e) || !(e > 0)) return null;
    const prices = [e];
    const sel = Number(selectedStop);
    if (Number.isFinite(sel) && sel > 0 && Math.abs(sel - e) / e <= 0.3) {
      prices.push(sel);
    }
    if (Array.isArray(candidateStops)) {
      for (const raw of candidateStops) {
        const p = Number(raw);
        if (Number.isFinite(p) && p > 0 && Math.abs(p - e) / e <= 0.3) {
          prices.push(p);
        }
      }
    }
    if (prices.length < 2) return null;
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const span = Math.max(max - min, e * 0.004);
    const pad = Math.max(span * 0.14, e * 0.002);
    return {
      minValue: Math.max(1e-7, min - pad),
      maxValue: max + pad,
    };
  }

  function priceFormatFor(refPrice) {
    const a = Math.abs(Number(refPrice) || 0);
    if (!(a > 0)) return { type: 'price', precision: 2, minMove: 0.01 };
    if (a >= 1000) return { type: 'price', precision: 1, minMove: 0.1 };
    if (a >= 10) return { type: 'price', precision: 2, minMove: 0.01 };
    if (a >= 1) return { type: 'price', precision: 3, minMove: 0.001 };
    if (a >= 0.01) return { type: 'price', precision: 4, minMove: 0.0001 };
    if (a >= 0.0001) return { type: 'price', precision: 6, minMove: 0.000001 };
    return { type: 'price', precision: 8, minMove: 0.00000001 };
  }

  function parseMaPeriods(raw) {
    if (Array.isArray(raw)) {
      return [...new Set(raw.map(Number).filter(n => Number.isFinite(n) && n >= 2 && n <= 500))].slice(0, 6);
    }
    const s = String(raw || '').trim();
    if (!s) return [];
    return [...new Set(s.split(/[,，\s]+/).map(Number).filter(n => Number.isFinite(n) && n >= 2 && n <= 500))].slice(0, 6);
  }

  function fmtCrosshairTime(unixSec) {
    if (!Number.isFinite(unixSec)) return '';
    const d = new Date(unixSec * 1000);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  class PerpChartController {
    constructor(opts = {}) {
      this.mainEl = opts.mainEl;
      this.volEl = opts.volEl;
      this.macdEl = opts.macdEl;
      this.onCrosshair = opts.onCrosshair || null;
      this.themeName = opts.theme === 'light' ? 'light' : 'dark';
      this.tf = opts.tf || '1H';
      this.overlays = { ma: true, vol: true, macd: false, stops: false, ...(opts.overlays || {}) };
      this.maPeriods = parseMaPeriods(opts.maPeriods || '20,60,120');

      this.chart = null;
      this.volChart = null;
      this.macdChart = null;
      this.candleSeries = null;
      this.volSeries = null;
      this.macdHist = null;
      this.macdDiff = null;
      this.macdDea = null;
      this.maSeries = [];
      this.priceLines = [];
      this.posStopLines = [];
      this._posDragHandlers = null;
      this._pendingPosSync = null;
      this._subPanePaused = false;
      this._orderFocusBounds = null;
      this._hasFocusProvider = false;
      this.draftStopLines = [];
      this.draftStopState = null;
      this._draftStopSig = '';
      this.pickLine = null;
      this.pickCallback = null;

      this.candles = [];
      this.livePrice = 0;
      this._lastCursorY = null;
      this.axisPctEl = null;
      this.stopDragBadgeEl = null;
      this._stopDrag = null;
      this._suppressPickClickUntil = 0;
      this._stopPointerDown = null;
      this._stopPointerMove = null;
      this._stopPointerEnd = null;
      this._syncing = false;
      this._resizeHandler = null;
      this._leaveHandler = null;
      this._macdPrev = null;
      this._cachedMainW = 0;
      this._cachedMainH = 0;
      this._cachedAxisW = 66;
      this._cachedTsH = 26;
      this._ensureCharts();
    }

    _t() {
      return THEMES[this.themeName] || THEMES.dark;
    }

    _baseOpts(showTimeAxis) {
      const T = this._t();
      const LC = root.LightweightCharts;
      return {
        layout: {
          background: { type: LC.ColorType.Solid, color: T.bg },
          textColor: T.text,
          fontSize: 11,
          fontFamily: FONT,
          attributionLogo: false,
        },
        localization: {
          timeFormatter: fmtCrosshairTime,
        },
        grid: {
          vertLines: { color: T.grid, visible: showTimeAxis },
          horzLines: { color: T.grid },
        },
        crosshair: {
          mode: LC.CrosshairMode.Normal,
          vertLine: {
            color: T.border,
            lineStyle: LC.LineStyle.Dashed,
            labelBackgroundColor: T.text,
            labelTextColor: T.bg,
          },
          horzLine: {
            color: T.border,
            labelBackgroundColor: T.text,
            labelTextColor: T.bg,
          },
        },
        rightPriceScale: {
          borderColor: T.border,
          minimumWidth: 66,
          scaleMargins: { top: 0.08, bottom: 0.08 },
        },
        timeScale: {
          borderColor: T.border,
          visible: showTimeAxis,
          timeVisible: this.tf !== '1D' && this.tf !== '1W',
          secondsVisible: false,
          rightOffset: 6,
          barSpacing: 7,
        },
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
        autoSize: true,
      };
    }

    _ensureCharts() {
      if (this.chart || !this.mainEl || !root.LightweightCharts) return;
      const LC = root.LightweightCharts;
      const T = this._t();

      const mainOpts = this._baseOpts(true);
      mainOpts.rightPriceScale.scaleMargins = this.overlays.vol
        ? { top: 0.06, bottom: 0.22 }
        : { top: 0.08, bottom: 0.08 };
      this.chart = LC.createChart(this.mainEl, mainOpts);
      this.candleSeries = this.chart.addCandlestickSeries({
        upColor: T.up,
        downColor: T.down,
        borderUpColor: T.up,
        borderDownColor: T.down,
        wickUpColor: T.up,
        wickDownColor: T.down,
        lastValueVisible: true,
        priceLineVisible: true,
      });

      // 将成交量直接叠加在主图底部独立价格轴（消灭独立 volChart 实例与 4~6 张 Retina Canvas 纹理）
      if (this.volEl) this.volEl.style.display = 'none';
      this.volChart = null;
      this.volSeries = this.chart.addHistogramSeries({
        priceFormat: { type: 'volume' },
        priceScaleId: 'vol',
        lastValueVisible: false,
        priceLineVisible: false,
        visible: !!this.overlays.vol,
      });
      this.chart.priceScale('vol').applyOptions({
        scaleMargins: { top: 0.80, bottom: 0 },
        visible: false,
      });

      this._syncRangeFn = range => {
        if (!range || this._syncing) return;
        this._syncing = true;
        try {
          this.chart?.timeScale().setVisibleLogicalRange(range);
          this.macdChart?.timeScale().setVisibleLogicalRange(range);
        } catch {}
        this._syncing = false;
      };
      this.chart.timeScale().subscribeVisibleLogicalRangeChange(this._syncRangeFn);

      // MACD 副图按需懒创建（默认关闭时零实例、零显存）
      if (this.overlays.macd) {
        this._ensureMacdChart();
      } else if (this.macdEl) {
        this.macdEl.style.display = 'none';
      }

      this.chart.subscribeCrosshairMove(param => {
        const axisW = this._rightAxisWidth();
        const mainW = this._cachedMainW || this.mainEl?.clientWidth || 0;
        const plotW = Math.max(0, mainW - axisW);
        const plotH = this._plotHeight();
        if (param && param.point && Number.isFinite(param.point.y)
          && param.point.x >= 0 && param.point.x <= plotW
          && param.point.y >= 0 && param.point.y <= plotH) {
          this._lastCursorY = param.point.y;
          this._updateAxisPct(param.point.y);
        } else {
          this._hideAxisPct();
        }

        if (!this.onCrosshair) return;
        if (param && param.point && param.time != null) {
          const idx = this._findIndexByTime(param.time);
          const bar = idx >= 0 ? this.candles[idx] : (param.seriesData?.get(this.candleSeries) || null);
          const mas = this._maValuesAtIndex(idx >= 0 ? idx : this.candles.length - 1);
          this.onCrosshair(bar, mas, true);
        } else {
          const lastIdx = this.candles.length - 1;
          this.onCrosshair(lastIdx >= 0 ? this.candles[lastIdx] : null, this._maValuesAtIndex(lastIdx), false);
        }
      });

      if (this.mainEl && !this.axisPctEl) {
        const badge = document.createElement('div');
        badge.className = 'chart-axis-pct num';
        badge.setAttribute('aria-hidden', 'true');
        badge.dataset.show = 'false';
        badge.dataset.dir = 'flat';
        this.mainEl.appendChild(badge);
        this.axisPctEl = badge;
        this._leaveHandler = () => this._hideAxisPct();
        this.mainEl.addEventListener('pointerleave', this._leaveHandler);
      }

      if (this.mainEl && !this.stopDragBadgeEl) {
        const dBadge = document.createElement('div');
        dBadge.className = 'chart-stop-drag-badge num hidden';
        dBadge.setAttribute('aria-hidden', 'true');
        this.mainEl.appendChild(dBadge);
        this.stopDragBadgeEl = dBadge;
        this._bindStopDragListeners();
      }

      this.chart.subscribeClick(param => {
        if (Date.now() < this._suppressPickClickUntil) return;
        if (!param || !param.point || !this.candleSeries) return;
        if (this.pickCallback) {
          const hit = this._hitDraftStopLine(param.point.y, 14);
          if (hit && STOP_TIER_SPEC[hit.key]) {
            const cb = this.pickCallback;
            this.pickCallback = null;
            cb(hit.price, hit.key);
            return;
          }
          const px = this.candleSeries.coordinateToPrice(param.point.y);
          if (Number.isFinite(px) && px > 0) {
            const rounded = root.SimCore ? root.SimCore.roundSig(px, 7) : Number(px.toPrecision(7));
            this._setPickLine(rounded);
            const cb = this.pickCallback;
            this.pickCallback = null;
            cb(rounded, 'chart');
          }
          return;
        }
        const st = this.draftStopState;
        if (st && st.active && st.draggable) {
          const hit = this._hitDraftStopLine(param.point.y, 14);
          if (hit && STOP_TIER_SPEC[hit.key] && st.onSelectTier) {
            st.onSelectTier(hit.key, hit.price);
            return;
          }
          if (st.onTapPrice) {
            const px = this.candleSeries.coordinateToPrice(param.point.y);
            if (Number.isFinite(px) && px > 0) {
              const rounded = root.SimCore ? root.SimCore.roundSig(px, 7) : Number(px.toPrecision(7));
              st.onTapPrice(rounded);
            }
          }
        }
      });

      this._resizeHandler = () => requestAnimationFrame(() => this.alignPanes());
      root.addEventListener('resize', this._resizeHandler);
      if (typeof root.ResizeObserver === 'function' && this.mainEl?.parentElement) {
        let roRaf = 0;
        this._ro = new root.ResizeObserver(() => {
          if (roRaf) return;
          roRaf = requestAnimationFrame(() => {
            roRaf = 0;
            this.alignPanes();
          });
        });
        this._ro.observe(this.mainEl.parentElement);
      }
      this.setOverlays(this.overlays);
    }

    _ensureMacdChart() {
      if (this.macdChart || !this.macdEl || !root.LightweightCharts) return;
      this.macdEl.style.display = '';
      const LC = root.LightweightCharts;
      this.macdChart = LC.createChart(this.macdEl, this._baseOpts(false));
      this.macdHist = this.macdChart.addHistogramSeries({
        priceScaleId: 'right',
        lastValueVisible: false,
        priceLineVisible: false,
      });
      this.macdDiff = this.macdChart.addLineSeries({
        color: '#38bdf8',
        lineWidth: 1.2,
        priceScaleId: 'right',
        lastValueVisible: false,
        priceLineVisible: false,
        crosshairMarkerVisible: false,
      });
      this.macdDea = this.macdChart.addLineSeries({
        color: '#f59e0b',
        lineWidth: 1.2,
        priceScaleId: 'right',
        lastValueVisible: false,
        priceLineVisible: false,
        crosshairMarkerVisible: false,
      });
      this.macdHist.priceScale().applyOptions({ scaleMargins: { top: 0.18, bottom: 0.06 } });
      if (this._syncRangeFn) {
        this.macdChart.timeScale().subscribeVisibleLogicalRangeChange(this._syncRangeFn);
      }
    }

    _destroyMacdChart() {
      if (this.macdChart) {
        try { this.macdChart.remove(); } catch {}
      }
      this.macdChart = null;
      this.macdHist = null;
      this.macdDiff = null;
      this.macdDea = null;
      this._macdPrev = null;
      if (this.macdEl) this.macdEl.style.display = 'none';
    }

    _refreshMetrics() {
      if (this.mainEl) {
        const w = this.mainEl.clientWidth;
        const h = this.mainEl.clientHeight;
        if (w > 0) this._cachedMainW = w;
        if (h > 0) this._cachedMainH = h;
      }
      try {
        const aw = this.chart?.priceScale('right')?.width();
        if (Number.isFinite(aw) && aw > 20) this._cachedAxisW = Math.ceil(aw);
      } catch {}
      try {
        const th = this.chart?.timeScale()?.height?.();
        if (Number.isFinite(th) && th > 0) this._cachedTsH = th;
      } catch {}
    }

    _rightAxisWidth() {
      if (this._cachedAxisW > 20) return this._cachedAxisW;
      try {
        const w = this.chart?.priceScale('right')?.width();
        if (Number.isFinite(w) && w > 20) {
          this._cachedAxisW = Math.ceil(w);
          return this._cachedAxisW;
        }
      } catch {}
      return 66;
    }

    _plotHeight() {
      const total = this._cachedMainH || this.mainEl?.clientHeight || 0;
      const tsH = this._cachedTsH || 26;
      return Math.max(40, total - tsH);
    }

    _getRefPrice() {
      if (Number.isFinite(this.livePrice) && this.livePrice > 0) return this.livePrice;
      const n = this.candles.length;
      return n ? this.candles[n - 1].close : 0;
    }

    _hideAxisPct() {
      this._lastCursorY = null;
      if (this.axisPctEl) this.axisPctEl.dataset.show = 'false';
    }

    _updateAxisPct(y) {
      const el = this.axisPctEl;
      if (!el || !this.candleSeries || !Number.isFinite(y)) return;
      const plotH = this._plotHeight();
      if (y < 0 || y > plotH) {
        el.dataset.show = 'false';
        return;
      }
      const cursorPx = this.candleSeries.coordinateToPrice(y);
      const refPx = this._getRefPrice();
      if (!Number.isFinite(cursorPx) || !(cursorPx > 0) || !(refPx > 0)) {
        el.dataset.show = 'false';
        return;
      }
      const pct = ((cursorPx - refPx) / refPx) * 100;
      const abs = Math.abs(pct);
      let txt;
      let dir = 'flat';
      if (abs < 0.005) {
        txt = '0.00%';
      } else {
        dir = pct > 0 ? 'up' : 'down';
        const sign = pct > 0 ? '+' : '';
        txt = abs >= 100 ? `${sign}${pct.toFixed(1)}%` : `${sign}${pct.toFixed(2)}%`;
      }
      const axisW = Math.max(66, this._rightAxisWidth());
      const pillH = 18;
      // 紧贴 Lightweight Charts 原生十字光标价格标签下方；贴底时自动翻到上方避免被时间轴裁切
      const belowTop = y + 11;
      const top = (belowTop + pillH <= plotH - 2)
        ? belowTop
        : Math.max(2, y - 11 - pillH);

      if (el.textContent !== txt) el.textContent = txt;
      if (el.dataset.dir !== dir) el.dataset.dir = dir;
      el.style.width = `${axisW}px`;
      el.style.transform = `translate3d(0, ${top.toFixed(1)}px, 0)`;
      el.dataset.show = 'true';
    }

    setLivePrice(px) {
      const v = Number(px);
      if (!(v > 0)) return;
      this.livePrice = v;
      if (this._lastCursorY != null) this._updateAxisPct(this._lastCursorY);
    }

    _findIndexByTime(t) {
      const arr = this.candles;
      let lo = 0, hi = arr.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].time === t) return mid;
        if (arr[mid].time < t) lo = mid + 1;
        else hi = mid - 1;
      }
      return -1;
    }

    _maValuesAtIndex(idx) {
      if (idx < 0 || !this.candles.length) return [];
      const out = [];
      for (let i = 0; i < this.maPeriods.length; i++) {
        const p = this.maPeriods[i];
        if (idx + 1 < p) continue;
        let sum = 0;
        for (let k = idx - p + 1; k <= idx; k++) sum += this.candles[k].close;
        out.push({ period: p, value: sum / p, color: MA_COLORS[i % MA_COLORS.length] });
      }
      return out;
    }

    applyTheme(themeName) {
      this.themeName = themeName === 'light' ? 'light' : 'dark';
      if (!this.chart) return;
      const T = this._t();
      const mainOpts = this._baseOpts(true);
      const showVol = !!this.overlays.vol && !this._subPanePaused;
      mainOpts.rightPriceScale.scaleMargins = this._subPanePaused
        ? { top: 0.06, bottom: 0.06 }
        : (showVol ? { top: 0.06, bottom: 0.22 } : { top: 0.08, bottom: 0.08 });
      this.chart.applyOptions(mainOpts);
      this.candleSeries.applyOptions({
        upColor: T.up, downColor: T.down,
        borderUpColor: T.up, borderDownColor: T.down,
        wickUpColor: T.up, wickDownColor: T.down,
      });
      this.macdChart?.applyOptions(this._baseOpts(false));
      if (this.candles.length) this._renderSubPanes();
      if (this.draftStopState?.active) {
        this._draftStopSig = '';
        this._redrawDraftStopLines();
      }
    }

    setOverlays(overlays) {
      this.overlays = { ...this.overlays, ...(overlays || {}) };
      if (this.volEl) this.volEl.style.display = 'none';
      const showVol = !!this.overlays.vol && !this._subPanePaused;
      if (this.volSeries) {
        this.volSeries.applyOptions({ visible: showVol });
      }
      if (this.chart) {
        this.chart.priceScale('right').applyOptions({
          scaleMargins: this._subPanePaused
            ? { top: 0.06, bottom: 0.06 }
            : (showVol ? { top: 0.06, bottom: 0.22 } : { top: 0.08, bottom: 0.08 }),
        });
      }
      if (this.overlays.macd) {
        const wasMissing = !this.macdChart;
        this._ensureMacdChart();
        if (wasMissing && this.candles.length) {
          this._renderMacdPane();
          try {
            const range = this.chart?.timeScale().getVisibleLogicalRange();
            if (range) this.macdChart?.timeScale().setVisibleLogicalRange(range);
          } catch {}
        }
        if (this._subPanePaused && this.macdEl) this.macdEl.style.display = 'none';
      } else {
        this._destroyMacdChart();
      }
      for (const m of this.maSeries) {
        m.series.applyOptions({ visible: !!this.overlays.ma });
      }
      requestAnimationFrame(() => this.alignPanes());
    }

    setSubPanePaused(paused) {
      const next = !!paused;
      if (this._subPanePaused === next) return;
      this._subPanePaused = next;
      const showVol = !!this.overlays.vol && !next;
      if (this.volSeries) {
        try { this.volSeries.applyOptions({ visible: showVol }); } catch {}
      }
      if (this.macdEl) {
        this.macdEl.style.display = (!next && this.overlays.macd && this.macdChart) ? '' : 'none';
      }
      if (this.chart) {
        try {
          this.chart.priceScale('right').applyOptions({
            scaleMargins: next
              ? { top: 0.06, bottom: 0.06 }
              : (showVol ? { top: 0.06, bottom: 0.22 } : { top: 0.08, bottom: 0.08 }),
          });
        } catch {}
      }
      requestAnimationFrame(() => this.alignPanes());
    }

    setOrderPriceFocus(entry, selectedStop, candidateStops) {
      const bounds = computeStopFocusBounds(entry, selectedStop, candidateStops);
      this._orderFocusBounds = bounds;
      if (!this.candleSeries) return;
      if (!bounds) {
        if (this._hasFocusProvider) {
          this._hasFocusProvider = false;
          try { this.candleSeries.applyOptions({ autoscaleInfoProvider: undefined }); } catch {}
        }
        return;
      }
      this._hasFocusProvider = true;
      try {
        this.candleSeries.applyOptions({
          autoscaleInfoProvider: original => {
            const base = typeof original === 'function' ? original() : null;
            const b = this._orderFocusBounds;
            if (!b) return base;
            const pr = base && base.priceRange;
            if (!pr || !Number.isFinite(pr.minValue) || !Number.isFinite(pr.maxValue)) {
              return { priceRange: { minValue: b.minValue, maxValue: b.maxValue } };
            }
            return {
              ...base,
              priceRange: {
                minValue: Math.min(pr.minValue, b.minValue),
                maxValue: Math.max(pr.maxValue, b.maxValue),
              },
            };
          },
        });
        this.chart?.priceScale('right')?.applyOptions({ autoScale: true });
      } catch {}
    }

    clearOrderPriceFocus() {
      this._orderFocusBounds = null;
      if (!this.candleSeries || !this._hasFocusProvider) return;
      this._hasFocusProvider = false;
      try { this.candleSeries.applyOptions({ autoscaleInfoProvider: undefined }); } catch {}
    }

    setMaPeriods(raw) {
      this.maPeriods = parseMaPeriods(raw);
      if (this.candles.length) this._rebuildMaSeries();
    }

    setCandles(bars, tf) {
      this._ensureCharts();
      if (!this.chart) return;
      this.tf = tf || this.tf;
      const cleanBars = [];
      if (Array.isArray(bars)) {
        const start = bars.length > 1000 ? bars.length - 1000 : 0;
        for (let i = start; i < bars.length; i++) {
          const b = bars[i];
          const t = Number(b.time);
          const c = Number(b.close);
          if (Number.isFinite(t) && c > 0) {
            cleanBars.push({
              time: t,
              open: Number(b.open),
              high: Number(b.high),
              low: Number(b.low),
              close: c,
              volume: Number(b.volume) || 0,
            });
          }
        }
      }
      this.candles = cleanBars;

      this.chart.applyOptions({
        timeScale: { timeVisible: this.tf !== '1D' && this.tf !== '1W', secondsVisible: false },
      });

      const refPx = this.candles.length ? this.candles[this.candles.length - 1].close : 0;
      this.livePrice = refPx > 0 ? refPx : 0;
      this._hideAxisPct();
      const fmt = priceFormatFor(refPx || 100);
      this.candleSeries.applyOptions({ priceFormat: fmt });
      this.candleSeries.setData(this.candles);

      this._rebuildMaSeries(fmt);
      this._renderSubPanes();

      if (this.candles.length) {
        const count = this.candles.length;
        const visibleBars = Math.min(count, 88);
        const range = { from: Math.max(0, count - visibleBars), to: count + 5 };
        this.chart.timeScale().setVisibleLogicalRange(range);
        this.macdChart?.timeScale().setVisibleLogicalRange(range);
        if (this.onCrosshair) {
          this.onCrosshair(this.candles[count - 1], this._maValuesAtIndex(count - 1), false);
        }
      }
      requestAnimationFrame(() => this.alignPanes());
    }

    updateLiveBar(bar) {
      if (!this.chart || !bar || !(Number(bar.close) > 0) || !Number.isFinite(Number(bar.time))) return;
      const clean = {
        time: Number(bar.time),
        open: Number(bar.open),
        high: Number(bar.high),
        low: Number(bar.low),
        close: Number(bar.close),
        volume: Number(bar.volume) || 0,
      };
      const n = this.candles.length;
      if (!n) {
        this.setCandles([clean], this.tf);
        return;
      }
      const prevLast = this.candles[n - 1];
      if (clean.time < prevLast.time) return;
      const isNewBar = clean.time > prevLast.time;
      let shiftedBar = null;
      if (!isNewBar) {
        this.candles[n - 1] = clean;
      } else {
        this.candles.push(clean);
        if (this.candles.length > 1000) {
          shiftedBar = this.candles.shift();
        }
      }
      this.livePrice = clean.close;
      if (this._lastCursorY != null) this._updateAxisPct(this._lastCursorY);

      const T = this._t();
      try {
        this.candleSeries.update(clean);
        if (this.volSeries) {
          this.volSeries.update({
            time: clean.time,
            value: clean.volume,
            color: clean.close >= clean.open ? T.upVol : T.downVol,
          });
        }
      } catch {}

      // O(1) 增量更新均线，并顺手组装图例所需的 maValues（零二次循环）
      const idx = this.candles.length - 1;
      const maLegend = [];
      for (let i = 0; i < this.maSeries.length; i++) {
        const item = this.maSeries[i];
        const p = item.period;
        if (idx + 1 < p) continue;
        if (isNewBar) {
          if (item.tailSum == null) {
            let s = 0;
            for (let k = idx - p + 1; k < idx; k++) s += this.candles[k].close;
            item.tailSum = s;
          } else {
            const dropIdx = idx - p;
            const dropped = dropIdx >= 0 ? this.candles[dropIdx].close : (shiftedBar ? shiftedBar.close : 0);
            item.tailSum += prevLast.close - dropped;
          }
        } else if (item.tailSum == null) {
          let s = 0;
          for (let k = idx - p + 1; k < idx; k++) s += this.candles[k].close;
          item.tailSum = s;
        }
        const val = (item.tailSum + clean.close) / p;
        try { item.series.update({ time: clean.time, value: val }); } catch {}
        maLegend.push({ period: p, value: val, color: item.color });
      }

      // O(1) 增量更新 MACD（仅在 MACD 展开时运行，3 次乘加零数组分配）
      if (this.overlays.macd && this.macdChart && root.SimCore) {
        if (isNewBar && this._macdPrev) {
          const prevPt = root.SimCore.stepMacdPoint(this._macdPrev, prevLast.close);
          this._macdPrev = { prevEma12: prevPt.ema12, prevEma26: prevPt.ema26, prevDea: prevPt.dea };
        }
        if (!this._macdPrev) {
          this._renderMacdPane();
        } else {
          const pt = root.SimCore.stepMacdPoint(this._macdPrev, clean.close);
          try {
            this.macdHist.update({ time: clean.time, value: pt.hist, color: pt.hist >= 0 ? T.up : T.down });
            this.macdDiff.update({ time: clean.time, value: pt.diff });
            this.macdDea.update({ time: clean.time, value: pt.dea });
          } catch {}
        }
      }

      if (this.onCrosshair) {
        this.onCrosshair(clean, maLegend, false);
      }
    }

    _rebuildMaSeries(fmt) {
      if (!this.chart) return;
      const core = root.SimCore;
      const n = this.candles.length;
      const refPx = n ? this.candles[n - 1].close : 100;
      const priceFormat = fmt || priceFormatFor(refPx);
      const closes = new Array(n);
      for (let i = 0; i < n; i++) closes[i] = this.candles[i].close;

      while (this.maSeries.length < this.maPeriods.length) {
        const s = this.chart.addLineSeries({
          lineWidth: 1.3,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          priceFormat,
        });
        this.maSeries.push({ period: 0, color: MA_COLORS[0], tailSum: null, series: s });
      }
      while (this.maSeries.length > this.maPeriods.length) {
        const { series } = this.maSeries.pop();
        try { this.chart.removeSeries(series); } catch {}
      }

      this.maPeriods.forEach((p, i) => {
        const item = this.maSeries[i];
        const color = MA_COLORS[i % MA_COLORS.length];
        item.period = p;
        item.color = color;
        item.series.applyOptions({
          color,
          visible: !!this.overlays.ma,
          priceFormat,
        });
        const vals = core ? core.sma(closes, p) : [];
        const pts = [];
        for (let j = 0; j < n; j++) {
          if (vals[j] != null) pts.push({ time: this.candles[j].time, value: vals[j] });
        }
        item.series.setData(pts);
        if (n >= p) {
          let s = 0;
          for (let k = n - p; k < n - 1; k++) s += closes[k];
          item.tailSum = s;
        } else {
          item.tailSum = null;
        }
      });
    }

    _renderMacdPane() {
      if (!this.overlays.macd || !this.macdChart || !this.macdHist || !root.SimCore) return;
      const T = this._t();
      const n = this.candles.length;
      if (!n) {
        this._macdPrev = null;
        this.macdHist.setData([]);
        this.macdDiff.setData([]);
        this.macdDea.setData([]);
        return;
      }
      const closes = new Array(n);
      for (let i = 0; i < n; i++) closes[i] = this.candles[i].close;
      const m = root.SimCore.computeMacdWithState(closes);
      this._macdPrev = n > 1
        ? { prevEma12: m.prevEma12, prevEma26: m.prevEma26, prevDea: m.prevDea }
        : { prevEma12: null, prevEma26: null, prevDea: null };
      const histData = new Array(n);
      const diffData = new Array(n);
      const deaData = new Array(n);
      for (let i = 0; i < n; i++) {
        const t = this.candles[i].time;
        const h = m.hist[i];
        histData[i] = { time: t, value: h, color: h >= 0 ? T.up : T.down };
        diffData[i] = { time: t, value: m.diff[i] };
        deaData[i] = { time: t, value: m.dea[i] };
      }
      this.macdHist.setData(histData);
      this.macdDiff.setData(diffData);
      this.macdDea.setData(deaData);
    }

    _renderSubPanes() {
      const T = this._t();
      if (this.volSeries) {
        const n = this.candles.length;
        const volData = new Array(n);
        for (let i = 0; i < n; i++) {
          const c = this.candles[i];
          volData[i] = {
            time: c.time,
            value: c.volume,
            color: c.close >= c.open ? T.upVol : T.downVol,
          };
        }
        this.volSeries.setData(volData);
      }
      if (this.overlays.macd && this.macdChart) {
        this._renderMacdPane();
      }
    }

    setPositionDragHandlers(handlers) {
      this._posDragHandlers = handlers && typeof handlers === 'object' ? {
        onDragPosStop: typeof handlers.onDragPosStop === 'function' ? handlers.onDragPosStop : null,
        onDragPosStopInvalid: typeof handlers.onDragPosStopInvalid === 'function' ? handlers.onDragPosStopInvalid : null,
      } : null;
    }

    syncPositionLines(positions = [], curPrice, cfg) {
      if (!this.candleSeries || !root.LightweightCharts) return;
      if (this._stopDrag && this._stopDrag.kind === 'pos') {
        this._pendingPosSync = { positions, curPrice, cfg };
        return;
      }
      this._pendingPosSync = null;
      const LC = root.LightweightCharts;
      const T = this._t();
      const core = root.SimCore;
      const canDragPos = !!this._posDragHandlers?.onDragPosStop;

      for (const pl of this.priceLines) {
        try { this.candleSeries.removePriceLine(pl); } catch {}
      }
      this.priceLines = [];
      this.posStopLines = [];

      for (const pos of positions) {
        const avg = core ? core.posAvgEntry(pos) : pos.avgEntry;
        if (avg > 0) {
          this.priceLines.push(this.candleSeries.createPriceLine({
            price: avg,
            color: pos.side === '空' ? T.entryShort : T.entryLong,
            lineWidth: 1,
            lineStyle: LC.LineStyle.Solid,
            axisLabelVisible: true,
            title: `${pos.side}均价 ${pos.leverage}x`,
          }));
        }
        if (pos.stop > 0) {
          const st = core ? core.posBeState(pos, curPrice ?? pos.lastPrice, cfg) : null;
          const isProt = !!st?.protected;
          const bePrice = Number(st?.bePrice) > 0 ? Number(st.bePrice) : avg;
          const eps = core ? core.calcPriceEps(bePrice || pos.stop) : 1e-6;
          const isLocked = isProt && st && (pos.side === '空' ? pos.stop < st.bePrice - eps : pos.stop > st.bePrice + eps);
          const baseLabel = isLocked ? '锁利止损' : (isProt ? '保本止损' : '止损');
          const prefix = canDragPos ? '↕ ' : '';
          const idTag = positions.length > 1 ? `#${pos.id} ` : '';
          const stopLine = this.candleSeries.createPriceLine({
            price: pos.stop,
            color: isProt ? T.be : T.stop,
            lineWidth: isProt ? 2 : 1,
            lineStyle: LC.LineStyle.Dashed,
            axisLabelVisible: true,
            title: `${prefix}${idTag}${baseLabel}`,
          });
          this.priceLines.push(stopLine);
          this.posStopLines.push({
            pid: pos.id,
            side: pos.side,
            avgEntry: avg,
            qty: Number(pos.qty) || 0,
            bePrice,
            price: pos.stop,
            line: stopLine,
            lineWidth: isProt ? 2 : 1,
            origColor: isProt ? T.be : T.stop,
            origTitle: `${prefix}${idTag}${baseLabel}`,
          });
        }
        if (pos.tp > 0) {
          this.priceLines.push(this.candleSeries.createPriceLine({
            price: pos.tp,
            color: T.tp,
            lineWidth: 1,
            lineStyle: LC.LineStyle.Dotted,
            axisLabelVisible: true,
            title: '止盈',
          }));
        }
        if (pos.liqPrice > 0) {
          this.priceLines.push(this.candleSeries.createPriceLine({
            price: pos.liqPrice,
            color: T.liq,
            lineWidth: 1,
            lineStyle: LC.LineStyle.LargeDashed,
            axisLabelVisible: true,
            title: '强平',
          }));
        }
      }
    }

    startPricePick(callback) {
      this.pickCallback = typeof callback === 'function' ? callback : null;
      this.clearPickLine();
    }

    cancelPricePick() {
      this.pickCallback = null;
      this.clearPickLine();
    }

    _setPickLine(price) {
      this.clearPickLine();
      if (!this.candleSeries || !root.LightweightCharts || !(price > 0)) return;
      this.pickLine = this.candleSeries.createPriceLine({
        price,
        color: this._t().pick,
        lineWidth: 1,
        lineStyle: root.LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: '选定止损',
      });
    }

    clearPickLine() {
      if (this.pickLine && this.candleSeries) {
        try { this.candleSeries.removePriceLine(this.pickLine); } catch {}
      }
      this.pickLine = null;
    }

    setDraftStopOverlay(opts) {
      if (!opts || !opts.active) {
        this.clearDraftStopOverlay();
        return;
      }
      const stops = opts.stops || {};
      const side = opts.side === '空' ? '空' : '多';
      const entry = Number(opts.entry) || 0;
      const selectedStop = Number(opts.selectedStop) || 0;
      const stopMethod = opts.stopMethod || '';
      const draggable = !!opts.draggable;
      const showEntry = !!opts.showEntry;
      const labelPrefix = opts.labelPrefix || '';
      const sig = [
        this.themeName,
        side,
        entry,
        stops.bar || '',
        stops.swing || '',
        stops.atr || '',
        selectedStop,
        stopMethod,
        draggable ? 1 : 0,
        showEntry ? 1 : 0,
        labelPrefix,
      ].join('|');

      this.draftStopState = {
        active: true,
        side,
        entry,
        stops: { bar: stops.bar || null, swing: stops.swing || null, atr: stops.atr || null },
        selectedStop: selectedStop > 0 ? selectedStop : null,
        stopMethod,
        draggable,
        showEntry,
        labelPrefix,
        onSelectTier: typeof opts.onSelectTier === 'function' ? opts.onSelectTier : null,
        onTapPrice: typeof opts.onTapPrice === 'function' ? opts.onTapPrice : null,
        onDragStop: typeof opts.onDragStop === 'function' ? opts.onDragStop : null,
        onDragInvalid: typeof opts.onDragInvalid === 'function' ? opts.onDragInvalid : null,
        formatDragRisk: typeof opts.formatDragRisk === 'function' ? opts.formatDragRisk : null,
      };

      if (this._stopDrag && this._stopDrag.kind === 'draft') return;
      if (sig === this._draftStopSig) return;
      this._draftStopSig = sig;
      this._redrawDraftStopLines();
    }

    clearDraftStopOverlay() {
      if (this._stopDrag?.kind === 'draft') this._abortStopDrag(false);
      this._removeDraftStopLines();
      this.draftStopState = null;
      this._draftStopSig = '';
    }

    _removeDraftStopLines() {
      if (this.candleSeries) {
        for (const item of this.draftStopLines) {
          try { this.candleSeries.removePriceLine(item.line); } catch {}
        }
      }
      this.draftStopLines = [];
    }

    _redrawDraftStopLines() {
      this._removeDraftStopLines();
      const st = this.draftStopState;
      if (!st || !st.active || !this.candleSeries || !root.LightweightCharts) return;
      const LC = root.LightweightCharts;
      const T = this._t();

      if (st.showEntry && st.entry > 0) {
        try {
          const line = this.candleSeries.createPriceLine({
            price: st.entry,
            color: T.draftEntry,
            lineWidth: 1,
            lineStyle: LC.LineStyle.Dotted,
            axisLabelVisible: false,
            title: st.side === '空' ? '空单参考' : '多单参考',
          });
          this.draftStopLines.push({ key: 'entry', price: st.entry, color: T.draftEntry, lineWidth: 1, line });
        } catch {}
      }

      for (const k of STOP_TIER_ORDER) {
        const p = Number(st.stops?.[k]);
        if (!(p > 0)) continue;
        const spec = STOP_TIER_SPEC[k];
        const selected = st.stopMethod === k;
        const lw = selected ? 2 : 1;
        const title = selected
          ? (st.draggable ? `↕ 止损·${spec.short}` : `止损·${spec.short}`)
          : `${st.labelPrefix}${spec.short}`;
        try {
          const line = this.candleSeries.createPriceLine({
            price: p,
            color: spec.color,
            lineWidth: lw,
            lineStyle: selected ? LC.LineStyle.Solid : LC.LineStyle.Dashed,
            axisLabelVisible: true,
            title,
          });
          this.draftStopLines.push({ key: k, price: p, color: spec.color, lineWidth: lw, line });
        } catch {}
      }

      if (st.selectedStop > 0 && !STOP_TIER_SPEC[st.stopMethod]) {
        const title = st.draggable ? '↕ 止损·自定' : '止损·自定';
        try {
          const line = this.candleSeries.createPriceLine({
            price: st.selectedStop,
            color: CUSTOM_STOP_COLOR,
            lineWidth: 2,
            lineStyle: LC.LineStyle.Solid,
            axisLabelVisible: true,
            title,
          });
          this.draftStopLines.push({ key: 'custom', price: st.selectedStop, color: CUSTOM_STOP_COLOR, lineWidth: 2, line });
        } catch {}
      }
    }

    _hitDraftStopLine(localY, tol = 14) {
      if (!this.candleSeries || !this.draftStopLines.length || !Number.isFinite(localY)) return null;
      let best = null;
      let bestDist = tol + 1;
      for (const item of this.draftStopLines) {
        if (item.key === 'entry') continue;
        let py = null;
        try { py = this.candleSeries.priceToCoordinate(item.price); } catch {}
        if (py == null || !Number.isFinite(py)) continue;
        const dist = Math.abs(py - localY);
        if (dist <= tol && (dist < bestDist - 2 || (Math.abs(dist - bestDist) <= 2 && item.lineWidth === 2))) {
          bestDist = dist;
          best = item;
        }
      }
      return best;
    }

    _hitPosStopLine(localY, tol = 14) {
      if (!this.candleSeries || !this.posStopLines.length || !Number.isFinite(localY)) return null;
      let best = null;
      let bestDist = tol + 1;
      for (const item of this.posStopLines) {
        let py = null;
        try { py = this.candleSeries.priceToCoordinate(item.price); } catch {}
        if (py == null || !Number.isFinite(py)) continue;
        const dist = Math.abs(py - localY);
        if (dist <= tol && dist < bestDist) {
          bestDist = dist;
          best = item;
        }
      }
      return best;
    }

    _restoreChartInteraction() {
      if (!this.chart) return;
      try {
        this.chart.applyOptions({
          handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
          handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
        });
      } catch {}
    }

    _abortStopDrag(redraw = true) {
      if (!this._stopDrag) return;
      const prev = this._stopDrag;
      this._stopDrag = null;
      this.mainEl?.classList.remove('is-stop-dragging');
      this.stopDragBadgeEl?.classList.add('hidden');
      this._restoreChartInteraction();
      if (redraw) {
        if (prev.kind === 'draft' && this.draftStopState?.active) {
          this._redrawDraftStopLines();
        } else if (prev.kind === 'pos') {
          this._restorePosDragLine(prev);
        }
      }
    }

    _restorePosDragLine(drag) {
      if (this._pendingPosSync) {
        const pending = this._pendingPosSync;
        this._pendingPosSync = null;
        this.syncPositionLines(pending.positions, pending.curPrice, pending.cfg);
        return;
      }
      if (!drag?.liveLine) return;
      try {
        drag.liveLine.applyOptions({
          price: drag.origPrice,
          color: drag.origColor,
          lineWidth: drag.origLineWidth,
          lineStyle: root.LightweightCharts.LineStyle.Dashed,
          title: drag.origTitle,
        });
      } catch {}
    }

    _bindStopDragListeners() {
      if (!this.mainEl || this._stopPointerDown) return;
      const core = () => root.SimCore;

      this._stopPointerDown = e => {
        if (!this.candleSeries) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        const rc = this.mainEl.getBoundingClientRect();
        const localY = e.clientY - rc.top;
        const tol = e.pointerType === 'touch' ? 18 : 11;

        const st = this.draftStopState;
        if (st && st.active && st.draggable && this.draftStopLines.length) {
          const hit = this._hitDraftStopLine(localY, tol);
          if (!hit) return;
          const entry = st.entry > 0 ? st.entry : this._getRefPrice();
          if (!(entry > 0)) return;
          e.preventDefault();
          e.stopPropagation();
          this._stopDrag = {
            kind: 'draft',
            id: e.pointerId,
            hitKey: hit.key,
            origPrice: hit.price,
            entry,
            side: st.side,
            startY: e.clientY,
            moved: false,
            price: hit.price,
            liveLine: hit.line,
          };
          this.mainEl.classList.add('is-stop-dragging');
          try { this.chart?.applyOptions({ handleScroll: false, handleScale: false }); } catch {}
          try { this.mainEl.setPointerCapture(e.pointerId); } catch {}
          return;
        }

        if (!this.pickCallback && this.posStopLines.length && this._posDragHandlers?.onDragPosStop) {
          const hitPos = this._hitPosStopLine(localY, tol);
          if (!hitPos) return;
          const livePx = this._getRefPrice();
          if (!(livePx > 0)) return;
          e.preventDefault();
          e.stopPropagation();
          this._stopDrag = {
            kind: 'pos',
            id: e.pointerId,
            pid: hitPos.pid,
            side: hitPos.side,
            avgEntry: hitPos.avgEntry,
            qty: hitPos.qty,
            bePrice: hitPos.bePrice,
            origPrice: hitPos.price,
            origColor: hitPos.origColor,
            origLineWidth: hitPos.lineWidth,
            origTitle: hitPos.origTitle,
            livePx,
            startY: e.clientY,
            moved: false,
            price: hitPos.price,
            liveLine: hitPos.line,
          };
          this.mainEl.classList.add('is-stop-dragging');
          try { this.chart?.applyOptions({ handleScroll: false, handleScale: false }); } catch {}
          try { this.mainEl.setPointerCapture(e.pointerId); } catch {}
        }
      };

      this._stopPointerMove = e => {
        const drag = this._stopDrag;
        if (!drag || e.pointerId !== drag.id || !this.candleSeries || !this.mainEl) return;
        const rc = this.mainEl.getBoundingClientRect();
        const plotH = Math.max(40, rc.height - (this._cachedTsH || 26));
        const localY = Math.max(8, Math.min(plotH - 8, e.clientY - rc.top));
        if (Math.abs(e.clientY - drag.startY) >= 5) drag.moved = true;
        if (!drag.moved) return;

        const rawPx = this.candleSeries.coordinateToPrice(localY);
        if (!Number.isFinite(rawPx) || !(rawPx > 0)) return;
        const c = core();
        const T = this._t();
        const rounded = c ? c.roundSig(rawPx, 7) : Number(rawPx.toPrecision(7));
        drag.price = rounded;
        const badge = this.stopDragBadgeEl;

        if (drag.kind === 'draft') {
          const entrySig = c ? c.roundSig(drag.entry, 7) : drag.entry;
          const valid = drag.side === '空'
            ? (rounded > drag.entry && rounded > entrySig)
            : (rounded < drag.entry && rounded < entrySig);

          try {
            drag.liveLine.applyOptions({
              price: rounded,
              color: valid ? CUSTOM_STOP_COLOR : '#94a3b8',
              lineWidth: 2,
              lineStyle: root.LightweightCharts.LineStyle.Solid,
              title: '↕ 止损·拖拽',
            });
          } catch {}

          if (badge) {
            const pct = ((rounded / drag.entry) - 1) * 100;
            const pxTxt = c ? c.formatPrice(rounded) : String(rounded);
            const riskTxt = valid && this.draftStopState?.formatDragRisk
              ? this.draftStopState.formatDragRisk(rounded)
              : '';
            badge.textContent = valid
              ? `↕ 止损 ${pxTxt} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%${riskTxt ? ' · ' + riskTxt : ''})`
              : `⚠ 止损须在${drag.side === '空' ? '现价上方' : '现价下方'}`;
            badge.dataset.valid = valid ? 'true' : 'false';
            badge.dataset.profit = 'false';
            const top = Math.round(Math.max(8, Math.min(plotH - 32, localY - 14)));
            badge.style.transform = `translate3d(0, ${top}px, 0)`;
            badge.classList.remove('hidden');
          }
          return;
        }

        // Open-position stop drag
        const curPx = this._getRefPrice() || drag.livePx;
        const curSig = c ? c.roundSig(curPx, 7) : curPx;
        const valid = drag.side === '空'
          ? (rounded > curPx && rounded > curSig)
          : (rounded < curPx && rounded < curSig);
        const beRef = drag.bePrice > 0 ? drag.bePrice : drag.avgEntry;
        const inProfit = valid && beRef > 0 && (drag.side === '空' ? rounded <= beRef : rounded >= beRef);

        try {
          drag.liveLine.applyOptions({
            price: rounded,
            color: !valid ? '#94a3b8' : (inProfit ? T.be : T.stop),
            lineWidth: 2,
            lineStyle: root.LightweightCharts.LineStyle.Solid,
            title: !valid ? '⚠ 止损反向' : (inProfit ? `↕ #${drag.pid} 锁利止损` : `↕ #${drag.pid} 止损`),
          });
        } catch {}

        if (badge) {
          const pxTxt = c ? c.formatPrice(rounded) : String(rounded);
          if (valid) {
            const dir = drag.side === '空' ? -1 : 1;
            const pct = drag.avgEntry > 0 ? ((rounded - drag.avgEntry) / drag.avgEntry) * 100 * dir : 0;
            const estPnl = drag.avgEntry > 0 && drag.qty > 0 ? (rounded - drag.avgEntry) * drag.qty * dir : null;
            const pnlTxt = estPnl != null && c ? ` · ${c.formatUsd(estPnl, true)}` : '';
            badge.textContent = `↕ #${drag.pid} 止损 ${pxTxt} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%${pnlTxt})`;
          } else {
            badge.textContent = `⚠ 止损须在${drag.side === '空' ? '现价上方' : '现价下方'}`;
          }
          badge.dataset.valid = valid ? 'true' : 'false';
          badge.dataset.profit = (valid && inProfit) ? 'true' : 'false';
          const top = Math.round(Math.max(8, Math.min(plotH - 32, localY - 14)));
          badge.style.transform = `translate3d(0, ${top}px, 0)`;
          badge.classList.remove('hidden');
        }
      };

      this._stopPointerEnd = e => {
        const drag = this._stopDrag;
        if (!drag || (e.pointerId != null && e.pointerId !== drag.id)) return;
        const cancelled = e.type === 'pointercancel';
        this._stopDrag = null;
        this.mainEl?.classList.remove('is-stop-dragging');
        this.stopDragBadgeEl?.classList.add('hidden');
        this._restoreChartInteraction();

        if (drag.kind === 'draft') {
          const st = this.draftStopState;
          if (cancelled || !st || !st.active) {
            if (st?.active) this._redrawDraftStopLines();
            return;
          }
          this._suppressPickClickUntil = Date.now() + 280;

          if (!drag.moved) {
            if (STOP_TIER_SPEC[drag.hitKey] && st.onSelectTier) {
              st.onSelectTier(drag.hitKey, drag.origPrice);
            } else {
              this._redrawDraftStopLines();
            }
            return;
          }

          const c = core();
          const entrySig = c ? c.roundSig(drag.entry, 7) : drag.entry;
          const valid = drag.side === '空'
            ? (drag.price > drag.entry && drag.price > entrySig)
            : (drag.price < drag.entry && drag.price < entrySig);
          if (!valid) {
            this._redrawDraftStopLines();
            st.onDragInvalid?.(drag.side, drag.entry);
            return;
          }
          st.onDragStop?.(drag.price);
          return;
        }

        // Open-position stop drag release
        this._suppressPickClickUntil = Date.now() + 280;
        if (cancelled || !drag.moved) {
          this._restorePosDragLine(drag);
          return;
        }
        const c = core();
        const curPx = this._getRefPrice() || drag.livePx;
        const curSig = c ? c.roundSig(curPx, 7) : curPx;
        const valid = drag.side === '空'
          ? (drag.price > curPx && drag.price > curSig)
          : (drag.price < curPx && drag.price < curSig);
        if (!valid) {
          this._restorePosDragLine(drag);
          this._posDragHandlers?.onDragPosStopInvalid?.(drag.side, curPx);
          return;
        }
        this._pendingPosSync = null;
        this._posDragHandlers?.onDragPosStop?.(drag.pid, drag.price, drag.origPrice);
      };

      this.mainEl.addEventListener('pointerdown', this._stopPointerDown, true);
      root.addEventListener('pointermove', this._stopPointerMove);
      root.addEventListener('pointerup', this._stopPointerEnd);
      root.addEventListener('pointercancel', this._stopPointerEnd);
    }

    alignPanes() {
      if (!this.chart) return;
      this._refreshMetrics();
      if (!this.macdChart) return;
      const charts = [this.chart, this.macdChart];
      let maxW = 66;
      for (const c of charts) {
        try {
          const w = c.priceScale('right').width();
          if (w > maxW) maxW = Math.ceil(w);
        } catch {}
      }
      this._cachedAxisW = maxW;
      for (const c of charts) {
        try { c.applyOptions({ rightPriceScale: { minimumWidth: maxW } }); } catch {}
      }
    }

    destroy() {
      this._abortStopDrag(false);
      this.clearOrderPriceFocus();
      if (this._resizeHandler) root.removeEventListener('resize', this._resizeHandler);
      if (this._leaveHandler && this.mainEl) this.mainEl.removeEventListener('pointerleave', this._leaveHandler);
      if (this._stopPointerDown && this.mainEl) this.mainEl.removeEventListener('pointerdown', this._stopPointerDown, true);
      if (this._stopPointerMove) root.removeEventListener('pointermove', this._stopPointerMove);
      if (this._stopPointerEnd) {
        root.removeEventListener('pointerup', this._stopPointerEnd);
        root.removeEventListener('pointercancel', this._stopPointerEnd);
      }
      try { this.axisPctEl?.remove(); } catch {}
      try { this.stopDragBadgeEl?.remove(); } catch {}
      this.axisPctEl = null;
      this.stopDragBadgeEl = null;
      this.posStopLines = [];
      this._pendingPosSync = null;
      this.draftStopLines = [];
      this.draftStopState = null;
      try { this._ro?.disconnect(); } catch {}
      this._destroyMacdChart();
      try { this.chart?.remove(); } catch {}
      this.chart = this.volChart = this.macdChart = null;
    }
  }

  root.PerpChart = {
    PerpChartController,
    computeStopFocusBounds,
    priceFormatFor,
    parseMaPeriods,
    STOP_TIER_ORDER,
    STOP_TIER_SPEC,
    CUSTOM_STOP_COLOR,
  };
  if (typeof module !== 'undefined') module.exports = root.PerpChart;
})(typeof window !== 'undefined' ? window : globalThis);
