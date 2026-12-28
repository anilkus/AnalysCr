import { PROVIDERS, ORDER, available, complete, parseJSON } from './llm.js';

const TA = window.TA;
const $ = s => document.querySelector(s);

// ---------- Veri kaynakları ----------
// data-api.binance.vision: Binance'in yalnızca piyasa verisi sunan, anahtarsız ve CORS açık uç noktası.
const BINANCE_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const BINANCE_WS = 'wss://data-stream.binance.vision/ws/';
const COINGECKO = 'https://api.coingecko.com/api/v3';
const STABLES = new Set(['USDC', 'FDUSD', 'TUSD', 'BUSD', 'DAI', 'USDP', 'EUR', 'AEUR', 'EURI', 'USDE', 'PYUSD', 'XUSD', 'BFUSD', 'USD1', 'RLUSD', 'WBTC', 'WBETH', 'BNSOL']);

const state = {
  source: 'binance',
  host: BINANCE_HOSTS[0],
  tickers: [],          // {symbol, base, price, change, quoteVol, high, low, cgId?}
  symbol: safeGet('ks.symbol') || 'BTCUSDT',
  interval: safeGet('ks.interval') || '1h',
  candles: [],
  ws: null,
  tab: 'all',
  favs: new Set(JSON.parse(safeGet('ks.favs') || '["BTCUSDT","ETHUSDT","SOLUSDT"]')),
  lastSignal: null,
  mtf: {},
};

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* yok say */ } }

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

async function binance(path) {
  let lastErr;
  const hosts = [state.host, ...BINANCE_HOSTS.filter(h => h !== state.host)];
  for (const h of hosts) {
    try { const d = await getJSON(h + path); state.host = h; return d; }
    catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function loadTickers() {
  if (state.source === 'binance') {
    try {
      const all = await binance('/api/v3/ticker/24hr');
      state.tickers = all
        .filter(t => t.symbol.endsWith('USDT'))
        .map(t => ({ symbol: t.symbol, base: t.symbol.slice(0, -4), price: +t.lastPrice, change: +t.priceChangePercent,
          quoteVol: +t.quoteVolume, high: +t.highPrice, low: +t.lowPrice, volume: +t.volume }))
        .filter(t => t.quoteVol > 0 && !STABLES.has(t.base) && !/(UP|DOWN|BULL|BEAR)$/.test(t.base))
        .sort((a, b) => b.quoteVol - a.quoteVol);
      return;
    } catch (e) {
      console.warn('Binance erişilemedi, CoinGecko\'ya geçiliyor', e);
      state.source = 'coingecko';
    }
  }
  const m = await getJSON(`${COINGECKO}/coins/markets?vs_currency=usd&order=volume_desc&per_page=100&page=1`);
  state.tickers = m
    .filter(c => !STABLES.has(c.symbol.toUpperCase()) && !/usd/i.test(c.symbol))
    .map(c => ({ symbol: c.symbol.toUpperCase() + 'USDT', base: c.symbol.toUpperCase(), cgId: c.id, price: c.current_price,
      change: c.price_change_percentage_24h || 0, quoteVol: c.total_volume, high: c.high_24h, low: c.low_24h, volume: null }));
}

const CG_DAYS = { '15m': 1, '1h': 1, '4h': 30, '1d': 365 };

async function loadCandles(symbol, interval, limit = 500) {
  if (state.source === 'binance') {
    const k = await binance(`/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`);
    return k.map(r => ({ time: Math.floor(r[0] / 1000), open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] }));
  }
  const t = state.tickers.find(x => x.symbol === symbol);
  if (!t) throw new Error('Coin bulunamadı');
  const d = await getJSON(`${COINGECKO}/coins/${t.cgId}/ohlc?vs_currency=usd&days=${CG_DAYS[interval]}`);
  return d.map(r => ({ time: Math.floor(r[0] / 1000), open: r[1], high: r[2], low: r[3], close: r[4], volume: 0 }));
}

// ---------- Biçimlendirme ----------
function fmtPrice(p) {
  if (p == null || isNaN(p)) return '—';
  const d = p >= 1000 ? 2 : p >= 1 ? 3 : p >= 0.01 ? 5 : 8;
  return p.toLocaleString((EN ? 'en-GB' : 'tr-TR'), { minimumFractionDigits: d, maximumFractionDigits: d });
}
const fmtPct = v => (v > 0 ? '+' : '') + v.toFixed(2) + '%';
function fmtBig(v) {
  if (v == null) return '—';
  if (v >= 1e9) return (v / 1e9).toFixed(2) + (EN ? 'B' : ' Mr');
  if (v >= 1e6) return (v / 1e6).toFixed(2) + (EN ? 'M' : ' Mn');
  if (v >= 1e3) return (v / 1e3).toFixed(1) + ' B';
  return v.toFixed(0);
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Grafikler ----------
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
let charts = null;

function chartOpts(el, h) {
  return {
    width: el.clientWidth, height: h,
    layout: { background: { color: 'transparent' }, textColor: css('--muted'), fontFamily: 'Inter, sans-serif' },
    grid: { vertLines: { color: css('--line') }, horzLines: { color: css('--line') } },
    rightPriceScale: { borderColor: css('--line'), minimumWidth: 80 },
    timeScale: { borderColor: css('--line'), timeVisible: true, secondsVisible: false },
    crosshair: { mode: 0 },
    localization: { locale: (EN ? 'en-GB' : 'tr-TR'), priceFormatter: fmtPrice },
  };
}

function buildCharts() {
  const LW = window.LightweightCharts;
  if (charts) { charts.list.forEach(c => c.remove()); }
  const mainEl = $('#chart'), rsiEl = $('#rsiChart'), macdEl = $('#macdChart');
  const main = LW.createChart(mainEl, chartOpts(mainEl, mainEl.clientHeight));
  const rsiC = LW.createChart(rsiEl, { ...chartOpts(rsiEl, rsiEl.clientHeight), localization: { locale: (EN ? 'en-GB' : 'tr-TR') } });
  const macdC = LW.createChart(macdEl, { ...chartOpts(macdEl, macdEl.clientHeight), localization: { locale: (EN ? 'en-GB' : 'tr-TR'), priceFormatter: v => v.toPrecision(3) } });

  const line = (chart, color, width = 1.5, extra = {}) => chart.addLineSeries({ color, lineWidth: width, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, ...extra });
  const s = {
    candle: main.addCandlestickSeries({ upColor: css('--up'), downColor: css('--down'), borderVisible: false, wickUpColor: css('--up'), wickDownColor: css('--down') }),
    bbU: line(main, css('--bb'), 1, { lineStyle: 2 }), bbL: line(main, css('--bb'), 1, { lineStyle: 2 }),
    e20: line(main, css('--ema20')), e50: line(main, css('--ema50')), e200: line(main, css('--ema200'), 2),
    rsi: line(rsiC, css('--accent-2'), 1.5, { lastValueVisible: true }),
    macd: line(macdC, css('--ema20')), sig: line(macdC, css('--ema50')),
    hist: macdC.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false }),
  };
  s.rsi.createPriceLine({ price: 70, color: css('--down'), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
  s.rsi.createPriceLine({ price: 30, color: css('--up'), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });

  // Zaman eksenlerini senkronla
  const all = [main, rsiC, macdC];
  all.forEach(src => src.timeScale().subscribeVisibleLogicalRangeChange(r => {
    if (!r) return;
    all.forEach(dst => { if (dst !== src) dst.timeScale().setVisibleLogicalRange(r); });
  }));
  charts = { main, rsiC, macdC, s, list: all };
}

function resizeCharts() {
  if (!charts) return;
  [[charts.main, '#chart'], [charts.rsiC, '#rsiChart'], [charts.macdC, '#macdChart']].forEach(([c, sel]) => {
    const el = $(sel); c.applyOptions({ width: el.clientWidth, height: el.clientHeight });
  });
}

const series = (candles, arr) => candles.map((c, i) => arr[i] == null ? { time: c.time } : { time: c.time, value: arr[i] });

function renderChart(fit) {
  const c = state.candles, ind = TA.computeAll(c), s = charts.s;
  s.candle.setData(c.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
  s.e20.setData(series(c, ind.ema20)); s.e50.setData(series(c, ind.ema50)); s.e200.setData(series(c, ind.ema200));
  s.bbU.setData(series(c, ind.bb.upper)); s.bbL.setData(series(c, ind.bb.lower));
  s.rsi.setData(series(c, ind.rsi));
  s.macd.setData(series(c, ind.macd.line)); s.sig.setData(series(c, ind.macd.signal));
  s.hist.setData(c.map((k, i) => ind.macd.hist[i] == null ? { time: k.time } :
    { time: k.time, value: ind.macd.hist[i], color: ind.macd.hist[i] >= 0 ? css('--up') : css('--down') }));
  if (fit) {
    const n = c.length;
    charts.main.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 150), to: n + 3 });
  }
  renderSignal(TA.signal(c, ind));
}

