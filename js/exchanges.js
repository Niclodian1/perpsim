// apps/perpsim-mobile/js/exchanges.js
// 三大永续合约交易所统一行情适配器（Hyperliquid / OKX / Binance Futures）
// 特性:
//   - 统一公开 REST（合约列表 / K线 / 历史资金费率 / 离屏补算 K 线自动选粒度）
//   - 统一公开 WebSocket（实时跳价 / 标记价 / 实时K线 / 资金费率 + 心跳 + 指数退避重连）
//   - 支持可选代理 URL（空=浏览器直连，填 Cloudflare Worker URL 自动转发），Binance 451 友好提示
(function (root) {
  'use strict';

  const TF_LIST = ['15m', '1H', '4H', '1D', '1W'];
  const TF_SEC = {
    '1m': 60, '5m': 300, '15m': 900, '1H': 3600, '4H': 14400, '1D': 86400, '1W': 604800,
  };

  const HL_TF = { '1m': '1m', '5m': '5m', '15m': '15m', '1H': '1h', '4H': '4h', '1D': '1d', '1W': '1w' };
  const OKX_TF = { '1m': '1m', '5m': '5m', '15m': '15m', '1H': '1H', '4H': '4H', '1D': '1D', '1W': '1W' };
  const BN_TF = { '1m': '1m', '5m': '5m', '15m': '15m', '1H': '1h', '4H': '4h', '1D': '1d', '1W': '1w' };

  // 官方多域名容灾列表（www.binance.com / www.binance.info 与 www.okx.com / www.okx.ac / www.okx.cab 均实测支持浏览器 CORS）
  const EXCHANGE_HOSTS = {
    okx: ['https://www.okx.com', 'https://www.okx.ac', 'https://www.okx.cab'],
    binance: ['https://www.binance.com', 'https://www.binance.info', 'https://fapi.binance.com'],
  };
  const preferredHosts = {
    okx: EXCHANGE_HOSTS.okx[0],
    binance: EXCHANGE_HOSTS.binance[0],
  };
  const META_LS_PREFIX = 'perpsim_exmeta_v1:';
  const META_TTL_MS = 12 * 3600_000;
  const metaCache = { okx: null, binance: null };
  const metaInFlight = { okx: null, binance: null };
  const metaListeners = { okx: new Set(), binance: new Set() };
  let activeHlRpcClient = null;

  function setHyperliquidRpcClient(client) {
    activeHlRpcClient = client || null;
  }

  // 贵金属 / 能源 / 外汇等大宗商品永续标识集合（用于从 TradFi / HIP-3 中与美股精准区分）
  const COMMODITY_COINS = new Set([
    'XAU', 'XAG', 'XPT', 'XPD', 'XCU', 'GOLD', 'SILVER', 'PLATINUM', 'PALLADIUM', 'COPPER', 'ALUMINIUM',
    'CL', 'BZ', 'NG', 'NATGAS', 'WTI', 'BRENT', 'BRENTOIL', 'H100', 'EUR', 'JPY', 'GBP', 'DXY', 'USDBRL',
  ]);

  // 经 OKX / Binance 实盘合约校验且与加密货币零冲突的美股/全球股指/ETF 永续兜底集合
  // （当 600KB~1.2MB 的 instruments / exchangeInfo 尚未返回或慢网超时时，确保美股分类秒出、绝不出现「美股 0」）
  const KNOWN_STOCK_COINS = new Set((
    'AAOI,AAPL,ABBV,ACN,ADBE,ADI,AEHR,AGPU,AKAM,ALAB,AMAT,AMC,AMD,AMDL,AMGN,AMZN,ANET,ANT,ANTHROPIC,APLD,APP,ARM,ARTY,ASML,ASTS,AVGO,AXTI,' +
    'BABA,BAC,BBX,BE,BIDU,BILI,BITO,BMNR,BNC,BOT,BRKB,BSP,BWET,BX,BYD,CAT,CBRS,CCJ,CEG,CGNX,CIEN,COHR,COIN,COST,CRCL,CRDO,CRM,CRML,CRWD,CRWV,CSCO,' +
    'CSOPSAMSUNG2L,CSOPSKHYNIX2L,CVNA,CXMT,CYPH,DDOG,DELL,DIS,DJT,DKNG,DRAM,EBAY,EIDO,EQT,ETN,EWJ,EWT,EWY,EWZ,EWZS,FLEX,FLNC,FLY,FRHC,FWDI,' +
    'GDX,GE,GEV,GIGADEV,GILD,GLW,GME,GOOGL,GPRO,GS,GTLB,HANMI,HD,HIMS,HK0625,HK0700,HK0992,HK1810,HK1888,HOOD,HPE,HUT,HYUNDAI,' +
    'IBIT,IBKR,IBM,IGV,ILMN,INFQ,INTC,INTW,IONQ,IREN,ISRG,IWM,JD,JNJ,JP225,JPM,KIOXIA,KLAC,KO,KODEX200,KORU,KR200,KSTR,KUAISHOU,KWEB,' +
    'LGELECTRONICS,LI,LITE,LLY,LRCX,LUNR,LYTE,MARA,MCD,MDB,MDT,MEITUAN,MELI,META,MINIMAX,MOONSHOT,MP,MPWR,MRK,MRNA,MRVL,MSFT,MSTR,MSTU,MU,MURATA,MUU,MVLL,' +
    'NAVER,NBIS,NET,NFLX,NIO,NKE,NOK,NOW,NU,NVDA,NVDL,NVO,OKLO,OKTA,ONDS,OPENAI,ORCL,OSCR,OURA,OUST,OXY,PANW,PATH,PAYP,PDD,PENG,PEP,PFE,PLTR,POET,POPMART,PURR,PYPL,' +
    'QCOM,QNTX,QQQ,RAM,RDDT,RDW,RIOT,RIVN,RKLB,ROK,RUM,SAMSUNG,SAMSUNGEM,SECZ,SHAZ,SHEIN,SHLD,SHOP,SIMO,SKDD,SKHY,SKHYNIX,SKUU,SMCI,SMH,SMR,SNDK,SNOW,SNPS,SNXX,' +
    'SOFI,SOFTBANK,SONY,SOXL,SOXS,SOXX,SPCH,SPCX,SPY,SQQQ,SSPC,STM,STRC,STXX,TBT,TEAM,TEM,TENCENT,TER,TLT,TMF,TQQQ,TSEM,TSLA,TSLL,TSM,TTMI,TTWO,TWLO,TWST,TXN,TZA,' +
    'UBER,UMC,UNH,UNITREE,URNM,US100,US500,USAR,USDEX,USO,UVXY,V,VICR,VKTX,VRT,VST,WDC,WEN,WMT,WUXIBIO,XBI,XIAOMI,XLE,XLF,XLV,XOM,ZCSH,ZHIPU,ZHONGJI,ZM,ZS'
  ).split(','));

  function normalizeSymbol(exchange, symbol) {
    const raw = String(symbol || '').trim();
    if (!raw) return '';
    if (String(exchange || '').toLowerCase() === 'hyperliquid' && raw.includes(':')) {
      const idx = raw.indexOf(':');
      return `${raw.slice(0, idx).toLowerCase()}:${raw.slice(idx + 1).toUpperCase()}`;
    }
    return raw.toUpperCase();
  }

  function makeExchangeError(code, exchange, message, status = 0) {
    const err = new Error(message);
    err.code = code;
    err.exchange = exchange;
    err.status = status;
    return err;
  }

  function buildUrl(targetUrl, proxyBaseUrl) {
    const p = String(proxyBaseUrl || '').trim();
    if (!p) return targetUrl;
    if (/[?&](url|target)=$/i.test(p)) return `${p}${encodeURIComponent(targetUrl)}`;
    return `${p.replace(/\/+$/, '')}/?url=${encodeURIComponent(targetUrl)}`;
  }

  async function requestJson(targetUrl, opts = {}) {
    const fetchFn = opts.fetchFn || root.fetch;
    if (typeof fetchFn !== 'function') throw makeExchangeError('NO_FETCH', opts.exchange || '', '当前环境不支持 fetch');
    const url = buildUrl(targetUrl, opts.proxyBaseUrl);
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const extSignal = opts.signal;
    const onExtAbort = () => ctrl?.abort();
    if (extSignal && ctrl) {
      if (extSignal.aborted) ctrl.abort();
      else extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
    const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000) : null;
    try {
      const fetchInit = { method: opts.method || 'GET' };
      const hdrs = opts.headers || (opts.body ? { 'Content-Type': 'application/json' } : null);
      if (hdrs) fetchInit.headers = hdrs;
      if (opts.body) fetchInit.body = JSON.stringify(opts.body);
      if (ctrl?.signal) fetchInit.signal = ctrl.signal;
      const res = await fetchFn(url, fetchInit);
      if (res.status === 451) {
        throw makeExchangeError(
          'GEO_BLOCKED_451',
          opts.exchange || '',
          `${opts.exchange === 'binance' ? 'Binance Futures' : (opts.exchange || '交易所')} 返回 HTTP 451（当前网络节点受地区限制）。请切换非美区节点、在设置中配置行情代理，或先切到 Hyperliquid / OKX。`,
          451
        );
      }
      if (res.status === 429) {
        throw makeExchangeError('RATE_LIMIT', opts.exchange || '', '行情接口请求频繁（429），请稍候几秒重试', 429);
      }
      if (!res.ok) {
        throw makeExchangeError('HTTP_ERROR', opts.exchange || '', `行情接口返回 HTTP ${res.status}`, res.status);
      }
      let data;
      try {
        data = await res.json();
      } catch {
        throw makeExchangeError('INVALID_JSON', opts.exchange || '', `接口返回非 JSON 内容（可能被网络劫持或风控拦截）`, res.status);
      }
      // OKX 业务报错有时返回 HTTP 200 + { code: '5xxxx', msg, data: [] }
      if (opts.exchange === 'okx' && data && typeof data === 'object' && !Array.isArray(data) && data.code && String(data.code) !== '0') {
        throw makeExchangeError('API_ERROR', 'okx', `OKX 接口返回错误 (${data.code}): ${data.msg || '请稍后重试'}`, res.status);
      }
      // Binance 业务报错偶发返回 HTTP 200 + { code: -1xxx, msg }
      if (opts.exchange === 'binance' && data && typeof data === 'object' && !Array.isArray(data) && Number(data.code) < 0) {
        throw makeExchangeError('API_ERROR', 'binance', `Binance 接口返回错误 (${data.code}): ${data.msg || '请稍后重试'}`, res.status);
      }
      return data;
    } catch (e) {
      if (e && e.code) throw e;
      if (e && e.name === 'AbortError') {
        throw makeExchangeError('TIMEOUT', opts.exchange || '', '行情请求超时，请检查网络连接或切换代理节点');
      }
      throw makeExchangeError('NETWORK_OR_CORS', opts.exchange || '', `网络无法直连 ${opts.exchange || '交易所'}（请检查网络/代理节点，或改选 Hyperliquid / OKX）`);
    } finally {
      if (timer) clearTimeout(timer);
      if (extSignal && ctrl) {
        try { extSignal.removeEventListener('abort', onExtAbort); } catch {}
      }
    }
  }

  // 带自动多域名容灾、慢节点并发对冲（Hedged Failover）与首选记忆的交易所 REST 请求
  async function requestExchangeJson(exchange, pathAndQuery, opts = {}) {
    const hosts = EXCHANGE_HOSTS[exchange];
    if (!hosts || !hosts.length) throw makeExchangeError('INVALID_EXCHANGE', exchange, '未知交易所');
    if (String(opts.proxyBaseUrl || '').trim()) {
      return requestJson(`${hosts[0]}${pathAndQuery}`, { ...opts, exchange });
    }
    const pref = preferredHosts[exchange] || hosts[0];
    const order = [pref, ...hosts.filter(h => h !== pref)];
    if (order.length === 1) {
      const data = await requestJson(`${order[0]}${pathAndQuery}`, { ...opts, exchange });
      preferredHosts[exchange] = order[0];
      return data;
    }

    const hedgeDelayMs = Number.isFinite(Number(opts.hedgeDelayMs)) ? Math.max(200, Number(opts.hedgeDelayMs)) : 2200;
    return new Promise((resolve, reject) => {
      let launched = 0;
      let settled = 0;
      let done = false;
      let err451 = null;
      let lastErr = null;
      const hostFailures = [];
      const controllers = [];
      const timers = [];

      const cleanup = () => {
        for (const t of timers) clearTimeout(t);
        timers.length = 0;
        for (const c of controllers) {
          try { c.abort(); } catch {}
        }
      };

      const attachDetail = err => {
        if (err && hostFailures.length) err.detail = hostFailures.join(' / ');
        return err;
      };

      const launchNext = () => {
        if (done || launched >= order.length) return;
        const idx = launched++;
        const host = order[idx];
        const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (ac) controllers.push(ac);
        const perTryTimeout = idx === 0 ? (opts.timeoutMs || 9000) : Math.max(7000, opts.timeoutMs || 8000);

        requestJson(`${host}${pathAndQuery}`, { ...opts, exchange, timeoutMs: perTryTimeout, signal: ac?.signal })
          .then(data => {
            if (done) return;
            done = true;
            preferredHosts[exchange] = host;
            for (const t of timers) clearTimeout(t);
            for (const c of controllers) {
              if (c !== ac) try { c.abort(); } catch {}
            }
            resolve(data);
          })
          .catch(err => {
            if (done) return;
            settled++;
            lastErr = err;
            const hostName = host.replace(/^https?:\/\//, '');
            const tag = err?.code === 'INVALID_JSON'
              ? '非JSON/风控'
              : (err?.code === 'API_ERROR'
                ? 'API报错'
                : (err?.status ? String(err.status) : (err?.code === 'TIMEOUT' ? '超时' : '连接失败')));
            hostFailures.push(`${hostName}(${tag})`);
            if (err?.code === 'GEO_BLOCKED_451') err451 = err;
            if (err?.code === 'RATE_LIMIT') {
              done = true;
              cleanup();
              reject(attachDetail(err));
              return;
            }
            // 快速失败时立刻切下一个镜像，不等对冲定时器
            if (launched < order.length && settled === launched) {
              launchNext();
              return;
            }
            if (settled >= order.length) {
              done = true;
              cleanup();
              reject(attachDetail(err451 || lastErr));
            }
          });

        // 若主节点长时间挂起（例如被 DNS 污染黑洞），自动延迟对冲并发请求备用镜像
        if (launched < order.length) {
          const tm = setTimeout(() => {
            if (!done && launched === idx + 1) launchNext();
          }, hedgeDelayMs);
          timers.push(tm);
        }
      };

      launchNext();
    });
  }

  // ---- K线归一化与严格升序去重 ----
  function dedupeSortCandles(rows) {
    const map = new Map();
    for (const r of rows) {
      if (!r) continue;
      const t = Number(r.time);
      const o = Number(r.open), h = Number(r.high), l = Number(r.low), c = Number(r.close);
      const v = Number.isFinite(Number(r.volume)) && Number(r.volume) >= 0 ? Number(r.volume) : 0;
      if (!Number.isFinite(t) || !(o > 0 && h > 0 && l > 0 && c > 0) || h < l) continue;
      const hi = Math.max(h, o, c);
      const lo = Math.min(l, o, c);
      map.set(t, { time: t, open: o, high: hi, low: lo, close: c, volume: v });
    }
    return [...map.values()].sort((a, b) => a.time - b.time);
  }

  // ---- 1. Hyperliquid 适配器（含主网加密永续 + HIP-3 xyz 美股/指数/大宗永续） ----
  function normalizeHlMarkets(raw, dexName = '') {
    if (!Array.isArray(raw) || raw.length < 2) return [];
    const uni = Array.isArray(raw[0]?.universe) ? raw[0].universe : [];
    const ctxs = Array.isArray(raw[1]) ? raw[1] : [];
    const dexLower = String(dexName || '').trim().toLowerCase();
    const out = [];
    for (let i = 0; i < Math.min(uni.length, ctxs.length); i++) {
      const u = uni[i], c = ctxs[i];
      if (!u || !u.name || u.isDelisted) continue;
      const sym = normalizeSymbol('hyperliquid', u.name);
      if (dexLower && !sym.startsWith(`${dexLower}:`)) continue;
      const coin = sym.includes(':') ? sym.slice(sym.indexOf(':') + 1) : sym;
      const markPx = Number(c?.markPx);
      const midPx = Number(c?.midPx) || markPx;
      const prevPx = Number(c?.prevDayPx) || markPx;
      if (!(markPx > 0)) continue;
      const chgPct = prevPx > 0 ? ((markPx - prevPx) / prevPx) * 100 : 0;
      const category = !dexLower
        ? 'crypto'
        : (COMMODITY_COINS.has(coin) ? 'commodity' : 'stock');
      out.push({
        exchange: 'hyperliquid',
        symbol: sym,
        coin,
        dex: dexLower,
        category,
        lastPx: midPx,
        markPx,
        chg24hPct: Number.isFinite(chgPct) ? +chgPct.toFixed(2) : 0,
        vol24hUsd: Number(c?.dayNtlVlm) || 0,
        fundingRate: Number.isFinite(Number(c?.funding)) ? Number(c.funding) : null,
        fundingHours: 1,
        maxLeverage: Number(u.maxLeverage) || 20,
      });
    }
    return out.sort((a, b) => b.vol24hUsd - a.vol24hUsd);
  }

  function normalizeHlCandles(raw) {
    if (!Array.isArray(raw)) return [];
    return dedupeSortCandles(raw.map(x => ({
      time: Math.floor(Number(x.t) / 1000),
      open: Number(x.o), high: Number(x.h), low: Number(x.l), close: Number(x.c), volume: Number(x.v),
    })));
  }

  function normalizeHlFunding(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .map(x => ({ timeMs: Number(x.time), rate: Number(x.fundingRate) }))
      .filter(x => Number.isFinite(x.timeMs) && Number.isFinite(x.rate))
      .sort((a, b) => a.timeMs - b.timeMs);
  }

  // ---- 2. OKX USDT-SWAP 适配器（含加密 cat=1 / 美股 cat=3 / 大宗 cat=4） ----
  function buildOkxInstMap(instRaw) {
    const map = new Map();
    const arr = Array.isArray(instRaw?.data) ? instRaw.data : [];
    for (const x of arr) {
      if (!x || !x.instId) continue;
      const id = String(x.instId).toUpperCase();
      map.set(id, {
        instCategory: String(x.instCategory || '1'),
        maxLeverage: Number(x.lever) || 100,
        state: String(x.state || 'live'),
      });
    }
    return map;
  }

  function normalizeOkxMarkets(raw, instMap = null) {
    const arr = Array.isArray(raw?.data) ? raw.data : [];
    const out = [];
    for (const x of arr) {
      if (!x || !String(x.instId || '').endsWith('-USDT-SWAP')) continue;
      const sym = String(x.instId).toUpperCase();
      const meta = instMap instanceof Map ? instMap.get(sym) : null;
      if (meta && meta.state && meta.state !== 'live') continue;
      const lastPx = Number(x.last);
      const open24h = Number(x.open24h) || lastPx;
      if (!(lastPx > 0)) continue;
      const chgPct = open24h > 0 ? ((lastPx - open24h) / open24h) * 100 : 0;
      const volCcy = Number(x.volCcy24h) || 0;
      const coin = sym.replace(/-USDT-SWAP$/i, '');
      let category = 'crypto';
      if (meta) {
        if (meta.instCategory === '3') category = 'stock';
        else if (meta.instCategory === '4') category = 'commodity';
      } else if (COMMODITY_COINS.has(coin)) {
        category = 'commodity';
      } else if (KNOWN_STOCK_COINS.has(coin)) {
        category = 'stock';
      }
      out.push({
        exchange: 'okx',
        symbol: sym,
        coin,
        dex: '',
        category,
        lastPx,
        markPx: lastPx,
        chg24hPct: Number.isFinite(chgPct) ? +chgPct.toFixed(2) : 0,
        vol24hUsd: volCcy * lastPx,
        fundingRate: null,
        fundingHours: 8,
        maxLeverage: meta?.maxLeverage || (category === 'stock' ? 50 : 100),
      });
    }
    return out.sort((a, b) => b.vol24hUsd - a.vol24hUsd);
  }

  function normalizeOkxCandles(raw) {
    const arr = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : []);
    return dedupeSortCandles(arr.map(row => ({
      time: Math.floor(Number(row[0]) / 1000),
      open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]),
      volume: Number(row[7] ?? row[5] ?? 0),
    })));
  }

  function normalizeOkxFunding(raw) {
    const arr = Array.isArray(raw?.data) ? raw.data : [];
    return arr
      .map(x => ({
        timeMs: Number(x.fundingTime),
        rate: Number(x.realizedRate ?? x.fundingRate),
      }))
      .filter(x => Number.isFinite(x.timeMs) && Number.isFinite(x.rate))
      .sort((a, b) => a.timeMs - b.timeMs);
  }

  // ---- 3. Binance USDS-M Futures 适配器（含加密 + 240+ 美股/大宗 TradFi 永续） ----
  function buildBinanceInfoMap(infoRaw) {
    const map = new Map();
    const arr = Array.isArray(infoRaw?.symbols) ? infoRaw.symbols : [];
    for (const s of arr) {
      if (!s || !s.symbol) continue;
      const subTypes = Array.isArray(s.underlyingSubType) ? s.underlyingSubType : [];
      const contractType = String(s.contractType || '');
      const underlyingType = String(s.underlyingType || '');
      const isTradFi = contractType === 'TRADIFI_PERPETUAL'
        || subTypes.some(t => /^tradfi$/i.test(t))
        || /EQUITY|COMMODITY|FX|PREMARKET/i.test(underlyingType);
      map.set(String(s.symbol).toUpperCase(), {
        status: String(s.status || 'TRADING'),
        contractType,
        underlyingType,
        isTradFi,
        subTypes,
      });
    }
    return map;
  }

  function classifyBinanceMeta(coin, info) {
    if (info) {
      const isTradFi = !!info.isTradFi
        || info.contractType === 'TRADIFI_PERPETUAL'
        || (Array.isArray(info.subTypes) && info.subTypes.some(t => /^tradfi$/i.test(t)))
        || /EQUITY|COMMODITY|FX|PREMARKET/i.test(info.underlyingType || '');
      if (isTradFi) {
        const isCmd = info.underlyingType === 'COMMODITY' || info.underlyingType === 'FX' || COMMODITY_COINS.has(coin);
        return { category: isCmd ? 'commodity' : 'stock', isTradFi: true };
      }
      return { category: COMMODITY_COINS.has(coin) ? 'commodity' : 'crypto', isTradFi: false };
    }
    if (COMMODITY_COINS.has(coin)) return { category: 'commodity', isTradFi: true };
    if (KNOWN_STOCK_COINS.has(coin)) return { category: 'stock', isTradFi: true };
    return { category: 'crypto', isTradFi: false };
  }

  function normalizeBinanceMarkets(tickersRaw, premRaw, infoMap = null) {
    const tArr = Array.isArray(tickersRaw) ? tickersRaw : [];
    const pMap = new Map();
    if (Array.isArray(premRaw)) {
      for (const p of premRaw) if (p?.symbol) pMap.set(String(p.symbol).toUpperCase(), p);
    }
    const out = [];
    for (const x of tArr) {
      const sym = String(x?.symbol || '').toUpperCase();
      if (!sym.endsWith('USDT') || sym.includes('_')) continue;
      const info = infoMap instanceof Map ? infoMap.get(sym) : null;
      if (info && info.status !== 'TRADING') continue;
      const lastPx = Number(x.lastPrice);
      if (!(lastPx > 0)) continue;
      const prem = pMap.get(sym);
      const coin = sym.replace(/USDT$/i, '');
      const { category, isTradFi } = classifyBinanceMeta(coin, info);
      out.push({
        exchange: 'binance',
        symbol: sym,
        coin,
        dex: '',
        category,
        lastPx,
        markPx: Number(prem?.markPrice) || lastPx,
        chg24hPct: Number.isFinite(Number(x.priceChangePercent)) ? +Number(x.priceChangePercent).toFixed(2) : 0,
        vol24hUsd: Number(x.quoteVolume) || 0,
        fundingRate: prem && Number.isFinite(Number(prem.lastFundingRate)) ? Number(prem.lastFundingRate) : null,
        nextFundingTime: prem && Number.isFinite(Number(prem.nextFundingTime)) ? Number(prem.nextFundingTime) : null,
        fundingHours: 8,
        maxLeverage: isTradFi ? 50 : 125,
      });
    }
    return out.sort((a, b) => b.vol24hUsd - a.vol24hUsd);
  }

  function getSafeStorage() {
    if (typeof window === 'undefined' || root !== window) return null;
    try {
      return window.localStorage || null;
    } catch {
      return null;
    }
  }

  // ---- 紧凑本地元数据缓存（把 600KB~1.2MB 合约表压缩至 ~15KB，12h 有效，秒开不卡顿） ----
  function loadPersistedMeta(exchange) {
    if (exchange !== 'okx' && exchange !== 'binance') return null;
    if (metaCache[exchange] instanceof Map && metaCache[exchange].size > 0) return metaCache[exchange];
    try {
      const ls = getSafeStorage();
      if (!ls) return null;
      const raw = ls.getItem(`${META_LS_PREFIX}${exchange}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Number.isFinite(parsed.ts) || Date.now() - parsed.ts > META_TTL_MS || !Array.isArray(parsed.entries)) {
        return null;
      }
      const map = new Map();
      if (exchange === 'okx') {
        for (const e of parsed.entries) {
          if (!Array.isArray(e) || !e[0]) continue;
          map.set(e[0], { instCategory: String(e[1] || '1'), maxLeverage: Number(e[2]) || 100, state: String(e[3] || 'live') });
        }
      } else {
        for (const e of parsed.entries) {
          if (!Array.isArray(e) || !e[0]) continue;
          map.set(e[0], {
            status: String(e[1] || 'TRADING'),
            contractType: String(e[2] || ''),
            underlyingType: String(e[3] || ''),
            isTradFi: !!e[4],
            subTypes: e[4] ? ['TradFi'] : [],
          });
        }
      }
      if (map.size > 0) {
        metaCache[exchange] = map;
        return map;
      }
    } catch {}
    return null;
  }

  function savePersistedMeta(exchange, map) {
    if (!(map instanceof Map) || map.size === 0) return;
    try {
      const ls = getSafeStorage();
      if (!ls) return;
      const entries = [];
      if (exchange === 'okx') {
        for (const [sym, v] of map.entries()) {
          if (!sym.endsWith('-USDT-SWAP')) continue;
          entries.push([sym, v.instCategory, v.maxLeverage, v.state]);
        }
      } else if (exchange === 'binance') {
        for (const [sym, v] of map.entries()) {
          if (!sym.endsWith('USDT') || sym.includes('_')) continue;
          entries.push([sym, v.status, v.contractType || '', v.underlyingType || '', v.isTradFi ? 1 : 0]);
        }
      }
      ls.setItem(`${META_LS_PREFIX}${exchange}`, JSON.stringify({ ts: Date.now(), entries }));
    } catch {}
  }

  function hasFreshMeta(exchange) {
    if (exchange === 'hyperliquid') return true;
    return !!(metaCache[exchange] instanceof Map && metaCache[exchange].size > 0) || !!loadPersistedMeta(exchange);
  }

  function applyCachedMeta(exchange, list) {
    if (!Array.isArray(list) || !list.length) return list || [];
    const map = metaCache[exchange] || loadPersistedMeta(exchange);
    if (!(map instanceof Map) || map.size === 0) return list;
    const out = [];
    if (exchange === 'okx') {
      for (const m of list) {
        const meta = map.get(m.symbol);
        if (meta && meta.state && meta.state !== 'live') continue;
        let category = m.category;
        if (meta) {
          if (meta.instCategory === '3') category = 'stock';
          else if (meta.instCategory === '4') category = 'commodity';
          else category = 'crypto';
        }
        out.push({
          ...m,
          category,
          maxLeverage: meta?.maxLeverage || m.maxLeverage,
        });
      }
      return out;
    }
    if (exchange === 'binance') {
      for (const m of list) {
        const info = map.get(m.symbol);
        if (info && info.status !== 'TRADING') continue;
        const { category, isTradFi } = classifyBinanceMeta(m.coin, info);
        out.push({
          ...m,
          category,
          maxLeverage: isTradFi ? 50 : 125,
        });
      }
      return out;
    }
    return list;
  }

  function startMetaHydration(exchange, opts = {}) {
    if (exchange !== 'okx' && exchange !== 'binance') return Promise.resolve(null);
    const cached = loadPersistedMeta(exchange);
    if (cached) return Promise.resolve(cached);
    if (typeof opts.onMetaHydrated === 'function') metaListeners[exchange].add(opts.onMetaHydrated);
    if (metaInFlight[exchange]) return metaInFlight[exchange];

    const ep = exchange === 'okx' ? '/api/v5/public/instruments?instType=SWAP' : '/fapi/v1/exchangeInfo';
    const metaOpts = { ...opts, timeoutMs: Math.max(25000, Number(opts.timeoutMs) || 0) };
    const p = requestExchangeJson(exchange, ep, metaOpts)
      .then(raw => {
        const map = exchange === 'okx' ? buildOkxInstMap(raw) : buildBinanceInfoMap(raw);
        if (map.size > 0) {
          metaCache[exchange] = map;
          savePersistedMeta(exchange, map);
          const listeners = [...metaListeners[exchange]];
          metaListeners[exchange].clear();
          for (const fn of listeners) {
            try { fn(exchange, map); } catch {}
          }
          return map;
        }
        metaListeners[exchange].clear();
        return null;
      })
      .catch(() => {
        metaListeners[exchange].clear();
        return null;
      })
      .finally(() => {
        if (metaInFlight[exchange] === p) metaInFlight[exchange] = null;
      });
    metaInFlight[exchange] = p;
    return p;
  }

  function waitWithGrace(promise, graceMs) {
    if (!promise) return Promise.resolve(null);
    const ms = Number.isFinite(Number(graceMs)) ? Math.max(0, Number(graceMs)) : 1200;
    if (ms === 0) return Promise.resolve(null);
    return new Promise(resolve => {
      let settled = false;
      const tm = setTimeout(() => {
        if (!settled) { settled = true; resolve(null); }
      }, ms);
      promise.then(
        val => { if (!settled) { settled = true; clearTimeout(tm); resolve(val); } },
        () => { if (!settled) { settled = true; clearTimeout(tm); resolve(null); } }
      );
    });
  }

  function normalizeBinanceCandles(raw) {
    if (!Array.isArray(raw)) return [];
    return dedupeSortCandles(raw.map(row => ({
      time: Math.floor(Number(row[0]) / 1000),
      open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]),
      volume: Number(row[5] ?? 0),
    })));
  }

  function dedupeSortFunding(rows) {
    const map = new Map();
    for (const r of rows || []) {
      const t = Number(r?.timeMs);
      const rate = Number(r?.rate);
      if (!Number.isFinite(t) || !Number.isFinite(rate)) continue;
      const markPx = Number(r?.markPx) > 0 ? Number(r.markPx) : undefined;
      map.set(t, markPx ? { timeMs: t, rate, markPx } : { timeMs: t, rate });
    }
    return [...map.values()].sort((a, b) => a.timeMs - b.timeMs);
  }

  function normalizeBinanceFunding(raw) {
    if (!Array.isArray(raw)) return [];
    return dedupeSortFunding(raw.map(x => ({
      timeMs: Number(x.fundingTime),
      rate: Number(x.fundingRate),
      markPx: Number(x.markPrice) > 0 ? Number(x.markPrice) : undefined,
    })));
  }

  // 弱网大包超时时的轻量单合约兜底热门池（20 加密 + 20 美股/大宗，每条仅 ~350 字节）
  const TOP_FALLBACK_COINS = [
    'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'SUI', 'AVAX', 'LINK', 'ADA',
    'LTC', 'UNI', 'AAVE', 'PEPE', 'WLD', 'OP', 'ARB', 'TRX', 'TON', 'NEAR',
    'NVDA', 'TSLA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'QQQ', 'SPY', 'SOXL',
    'AMD', 'MSTR', 'COIN', 'PLTR', 'MU', 'INTC', 'AVGO', 'NFLX', 'XAU', 'XAG',
  ];

  async function fetchOkxTopFallbackTickers(opts = {}) {
    // 先仅探测 2 条 350B 超小请求，若双双不通立刻放弃，绝不对死节点发 40 条请求卡死骨架屏！
    const probeOpts = { ...opts, timeoutMs: 4000, hedgeDelayMs: 1200 };
    const probes = await Promise.all([
      requestExchangeJson('okx', '/api/v5/market/ticker?instId=BTC-USDT-SWAP', probeOpts).catch(() => null),
      requestExchangeJson('okx', '/api/v5/market/ticker?instId=NVDA-USDT-SWAP', probeOpts).catch(() => null),
    ]);
    const out = [];
    for (const p of probes) {
      if (Array.isArray(p?.data) && p.data[0]) out.push(p.data[0]);
    }
    if (!out.length) return { code: '0', data: [] };

    const seen = new Set(out.map(x => x.instId));
    const queue = TOP_FALLBACK_COINS.map(c => `${c}-USDT-SWAP`).filter(id => !seen.has(id));
    const workers = Array.from({ length: 6 }, async () => {
      while (queue.length) {
        const instId = queue.shift();
        try {
          const raw = await requestExchangeJson('okx', `/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`, {
            ...opts,
            timeoutMs: 4500,
          });
          if (Array.isArray(raw?.data) && raw.data[0]) out.push(raw.data[0]);
        } catch {}
      }
    });
    await Promise.all(workers);
    return { code: '0', data: out };
  }

  // 一键探测三大交易所所有官方域名连通性、HTTP 状态码与耗时（便于手机端定位直连/代理/地区限制问题）
  async function diagnoseConnectivity(opts = {}) {
    const probes = [
      {
        exchange: 'hyperliquid',
        label: 'HL api.hyperliquid.xyz',
        url: 'https://api.hyperliquid.xyz/info',
        method: 'POST',
        body: { type: 'metaAndAssetCtxs', dex: 'xyz' },
      },
      ...EXCHANGE_HOSTS.okx.map(h => ({
        exchange: 'okx',
        label: `OKX ${h.replace(/^https?:\/\//, '')}`,
        url: `${h}/api/v5/market/ticker?instId=NVDA-USDT-SWAP`,
        method: 'GET',
      })),
      ...EXCHANGE_HOSTS.binance.map(h => ({
        exchange: 'binance',
        label: `BN ${h.replace(/^https?:\/\//, '')}`,
        url: `${h}/fapi/v1/ticker/24hr?symbol=NVDAUSDT`,
        method: 'GET',
      })),
    ];
    return Promise.all(probes.map(async p => {
      const t0 = Date.now();
      try {
        await requestJson(p.url, {
          ...opts,
          exchange: p.exchange,
          method: p.method,
          body: p.body,
          timeoutMs: 5500,
        });
        return { exchange: p.exchange, label: p.label, ok: true, status: 200, code: 'OK', ms: Date.now() - t0 };
      } catch (err) {
        return {
          exchange: p.exchange,
          label: p.label,
          ok: false,
          status: err?.status || 0,
          code: err?.code || 'ERR',
          message: err?.message || '失败',
          ms: Date.now() - t0,
        };
      }
    }));
  }

  // Hyperliquid /info 优先走已连接的 WebSocket post RPC（零 CORS OPTIONS 预检、零 TLS 握手，单次 RTT 300~650ms）
  // 首次尚未确认 WS post 支持时并行对冲 HTTP（WS 胜出立刻 abort 慢 HTTP，MockWS/降级场景由 HTTP 毫秒兜底）
  async function requestHlInfo(payload, opts = {}) {
    const httpCall = (signalOverride) => requestJson('https://api.hyperliquid.xyz/info', {
      ...opts,
      exchange: 'hyperliquid',
      method: 'POST',
      body: payload,
      ...(signalOverride ? { signal: signalOverride } : {}),
    });

    if (String(opts.proxyBaseUrl || '').trim() || opts.fetchFn || opts.preferHttp) {
      return httpCall();
    }

    const rpc = opts.hlRpcClient || activeHlRpcClient;
    if (!rpc || typeof rpc.postHyperliquidInfo !== 'function') {
      return httpCall();
    }

    const rpcTimeout = Math.min(Number(opts.timeoutMs) || 5000, 5000);
    if (rpc.isHyperliquidOpen?.() && rpc._hlPostSupported === true) {
      try {
        return await rpc.postHyperliquidInfo(payload, rpcTimeout);
      } catch {
        return httpCall();
      }
    }

    if ((rpc.isHyperliquidOpen?.() || rpc.isHyperliquidConnecting?.()) && rpc._hlPostSupported !== false) {
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const wsP = rpc.postHyperliquidInfo(payload, rpcTimeout);
      const httpP = httpCall(ac?.signal);
      return new Promise((resolve, reject) => {
        let settled = false;
        let fails = 0;
        let lastErr = null;
        const onOk = (data, fromWs) => {
          if (settled) return;
          settled = true;
          if (fromWs && ac) {
            try { ac.abort(); } catch {}
          }
          resolve(data);
        };
        const onErr = (err) => {
          if (settled) return;
          lastErr = err;
          fails++;
          if (fails >= 2) {
            settled = true;
            reject(lastErr);
          }
        };
        wsP.then(d => onOk(d, true), onErr);
        httpP.then(d => onOk(d, false), onErr);
      });
    }

    return httpCall();
  }

  // ---- 统一 REST 调用（行情主包优先独占带宽，元数据与资金费延后无阻塞水合） ----
  async function fetchMarkets(exchange, opts = {}) {
    if (exchange === 'hyperliquid') {
      const mainP = requestHlInfo({ type: 'metaAndAssetCtxs' }, opts);
      const xyzP = requestHlInfo({ type: 'metaAndAssetCtxs', dex: 'xyz' }, opts).catch(() => null);

      const mergeHl = (mainList, xyzList) => {
        if (!xyzList || !xyzList.length) return mainList;
        const seen = new Set();
        const merged = [];
        for (const item of [...mainList, ...xyzList]) {
          if (seen.has(item.symbol)) continue;
          seen.add(item.symbol);
          merged.push(item);
        }
        return merged.sort((a, b) => b.vol24hUsd - a.vol24hUsd);
      };

      if (typeof opts.onExtraMarketsHydrated === 'function') {
        const mainRaw = await mainP;
        const mainList = normalizeHlMarkets(mainRaw, '');
        const xyzQuick = await waitWithGrace(xyzP, opts.xyzGraceMs ?? 150);
        if (xyzQuick) {
          return mergeHl(mainList, normalizeHlMarkets(xyzQuick, 'xyz'));
        }
        // xyz 尚未返回时先秒出主网 235 个永续，随后后台水合美股/大宗永续不阻塞首屏
        xyzP.then(xyzRaw => {
          if (!xyzRaw) return;
          const xyzList = normalizeHlMarkets(xyzRaw, 'xyz');
          if (xyzList.length) {
            try { opts.onExtraMarketsHydrated('hyperliquid', xyzList); } catch {}
          }
        }).catch(() => {});
        return mainList;
      }

      const [mainRaw, xyzRaw] = await Promise.all([mainP, xyzP]);
      const mainList = normalizeHlMarkets(mainRaw, '');
      const xyzList = xyzRaw ? normalizeHlMarkets(xyzRaw, 'xyz') : [];
      return mergeHl(mainList, xyzList);
    }
    if (exchange === 'okx') {
      let raw;
      try {
        // 先单独拉取轻量行情包（gzip ~28KB），绝不与 600KB instruments 抢占移动端带宽
        raw = await requestExchangeJson('okx', '/api/v5/market/tickers?instType=SWAP', opts);
      } catch (err) {
        if (err?.code === 'TIMEOUT') {
          const fb = await fetchOkxTopFallbackTickers(opts);
          if (fb.data.length > 0) raw = fb;
          else throw err;
        } else {
          throw err;
        }
      }
      if (!Array.isArray(raw?.data) || raw.data.length === 0) {
        throw makeExchangeError('EMPTY_RESPONSE', 'okx', 'OKX 返回空行情列表，请稍后重试或切换网络节点');
      }
      // 仅在行情返回后才后台水合 instruments，并用极短宽限窗兼顾快网/缓存/单测
      const instMap = loadPersistedMeta('okx')
        || await waitWithGrace(startMetaHydration('okx', opts), opts.metaWaitMs ?? 150);
      return normalizeOkxMarkets(raw, instMap);
    }
    if (exchange === 'binance') {
      let tk;
      try {
        // 先单独拉取 24h 行情包（gzip ~45KB），绝不与 1.2MB exchangeInfo 抢占带宽
        tk = await requestExchangeJson('binance', '/fapi/v1/ticker/24hr', opts);
      } catch (err) {
        if (err?.code !== 'GEO_BLOCKED_451' && err?.code !== 'RATE_LIMIT') {
          // 大包超时/失败时自动降级到 51KB 的轻量价格接口 /fapi/v1/ticker/price（短超时防卡死）
          try {
            const pxRows = await requestExchangeJson('binance', '/fapi/v1/ticker/price', { ...opts, timeoutMs: 5500, hedgeDelayMs: 1500 });
            if (Array.isArray(pxRows) && pxRows.length > 0) {
              tk = pxRows.map(r => ({
                symbol: r.symbol,
                lastPrice: r.price,
                priceChangePercent: '0',
                quoteVolume: TOP_FALLBACK_COINS.includes(String(r.symbol || '').replace(/USDT$/i, '').toUpperCase()) ? '100000000' : '1000000',
              }));
            } else {
              throw err;
            }
          } catch {
            throw err;
          }
        } else {
          throw err;
        }
      }
      if (!Array.isArray(tk) || tk.length === 0) {
        throw makeExchangeError('EMPTY_RESPONSE', 'binance', 'Binance 返回空行情列表，请检查网络节点或配置代理');
      }

      const graceMs = opts.metaWaitMs ?? 150;
      const infoPromise = startMetaHydration('binance', opts);
      const pmPromise = requestExchangeJson('binance', '/fapi/v1/premiumIndex', { ...opts, timeoutMs: 12000 })
        .then(pmRaw => {
          if (Array.isArray(pmRaw) && pmRaw.length && typeof opts.onFundingHydrated === 'function') {
            try { opts.onFundingHydrated('binance', pmRaw); } catch {}
          }
          return pmRaw;
        })
        .catch(() => []);

      const [infoMap, pm] = await Promise.all([
        loadPersistedMeta('binance') ? Promise.resolve(metaCache.binance) : waitWithGrace(infoPromise, graceMs),
        waitWithGrace(pmPromise, graceMs),
      ]);
      return normalizeBinanceMarkets(tk, Array.isArray(pm) ? pm : [], infoMap);
    }
    return [];
  }

  async function fetchCurrentFunding(exchange, symbol, opts = {}) {
    const sym = normalizeSymbol(exchange, symbol);
    if (exchange === 'okx') {
      const raw = await requestExchangeJson('okx', `/api/v5/public/funding-rate?instId=${encodeURIComponent(sym)}`, opts);
      const d = raw?.data?.[0];
      if (!d) return null;
      return {
        rate: Number(d.fundingRate),
        nextFundingTime: Number(d.fundingTime) || null,
        fundingHours: 8,
      };
    }
    if (exchange === 'binance') {
      const raw = await requestExchangeJson('binance', `/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym)}`, opts);
      if (!raw) return null;
      return {
        rate: Number(raw.lastFundingRate),
        markPx: Number(raw.markPrice) || null,
        nextFundingTime: Number(raw.nextFundingTime) || null,
        fundingHours: 8,
      };
    }
    if (exchange === 'hyperliquid') {
      const dex = sym.includes(':') ? sym.slice(0, sym.indexOf(':')) : '';
      const raw = await requestHlInfo(dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' }, opts);
      const list = normalizeHlMarkets(raw, dex);
      const hit = list.find(x => x.symbol === sym);
      if (!hit) return null;
      const now = Date.now();
      const nextHour = Math.ceil(now / 3600_000) * 3600_000;
      return { rate: hit.fundingRate, markPx: hit.markPx, nextFundingTime: nextHour, fundingHours: 1 };
    }
    return null;
  }

  async function fetchOkxCandleSeries(symbol, tf, startMs, endMs, stepMs, opts = {}, isMark = false) {
    const sym = normalizeSymbol('okx', symbol);
    const bar = OKX_TF[tf] || '1H';
    const all = [];
    let after = opts.endMs ? (endMs + stepMs) : null;
    const requestedLimit = Math.min(1500, Math.max(20, Number(opts.limit) || 300));
    const maxPages = Math.min(20, Math.max(1, Number(opts.maxPages) || Math.ceil((Math.max(1, endMs - startMs) / stepMs) / 95) + 2));
    const latestEp = isMark ? '/api/v5/market/mark-price-candles' : '/api/v5/market/candles';
    const histEp = isMark ? '/api/v5/market/history-mark-price-candles' : '/api/v5/market/history-candles';
    let prevOldest = Infinity;

    for (let p = 0; p < maxPages; p++) {
      const isLatestFirstPage = p === 0 && !after;
      const ep = isLatestFirstPage ? latestEp : histEp;
      // OKX /candles 与 /mark-price-candles 首屏均支持单次 limit=300（减少 5 倍往返时延），历史翻页按官方上限 100
      const pageLim = isLatestFirstPage ? Math.min(300, requestedLimit) : 100;
      const q = new URLSearchParams({ instId: sym, bar, limit: String(pageLim) });
      if (after != null) q.set('after', String(Math.floor(after)));
      const raw = await requestExchangeJson('okx', `${ep}?${q.toString()}`, opts);
      const batch = Array.isArray(raw?.data) ? raw.data : [];
      if (!batch.length) break;
      all.push(...batch);
      if (isLatestFirstPage && !opts.startMs && all.length >= Math.min(300, requestedLimit)) break;
      const oldestMs = Number(batch[batch.length - 1][0]);
      if (!Number.isFinite(oldestMs) || oldestMs >= prevOldest || oldestMs <= startMs) break;
      prevOldest = oldestMs;
      after = oldestMs;
    }
    return normalizeOkxCandles(all).filter(c => c.time * 1000 >= startMs - stepMs && c.time * 1000 <= endMs + stepMs);
  }

  async function fetchBinanceCandleSeries(symbol, tf, startMs, endMs, stepMs, opts = {}, isMark = false) {
    const sym = normalizeSymbol('binance', symbol);
    const interval = BN_TF[tf] || '1h';
    const ep = isMark ? '/fapi/v1/markPriceKlines' : '/fapi/v1/klines';
    const pageLimit = Math.min(1000, Math.max(20, Number(opts.pageLimit) || 1000));
    const maxPages = Math.min(10, Math.max(1, Number(opts.maxPages) || 6));
    const bars = [];
    let cursor = Math.max(0, Math.floor(startMs));
    let prevLastMs = -1;

    for (let page = 0; page < maxPages && cursor <= endMs; page++) {
      const q = new URLSearchParams({
        symbol: sym, interval,
        startTime: String(cursor),
        endTime: String(Math.floor(endMs)),
        limit: String(pageLimit),
      });
      const raw = await requestExchangeJson('binance', `${ep}?${q.toString()}`, opts);
      const batch = normalizeBinanceCandles(raw);
      if (!batch.length) break;
      bars.push(...batch);
      const lastMs = batch[batch.length - 1].time * 1000;
      if (lastMs <= prevLastMs || lastMs + stepMs > endMs) break;
      prevLastMs = lastMs;
      cursor = lastMs + stepMs;
    }
    return dedupeSortCandles(bars).filter(c => c.time * 1000 >= startMs - stepMs && c.time * 1000 <= endMs + stepMs);
  }

  async function fetchCandles(exchange, symbol, tf = '1H', opts = {}) {
    const sym = normalizeSymbol(exchange, symbol);
    const limit = Math.min(1500, Math.max(20, Number(opts.limit) || 300));
    const endMs = Number.isFinite(Number(opts.endMs)) ? Number(opts.endMs) : Date.now();
    const stepMs = (TF_SEC[tf] || 3600) * 1000;
    const startMs = Number.isFinite(Number(opts.startMs)) ? Number(opts.startMs) : (endMs - limit * stepMs);

    if (exchange === 'hyperliquid') {
      const interval = HL_TF[tf] || '1h';
      const bars = [];
      let cursor = Math.max(0, Math.floor(startMs));
      let prevLastMs = -1;
      for (let page = 0; page < 4 && cursor <= endMs; page++) {
        const raw = await requestHlInfo(
          { type: 'candleSnapshot', req: { coin: sym, interval, startTime: cursor, endTime: Math.floor(endMs) } },
          opts
        );
        const batch = normalizeHlCandles(raw);
        if (!batch.length) break;
        bars.push(...batch);
        // Hyperliquid 单次 candleSnapshot 最多返回 5000 根；未触及上限时已覆盖全区间，绝不发多余第 2 页请求（杜绝非交易时段/时钟偏移双倍耗时）
        if (!Array.isArray(raw) || raw.length < 4000) break;
        const lastMs = batch[batch.length - 1].time * 1000;
        if (lastMs <= prevLastMs || lastMs + stepMs > endMs) break;
        prevLastMs = lastMs;
        cursor = lastMs + stepMs;
      }
      return dedupeSortCandles(bars).filter(c => c.time * 1000 >= startMs - stepMs && c.time * 1000 <= endMs + stepMs);
    }

    if (exchange === 'okx') {
      return fetchOkxCandleSeries(sym, tf, startMs, endMs, stepMs, opts, false);
    }

    if (exchange === 'binance') {
      return fetchBinanceCandleSeries(sym, tf, startMs, endMs, stepMs, { ...opts, pageLimit: Math.min(1000, limit) }, false);
    }
    return [];
  }

  // 历史标记价 K 线（OKX / Binance 官方接口；Hyperliquid 暂无独立标记价 K 线则返回 null）
  async function fetchMarkCandles(exchange, symbol, tf = '1m', opts = {}) {
    const sym = normalizeSymbol(exchange, symbol);
    const endMs = Number.isFinite(Number(opts.endMs)) ? Number(opts.endMs) : Date.now();
    const stepMs = (TF_SEC[tf] || 60) * 1000;
    const startMs = Number.isFinite(Number(opts.startMs)) ? Number(opts.startMs) : (endMs - 300 * stepMs);
    if (exchange === 'okx') {
      return fetchOkxCandleSeries(sym, tf, startMs, endMs, stepMs, opts, true);
    }
    if (exchange === 'binance') {
      return fetchBinanceCandleSeries(sym, tf, startMs, endMs, stepMs, opts, true);
    }
    return null;
  }

  // 离屏补算 K 线自动选粒度（<=24h 用 1m，<=5d 用 5m，>5d 用 15m）并按需同步拉取标记价 K 线
  async function fetchReconcileBars(exchange, symbol, fromMs, toMs = Date.now(), opts = {}) {
    const sym = normalizeSymbol(exchange, symbol);
    const spanMs = Math.max(0, toMs - fromMs);
    let tf = '1m';
    if (spanMs > 5 * 86400_000) tf = '15m';
    else if (spanMs > 24 * 3600_000) tf = '5m';
    const stepMs = TF_SEC[tf] * 1000;
    const need = Math.min(1600, Math.ceil(spanMs / stepMs) + 3);
    if (need <= 1) return { tf, stepMs, bars: [], markBars: null };

    const reqOpts = { ...opts, startMs: Math.max(0, fromMs - stepMs), endMs: toMs, limit: need };
    const [bars, markBars] = await Promise.all([
      fetchCandles(exchange, sym, tf, reqOpts),
      opts.includeMarkBars !== false && (exchange === 'okx' || exchange === 'binance')
        ? fetchMarkCandles(exchange, sym, tf, reqOpts).catch(() => null)
        : Promise.resolve(null),
    ]);
    return { tf, stepMs, bars, markBars };
  }

  async function fetchFundingHistory(exchange, symbol, startMs, endMs = Date.now(), opts = {}) {
    const sym = normalizeSymbol(exchange, symbol);
    const from = Math.max(0, Math.floor(startMs));
    const to = Math.floor(endMs);
    if (exchange === 'hyperliquid') {
      const all = [];
      let cursor = from;
      let prevLast = -1;
      for (let page = 0; page < 6 && cursor <= to; page++) {
        const raw = await requestHlInfo(
          { type: 'fundingHistory', coin: sym, startTime: cursor, endTime: to },
          opts
        );
        const batch = normalizeHlFunding(raw);
        if (!batch.length) break;
        all.push(...batch);
        const lastTs = batch[batch.length - 1].timeMs;
        if (lastTs <= prevLast || batch.length < 450 || lastTs >= to) break;
        prevLast = lastTs;
        cursor = lastTs + 1;
      }
      return dedupeSortFunding(all).filter(x => x.timeMs >= from && x.timeMs <= to);
    }
    if (exchange === 'okx') {
      const all = [];
      let after = null;
      let prevOldest = Infinity;
      for (let page = 0; page < 10; page++) {
        const q = new URLSearchParams({ instId: sym, limit: '100' });
        if (after != null) q.set('after', String(after));
        const raw = await requestExchangeJson('okx', `/api/v5/public/funding-rate-history?${q.toString()}`, opts);
        const batch = normalizeOkxFunding(raw);
        if (!batch.length) break;
        all.push(...batch);
        const oldestTs = batch[0].timeMs;
        if (oldestTs >= prevOldest || oldestTs <= from || batch.length < 100) break;
        prevOldest = oldestTs;
        after = oldestTs;
      }
      return dedupeSortFunding(all).filter(x => x.timeMs >= from && x.timeMs <= to);
    }
    if (exchange === 'binance') {
      const all = [];
      let cursor = from;
      let prevLast = -1;
      for (let page = 0; page < 10 && cursor <= to; page++) {
        const q = new URLSearchParams({
          symbol: sym, startTime: String(cursor), endTime: String(to), limit: '1000',
        });
        const raw = await requestExchangeJson('binance', `/fapi/v1/fundingRate?${q.toString()}`, opts);
        const batch = normalizeBinanceFunding(raw);
        if (!batch.length) break;
        all.push(...batch);
        const lastTs = batch[batch.length - 1].timeMs;
        if (lastTs <= prevLast || batch.length < 1000 || lastTs >= to) break;
        prevLast = lastTs;
        cursor = lastTs + 1;
      }
      return dedupeSortFunding(all).filter(x => x.timeMs >= from && x.timeMs <= to);
    }
    return [];
  }

  // ---- 统一实时 WebSocket 管理器（支持多交易所、OKX 443 public+business 双通道、Binance /market/stream、增量订阅零重连） ----
  class LiveFeedClient {
    constructor(handlers = {}) {
      this._h = handlers; // { onTick(exchange, symbol, {lastPx, markPx, fundingRate, chg24hPct, ts}), onCandle(exchange, symbol, tf, bar), onStatus(exchange, status) }
      this._conns = new Map(); // exchange -> { sockets: Array<{ws, pingTimer, retryTimer, manualClose, confirmed, attempt, kind, activeSubs}> }
      this._desired = new Map(); // exchange -> { chart: {symbol, tf}|null, watch: Set<string>, held: Set<string>, sig }
      this._closed = false;
      this._bnReqId = 1;
      this._rpcSeq = 1;
      this._rpcPending = new Map(); // id -> { resolve, reject, timer }
      this._hlPostSupported = null; // null=待验证, true=已确认支持 WS post RPC, false=不可用
      this._hlOpenWaiters = [];
    }

    _getHlSocketConn() {
      const group = this._conns.get('hyperliquid');
      if (!group || !group.sockets.length) return null;
      const conn = group.sockets[0];
      if (!conn || conn.manualClose || !conn.ws) return null;
      return conn;
    }

    isHyperliquidOpen() {
      const conn = this._getHlSocketConn();
      return !!(conn && conn.ws.readyState === 1);
    }

    isHyperliquidConnecting() {
      const conn = this._getHlSocketConn();
      return !!(conn && conn.ws.readyState === 0);
    }

    _flushHlOpenWaiters(ok) {
      if (!this._hlOpenWaiters.length) return;
      const list = this._hlOpenWaiters.splice(0, this._hlOpenWaiters.length);
      for (const fn of list) {
        try { fn(ok); } catch {}
      }
    }

    _rejectAllHlRpc(reason = 'Hyperliquid WS closed') {
      this._flushHlOpenWaiters(false);
      if (!this._rpcPending.size) return;
      const err = makeExchangeError('HL_WS_CLOSED', 'hyperliquid', reason);
      for (const p of this._rpcPending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this._rpcPending.clear();
    }

    postHyperliquidInfo(payload, timeoutMs = 4500) {
      const conn = this._getHlSocketConn();
      if (!conn || (conn.ws.readyState !== 0 && conn.ws.readyState !== 1)) {
        return Promise.reject(makeExchangeError('NO_HL_WS', 'hyperliquid', 'Hyperliquid WS 未连接'));
      }
      const sendNow = (ws) => new Promise((resolve, reject) => {
        if (!ws || ws.readyState !== 1) {
          reject(makeExchangeError('NO_HL_WS', 'hyperliquid', 'Hyperliquid WS 未就绪'));
          return;
        }
        const id = this._rpcSeq++;
        const timer = setTimeout(() => {
          if (this._rpcPending.delete(id)) {
            reject(makeExchangeError('HL_WS_RPC_TIMEOUT', 'hyperliquid', 'Hyperliquid WS RPC 超时'));
          }
        }, Math.max(800, Number(timeoutMs) || 4500));
        this._rpcPending.set(id, { resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ method: 'post', id, request: { type: 'info', payload } }));
        } catch (err) {
          clearTimeout(timer);
          this._rpcPending.delete(id);
          reject(err);
        }
      });

      if (conn.ws.readyState === 1) {
        return sendNow(conn.ws);
      }

      // 若 WS 正在握手中（冷启动前几百 ms），等 onopen 瞬间立刻发 post RPC
      return new Promise((resolve, reject) => {
        let done = false;
        const waitMs = Math.min(Math.max(500, Number(timeoutMs) || 4500), 2200);
        const waitTimer = setTimeout(() => {
          if (done) return;
          done = true;
          reject(makeExchangeError('HL_WS_OPEN_TIMEOUT', 'hyperliquid', 'Hyperliquid WS 连接等待超时'));
        }, waitMs);
        this._hlOpenWaiters.push(ok => {
          if (done) return;
          done = true;
          clearTimeout(waitTimer);
          const live = this._getHlSocketConn();
          if (!ok || !live || live.ws.readyState !== 1) {
            reject(makeExchangeError('NO_HL_WS', 'hyperliquid', 'Hyperliquid WS 未打开'));
            return;
          }
          sendNow(live.ws).then(resolve, reject);
        });
      });
    }

    setSubscriptions(plan) {
      // plan: { hyperliquid: { chart: {symbol, tf}|null, watch: ['BTC', ...], held: ['ETH', ...] }, okx: ..., binance: ... }
      const nextExchanges = new Set(Object.keys(plan || {}));
      for (const ex of [...this._conns.keys()]) {
        if (!nextExchanges.has(ex)) this._closeExchange(ex);
      }
      for (const ex of nextExchanges) {
        const p = plan[ex];
        const chartNorm = p?.chart?.symbol ? { symbol: normalizeSymbol(ex, p.chart.symbol), tf: p.chart.tf } : null;
        const watchSet = new Set((p?.watch || []).map(s => normalizeSymbol(ex, s)).filter(Boolean));
        const heldSet = new Set((p?.held || []).map(s => normalizeSymbol(ex, s)).filter(Boolean));
        for (const h of heldSet) watchSet.add(h);
        if (chartNorm?.symbol) watchSet.add(chartNorm.symbol);
        const sig = JSON.stringify({ c: chartNorm, w: [...watchSet].sort(), h: [...heldSet].sort() });
        const prev = this._desired.get(ex);
        if (prev && prev.sig === sig && this._conns.has(ex)) continue;
        const nextSpec = { chart: chartNorm, watch: watchSet, held: heldSet, sig };
        this._desired.set(ex, nextSpec);

        // 若该交易所已有存活连接且通道集合一致，直接在线发送增量 subscribe/unsubscribe，彻底避免断线重连握手
        const existingGroup = this._conns.get(ex);
        if (existingGroup && this._canReuseSockets(ex, existingGroup, nextSpec)) {
          for (const conn of existingGroup.sockets) {
            if (conn.ws && conn.ws.readyState === 1) {
              this._syncSocketSubs(ex, conn, nextSpec);
            }
          }
          continue;
        }
        this._reconnectExchange(ex, 0);
      }
    }

    _canReuseSockets(ex, group, spec) {
      if (!group || !group.sockets.length) return false;
      const neededEndpoints = this._buildSocketsSpec(ex, spec);
      if (neededEndpoints.length !== group.sockets.length) return false;
      for (let i = 0; i < neededEndpoints.length; i++) {
        const conn = group.sockets[i];
        if (conn.kind !== neededEndpoints[i].kind || conn.manualClose) return false;
        if (!conn.ws || (conn.ws.readyState !== 0 && conn.ws.readyState !== 1)) return false;
      }
      return true;
    }

    _buildDesiredSubMap(ex, kind, spec) {
      const map = new Map();
      const markSyms = new Set(spec.held || []);
      if (spec.chart?.symbol) markSyms.add(normalizeSymbol(ex, spec.chart.symbol));

      if (ex === 'hyperliquid' && kind === 'public') {
        map.set('allMids:', { type: 'allMids' });
        const hip3Dexes = new Set();
        for (const s of spec.watch) {
          if (s.includes(':')) hip3Dexes.add(s.slice(0, s.indexOf(':')).toLowerCase());
        }
        for (const dex of hip3Dexes) {
          map.set(`allMids:${dex}`, { type: 'allMids', dex });
        }
        if (spec.chart) {
          const interval = HL_TF[spec.chart.tf] || '1h';
          map.set(`candle:${spec.chart.symbol}:${interval}`, {
            type: 'candle', coin: spec.chart.symbol, interval,
          });
        }
        for (const coin of [...markSyms].slice(0, 25)) {
          map.set(`ctx:${coin}`, { type: 'activeAssetCtx', coin });
        }
        return map;
      }

      if (ex === 'okx') {
        if (kind === 'public') {
          for (const sym of [...spec.watch].slice(0, 25)) {
            map.set(`tickers:${sym}`, { channel: 'tickers', instId: sym });
          }
          for (const sym of [...markSyms].slice(0, 25)) {
            map.set(`mark:${sym}`, { channel: 'mark-price', instId: sym });
            map.set(`fund:${sym}`, { channel: 'funding-rate', instId: sym });
          }
        } else if (kind === 'business' && spec.chart) {
          const ch = `candle${OKX_TF[spec.chart.tf] || '1H'}`;
          map.set(`${ch}:${spec.chart.symbol}`, { channel: ch, instId: spec.chart.symbol });
        }
        return map;
      }

      if (ex === 'binance' && kind === 'public') {
        const streams = [];
        if (spec.chart) {
          const symL = spec.chart.symbol.toLowerCase();
          streams.push(`${symL}@kline_${BN_TF[spec.chart.tf] || '1h'}`);
        }
        for (const s of spec.watch) {
          const symL = s.toLowerCase();
          streams.push(`${symL}@markPrice@1s`);
          streams.push(`${symL}@miniTicker`);
        }
        for (const s of streams.slice(0, 60)) map.set(s, s);
        return map;
      }

      return map;
    }

    _syncSocketSubs(ex, conn, spec) {
      const ws = conn.ws;
      if (!ws || ws.readyState !== 1) return;
      const prevMap = conn.activeSubs || new Map();
      const nextMap = this._buildDesiredSubMap(ex, conn.kind, spec);
      const toRemove = [];
      const toAdd = [];
      for (const [k, v] of prevMap.entries()) {
        if (!nextMap.has(k)) toRemove.push(v);
      }
      for (const [k, v] of nextMap.entries()) {
        if (!prevMap.has(k)) toAdd.push(v);
      }
      conn.activeSubs = nextMap;
      if (!toRemove.length && !toAdd.length) return;

      try {
        if (ex === 'hyperliquid') {
          for (const sub of toRemove) {
            ws.send(JSON.stringify({ method: 'unsubscribe', subscription: sub }));
          }
          for (const sub of toAdd) {
            ws.send(JSON.stringify({ method: 'subscribe', subscription: sub }));
          }
        } else if (ex === 'okx') {
          if (toRemove.length) ws.send(JSON.stringify({ op: 'unsubscribe', args: toRemove }));
          if (toAdd.length) ws.send(JSON.stringify({ op: 'subscribe', args: toAdd }));
        } else if (ex === 'binance') {
          if (toRemove.length) {
            ws.send(JSON.stringify({ method: 'UNSUBSCRIBE', params: toRemove, id: this._bnReqId++ }));
          }
          if (toAdd.length) {
            ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: toAdd, id: this._bnReqId++ }));
          }
        }
      } catch {}
    }

    closeAll() {
      this._closed = true;
      this._rejectAllHlRpc('LiveFeedClient closed');
      if (activeHlRpcClient === this) activeHlRpcClient = null;
      for (const ex of [...this._conns.keys()]) this._closeExchange(ex);
    }

    _closeExchange(ex) {
      if (ex === 'hyperliquid') this._rejectAllHlRpc('Hyperliquid exchange closed');
      const group = this._conns.get(ex);
      if (!group) return;
      for (const c of group.sockets) {
        clearTimeout(c.retryTimer);
        clearInterval(c.pingTimer);
        c.manualClose = true;
        try { c.ws?.close(); } catch {}
      }
      this._conns.delete(ex);
      this._desired.delete(ex);
    }

    _buildSocketsSpec(ex, spec) {
      if (ex === 'hyperliquid') {
        return [{ kind: 'public', url: 'wss://api.hyperliquid.xyz/ws' }];
      }
      if (ex === 'okx') {
        // OKX v5 已迁移至 443 端口：public 承载 tickers/mark-price/funding-rate，business 承载 candle K 线
        const list = [{ kind: 'public', url: 'wss://ws.okx.com/ws/v5/public' }];
        if (spec.chart) {
          list.push({ kind: 'business', url: 'wss://ws.okx.com/ws/v5/business' });
        }
        return list;
      }
      if (ex === 'binance') {
        // Binance USDS-M Futures 公共行情组合流迁移至 /market/stream
        const subMap = this._buildDesiredSubMap('binance', 'public', spec);
        const streams = [...subMap.keys()];
        if (!streams.length) return [];
        return [{ kind: 'public', url: `wss://fstream.binance.com/market/stream?streams=${streams.join('/')}`, initialSubs: subMap }];
      }
      return [];
    }

    _reconnectExchange(ex, delayMs = 0) {
      const prev = this._conns.get(ex);
      if (prev) {
        for (const c of prev.sockets) {
          clearTimeout(c.retryTimer);
          clearInterval(c.pingTimer);
          c.manualClose = true;
          try { c.ws?.close(); } catch {}
        }
        this._conns.delete(ex);
      }
      if (this._closed || typeof root.WebSocket !== 'function') return;
      const spec = this._desired.get(ex);
      if (!spec || (!spec.chart && !spec.watch.size)) return;

      const endpoints = this._buildSocketsSpec(ex, spec);
      if (!endpoints.length) return;

      const group = { sockets: [] };
      this._conns.set(ex, group);

      for (const ep of endpoints) {
        const conn = {
          kind: ep.kind, url: ep.url, ws: null, manualClose: false,
          confirmed: false, attempt: 0, retryTimer: null, pingTimer: null,
          activeSubs: new Map(), initialSubs: ep.initialSubs || null,
        };
        group.sockets.push(conn);

        const start = () => {
          if (conn.manualClose || this._closed) return;
          if (conn.kind === 'public') this._h.onStatus?.(ex, 'connecting');
          try {
            const latestSpec = this._desired.get(ex) || spec;
            const liveEp = ex === 'binance' ? (this._buildSocketsSpec(ex, latestSpec)[0] || ep) : ep;
            conn.url = liveEp.url;
            conn.initialSubs = liveEp.initialSubs || null;
            const ws = new root.WebSocket(conn.url);
            conn.ws = ws;
            conn.confirmed = false;
            ws.onopen = () => {
              if (conn.manualClose) { try { ws.close(); } catch {} return; }
              conn.attempt = 0;
              const curSpec = this._desired.get(ex) || spec;
              conn.activeSubs = ex === 'binance' && conn.initialSubs ? new Map(conn.initialSubs) : new Map();
              this._syncSocketSubs(ex, conn, curSpec);
              if (ex === 'hyperliquid') {
                this._flushHlOpenWaiters(true);
                conn.pingTimer = setInterval(() => {
                  if (ws.readyState === 1) try { ws.send(JSON.stringify({ method: 'ping' })); } catch {}
                }, 25_000);
              } else if (ex === 'okx') {
                conn.pingTimer = setInterval(() => {
                  if (ws.readyState === 1) try { ws.send('ping'); } catch {}
                }, 20_000);
              }
            };
            ws.onmessage = ev => {
              if (conn.manualClose) return;
              if (ev.data === 'pong') return;
              try {
                const parsed = JSON.parse(ev.data);
                const curSpec = this._desired.get(ex) || spec;
                const outcome = this._handleMessage(ex, parsed, curSpec);
                if (outcome === 'error') {
                  if (conn.kind === 'public') this._h.onStatus?.(ex, 'error');
                } else if (outcome === 'ok' && !conn.confirmed) {
                  conn.confirmed = true;
                  if (conn.kind === 'public') this._h.onStatus?.(ex, 'open');
                }
              } catch {}
            };
            ws.onerror = () => {
              if (ex === 'hyperliquid') this._flushHlOpenWaiters(false);
              if (!conn.manualClose && conn.kind === 'public') this._h.onStatus?.(ex, 'error');
            };
            ws.onclose = () => {
              clearInterval(conn.pingTimer);
              if (ex === 'hyperliquid') this._rejectAllHlRpc('Hyperliquid WS disconnected');
              if (conn.manualClose || this._closed) return;
              if (conn.kind === 'public') this._h.onStatus?.(ex, 'reconnecting');
              const backoff = Math.min(15_000, 1200 * Math.pow(1.8, conn.attempt++));
              conn.retryTimer = setTimeout(start, backoff);
            };
          } catch {
            if (conn.kind === 'public') this._h.onStatus?.(ex, 'error');
          }
        };

        if (delayMs > 0) conn.retryTimer = setTimeout(start, delayMs);
        else start();
      }
    }

    _handleMessage(ex, msg, spec) {
      const now = Date.now();
      if (!msg || typeof msg !== 'object') return 'ignore';

      if (ex === 'hyperliquid') {
        if (msg.channel === 'post' && msg.data && msg.data.id != null) {
          const pending = this._rpcPending.get(msg.data.id);
          if (pending) {
            this._rpcPending.delete(msg.data.id);
            clearTimeout(pending.timer);
            const resp = msg.data.response;
            if (resp && resp.type === 'info' && resp.payload && Object.prototype.hasOwnProperty.call(resp.payload, 'data')) {
              this._hlPostSupported = true;
              pending.resolve(resp.payload.data);
            } else {
              pending.reject(makeExchangeError('HL_WS_RPC_ERROR', 'hyperliquid', String(resp?.payload || 'Hyperliquid WS RPC 返回错误')));
            }
          }
          return 'ok';
        }
        if (msg.channel === 'subscriptionResponse') return 'ok';
        if (msg.channel === 'error') return 'error';
        if (msg.channel === 'allMids' && msg.data?.mids) {
          const mids = msg.data.mids;
          for (const sym of spec.watch) {
            const px = Number(mids[sym]);
            if (px > 0) this._h.onTick?.('hyperliquid', sym, { lastPx: px, ts: now });
          }
          return 'ok';
        }
        if (msg.channel === 'activeAssetCtx' && msg.data?.ctx) {
          const sym = normalizeSymbol('hyperliquid', msg.data.coin || spec.chart?.symbol || '');
          const c = msg.data.ctx;
          const markPx = Number(c.markPx);
          const midPx = Number(c.midPx) || 0;
          const prevPx = Number(c.prevDayPx) || markPx;
          if (markPx > 0) {
            this._h.onTick?.('hyperliquid', sym, {
              ...(midPx > 0 ? { lastPx: midPx } : {}),
              markPx,
              fundingRate: Number.isFinite(Number(c.funding)) ? Number(c.funding) : undefined,
              chg24hPct: prevPx > 0 ? +(((markPx - prevPx) / prevPx) * 100).toFixed(2) : undefined,
              ts: now,
            });
            return 'ok';
          }
        }
        if (msg.channel === 'candle' && msg.data) {
          const d = msg.data;
          const sym = normalizeSymbol('hyperliquid', d.s || spec.chart?.symbol || '');
          const bar = {
            time: Math.floor(Number(d.t) / 1000),
            open: Number(d.o), high: Number(d.h), low: Number(d.l), close: Number(d.c), volume: Number(d.v || 0),
          };
          if (bar.close > 0 && spec.chart) this._h.onCandle?.('hyperliquid', sym, spec.chart.tf, bar);
          return 'ok';
        }
        return 'ignore';
      }

      if (ex === 'okx') {
        if (msg.event === 'subscribe') return 'ok';
        if (msg.event === 'error') return 'error';
        if (msg.arg && Array.isArray(msg.data) && msg.data.length) {
          const ch = String(msg.arg.channel || '');
          const sym = String(msg.arg.instId || '').toUpperCase();
          const d = msg.data[0];
          if (ch === 'tickers') {
            const lastPx = Number(d.last), open24 = Number(d.open24h) || lastPx;
            if (lastPx > 0) {
              this._h.onTick?.('okx', sym, {
                lastPx,
                chg24hPct: open24 > 0 ? +(((lastPx - open24) / open24) * 100).toFixed(2) : undefined,
                ts: Number(d.ts) || now,
              });
              return 'ok';
            }
          } else if (ch === 'mark-price') {
            const markPx = Number(d.markPx);
            if (markPx > 0) {
              this._h.onTick?.('okx', sym, { markPx, ts: Number(d.ts) || now });
              return 'ok';
            }
          } else if (ch === 'funding-rate') {
            const rate = Number(d.fundingRate);
            if (Number.isFinite(rate)) {
              this._h.onTick?.('okx', sym, {
                fundingRate: rate, nextFundingTime: Number(d.fundingTime) || undefined, ts: now,
              });
              return 'ok';
            }
          } else if (ch.startsWith('candle') && Array.isArray(d) && spec.chart) {
            const bar = {
              time: Math.floor(Number(d[0]) / 1000),
              open: Number(d[1]), high: Number(d[2]), low: Number(d[3]), close: Number(d[4]), volume: Number(d[7] ?? d[5] ?? 0),
            };
            if (bar.close > 0) this._h.onCandle?.('okx', sym, spec.chart.tf, bar);
            return 'ok';
          }
        }
        return 'ignore';
      }

      if (ex === 'binance') {
        if (msg.result === null && msg.id != null) return 'ok';
        if (!msg.data) return 'ignore';
        const d = msg.data;
        const evType = d.e;
        const sym = String(d.s || '').toUpperCase();
        if (evType === '24hrMiniTicker') {
          const lastPx = Number(d.c), open24 = Number(d.o) || lastPx;
          if (lastPx > 0) {
            this._h.onTick?.('binance', sym, {
              lastPx, chg24hPct: open24 > 0 ? +(((lastPx - open24) / open24) * 100).toFixed(2) : undefined, ts: Number(d.E) || now,
            });
            return 'ok';
          }
        } else if (evType === 'markPriceUpdate') {
          const markPx = Number(d.p);
          if (markPx > 0) {
            this._h.onTick?.('binance', sym, {
              markPx,
              fundingRate: Number.isFinite(Number(d.r)) ? Number(d.r) : undefined,
              nextFundingTime: Number(d.T) || undefined,
              ts: Number(d.E) || now,
            });
            return 'ok';
          }
        } else if (evType === 'kline' && d.k && spec.chart) {
          const k = d.k;
          const bar = {
            time: Math.floor(Number(k.t) / 1000),
            open: Number(k.o), high: Number(k.h), low: Number(k.l), close: Number(k.c), volume: Number(k.v || 0),
          };
          if (bar.close > 0) this._h.onCandle?.('binance', sym, spec.chart.tf, bar);
          return 'ok';
        }
      }
      return 'ignore';
    }
  }

  function resetRuntimeCaches() {
    preferredHosts.okx = EXCHANGE_HOSTS.okx[0];
    preferredHosts.binance = EXCHANGE_HOSTS.binance[0];
    metaCache.okx = null;
    metaCache.binance = null;
    metaInFlight.okx = null;
    metaInFlight.binance = null;
    metaListeners.okx.clear();
    metaListeners.binance.clear();
    activeHlRpcClient = null;
    try {
      const ls = getSafeStorage();
      ls?.removeItem?.(`${META_LS_PREFIX}okx`);
      ls?.removeItem?.(`${META_LS_PREFIX}binance`);
    } catch {}
  }

  const api = {
    TF_LIST,
    TF_SEC,
    EXCHANGE_HOSTS,
    KNOWN_STOCK_COINS,
    COMMODITY_COINS,
    normalizeSymbol,
    buildUrl,
    buildOkxInstMap,
    buildBinanceInfoMap,
    hasFreshMeta,
    applyCachedMeta,
    resetRuntimeCaches,
    normalizeHlMarkets,
    normalizeHlCandles,
    normalizeHlFunding,
    normalizeOkxMarkets,
    normalizeOkxCandles,
    normalizeOkxFunding,
    normalizeBinanceMarkets,
    normalizeBinanceCandles,
    normalizeBinanceFunding,
    fetchMarkets,
    fetchCurrentFunding,
    fetchCandles,
    fetchMarkCandles,
    fetchReconcileBars,
    fetchFundingHistory,
    diagnoseConnectivity,
    setHyperliquidRpcClient,
    LiveFeedClient,
  };

  root.ExchangeHub = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
