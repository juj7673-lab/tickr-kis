// TICKR · 한국투자증권(KIS) Open API 시세 중계 서버 (Cloudflare Worker)
//
// 필요한 설정 (Cloudflare 대시보드 → Worker → Settings → Variables and Secrets)
//   KIS_APPKEY     (Secret)  KIS Developers에서 받은 앱키
//   KIS_APPSECRET  (Secret)  KIS Developers에서 받은 앱시크릿
//   KIS_ENV        (Text)    "real"(실전투자 키), "mock"(모의투자 키), "auto"(자동 판별). 없으면 auto
//   ALLOW_ORIGIN   (Text)    시세를 받아 갈 사이트 주소(쉼표로 여러 개). 없으면 아래 DEFAULT_ORIGINS
// KV 네임스페이스 TOKENS: 접근 토큰을 하루 동안 저장해 재사용해요 (wrangler.jsonc에서 자동 생성).
//
// 엔드포인트 (모두 한국투자증권 Open API)
//   GET /health                      설정 상태 확인
//   GET /index                       코스피 · 코스닥 · 코스피200 지수
//   GET /quotes?codes=005930,...     한국 종목 시세, 최대 30개 (&detail=1 이면 시가총액 포함, 최대 25개)
//   GET /chart?code=005930           한국 종목 오늘 1분봉, 최근 약 2시간
//   GET /us?symbols=AAPL,MSFT,...    미국 종목 시세 · 시가총액 · 환율, 최대 20개
//   GET /uschart?symbol=AAPL         미국 종목 1분봉 120개

const BASE = {
  real: 'https://openapi.koreainvestment.com:9443',
  mock: 'https://openapivts.koreainvestment.com:29443',
};
const DEFAULT_ORIGINS = ['https://juj7673-lab.github.io', 'null'];
const INDEXES = [['0001', '코스피'], ['1001', '코스닥'], ['2001', '코스피200']];

const sleep = ms => new Promise(r => setTimeout(r, ms));
// 'auto': 실전투자 서버에서 토큰이 안 나오면 모의투자 서버로 다시 시도해서 맞는 쪽을 기억해요
let mode = null;
const modeOf = env => mode || (env.KIS_ENV === 'mock' ? 'mock' : 'real');
const base = env => BASE[modeOf(env)];

// ---------- access token: memory → edge cache → KV → issue ----------
// KIS는 토큰을 1분에 한 번만 발급해 줘요. Worker는 여러 인스턴스로 실행되므로
// 토큰을 인스턴스 밖(KV, 엣지 캐시)에 저장해서 함께 써야 해요.
let memToken = null;
let issuing = null;
const TOKEN_CACHE_URL = 'https://tickr-kis.internal/kis-token';
const freshTok = t => t && t.token && t.exp - Date.now() > 10 * 60 * 1000;
async function readShared(env) {
  if (env.TOKENS) {
    try { const t = await env.TOKENS.get('token', 'json'); if (freshTok(t)) return t; } catch (_) {}
  }
  try {
    const r = await caches.default.match(TOKEN_CACHE_URL);
    if (r) { const t = await r.json(); if (freshTok(t)) return t; }
  } catch (_) {}
  return null;
}
async function writeShared(env, t) {
  const ttl = Math.max(60, Math.floor((t.exp - Date.now()) / 1000) - 600);
  const body = JSON.stringify(t);
  if (env.TOKENS) { try { await env.TOKENS.put('token', body, { expirationTtl: ttl }); } catch (_) {} }
  try {
    await caches.default.put(TOKEN_CACHE_URL, new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=' + ttl } }));
  } catch (_) {}
}
const adopt = t => { memToken = t; if (t.mode) mode = t.mode; return t.token; };
async function issueToken(env) {
  const fixed = env.KIS_ENV === 'real' || env.KIS_ENV === 'mock';
  const tries = mode ? [mode] : fixed ? [env.KIS_ENV] : ['real', 'mock'];
  let lastErr = '';
  for (const m of tries) {
    const r = await fetch(BASE[m] + '/oauth2/tokenP', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ grant_type: 'client_credentials', appkey: env.KIS_APPKEY, appsecret: env.KIS_APPSECRET }),
    }).catch(e => ({ json: async () => ({ msg1: String(e.message || e) }), status: 0 }));
    const d = await r.json().catch(() => ({}));
    if (d.access_token) {
      const exp = d.access_token_token_expired
        ? Date.parse(d.access_token_token_expired.replace(' ', 'T') + '+09:00')
        : Date.now() + 23 * 3600 * 1000;
      const t = { token: d.access_token, exp, mode: m };
      await writeShared(env, t);
      return t;
    }
    lastErr = d.error_description || d.msg1 || 'HTTP ' + r.status;
    if (/1분당/.test(lastErr)) break; // 다른 인스턴스가 방금 발급받았어요. 모의투자 서버로 넘어가지 않아요
  }
  const e = new Error('토큰 발급 실패: ' + lastErr);
  e.rateLimited = /1분당/.test(lastErr);
  throw e;
}
async function getToken(env, force = false) {
  if (!force && freshTok(memToken)) return memToken.token;
  if (!force) { const t = await readShared(env); if (t) return adopt(t); }
  if (!issuing) {
    issuing = (async () => {
      try { return adopt(await issueToken(env)); }
      catch (e) {
        if (!e.rateLimited) throw e;
        // 다른 인스턴스가 받은 토큰이 저장될 때까지 잠깐 기다렸다가 다시 읽어요
        for (let i = 0; i < 3; i++) {
          await sleep(1200);
          const t = await readShared(env);
          if (t && (!force || !memToken || t.token !== memToken.token)) return adopt(t);
        }
        throw new Error('한국투자증권 토큰은 1분에 한 번만 발급돼요. 1분 뒤 자동으로 다시 시도해요.');
      }
    })().finally(() => { issuing = null; });
  }
  return issuing;
}