// ---------- Sinyal paneli ----------
const IV_LABEL = { '15m': '15dk', '1h': '1 saat', '4h': '4 saat', '1d': '1 gün' };
let srLines = [];

function drawLevelLines(sig) {
  const s = charts.s.candle;
  srLines.forEach(l => s.removePriceLine(l));
  srLines = [
    ...sig.sr.supports.slice(0, 2).map(l => s.createPriceLine({ price: l.price, color: css('--up'), lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: EN ? 'S' : 'D' })),
    ...sig.sr.resistances.slice(0, 2).map(l => s.createPriceLine({ price: l.price, color: css('--down'), lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: 'R' })),
  ];
}

function renderSignal(sig) {
  state.lastSignal = sig;
  state.mtf[state.interval] = sig;
  const b = $('#signalBadge');
  b.textContent = `${sig.label}  ${sig.score > 0 ? '+' : ''}${sig.score}`;
  b.className = 'badge ' + sig.cls;
  $('#gaugeMark').style.left = `${(sig.score + 100) / 2}%`;
  const lv = sig.levels;
  $('#levels').innerHTML = `
    <div><span>Son fiyat</span>${fmtPrice(sig.price)}</div>
    <div><span>Zarar-kes</span>${lv ? fmtPrice(lv.stop) : '—'}</div>
    <div><span>Hedef${lv ? ` · R/R ${lv.rr.toFixed(1)}` : ''}</span>${lv ? fmtPrice(lv.target) : '—'}</div>`;

  const W = TA.DEFAULTS.w, totalW = Object.values(W).reduce((x, y) => x + y, 0);
  $('#reasons').innerHTML = Object.entries(TA.GROUP_NAMES).map(([key, g]) => {
    const rs = sig.reasons.filter(r => r.group === g);
    if (!rs.length) return '';
    const pts = rs.reduce((a, r) => a + r.pts, 0);
    const head = W[key] ? `${pts > 0 ? '+' : ''}${Math.round(pts)} puan · ağırlık %${Math.round(W[key] / totalW * 100)}` : 'bilgi · skora etkisi yok';
    return `<div class="rg ${W[key] ? '' : 'info'}"><h3>${g}<span class="pts ${!W[key] ? 'muted' : pts >= 0.5 ? 'up' : pts <= -0.5 ? 'down' : 'muted'}">${head}</span></h3>
      <ul class="reasons">${rs.map(r => `<li class="${r.w > 0 ? 'pos' : r.w < 0 ? 'neg' : 'neu'}">${esc(r.text)}</li>`).join('')}</ul></div>`;
  }).join('');

  const near = l => sig.atr && Math.abs(l.price - sig.price) < sig.atr * 0.8 ? 'near' : '';
  const lvl = (arr, empty) => arr.length ? arr.map(l => `<li class="${near(l)}"><span>${l.touches} dokunuş</span><span>${fmtPrice(l.price)}</span></li>`).join('') : `<li class="muted"><span>${empty}</span><span></span></li>`;
  $('#resList').innerHTML = lvl(sig.sr.resistances, 'Yakında direnç yok (zirve bölgesi)');
  $('#supList').innerHTML = lvl(sig.sr.supports, 'Yakında destek yok');
  const f = sig.fib;
  $('#fibTitle').textContent = `Fibonacci · son ${f.up ? 'yükseliş' : 'düşüş'} salınımı (${fmtPrice(f.low)} → ${fmtPrice(f.high)})`;
  $('#fibList').innerHTML = f.levels.map(l => `<li class="${near(l)} ${l.ratio === 0.5 || l.ratio === 0.618 ? 'key' : ''}"><span>%${(l.ratio * 100).toFixed(1)}</span><span>${fmtPrice(l.price)}</span></li>`).join('');

  drawLevelLines(sig);
  renderMTF();
}

