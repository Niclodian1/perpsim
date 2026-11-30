// apps/perpsim-mobile/js/chart.js
// Lightweight Charts v4 封装：主 K 线 + 成交量 + MACD + 动态均线 + 实时形成棒更新 + 持仓价格线 + 点击图表选止损价
(function (root) {
  'use strict';

  const MA_COLORS = ['#f5a623', '#60a5fa', '#a78bfa', '#26c485', '#f2647d', '#8c97a8'];
  const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif';

  const THEMES = {
    dark: {
      bg: '#0c111b',
      text: '#9aa7bc',
      muted: '#617087',
      grid: 'rgba(148, 163, 184, 0.08)',
      border: 'rgba(148, 163, 184, 0.16)',
      up: '#10b981',
      down: '#f43f5e',
      upVol: 'rgba(16, 185, 129, 0.42)',
      downVol: 'rgba(244, 63, 94, 0.42)',
      entryLong: '#38bdf8',
      entryShort: '#e879f9',
      stop: '#f43f5e',
      be: '#10b981',
      tp: '#22c55e',
      liq: '#fb7185',
      pick: '#38bdf8',
    },
    light: {
      bg: '#ffffff',
      text: '#475569',
      muted: '#94a3b8',
      grid: 'rgba(15, 23, 42, 0.06)',
      border: 'rgba(15, 23, 42, 0.12)',
      up: '#059669',
      down: '#e11d48',
      upVol: 'rgba(5, 150, 105, 0.36)',
      downVol: 'rgba(225, 29, 72, 0.36)',
      entryLong: '#0284c7',
      entryShort: '#c026d3',
      stop: '#e11d48',
      be: '#059669',
      tp: '#16a34a',
      liq: '#dc2626',
      pick: '#0284c7',
    },
  };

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
      this.overlays = { ma: true, vol: true, macd: false, ...(opts.overlays || {}) };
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
      this.pickLine = null;
      this.pickCallback = null;

      this.candles = [];
      this.livePrice = 0;
      this._lastCursorY = null;
      this.axisPctEl = null;
      this._syncing = false;
      this._resizeHandler = null;
      this._leaveHandler = null;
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

      this.chart = LC.createChart(this.mainEl, this._baseOpts(true));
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

      if (this.volEl) {
        this.volChart = LC.createChart(this.volEl, this._baseOpts(false));
        this.volSeries = this.volChart.addHistogramSeries({
          priceFormat: { type: 'volume' },
          priceScaleId: 'right',
          lastValueVisible: false,
          priceLineVisible: false,
        });
        this.volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.14, bottom: 0.02 } });
      }

      if (this.macdEl) {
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
      }

      const syncRange = range => {
        if (!range || this._syncing) return;
        this._syncing = true;
        try {
          this.chart?.timeScale().setVisibleLogicalRange(range);
          this.volChart?.timeScale().setVisibleLogicalRange(range);
          this.macdChart?.timeScale().setVisibleLogicalRange(range);
        } catch {}
        this._syncing = false;
      };
      this.chart.timeScale().subscribeVisibleLogicalRangeChange(syncRange);
      this.volChart?.timeScale().subscribeVisibleLogicalRangeChange(syncRange);
      this.macdChart?.timeScale().subscribeVisibleLogicalRangeChange(syncRange);

      this.chart.subscribeCrosshairMove(param => {
        const plotW = Math.max(0, (this.mainEl?.clientWidth || 0) - this._rightAxisWidth());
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

      this.chart.subscribeClick(param => {
        if (!this.pickCallback || !param || !param.point || !this.candleSeries) return;
        const px = this.candleSeries.coordinateToPrice(param.point.y);
        if (Number.isFinite(px) && px > 0) {
          const rounded = root.SimCore ? root.SimCore.roundSig(px, 7) : Number(px.toPrecision(7));
          this._setPickLine(rounded);
          const cb = this.pickCallback;
          this.pickCallback = null;
          cb(rounded);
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

    _rightAxisWidth() {
      try {
        const w = this.chart?.priceScale('right')?.width();
        if (Number.isFinite(w) && w > 20) return Math.ceil(w);
      } catch {}
      return 66;
    }

    _plotHeight() {
      const total = this.mainEl?.clientHeight || 0;
      let tsH = 26;
      try {
        const h = this.chart?.timeScale()?.height?.();
        if (Number.isFinite(h) && h > 0) tsH = h;
      } catch {}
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
      this.chart.applyOptions(this._baseOpts(true));
      this.candleSeries.applyOptions({
        upColor: T.up, downColor: T.down,
        borderUpColor: T.up, borderDownColor: T.down,
        wickUpColor: T.up, wickDownColor: T.down,
      });
      this.volChart?.applyOptions(this._baseOpts(false));
      this.macdChart?.applyOptions(this._baseOpts(false));
      if (this.candles.length) this._renderSubPanes();
    }

    setOverlays(overlays) {
      this.overlays = { ...this.overlays, ...(overlays || {}) };
      if (this.volEl) this.volEl.style.display = this.overlays.vol ? '' : 'none';
      if (this.macdEl) this.macdEl.style.display = this.overlays.macd ? '' : 'none';
      for (const m of this.maSeries) {
        m.series.applyOptions({ visible: !!this.overlays.ma });
      }
      requestAnimationFrame(() => this.alignPanes());
    }

    setMaPeriods(raw) {
      this.maPeriods = parseMaPeriods(raw);
      if (this.candles.length) this._rebuildMaSeries();
    }

    setCandles(bars, tf) {
      this._ensureCharts();
      if (!this.chart) return;
      this.tf = tf || this.tf;
      this.candles = Array.isArray(bars) ? bars.map(b => ({
        time: Number(b.time),
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        volume: Number(b.volume) || 0,
      })).filter(b => Number.isFinite(b.time) && b.close > 0) : [];

      this.chart.applyOptions({
        timeScale: { timeVisible: this.tf !== '1D' && this.tf !== '1W', secondsVisible: false },
      });

      const refPx = this.candles.length ? this.candles[this.candles.length - 1].close : 0;
      this.livePrice = refPx > 0 ? refPx : 0;
      this._hideAxisPct();
      const fmt = priceFormatFor(refPx || 100);
      this.candleSeries.applyOptions({ priceFormat: fmt });
      this.candleSeries.setData(this.candles.map(b => ({
        time: b.time, open: b.open, high: b.high, low: b.low, close: b.close,
      })));

      this._rebuildMaSeries(fmt);
      this._renderSubPanes();

      if (this.candles.length) {
        const count = this.candles.length;
        const visibleBars = Math.min(count, 88);
        const range = { from: Math.max(0, count - visibleBars), to: count + 5 };
        this.chart.timeScale().setVisibleLogicalRange(range);
        this.volChart?.timeScale().setVisibleLogicalRange(range);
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
      const last = this.candles[n - 1];
      if (clean.time < last.time) return;
      if (clean.time === last.time) {
        this.candles[n - 1] = clean;
      } else {
        this.candles.push(clean);
      }
      this.livePrice = clean.close;
      if (this._lastCursorY != null) this._updateAxisPct(this._lastCursorY);

      const T = this._t();
      try {
        this.candleSeries.update({
          time: clean.time, open: clean.open, high: clean.high, low: clean.low, close: clean.close,
        });
        this.volSeries?.update({
          time: clean.time, value: clean.volume, color: clean.close >= clean.open ? T.upVol : T.downVol,
        });
      } catch {}

      // 更新最后一根均线点
      const idx = this.candles.length - 1;
      for (let i = 0; i < this.maSeries.length; i++) {
        const item = this.maSeries[i];
        const p = item.period;
        if (idx + 1 >= p) {
          let sum = 0;
          for (let k = idx - p + 1; k <= idx; k++) sum += this.candles[k].close;
          try { item.series.update({ time: clean.time, value: sum / p }); } catch {}
        }
      }

      // 仅在 MACD 面板展开时增量更新 MACD 最后一点
      if (this.overlays.macd && this.macdChart && root.SimCore) {
        const closes = this.candles.map(c => c.close);
        const m = root.SimCore.computeMacd(closes);
        const lastH = m.hist[idx];
        try {
          this.macdHist.update({ time: clean.time, value: lastH, color: lastH >= 0 ? T.up : T.down });
          this.macdDiff.update({ time: clean.time, value: m.diff[idx] });
          this.macdDea.update({ time: clean.time, value: m.dea[idx] });
        } catch {}
      }

      if (this.onCrosshair) {
        this.onCrosshair(clean, this._maValuesAtIndex(idx), false);
      }
    }

    _rebuildMaSeries(fmt) {
      if (!this.chart) return;
      const core = root.SimCore;
      const refPx = this.candles.length ? this.candles[this.candles.length - 1].close : 100;
      const priceFormat = fmt || priceFormatFor(refPx);
      const closes = this.candles.map(c => c.close);

      while (this.maSeries.length < this.maPeriods.length) {
        const s = this.chart.addLineSeries({
          lineWidth: 1.3,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          priceFormat,
        });
        this.maSeries.push({ period: 0, series: s });
      }
      while (this.maSeries.length > this.maPeriods.length) {
        const { series } = this.maSeries.pop();
        try { this.chart.removeSeries(series); } catch {}
      }

      this.maPeriods.forEach((p, i) => {
        const item = this.maSeries[i];
        item.period = p;
        item.series.applyOptions({
          color: MA_COLORS[i % MA_COLORS.length],
          visible: !!this.overlays.ma,
          priceFormat,
        });
        const vals = core ? core.sma(closes, p) : [];
        const pts = [];
        for (let j = 0; j < this.candles.length; j++) {
          if (vals[j] != null) pts.push({ time: this.candles[j].time, value: vals[j] });
        }
        item.series.setData(pts);
      });
    }

    _renderSubPanes() {
      const T = this._t();
      if (this.volSeries) {
        this.volSeries.setData(this.candles.map(c => ({
          time: c.time,
          value: c.volume,
          color: c.close >= c.open ? T.upVol : T.downVol,
        })));
      }
      if (this.macdHist && root.SimCore) {
        const m = root.SimCore.computeMacd(this.candles.map(c => c.close));
        this.macdHist.setData(this.candles.map((c, i) => ({
          time: c.time,
          value: m.hist[i],
          color: m.hist[i] >= 0 ? T.up : T.down,
        })));
        this.macdDiff.setData(this.candles.map((c, i) => ({ time: c.time, value: m.diff[i] })));
        this.macdDea.setData(this.candles.map((c, i) => ({ time: c.time, value: m.dea[i] })));
      }
    }

    syncPositionLines(positions = [], curPrice, cfg) {
      if (!this.candleSeries || !root.LightweightCharts) return;
      const LC = root.LightweightCharts;
      const T = this._t();
      const core = root.SimCore;

      for (const pl of this.priceLines) {
        try { this.candleSeries.removePriceLine(pl); } catch {}
      }
      this.priceLines = [];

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
          const eps = core ? core.calcPriceEps(st?.bePrice || pos.stop) : 1e-6;
          const isLocked = isProt && st && (pos.side === '空' ? pos.stop < st.bePrice - eps : pos.stop > st.bePrice + eps);
          const label = isLocked ? '锁利止损' : (isProt ? '保本止损' : '止损');
          this.priceLines.push(this.candleSeries.createPriceLine({
            price: pos.stop,
            color: isProt ? T.be : T.stop,
            lineWidth: isProt ? 2 : 1,
            lineStyle: LC.LineStyle.Dashed,
            axisLabelVisible: true,
            title: label,
          }));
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

    alignPanes() {
      if (!this.chart) return;
      const charts = [this.chart, this.volChart, this.macdChart].filter(Boolean);
      let maxW = 66;
      for (const c of charts) {
        try {
          const w = c.priceScale('right').width();
          if (w > maxW) maxW = Math.ceil(w);
        } catch {}
      }
      for (const c of charts) {
        try { c.applyOptions({ rightPriceScale: { minimumWidth: maxW } }); } catch {}
      }
    }

    destroy() {
      if (this._resizeHandler) root.removeEventListener('resize', this._resizeHandler);
      if (this._leaveHandler && this.mainEl) this.mainEl.removeEventListener('pointerleave', this._leaveHandler);
      try { this.axisPctEl?.remove(); } catch {}
      this.axisPctEl = null;
      try { this._ro?.disconnect(); } catch {}
      try { this.chart?.remove(); } catch {}
      try { this.volChart?.remove(); } catch {}
      try { this.macdChart?.remove(); } catch {}
      this.chart = this.volChart = this.macdChart = null;
    }
  }

  root.PerpChart = { PerpChartController, priceFormatFor, parseMaPeriods };
  if (typeof module !== 'undefined') module.exports = root.PerpChart;
})(typeof window !== 'undefined' ? window : globalThis);