// ---------- KIS GET with one retry for rate limit / expired token ----------
async function kis(env, path, trId, params) {
  let token = await getToken(env);
  const url = base(env) + path + '?' + new URLSearchParams(params);
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: 'Bearer ' + token,
        appkey: env.KIS_APPKEY,
        appsecret: env.KIS_APPSECRET,
        tr_id: trId,
        custtype: 'P',
      },
    });
    const d = await r.json().catch(() => null);
    if (d && d.rt_cd === '0') return d;
    const code = d && d.msg_cd;
    const msg = d ? `${d.msg_cd || ''} ${d.msg1 || ''}`.trim() : 'HTTP ' + r.status;
    if (code === 'EGW00201') { await sleep(600 + attempt * 400); continue; } // too many calls per second
    if (/EGW0012[13]|토큰|token/i.test(msg) && attempt === 0) { memToken = null; token = await getToken(env, true); continue; }
    throw new Error(msg);
  }
  throw new Error('초당 호출 한도를 넘었어요. 잠시 뒤 다시 시도하세요.');
}

// ---------- normalizing ----------
const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] != null && o[k] !== '') return o[k]; return null; };
const num = v => (v == null || v === '' ? null : Number(v));
function signed(v, sign) { // KIS sign: 1 상한, 2 상승, 3 보합, 4 하한, 5 하락
  if (v == null || !isFinite(v)) return null;
  if (sign === '4' || sign === '5') return -Math.abs(v);
  if (sign === '1' || sign === '2') return Math.abs(v);
  return v;
}
function normStock(o, fallbackCode) {
  const sign = pick(o, 'prdy_vrss_sign');
  const price = num(pick(o, 'inter2_prpr', 'stck_prpr'));
  const change = signed(num(pick(o, 'inter2_prdy_vrss', 'prdy_vrss')), sign);
  let prev = num(pick(o, 'inter2_prdy_clpr', 'stck_prdy_clpr', 'stck_sdpr', 'inter2_sdpr'));
  if (!prev && price != null && change != null) prev = price - change;
  return {
    code: pick(o, 'inter_shrn_iscd', 'stck_shrn_iscd', 'mksc_shrn_iscd') || fallbackCode,
    name: pick(o, 'inter_kor_isnm', 'hts_kor_isnm'),
    price, change, prev,
    rate: signed(num(pick(o, 'prdy_ctrt', 'inter2_prdy_ctrt')), sign),
    high: num(pick(o, 'inter2_hgpr', 'stck_hgpr')),
    low: num(pick(o, 'inter2_lwpr', 'stck_lwpr')),
    value: num(pick(o, 'acml_tr_pbmn')),
    volume: num(pick(o, 'acml_vol')),
    cap: num(pick(o, 'hts_avls')), // 억원 (단건 조회에만 있음)
    sector: pick(o, 'bstp_kor_isnm'),
  };
}