function renderMTF() {
  const ivs = Object.keys(IV_LABEL);
  $('#mtf').innerHTML = ivs.map(iv => {
    const s = state.mtf[iv];
    return `<div data-iv="${iv}" class="${s ? s.cls : ''} ${iv === state.interval ? 'cur' : ''}" title="${IV_LABEL[iv]} grafiğini aç"><span>${IV_LABEL[iv]}</span><b>${s ? s.label : '…'}</b>${s ? ` <small class="mono">${s.score > 0 ? '+' : ''}${s.score}</small>` : ''}</div>`;
  }).join('');
  const got = ivs.map(iv => state.mtf[iv]).filter(Boolean);
  const buys = got.filter(s => s.cls === 'buy').length, sells = got.filter(s => s.cls === 'sell').length;
  $('#mtfNote').textContent = got.length < ivs.length ? '' :
    buys >= 3 ? 'Zaman dilimlerinin çoğu AL yönünde: sinyal daha güvenilir.' :
    sells >= 3 ? 'Zaman dilimlerinin çoğu SAT yönünde: sinyal daha güvenilir.' :
    'Zaman dilimleri çelişiyor: temkinli olun, büyük zaman dilimi (1 gün / 4 saat) trendi daha belirleyicidir.';
}

async function loadMTF(sym) {
  for (const iv of Object.keys(IV_LABEL)) {
    if (iv === state.interval) continue;
    try {
      const c = await loadCandles(sym, iv, 300);
      if (sym !== state.symbol) return;
      state.mtf[iv] = TA.signal(c);
      renderMTF();
    } catch { /* atla */ }
  }
}

// ---------- Başlık ----------
function renderHeader() {
  const t = state.tickers.find(x => x.symbol === state.symbol);
  const base = state.symbol.replace(/USDT$/, '');
  $('#symTitle').textContent = `${base}/USDT`;
  document.title = `${base} ${t ? fmtPrice(t.price) : ''} | Kripto Sinyal`;
  $('#favBtn').textContent = state.favs.has(state.symbol) ? '★' : '☆';
  if (!t) return;
  $('#price').textContent = fmtPrice(t.price);
  const ch = $('#change');
  ch.textContent = fmtPct(t.change);
  ch.className = 'chg mono ' + (t.change >= 0 ? 'up' : 'down');
  $('#stats').innerHTML = `<span>24s Yüksek <b>${fmtPrice(t.high)}</b></span><span>24s Düşük <b>${fmtPrice(t.low)}</b></span><span>24s Hacim <b>${fmtBig(t.quoteVol)} $</b></span>`;
}

// ---------- Coin listesi ----------
function renderList() {
  const q = $('#search').value.trim().toUpperCase();
  let list = state.tab === 'fav' ? state.tickers.filter(t => state.favs.has(t.symbol)) : state.tickers;
  if (q) list = state.tickers.filter(t => t.base.includes(q));
  else if (state.tab === 'all') list = list.slice(0, 40);
  $('#coinList').innerHTML = list.length ? list.map(t => `
    <li class="item ${t.symbol === state.symbol ? 'active' : ''}" data-sym="${t.symbol}">
      <span class="c-sym">${state.favs.has(t.symbol) ? '★ ' : ''}${esc(t.base)}</span>
      <span class="c-right mono"><div>${fmtPrice(t.price)}</div><div class="c-chg ${t.change >= 0 ? 'up' : 'down'}">${fmtPct(t.change)}</div></span>
    </li>`).join('') : `<li class="muted pad">${state.tab === 'fav' ? 'Favori yok. Grafikteki ☆ ile ekleyin.' : 'Sonuç yok.'}</li>`;
}

// ---------- Canlı veri ----------
function setConn(text, cls) { const el = $('#conn'); el.textContent = text; el.className = 'conn ' + (cls || ''); }

function openSocket() {
  if (state.ws) { state.ws.onclose = null; state.ws.close(); state.ws = null; }
  if (state.source !== 'binance') { setConn('CoinGecko · 60sn yenileme'); return; }
  const sym = state.symbol, iv = state.interval;
  const ws = new WebSocket(`${BINANCE_WS}${sym.toLowerCase()}@kline_${iv}`);
  state.ws = ws;
  ws.onopen = () => setConn('canlı', 'live');
  ws.onmessage = ev => {
    const k = JSON.parse(ev.data).k;
    if (!k || sym !== state.symbol || iv !== state.interval) return;
    const bar = { time: Math.floor(k.t / 1000), open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v };
    const c = state.candles, lastBar = c[c.length - 1];
    if (lastBar && lastBar.time === bar.time) c[c.length - 1] = bar;
    else if (!lastBar || bar.time > lastBar.time) { c.push(bar); if (c.length > 600) c.shift(); }
    const t = state.tickers.find(x => x.symbol === sym);
    if (t) t.price = bar.close;
    throttledRender();
  };
  ws.onclose = () => {
    setConn('bağlantı koptu', 'err');
    setTimeout(() => { if (state.ws === ws) openSocket(); }, 3000);
  };
}

let renderPending = false;
function throttledRender() {
  if (renderPending) return;
  renderPending = true;
  setTimeout(() => {
    renderPending = false;
    const c = state.candles, s = charts.s, i = c.length - 1, k = c[i];
    s.candle.update({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close });
    const ind = TA.computeAll(c);
    const pt = (ser, arr) => { if (arr[i] != null) ser.update({ time: k.time, value: arr[i] }); };
    pt(s.e20, ind.ema20); pt(s.e50, ind.ema50); pt(s.e200, ind.ema200);
    pt(s.bbU, ind.bb.upper); pt(s.bbL, ind.bb.lower); pt(s.rsi, ind.rsi);
    pt(s.macd, ind.macd.line); pt(s.sig, ind.macd.signal);
    if (ind.macd.hist[i] != null) s.hist.update({ time: k.time, value: ind.macd.hist[i], color: ind.macd.hist[i] >= 0 ? css('--up') : css('--down') });
    renderSignal(TA.signal(c, ind));
    renderHeader();
  }, 1000);
}

