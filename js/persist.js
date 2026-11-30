// apps/perpsim-mobile/js/persist.js
// IndexedDB + localStorage 双写持久化、单调 revision 防乱序/防回滚、双副本校验恢复、JSON 备份导出/导入、CSV 分享/下载
(function (root) {
  'use strict';

  const DB_NAME = 'perpsim-db';
  const DB_VERSION = 1;
  const STORE_NAME = 'kv';
  const STATE_KEY = 'account_state_v1';
  const UI_KEY = 'ui_prefs_v1';
  const LS_STATE_KEY = 'perpsim_state_v1';
  const LS_UI_KEY = 'perpsim_ui_v1';

  const DEFAULT_UI_PREFS = {
    theme: 'dark', // 'dark' | 'light'
    exchange: 'hyperliquid',
    symbol: 'BTC',
    tf: '1H',
    tab: 'trade', // 'markets' | 'trade' | 'positions' | 'review'
    orderMode: 'risk', // 'risk' | 'margin'
    overlays: { ma: true, vol: true, macd: false },
  };

  let dbPromise = null;
  let writeChain = Promise.resolve({ lsOk: true, idbOk: true });
  let lastPersistRev = 0;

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
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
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
      idbGet(STATE_KEY),
      Promise.resolve(lsGet(LS_STATE_KEY)),
    ]);

    // 先对双副本分别消毒校验，避免损坏的新副本覆盖完好的旧副本
    const idbClean = core && idbRaw ? core.sanitizeStateBackup(idbRaw) : idbRaw;
    const lsClean = core && lsRaw ? core.sanitizeStateBackup(lsRaw) : lsRaw;

    let chosen = null;
    if (idbClean && lsClean) {
      chosen = compareStateFreshness(lsClean, idbClean) > 0 ? lsClean : idbClean;
    } else {
      chosen = idbClean || lsClean || null;
    }

    if (!chosen) {
      chosen = core ? core.createInitialState() : null;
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

    const snapshot = JSON.parse(JSON.stringify(state));
    // 1) 同步镜像写 localStorage，防 iOS 锁屏/切后台时异步事务中断
    const lsOk = lsSet(LS_STATE_KEY, snapshot);
    // 2) 串行写 IndexedDB，保证顺序不乱，并回传双写提交状态
    writeChain = writeChain
      .then(async () => {
        const idbOk = await idbSet(STATE_KEY, snapshot);
        return { lsOk, idbOk };
      })
      .catch(() => ({ lsOk, idbOk: false }));
    return writeChain;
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