async function quotes(env, codes, debug, detail) {
  // 1) 관심종목(멀티종목) 시세: 한 번에 최대 30종목
  const params = {};
  codes.forEach((c, i) => { params['FID_COND_MRKT_DIV_CODE_' + (i + 1)] = 'J'; params['FID_INPUT_ISCD_' + (i + 1)] = c; });
  if (!detail) try {
    const d = await kis(env, '/uapi/domestic-stock/v1/quotations/intstock-multprice', 'FHKST11300006', params);
    const rows = Array.isArray(d.output) ? d.output : [];
    if (debug) return { source: 'multprice', raw: rows.slice(0, 2) };
    const out = rows.map((o, i) => normStock(o, codes[i])).filter(q => q.price);
    if (out.length) return { source: 'multprice', items: out };
  } catch (e) {
    if (debug) return { source: 'multprice', error: String(e.message || e) };
  }
  // 2) 실패하면 종목별 현재가 조회로 대신 (초당 호출 한도를 넘지 않게 나눠서)
  const items = [];
  let lastErr = '';
  for (let i = 0; i < codes.length; i += 8) {
    const part = await Promise.all(codes.slice(i, i + 8).map(c =>
      kis(env, '/uapi/domestic-stock/v1/quotations/inquire-price', 'FHKST01010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: c })
        .then(d => normStock(d.output, c)).catch(e => { lastErr = String(e.message || e); return null; })));
    items.push(...part.filter(Boolean));
    if (i + 8 < codes.length) await sleep(modeOf(env) === 'mock' ? 1100 : 450);
  }
  if (!items.length) throw new Error(lastErr || '시세를 받지 못했어요');
  return { source: 'inquire-price', items };
}

async function indexes(env) {
  const items = [];
  for (const [code, name] of INDEXES) {
    try {
      const d = await kis(env, '/uapi/domestic-stock/v1/quotations/inquire-index-price', 'FHPUP02100000', { FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: code });
      const o = d.output || {};
      const sign = pick(o, 'prdy_vrss_sign');
      const price = num(o.bstp_nmix_prpr), change = signed(num(o.bstp_nmix_prdy_vrss), sign);
      items.push({
        code, name, price, change,
        prev: price != null && change != null ? price - change : null,
        rate: signed(num(o.bstp_nmix_prdy_ctrt), sign),
        high: num(o.bstp_nmix_hgpr), low: num(o.bstp_nmix_lwpr),
        value: num(o.acml_tr_pbmn) != null ? num(o.acml_tr_pbmn) * 1e6 : null, // 지수 거래대금은 백만원 단위
        up: num(o.ascn_issu_cnt), down: num(o.down_issu_cnt),
      });
    } catch (e) { items.push({ code, name, error: String(e.message || e) }); }
  }
  return { items };
}

function kstNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return d.toISOString().slice(11, 19).replace(/:/g, ''); // HHMMSS
}
async function chart(env, code) {
  const seen = new Map();
  let hour = kstNow();
  if (hour > '153000') hour = '153000';
  for (let i = 0; i < 4; i++) { // 30개씩, 최근 약 2시간
    const d = await kis(env, '/uapi/domestic-stock/v1/quotations/inquire-time-itemchartprice', 'FHKST03010200',
      { FID_ETC_CLS_CODE: '', FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code, FID_INPUT_HOUR_1: hour, FID_PW_DATA_INCU_YN: 'Y' });
    const rows = Array.isArray(d.output2) ? d.output2 : [];
    if (!rows.length) break;
    for (const r of rows) if (r.stck_cntg_hour && r.stck_prpr) seen.set(r.stck_bsop_date + r.stck_cntg_hour, Number(r.stck_prpr));
    const earliest = rows.reduce((m, r) => (r.stck_cntg_hour < m ? r.stck_cntg_hour : m), '999999');
    if (earliest <= '090000') break;
    const t = new Date(Date.UTC(2000, 0, 1, +earliest.slice(0, 2), +earliest.slice(2, 4) - 1, 0));
    hour = t.toISOString().slice(11, 19).replace(/:/g, '');
    await sleep(modeOf(env) === 'mock' ? 600 : 120);
  }
  const points = [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, p]) => ({ t, p }));
  return { points };
}