// ---------- Seçim ----------
let loadToken = 0;
async function selectSymbol(sym, interval = state.interval) {
  if (sym !== state.symbol) state.mtf = {};
  state.symbol = sym; state.interval = interval;
  safeSet('ks.symbol', sym); safeSet('ks.interval', interval);
  document.querySelectorAll('#intervalTabs button').forEach(b => b.classList.toggle('active', b.dataset.iv === interval));
  renderHeader(); renderList();
  const token = ++loadToken;
  try {
    const c = await loadCandles(sym, interval);
    if (token !== loadToken) return;
    state.candles = c;
    renderChart(true);
    openSocket();
    loadMTF(sym);
  } catch (e) {
    console.error(e);
    setConn('veri alınamadı', 'err');
    $('#reasons').innerHTML = `<li class="neg">Mum verisi alınamadı: ${esc(e.message)}</li>`;
  }
  resetAI();
}

// ---------- Geriye dönük test ----------
async function loadHistory(symbol, interval, total = 2000) {
  if (state.source !== 'binance') return loadCandles(symbol, interval);
  let end = Date.now(), out = [];
  while (out.length < total) {
    const k = await binance(`/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=1000&endTime=${end}`);
    if (!k.length) break;
    out = k.map(r => ({ time: Math.floor(r[0] / 1000), open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] })).concat(out);
    end = k[0][0] - 1;
    if (k.length < 1000) break;
  }
  return out;
}

let btChart = null;
async function runBacktest() {
  const btn = $('#btBtn'), out = $('#btOut');
  const sym = state.symbol, iv = state.interval;
  btn.disabled = true; btn.textContent = 'Test ediliyor…';
  out.innerHTML = '<p class="muted"><span class="spinner"></span>Geçmiş veri indiriliyor ve sinyaller tek tek hesaplanıyor…</p>';
  try {
    const c = await loadHistory(sym, iv);
    await new Promise(r => setTimeout(r, 20));
    const raws = BT.precompute(c);
    const r = BT.run(c, raws, TA.DEFAULTS, { interval: iv });
    const ls = BT.labelStats(c, raws, TA.DEFAULTS, 10);
    const p1 = v => +(v * 100).toFixed(1);
    state.lastBacktest = { sym, iv, mum: c.length, strateji_getiri_yuzde: p1(r.ret), al_tut_getiri_yuzde: p1(r.holdRet), strateji_max_dusus_yuzde: p1(r.maxDD), al_tut_max_dusus_yuzde: p1(r.holdDD), islem: r.nTrades, karli_islem_yuzde: p1(r.winRate),
      etiket_sonrasi_10_mum: Object.fromEntries(Object.entries(ls).map(([l, s]) => [l, { adet: s.n, ort_degisim_yuzde: p1(s.avg), yukselme_orani_yuzde: p1(s.hit) }])) };
    const from = raws.findIndex(x => x);
    const d = t => new Date(t * 1000).toLocaleDateString((EN ? 'en-GB' : 'tr-TR'));
    const pct = v => `<span class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%</span>`;
    out.innerHTML = `
      <p class="muted small-text">${esc(sym.replace(/USDT$/, ''))} · ${IV_LABEL[iv]} · ${d(c[from].time)} – ${d(c[c.length - 1].time)} · komisyon %0.1</p>
      <div class="bt-grid">
        <div><span>Strateji getirisi</span><b>${pct(r.ret)}</b></div>
        <div><span>Al ve tut</span><b>${pct(r.holdRet)}</b></div>
        <div><span>En büyük düşüş (strateji / al-tut)</span><b>−${(r.maxDD * 100).toFixed(0)}% / −${(r.holdDD * 100).toFixed(0)}%</b></div>
        <div><span>İşlem · kârlı oranı</span><b>${r.nTrades} · %${(r.winRate * 100).toFixed(0)}</b></div>
        <div><span>Ort. işlem</span><b>${pct(r.avgTrade)}</b></div>
        <div><span>Piyasada kalma süresi</span><b>%${(r.exposure * 100).toFixed(0)}</b></div>
      </div>
      <div id="btChart" class="chart bt-chart"></div>
      <div class="legend"><span><i style="background:var(--accent)"></i>Strateji</span><span><i style="background:var(--bb)"></i>Al ve tut</span></div>
      <h3 class="mini-h">Sinyalden 10 mum sonra fiyat ne yaptı?</h3>
      <div class="table-wrap"><table class="scan"><thead><tr><th>Sinyal</th><th>Kaç kez</th><th>Ort. değişim</th><th>Yükselme oranı</th></tr></thead><tbody>
      ${Object.entries(ls).map(([l, s]) => `<tr><td><span class="pill ${l.includes('AL') ? 'buy' : l.includes('SAT') ? 'sell' : 'neutral'}">${l}</span></td><td class="mono">${s.n}</td><td class="mono">${s.n ? pct(s.avg) : '—'}</td><td class="mono">${s.n ? '%' + (s.hit * 100).toFixed(0) : '—'}</td></tr>`).join('')}
      </tbody></table></div>`;
    const el = $('#btChart');
    if (btChart) btChart.remove();
    btChart = LightweightCharts.createChart(el, { ...chartOpts(el, el.clientHeight), localization: { locale: (EN ? 'en-GB' : 'tr-TR'), priceFormatter: v => ((v - 1) * 100).toFixed(0) + '%' } });
    btChart.addLineSeries({ color: css('--bb'), lineWidth: 1.5, priceLineVisible: false }).setData(r.curve.map(p => ({ time: p.time, value: p.hold })));
    btChart.addLineSeries({ color: css('--accent'), lineWidth: 2, priceLineVisible: false }).setData(r.curve.map(p => ({ time: p.time, value: p.strat })));
    btChart.timeScale().fitContent();
  } catch (e) {
    out.innerHTML = `<p class="down">Test yapılamadı: ${esc(e.message)}</p>`;
  }
  btn.disabled = false; btn.textContent = 'Yeniden test et';
}

