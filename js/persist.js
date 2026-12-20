// apps/perpsim-mobile/js/persist.js
// IndexedDB + localStorage 双写持久化、单调 revision 防乱序/防回滚、双副本校验恢复、JSON 备份导出/导入、CSV 分享/下载
(function (root) {
  'use strict';

  const DB_NAME = 'perpsim-db';
  const DB_VERSION = 2;
  const STORE_NAME = 'kv';
  const HISTORY_STORE = 'history';
  const STATE_KEY = 'account_state_v1';
  const HIST_TRADES_KEY = 'trades_v1';
  const HIST_FUNDING_KEY = 'funding_v1';
  const HIST_CURVE_KEY = 'equity_curve_v1';
  const UI_KEY = 'ui_prefs_v1';
  const LS_STATE_KEY = 'perpsim_state_v1';
  const LS_UI_KEY = 'perpsim_ui_v1';
  const HOT_LS_THRESHOLD = 30;
  const HOT_LS_TRADES_CAP = 20;
  const HOT_LS_FUNDING_CAP = 20;
  const HOT_LS_CURVE_CAP = 120;

  const DEFAULT_UI_PREFS = {
    theme: 'dark', // 'dark' | 'light'
    exchange: 'hyperliquid',
    symbol: 'BTC',
    tf: '1H',
    tab: 'trade', // 'markets' | 'trade' | 'positions' | 'review'
    orderMode: 'risk', // 'risk' | 'margin'
    overlays: { ma: true, vol: true, macd: false, stops: false },
  };

  let dbPromise = null;
  let writeChain = Promise.resolve({ lsOk: true, idbOk: true });
  let lastPersistRev = 0;
  let lastIdbTradesRef = null;
  let lastIdbFundingRef = null;
  let lastIdbCurveRef = null;
  let pendingIdbJob = null;

  function openDb() {
    if (typeof root.indexedDB === 'undefined') return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(resolve => {
      try {
        const req = root.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
          if (!db.objectStoreNames.contains(HISTORY_STORE)) {
            db.createObjectStore(HISTORY_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  }

  function supportsSplitHistory(db) {
    try {
      return !!(db && Number(db.version) >= 2 && db.objectStoreNames?.contains?.(HISTORY_STORE));
    } catch {
      return false;
    }
  }

  async function idbGet(key) {
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbGetStateBundle() {
    const db = await openDb();
    if (!db) return null;
    if (!supportsSplitHistory(db)) {
      return idbGet(STATE_KEY);
    }
    return new Promise(resolve => {
      try {
        const tx = db.transaction([STORE_NAME, HISTORY_STORE], 'readonly');
        const kvStore = tx.objectStore(STORE_NAME);
        const histStore = tx.objectStore(HISTORY_STORE);
        let hot = null;
        let trades = null;
        let funding = null;
        let curve = null;
        const rHot = kvStore.get(STATE_KEY);
        const rTr = histStore.get(HIST_TRADES_KEY);
        const rFnd = histStore.get(HIST_FUNDING_KEY);
        const rCur = histStore.get(HIST_CURVE_KEY);
        rHot.onsuccess = () => { hot = rHot.result ?? null; };
        rTr.onsuccess = () => { trades = rTr.result ?? null; };
        rFnd.onsuccess = () => { funding = rFnd.result ?? null; };
        rCur.onsuccess = () => { curve = rCur.result ?? null; };
        tx.oncomplete = () => {
          if (!hot || typeof hot !== 'object') {
            resolve(null);
            return;
          }
          if (hot._idbSplit) {
            resolve({
              ...hot,
              trades: Array.isArray(trades) ? trades : (Array.isArray(hot.trades) ? hot.trades : []),
              fundingLedger: Array.isArray(funding) ? funding : (Array.isArray(hot.fundingLedger) ? hot.fundingLedger : []),
              equityCurve: Array.isArray(curve) && curve.length ? curve : (Array.isArray(hot.equityCurve) ? hot.equityCurve : []),
            });
            return;
          }
          resolve(hot);
        };
        tx.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbSet(key, value) {
    const db = await openDb();
    if (!db) return false;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  async function idbSaveStateSplit(stateSnap) {
    const db = await openDb();
    if (!db) return false;
    if (!supportsSplitHistory(db)) {
      return idbSet(STATE_KEY, stateSnap);
    }
    const tradesDirty = stateSnap.trades !== lastIdbTradesRef;
    const fundingDirty = stateSnap.fundingLedger !== lastIdbFundingRef;
    const curveDirty = stateSnap.equityCurve !== lastIdbCurveRef;
    const needHist = tradesDirty || fundingDirty || curveDirty;
    const hotRecord = {
      schemaVersion: stateSnap.schemaVersion,
      engineVersion: stateSnap.engineVersion,
      persistRev: stateSnap.persistRev,
      createdAt: stateSnap.createdAt,
      updatedAt: stateSnap.updatedAt,
      cfg: stateSnap.cfg,
      cashBalance: stateSnap.cashBalance,
      posSeq: stateSnap.posSeq,
      positions: stateSnap.positions,
      pendingFunding: stateSnap.pendingFunding,
      watchlist: stateSnap.watchlist,
      _idbSplit: true,
    };
    return new Promise(resolve => {
      try {
        const stores = needHist ? [STORE_NAME, HISTORY_STORE] : [STORE_NAME];
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore(STORE_NAME).put(hotRecord, STATE_KEY);
        if (needHist) {
          const histStore = tx.objectStore(HISTORY_STORE);
          if (tradesDirty) histStore.put(stateSnap.trades || [], HIST_TRADES_KEY);
          if (fundingDirty) histStore.put(stateSnap.fundingLedger || [], HIST_FUNDING_KEY);
          if (curveDirty) histStore.put(stateSnap.equityCurve || [], HIST_CURVE_KEY);
        }
        tx.oncomplete = () => {
          lastIdbTradesRef = stateSnap.trades;
          lastIdbFundingRef = stateSnap.fundingLedger;
          lastIdbCurveRef = stateSnap.equityCurve;
          resolve(true);
        };
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  function compactEquityCurve(curve, maxLen) {
    if (!Array.isArray(curve) || curve.length <= maxLen) return Array.isArray(curve) ? curve : [];
    return [curve[0], ...curve.slice(-(maxLen - 1))];
  }

  function buildHotLsPayload(state) {
    return {
      schemaVersion: state.schemaVersion,
      engineVersion: state.engineVersion,
      persistRev: state.persistRev,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      cfg: state.cfg,
      cashBalance: state.cashBalance,
      posSeq: state.posSeq,
      positions: state.positions,
      pendingFunding: state.pendingFunding,
      watchlist: state.watchlist,
      trades: Array.isArray(state.trades) ? state.trades.slice(0, HOT_LS_TRADES_CAP) : [],
      fundingLedger: Array.isArray(state.fundingLedger) ? state.fundingLedger.slice(0, HOT_LS_FUNDING_CAP) : [],
      equityCurve: compactEquityCurve(state.equityCurve, HOT_LS_CURVE_CAP),
      _lsHotOnly: true,
    };
  }

  function mergeByIdNewestFirst(primary, secondary, limit) {
    const out = [];
    const seen = new Set();
    for (const list of [primary, secondary]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item) continue;
        const id = item.id;
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        out.push(item);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  function lsGet(key) {
    try {
      const raw = root.localStorage?.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function lsSet(key, value) {
    try {
      root.localStorage?.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  function getSimCore() {
    if (root.SimCore) return root.SimCore;
    if (typeof require === 'function') {
      try { return require('./sim-core.js'); } catch {}
    }
    return null;
  }

  function compareStateFreshness(a, b) {
    const revA = Number(a?.persistRev) || 0;
    const revB = Number(b?.persistRev) || 0;
    if (revA !== revB) return revA - revB;
    return (Number(a?.updatedAt) || 0) - (Number(b?.updatedAt) || 0);
  }

  async function loadState() {
    const core = getSimCore();
    const [idbRaw, lsRaw] = await Promise.all([
      idbGetStateBundle(),
      Promise.resolve(lsGet(LS_STATE_KEY)),
    ]);

    // 先对双副本分别消毒校验，避免损坏的新副本覆盖完好的旧副本
    const idbClean = core && idbRaw ? core.sanitizeStateBackup(idbRaw) : idbRaw;
    const lsClean = core && lsRaw ? core.sanitizeStateBackup(lsRaw) : lsRaw;

    let chosen = null;
    if (idbClean && lsClean) {
      if (compareStateFreshness(lsClean, idbClean) > 0) {
        chosen = lsClean;
        // 若 localStorage 为紧凑热态副本且 IDB 保留完整历史，合并更早历史记录防丢失
        if (lsRaw && lsRaw._lsHotOnly) {
          chosen.trades = mergeByIdNewestFirst(lsClean.trades, idbClean.trades, 2000);
          chosen.fundingLedger = mergeByIdNewestFirst(lsClean.fundingLedger, idbClean.fundingLedger, 1000);
          if ((idbClean.equityCurve?.length || 0) > (lsClean.equityCurve?.length || 0)) {
            const lastLs = lsClean.equityCurve[lsClean.equityCurve.length - 1];
            const mergedCurve = idbClean.equityCurve.slice();
            if (lastLs && (!mergedCurve.length || lastLs.ts > mergedCurve[mergedCurve.length - 1].ts)) {
              mergedCurve.push(lastLs);
              if (mergedCurve.length > 500) mergedCurve.splice(1, mergedCurve.length - 500);
            }
            chosen.equityCurve = mergedCurve;
          }
        }
      } else {
        chosen = idbClean;
      }
    } else {
      chosen = idbClean || lsClean || null;
    }

    if (!chosen) {
      chosen = core ? core.createInitialState() : null;
    }
    if (chosen && chosen === idbClean && idbRaw?._idbSplit) {
      lastIdbTradesRef = chosen.trades;
      lastIdbFundingRef = chosen.fundingLedger;
      lastIdbCurveRef = chosen.equityCurve;
    } else {
      lastIdbTradesRef = null;
      lastIdbFundingRef = null;
      lastIdbCurveRef = null;
    }
    lastPersistRev = Math.max(lastPersistRev, Number(chosen?.persistRev) || 1);
    return chosen;
  }

  function saveState(state, opts = {}) {
    if (!state || typeof state !== 'object') return Promise.resolve({ lsOk: false, idbOk: false });
    const nextRev = Math.max(lastPersistRev, Number(state.persistRev) || 0) + (opts.bumpRev === false ? 0 : 1);
    lastPersistRev = nextRev;
    state.persistRev = nextRev;
    if (opts.forceFreshTimestamp) {
      state.updatedAt = Math.max(Date.now(), (Number(state.updatedAt) || 0) + 1);
    }

    // 1) 单次序列化写 localStorage（消除双重 JSON.stringify + JSON.parse；大历史时仅写 ~3KB 热态防卡顿与 5MB 溢出）
    const isLargeHistory = (state.trades?.length || 0) > HOT_LS_THRESHOLD
      || (state.fundingLedger?.length || 0) > HOT_LS_THRESHOLD;
    let lsOk;
    if (isLargeHistory && !opts.forceFreshTimestamp) {
      lsOk = lsSet(LS_STATE_KEY, buildHotLsPayload(state));
    } else {
      lsOk = lsSet(LS_STATE_KEY, state);
      if (!lsOk && isLargeHistory) {
        lsOk = lsSet(LS_STATE_KEY, buildHotLsPayload(state));
      }
    }

    // 2) 浅快照 + 最新覆盖合批写 IndexedDB（历史表引用未变时零写入、零 JSON 深拷贝）
    const snap = { ...state };
    if (pendingIdbJob) {
      pendingIdbJob.snap = snap;
      return pendingIdbJob.promise.then(idbOk => ({ lsOk, idbOk }));
    }

    const job = { snap, promise: null };
    pendingIdbJob = job;
    const flushPromise = writeChain
      .then(async () => {
        if (pendingIdbJob === job) pendingIdbJob = null;
        return idbSaveStateSplit(job.snap);
      })
      .catch(() => false);
    job.promise = flushPromise;
    writeChain = flushPromise.then(idbOk => ({ lsOk, idbOk }));
    return flushPromise.then(idbOk => ({ lsOk, idbOk }));
  }

  function nextPersistRev() {
    return lastPersistRev + 1;
  }

  async function loadUiPrefs() {
    const ls = lsGet(LS_UI_KEY);
    const idb = await idbGet(UI_KEY);
    const merged = {
      ...DEFAULT_UI_PREFS,
      ...(idb && typeof idb === 'object' ? idb : {}),
      ...(ls && typeof ls === 'object' ? ls : {}),
    };
    merged.overlays = {
      ...DEFAULT_UI_PREFS.overlays,
      ...(idb?.overlays || {}),
      ...(ls?.overlays || {}),
    };
    if (merged.theme !== 'light' && merged.theme !== 'dark') merged.theme = 'dark';
    return merged;
  }

  function saveUiPrefs(prefs) {
    const clean = {
      ...DEFAULT_UI_PREFS,
      ...(prefs || {}),
      overlays: { ...DEFAULT_UI_PREFS.overlays, ...(prefs?.overlays || {}) },
    };
    const lsOk = lsSet(LS_UI_KEY, clean);
    writeChain = writeChain
      .then(async () => ({ lsOk, idbOk: await idbSet(UI_KEY, clean) }))
      .catch(() => ({ lsOk, idbOk: false }));
    return writeChain;
  }

  function buildJsonBackup(state) {
    return JSON.stringify({
      app: 'perpsim-mobile',
      exportedAt: new Date().toISOString(),
      state,
    }, null, 2);
  }

  function parseJsonBackup(text) {
    const core = getSimCore();
    if (!core) return { ok: false, error: '核心引擎未加载' };
    try {
      const parsed = JSON.parse(String(text || ''));
      const rawState = parsed && typeof parsed === 'object' && parsed.state ? parsed.state : parsed;
      const clean = core.sanitizeStateBackup(rawState);
      if (!clean) return { ok: false, error: '备份格式无效或缺少账本数据' };
      return { ok: true, state: clean };
    } catch (e) {
      return { ok: false, error: `JSON 解析失败：${e?.message || '格式错误'}` };
    }
  }

  async function exportFile(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    try {
      if (typeof File === 'function' && navigator.share && navigator.canShare) {
        const file = new File([blob], filename, { type: mime });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: filename });
          return { ok: true, method: 'share' };
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return { ok: false, cancelled: true };
    }

    try {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(url);
        a.remove();
      }, 1000);
      return { ok: true, method: 'download' };
    } catch (e) {
      return { ok: false, error: e?.message || '导出失败' };
    }
  }

  const api = {
    DEFAULT_UI_PREFS,
    loadState,
    saveState,
    nextPersistRev,
    loadUiPrefs,
    saveUiPrefs,
    buildJsonBackup,
    parseJsonBackup,
    exportFile,
  };

  root.PerpPersist = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