// ---------- 미국 주식 (한국투자증권 해외주식 시세) ----------
// 거래소 코드: NAS 나스닥, NYS 뉴욕, AMS 아멕스(NYSE Arca ETF 포함). 틀리면 다른 거래소로 다시 물어서 기억해요
const US_NAS = new Set('NVDA AVGO AMD MU QCOM INTC TXN ADI MRVL MSFT PLTR PANW CRWD SNPS FTNT AAPL INTU ADBE ADP CSCO GOOGL META NFLX TMUS AMZN TSLA SBUX COST PEP AMGN ISRG LIN WMT QQQ'.split(' '));
const US_AMS = new Set(['SPY', 'DIA']);
const usEx = new Map();
let usExLoaded = false, usExDirty = false;
async function loadUsEx(env) {
  if (usExLoaded) return;
  usExLoaded = true;
  if (!env.TOKENS) return;
  try { const m = await env.TOKENS.get('us-exchanges', 'json'); if (m) for (const [k, v] of Object.entries(m)) usEx.set(k, v); } catch (_) {}
}
const guessEx = x => (US_NAS.has(x) ? 'NAS' : US_AMS.has(x) ? 'AMS' : 'NYS');
const kisSym = x => x.replace('.', '/'); // BRK.B → BRK/B
const usMemo = new Map();
async function usOne(env, sym, raw) {
  const hit = usMemo.get(sym);
  if (!raw && hit && Date.now() - hit.t < 2500) return hit.v;
  const g = guessEx(sym);
  const order = usEx.has(sym) ? [usEx.get(sym)] : [g, ...['NAS', 'NYS', 'AMS'].filter(x => x !== g)];
  for (const ex of order) {
    const d = await kis(env, '/uapi/overseas-price/v1/quotations/price-detail', 'HHDFS76200200', { AUTH: '', EXCD: ex, SYMB: kisSym(sym) });
    const o = d.output || {};
    const last = num(o.last);
    if (!last) continue;
    if (raw) return { ex, raw: o };
    if (usEx.get(sym) !== ex) { usEx.set(sym, ex); usExDirty = true; }
    const prev = num(o.base) || null;
    const v = {
      code: sym, ex, price: last, prev,
      change: prev ? last - prev : null, rate: prev ? (last - prev) / prev * 100 : null,
      high: num(o.high) || null, low: num(o.low) || null,
      value: num(o.tamt) || null, shares: num(o.shar) || null, cap: num(o.tomv) || null,
      fx: num(o.t_rate) || null, sector: o.e_icod || null,
    };
    usMemo.set(sym, { t: Date.now(), v });
    return v;
  }
  return null;
}
async function usQuotes(env, symbols) {
  await loadUsEx(env);
  const items = [];
  let lastErr = '';
  for (let i = 0; i < symbols.length; i += 8) { // 초당 호출 한도를 넘지 않게 8개씩
    const part = await Promise.all(symbols.slice(i, i + 8).map(x => usOne(env, x).catch(e => { lastErr = String(e.message || e); return null; })));
    items.push(...part.filter(Boolean));
    if (i + 8 < symbols.length) await sleep(modeOf(env) === 'mock' ? 1100 : 380);
  }
  if (usExDirty && env.TOKENS) {
    usExDirty = false;
    try { await env.TOKENS.put('us-exchanges', JSON.stringify(Object.fromEntries(usEx))); } catch (_) {}
  }
  if (!items.length) throw new Error(lastErr || '미국 주식 시세를 받지 못했어요');
  const fx = (items.find(x => x.fx) || {}).fx || null;
  return { items, fx };
}
async function usChart(env, sym) {
  await loadUsEx(env);
  const ex = usEx.get(sym) || guessEx(sym);
  const d = await kis(env, '/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice', 'HHDFS76950200',
    { AUTH: '', EXCD: ex, SYMB: kisSym(sym), NMIN: '1', PINC: '1', NEXT: '', NREC: '120', FILL: '', KEYB: '' });
  const rows = Array.isArray(d.output2) ? d.output2 : [];
  const points = rows.map(r => ({ t: (r.kymd || '') + (r.khms || ''), p: Number(r.last) })).filter(x => x.t.length === 14 && x.p).sort((a, b) => (a.t < b.t ? -1 : 1));
  return { points };
}