// ---------- Radar ----------
async function runScan() {
  const btn = $('#scanBtn');
  btn.disabled = true; btn.textContent = 'Taranıyor…';
  const list = state.tickers.slice(0, 20);
  const body = $('#scanBody');
  body.innerHTML = `<tr><td colspan="7" class="muted"><span class="spinner"></span>0 / ${list.length}</td></tr>`;
  const rows = [];
  let done = 0;
  const queue = [...list];
  const conc = state.source === 'binance' ? 5 : 1;
  async function worker() {
    while (queue.length) {
      const t = queue.shift();
      try {
        const c = await loadCandles(t.symbol, state.interval, 300);
        rows.push({ t, sig: TA.signal(c) });
      } catch { /* atla */ }
      done++;
      if (rows.length < list.length) body.innerHTML = `<tr><td colspan="7" class="muted"><span class="spinner"></span>${done} / ${list.length}</td></tr>`;
      if (state.source === 'coingecko') await new Promise(r => setTimeout(r, 2500)); // ücretsiz limit
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  rows.sort((a, b) => b.sig.score - a.sig.score);
  body.innerHTML = rows.map(({ t, sig }) => `
    <tr class="row" data-sym="${t.symbol}">
      <td><b>${esc(t.base)}</b></td>
      <td class="mono">${fmtPrice(sig.price)}</td>
      <td class="mono ${t.change >= 0 ? 'up' : 'down'}">${fmtPct(t.change)}</td>
      <td class="mono">${sig.rsi != null ? sig.rsi.toFixed(0) : '—'}</td>
      <td class="mono">${sig.adx != null ? sig.adx.toFixed(0) : '—'}</td>
      <td class="mono">${sig.score > 0 ? '+' : ''}${sig.score}</td>
      <td><span class="pill ${sig.cls}">${sig.label}</span></td>
    </tr>`).join('') || '<tr><td colspan="7" class="muted">Veri alınamadı.</td></tr>';
  btn.disabled = false; btn.textContent = 'Yeniden tara';
}

// ---------- Yapay zeka yorumu ----------
const BACKTEST_NOTE = 'Bu sitenin kural tabanlı sinyalleri 10 coinin 2023-2026 verisinde test edildi: etiketler kısa vadeli (10 mum) yönü anlamlı biçimde tahmin etmiyor (GÜÇLÜ AL sonrası ort. -%0.2, GÜÇLÜ SAT sonrası -%0.5). Asıl fayda düşüş trendinde piyasa dışında kalarak kaybı ve en büyük düşüşü yaklaşık yarıya indirmek; değerin çoğu MA200 trend filtresinden geliyor. Destek/direnç, Fibonacci, mum formasyonları ve hacim teste katkı sağlamadı.';

const BACKTEST_NOTE_EN = 'The rule-based signals of this site were tested on 2023-2026 data for 10 coins: the labels do not meaningfully predict the short-term (10 candle) direction (average -0.2% after STRONG BUY, -0.5% after STRONG SELL). The real benefit is staying out of downtrends, which cuts losses and maximum drawdown roughly in half; most of that comes from the MA200 trend filter. Support/resistance, Fibonacci, candle patterns and volume did not help.';

const AI_SYSTEM_EN = `You are an experienced and cautious crypto technical analyst. Write a plain and honest comment IN ENGLISH ONLY.
You will get the data of a coin and this site's own technical analysis (indicators, rule-based score with reasons, agreement across timeframes, a backtest if there is one) as JSON. The field names are in Turkish; do not copy Turkish words into your answer. Do not calculate your own indicators; comment on the given analysis.
Important context: ${BACKTEST_NOTE_EN}
Answer format (Markdown, at most ~220 words):
### Overview
### Key Levels (only prices from the data)
### Scenario (BUY / SELL / HOLD; entry, stop loss, target)
### Risks
If indicators or timeframes conflict, say so clearly, and say HOLD if you are not sure. Do not invent news or events that are not in the data. Do not use words of certainty.
In the last line, remind the reader in one sentence that this is not investment advice.`;

const JUDGE_SYSTEM_EN = `You are a judge (LLM-as-judge). Compare the raw technical analysis data of a crypto coin with the comment of an AI analyst and give the final decision.
Steps:
1. Is the comment consistent with the data? Did it invent levels or events, misread indicators, or sound too certain? List the problems.
2. Give the final decision from the raw data.
Rules:
- ${BACKTEST_NOTE_EN}
- So if the main trend (MA200, EMA20/50) and the rule-based score do not point the same way, or the timeframes conflict, choose HOLD.
- In a downtrend (price below MA200) do not choose BUY only because of reversal signs such as oversold.
- "guven" (confidence) is 0-100; do not go above 70, because these signals predict direction poorly.
Write all text values IN ENGLISH. Return only this JSON and nothing else:
{"karar":"BUY|SELL|HOLD","guven":0-100,"analist_tutarli":true|false,"analist_puani":1-10,"sorunlar":["..."],"gerekce":"2-3 sentences in English","zarar_kes":number|null,"hedef":number|null}`;

// İngilizce modda veri içindeki Türkçe açıklamaları da çevir (model veri diline kayıyor).
const cevirVeri = o => typeof o === 'string' ? cevir(o) : Array.isArray(o) ? o.map(cevirVeri)
  : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [cevir(k), cevirVeri(v)])) : o;

const AI_SYSTEM = `Sen deneyimli ve temkinli bir kripto para teknik analistisin. Kullanıcıya Türkçe, sade ve dürüst bir yorum yaz.
Sana bir coinin verisi ve bu sitenin kendi teknik analizi (göstergeler, kural tabanlı skor ve gerekçeleri, zaman dilimi uyumu, varsa geriye dönük test) JSON olarak verilecek. Kendi göstergeni hesaplamaya çalışma; verilen analizi yorumla.
Önemli bağlam: ${BACKTEST_NOTE}
Yanıt biçimi (Markdown, en fazla ~220 kelime):
### Genel Görünüm
### Önemli Seviyeler (yalnızca verideki fiyatlardan)
### Senaryo (AL / SAT / BEKLE; giriş, zarar-kes, hedef)
### Riskler
Göstergeler ya da zaman dilimleri çelişiyorsa açıkça söyle ve emin değilsen BEKLE de. Veride olmayan haber ya da olay uydurma. Kesinlik bildiren ifadeler kullanma.
Son satırda tek cümleyle bunun yatırım tavsiyesi olmadığını hatırlat.`;

const JUDGE_SYSTEM = `Sen bir hakemsin (LLM-as-judge). Görevin: bir kripto coin için verilen ham teknik analiz verisini ve bir yapay zeka analistinin yorumunu karşılaştırıp son kararı vermek.
Adımlar:
1. Analistin yorumu verilerle tutarlı mı? Verilerde olmayan seviye/olay uydurmuş mu, göstergeleri yanlış okumuş mu, aşırı emin mi? Sorunları listele.
2. Ham veriye göre son kararı ver: AL, SAT ya da BEKLE.
Kurallar:
- ${BACKTEST_NOTE}
- Bu yüzden ana trend (MA200, EMA20/50) ile kural tabanlı skor aynı yönü göstermiyorsa ya da zaman dilimleri çelişiyorsa BEKLE de.
- Düşüş trendinde (fiyat MA200 altında) yalnızca aşırı satım gibi dönüş işaretlerine dayanarak AL deme.
- "guven" 0-100 arası; bu sinyallerin yön tahmini zayıf olduğu için 70'i aşma.
Yalnızca şu JSON'u döndür, başka metin yazma:
{"karar":"AL|SAT|BEKLE","guven":0-100,"analist_tutarli":true|false,"analist_puani":1-10,"sorunlar":["..."],"gerekce":"2-3 cümle Türkçe","zarar_kes":sayı|null,"hedef":sayı|null}`;

function buildPayload() {
  const c = state.candles, ind = TA.computeAll(c), sig = state.lastSignal || TA.signal(c, ind);
  const t = state.tickers.find(x => x.symbol === state.symbol) || {};
  const r = v => v == null ? null : +v.toPrecision(6);
  const L = a => r(a[a.length - 1]);
  return {
    sembol: state.symbol, zaman_dilimi: state.interval, veri_kaynagi: state.source,
    fiyat: r(sig.price), degisim_24s_yuzde: t.change, yuksek_24s: t.high, dusuk_24s: t.low,
    gostergeler: {
      ema20: L(ind.ema20), ema50: L(ind.ema50), ema200: L(ind.ema200), rsi14: L(ind.rsi),
      macd: L(ind.macd.line), macd_sinyal: L(ind.macd.signal), macd_histogram: L(ind.macd.hist),
      bollinger_ust: L(ind.bb.upper), bollinger_orta: L(ind.bb.mid), bollinger_alt: L(ind.bb.lower), atr14: L(ind.atr),
      stoch_rsi_k: L(ind.stoch.k), stoch_rsi_d: L(ind.stoch.d), adx: L(ind.adx.adx), arti_di: L(ind.adx.plusDI), eksi_di: L(ind.adx.minusDI),
    },
    destekler: sig.sr.supports.map(l => r(l.price)), direncler: sig.sr.resistances.map(l => r(l.price)),
    fibonacci: { yon: sig.fib.up ? 'yukselis' : 'dusus', seviyeler: sig.fib.levels.map(l => [l.ratio, r(l.price)]) },
    mum_formasyonlari: sig.patterns.map(p => p.name),
    zaman_dilimi_uyumu: Object.fromEntries(Object.entries(state.mtf).map(([k, v]) => [k, `${v.label} ${v.score}`])),
    kural_tabanli_sinyal: { etiket: sig.label, skor: sig.score, rejim: sig.regime, esikler: { al: TA.DEFAULTS.buy, guclu_al: TA.DEFAULTS.strong }, gerekceler: sig.reasons.map(x => `${cevir(x.group)}: ${cevir(x.text)}`) },
    bu_coin_geriye_donuk_test: state.lastBacktest && state.lastBacktest.sym === state.symbol && state.lastBacktest.iv === state.interval ? state.lastBacktest : null,
    son_mumlar_OHLCV: c.slice(-40).map(k => [new Date(k.time * 1000).toISOString().slice(0, 16), r(k.open), r(k.high), r(k.low), r(k.close), r(k.volume)]),
  };
}