// ---------- short in-memory cache so many viewers share one KIS call ----------
const memo = new Map();
async function cached(key, ttlMs, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.p;
  const p = fn();
  memo.set(key, { t: Date.now(), p });
  p.catch(() => memo.delete(key));
  if (memo.size > 200) memo.delete(memo.keys().next().value);
  return p;
}

// ---------- HTTP ----------
function cors(req, env) {
  const origin = req.headers.get('origin');
  const allowed = env.ALLOW_ORIGIN ? env.ALLOW_ORIGIN.split(',').map(s => s.trim()) : DEFAULT_ORIGINS;
  const h = { 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-max-age': '86400', vary: 'origin' };
  if (origin && (allowed.includes('*') || allowed.includes(origin))) h['access-control-allow-origin'] = origin;
  return h;
}
const json = (body, status, headers) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

export default {
  async fetch(req, env) {
    const h = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const url = new URL(req.url);
    if (req.method !== 'GET') return json({ error: 'GET만 지원해요' }, 405, h);
    try {
      if (url.pathname === '/health') {
        return json({ ok: !!(env.KIS_APPKEY && env.KIS_APPSECRET), env: mode || env.KIS_ENV || 'auto', kv: !!env.TOKENS, us: true,
          missing: ['KIS_APPKEY', 'KIS_APPSECRET'].filter(k => !env[k]) }, 200, h);
      }
      // ----- 한국투자증권 -----
      if (!env.KIS_APPKEY || !env.KIS_APPSECRET) return json({ error: 'KIS_APPKEY와 KIS_APPSECRET를 Worker 설정에 등록하세요' }, 500, h);
      if (url.pathname === '/index') return json(await cached('index', 2000, () => indexes(env)), 200, h);
      if (url.pathname === '/quotes') {
        const codes = [...new Set((url.searchParams.get('codes') || '').split(',').map(s => s.trim().toUpperCase()).filter(c => /^[0-9A-Z]{6}$/.test(c)))];
        if (!codes.length || codes.length > 30) return json({ error: 'codes에 6자리 종목코드를 1~30개 넣으세요' }, 400, h);
        const debug = url.searchParams.get('debug') === '1';
        if (debug) return json(await quotes(env, codes, true), 200, h);
        if (url.searchParams.get('detail') === '1') { // 종목별 조회: 시가총액 포함 (느려서 가끔만 호출)
          if (codes.length > 25) return json({ error: 'detail은 한 번에 25개까지예요' }, 400, h);
          return json(await cached('qd:' + codes.join(','), 10 * 60 * 1000, () => quotes(env, codes, false, true)), 200, h);
        }
        return json(await cached('q:' + codes.join(','), 2000, () => quotes(env, codes, false)), 200, h);
      }
      if (url.pathname === '/us') {
        const symbols = [...new Set((url.searchParams.get('symbols') || '').split(',').map(x => x.trim().toUpperCase()).filter(x => /^[A-Z][A-Z0-9.]{0,7}$/.test(x)))];
        if (!symbols.length || symbols.length > 20) return json({ error: 'symbols에 미국 종목을 1~20개 넣으세요' }, 400, h);
        if (url.searchParams.get('debug') === '1') return json(await usOne(env, symbols[0], true), 200, h);
        return json(await cached('us:' + symbols.join(','), 2000, () => usQuotes(env, symbols)), 200, h);
      }
      if (url.pathname === '/uschart') {
        const sym = (url.searchParams.get('symbol') || '').toUpperCase();
        if (!/^[A-Z][A-Z0-9.]{0,7}$/.test(sym)) return json({ error: 'symbol을 넣으세요' }, 400, h);
        return json(await cached('uc:' + sym, 30000, () => usChart(env, sym)), 200, h);
      }
      if (url.pathname === '/chart') {
        const code = (url.searchParams.get('code') || '').toUpperCase();
        if (!/^[0-9A-Z]{6}$/.test(code)) return json({ error: 'code에 6자리 종목코드를 넣으세요' }, 400, h);
        return json(await cached('c:' + code, 30000, () => chart(env, code)), 200, h);
      }
      return json({ error: '없는 경로예요', paths: ['/health', '/index', '/quotes?codes=005930', '/chart?code=005930', '/us?symbols=AAPL', '/uschart?symbol=AAPL'] }, 404, h);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502, h);
    }
  },
};