// Küçük, güvenli markdown: önce kaçış, sonra başlık/kalın/liste.
function md(text) {
  const lines = esc(text).split('\n');
  let html = '', inList = false;
  for (let line of lines) {
    line = line.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    const li = line.match(/^\s*[-*•]\s+(.*)/);
    if (li) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${li[1]}</li>`; continue; }
    if (inList) { html += '</ul>'; inList = false; }
    const h = line.match(/^#{1,4}\s+(.*)/);
    if (h) html += `<h3>${h[1]}</h3>`;
    else if (line.trim()) html += `<p>${line}</p>`;
  }
  if (inList) html += '</ul>';
  return html;
}

function llmConfig() {
  const cfg = {};
  for (const p of ORDER) cfg[p] = { key: safeGet(`ks.key.${p}`) || '', model: safeGet(`ks.model.${p}`) || '' };
  // önceki sürümden kalan Claude anahtarı
  if (!cfg.claude.key && safeGet('ks.apiKey')) cfg.claude.key = safeGet('ks.apiKey');
  return cfg;
}

function resetAI() {
  const out = $('#aiOut');
  if (out.dataset.busy) return;
  const av = available(llmConfig());
  const keyed = av.filter(p => PROVIDERS[p].needsKey);
  out.className = 'ai-out muted';
  out.innerHTML = `<p>${esc(state.symbol.replace(/USDT$/, ''))} · ${esc(IV_LABEL[state.interval] || state.interval)} için <b>Yorumla</b>'ya basın. Önce bir model sitenin analizini yorumlar, ardından ikinci bir model (hakem) bu yorumu verilerle karşılaştırıp son kararı verir.</p>` +
    (keyed.length ? `<p class="small-text">Kullanılacak: ${keyed.map(p => esc(PROVIDERS[p].name)).join(', ')}, yedek olarak Pollinations.</p>`
      : `<p class="small-text">Şu an anahtarsız ücretsiz model (Pollinations) kullanılacak. Daha tutarlı sonuç için <a href="#" class="ai-setup">ücretsiz bir Gemini anahtarı ekleyin</a> (1 dakika, kart gerekmez).</p>`);
}

function verdictCard(v, meta) {
  const karar = ['AL', 'SAT', 'BEKLE'].includes(v.karar) ? v.karar : 'BEKLE';
  const cls = karar === 'AL' ? 'buy' : karar === 'SAT' ? 'sell' : 'neutral';
  const g = Math.max(0, Math.min(100, +v.guven || 0));
  const num = x => (typeof x === 'number' && isFinite(x)) ? fmtPrice(x) : '—';
  return `<div class="judge">
    <div class="judge-top">
      <div class="badge ${cls}">${karar}</div>
      <div class="judge-conf"><span>Güven %${g}</span><div class="conf-bar"><i style="width:${g}%"></i></div></div>
    </div>
    <p>${esc(v.gerekce || '')}</p>
    <div class="levels mono"><div><span>Zarar-kes</span>${num(v.zarar_kes)}</div><div><span>Hedef</span>${num(v.hedef)}</div>
      <div><span>Analist puanı</span>${v.analist_puani != null ? esc(v.analist_puani) + '/10' : '—'}</div></div>
    ${v.analist_tutarli == null ? '' : `<p class="small-text ${v.analist_tutarli === false ? 'down' : 'muted'}">${v.analist_tutarli === false ? 'Hakem, analistin yorumunu verilerle tam tutarlı bulmadı.' : 'Hakem, analistin yorumunu verilerle tutarlı buldu.'}</p>`}
    ${Array.isArray(v.sorunlar) && v.sorunlar.length ? `<ul class="small-text">${v.sorunlar.slice(0, 5).map(s => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
    <p class="muted small-text">Hakem: ${esc(meta)}</p>
  </div>`;
}

// Hakem model yanıt vermezse: sitenin kendi skorundan, hakem kurallarıyla aynı mantıkta yedek karar.
function ruleVerdict() {
  const sig = state.lastSignal || TA.signal(state.candles, TA.computeAll(state.candles));
  let karar = sig.cls === 'buy' ? 'AL' : sig.cls === 'sell' ? 'SAT' : 'BEKLE';
  const sorunlar = [];
  const mtf = Object.entries(state.mtf || {});
  const opp = mtf.filter(([, x]) => karar === 'AL' ? /SAT/.test(x.label) : karar === 'SAT' ? /AL/.test(x.label) : false);
  if (opp.length) { sorunlar.push(`Ters yönde zaman dilimi: ${opp.map(([k, x]) => `${k} ${cevir(x.label)}`).join(', ')}`); karar = 'BEKLE'; }
  if (karar === 'AL' && sig.regime === 'down') { sorunlar.push('Fiyat ana düşüş trendinde.'); karar = 'BEKLE'; }
  const guven = karar === 'BEKLE' ? Math.min(60, 30 + sorunlar.length * 10) : Math.min(70, Math.round(Math.abs(sig.score)));
  return {
    karar, guven, analist_tutarli: null, analist_puani: null, sorunlar,
    gerekce: `Kural tabanlı skor ${Math.round(sig.score)} (${sig.label}), rejim: ${sig.regime === 'up' ? 'yükseliş' : sig.regime === 'down' ? 'düşüş' : 'yatay'}.` + (karar !== (sig.cls === 'buy' ? 'AL' : sig.cls === 'sell' ? 'SAT' : 'BEKLE') ? ' Çelişki olduğu için BEKLE.' : ''),
    zarar_kes: karar !== 'BEKLE' && sig.levels ? sig.levels.stop : null,
    hedef: karar !== 'BEKLE' && sig.levels ? sig.levels.target : null,
  };
}

async function runAI() {
  if (!state.candles.length) return;
  const cfg = llmConfig();
  const out = $('#aiOut'), btn = $('#aiBtn');
  out.dataset.busy = '1'; btn.disabled = true;
  out.className = 'ai-out';
  const data = '```json\n' + JSON.stringify(cevirVeri(buildPayload())) + '\n```';
  const label = r => `${PROVIDERS[r.provider].name} · ${r.model}`;
  try {
    out.innerHTML = '<p><span class="spinner"></span>1/2 · Analist model yorumluyor…</p>';
    const a = await complete(cfg, EN ? AI_SYSTEM_EN : AI_SYSTEM, (EN ? 'Comment on this data in English:\n' : 'Şu verileri yorumla:\n') + data);
    const analystHtml = `<h3 class="mini-h">Analist yorumu</h3>${md(a.text)}<p class="muted small-text">${esc(label(a))}</p>`;
    out.innerHTML = analystHtml + '<p><span class="spinner"></span>2/2 · Hakem model yorumu verilerle karşılaştırıyor…</p>';
    // Hakem mümkünse analistten farklı bir sağlayıcı olsun. Anahtarsız uç nokta art arda isteklerde yoğunlaşıyor; kısa bekle.
    if (a.provider === 'pollinations') await new Promise(r => setTimeout(r, 4000));
    let j = null, v = null;
    try {
      j = await complete(cfg, EN ? JUDGE_SYSTEM_EN + '\nYour answer must start with { and end with }; no code block, no explanation.' : JUDGE_SYSTEM + '\nYanıtın { ile başlayıp } ile bitsin; kod bloğu ya da açıklama ekleme.', EN ? `Raw data:\n${data}\n\nThe analyst's comment:\n<<<\n${a.text}\n>>>` : `Ham veri:\n${data}\n\nAnalistin yorumu:\n<<<\n${a.text}\n>>>`, { json: true, exclude: a.provider });
      v = parseJSON(j.text);
      if (v && typeof v.karar === 'string') { v.karar = v.karar.toLocaleUpperCase('tr-TR').trim(); v.karar = { BUY: 'AL', SELL: 'SAT', HOLD: 'BEKLE' }[v.karar] || v.karar; }
    } catch (e) { console.warn('Hakem:', e.message); }
    let judgeHtml;
    if (v && v.karar) {
      const same = j.provider === a.provider && j.model === a.model;
      judgeHtml = verdictCard(v, label(j) + (same ? ' (analistle aynı model; ikinci bir sağlayıcı anahtarı eklerseniz bağımsız hakem kullanılır)' : ''));
    } else {
      judgeHtml = verdictCard(ruleVerdict(), 'Hakem model şu an yanıt vermedi; bu karar sitenin kural tabanlı skorundan üretildi. Daha tutarlı hakem için ayarlardan ücretsiz bir Gemini anahtarı ekleyin.');
    }
    out.innerHTML = `<h3 class="mini-h">Hakem kararı</h3>${judgeHtml}${analystHtml}<p class="muted small-text">${new Date().toLocaleTimeString((EN ? 'en-GB' : 'tr-TR'))} · Yatırım tavsiyesi değildir.</p>`;
  } catch (e) {
    out.innerHTML = `<p class="err">Yapay zeka yanıt veremedi: ${esc(e.message || String(e))}</p><p class="small-text"><a href="#" class="ai-setup">Ayarlardan</a> ücretsiz bir Gemini ya da Groq anahtarı ekleyip tekrar deneyin.</p>`;
  } finally {
    delete out.dataset.busy; btn.disabled = false;
  }
}

// ---------- Ayarlar ----------
function openSettings() {
  const cfg = llmConfig();
  $('#providerFields').innerHTML = ['gemini', 'groq', 'openrouter', 'claude'].map(p => `
    <fieldset class="prov">
      <legend>${esc(PROVIDERS[p].name)} ${p === 'gemini' ? '<span class="pill buy">önerilen</span> ' : ''}${PROVIDERS[p].free ? '<span class="pill buy">ücretsiz</span>' : '<span class="pill neutral">ücretli</span>'}</legend>
      <input data-key="${p}" type="password" placeholder="API anahtarı" autocomplete="off" value="${esc(cfg[p].key)}">
      <input data-model="${p}" type="text" list="models-${p}" placeholder="Model (boş: ${esc(PROVIDERS[p].models[0])})" value="${esc(cfg[p].model)}">
      <datalist id="models-${p}">${PROVIDERS[p].models.map(m => `<option value="${esc(m)}">`).join('')}</datalist>
      <a class="small-text" href="${PROVIDERS[p].keyUrl}" target="_blank" rel="noopener">Anahtar al →</a>
    </fieldset>`).join('');
  $('#settings').showModal();
}

function saveSettings() {
  document.querySelectorAll('#providerFields [data-key]').forEach(i => {
    const v = i.value.trim();
    try { v ? localStorage.setItem(`ks.key.${i.dataset.key}`, v) : localStorage.removeItem(`ks.key.${i.dataset.key}`); } catch { /* yok say */ }
  });
  document.querySelectorAll('#providerFields [data-model]').forEach(i => safeSet(`ks.model.${i.dataset.model}`, i.value.trim()));
  try { localStorage.removeItem('ks.apiKey'); localStorage.removeItem('ks.model'); } catch { /* yok say */ }
  resetAI();
}

// ---------- Tema ----------
function applyTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
}

// ---------- Başlangıç ----------
function bind() {
  $('#coinList').addEventListener('click', e => { const li = e.target.closest('[data-sym]'); if (li) selectSymbol(li.dataset.sym); });
  $('#scanBody').addEventListener('click', e => { const tr = e.target.closest('[data-sym]'); if (tr) { selectSymbol(tr.dataset.sym); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
  $('#search').addEventListener('input', renderList);
  $('#listTabs').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    state.tab = b.dataset.tab;
    document.querySelectorAll('#listTabs button').forEach(x => x.classList.toggle('active', x === b));
    renderList();
  });
  $('#intervalTabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) selectSymbol(state.symbol, b.dataset.iv); });
  $('#favBtn').addEventListener('click', () => {
    state.favs.has(state.symbol) ? state.favs.delete(state.symbol) : state.favs.add(state.symbol);
    safeSet('ks.favs', JSON.stringify([...state.favs]));
    renderHeader(); renderList();
  });
  $('#mtf').addEventListener('click', e => { const d = e.target.closest('[data-iv]'); if (d && d.dataset.iv !== state.interval) selectSymbol(state.symbol, d.dataset.iv); });
  $('#scanBtn').addEventListener('click', runScan);
  $('#btBtn').addEventListener('click', runBacktest);
  $('#aiBtn').addEventListener('click', runAI);
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#aiOut').addEventListener('click', e => { if (e.target.matches('a.ai-setup')) { e.preventDefault(); openSettings(); } });
  $('#saveKey').addEventListener('click', saveSettings);
  $('#clearKey').addEventListener('click', () => {
    try { ORDER.forEach(p => localStorage.removeItem(`ks.key.${p}`)); localStorage.removeItem('ks.apiKey'); } catch { /* yok say */ }
    $('#settings').close(); resetAI();
  });
  $('#themeBtn').addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme === 'dark' ||
      (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
    const t = dark ? 'light' : 'dark';
    safeSet('ks.theme', t); applyTheme(t);
    buildCharts(); if (state.candles.length) renderChart(false);
  });
  let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(resizeCharts, 150); });
}

async function init() {
  applyTheme(safeGet('ks.theme'));
  bind();
  buildCharts();
  try {
    await loadTickers();
  } catch (e) {
    setConn('veri alınamadı', 'err');
    $('#coinList').innerHTML = `<li class="muted pad">Borsa verisine ulaşılamadı. Ağ bağlantınızı kontrol edin.</li>`;
    return;
  }
  if (!state.tickers.some(t => t.symbol === state.symbol)) state.symbol = state.tickers[0]?.symbol || 'BTCUSDT';
  renderList();
  await selectSymbol(state.symbol, state.interval);
  // Liste fiyatlarını periyodik yenile (CoinGecko'da mumları da)
  setInterval(async () => {
    try {
      await loadTickers(); renderList(); renderHeader();
      if (state.source === 'coingecko') { state.candles = await loadCandles(state.symbol, state.interval); renderChart(false); }
      loadMTF(state.symbol);
    } catch { /* bir sonraki turda tekrar */ }
  }, 60000);
}

init();
