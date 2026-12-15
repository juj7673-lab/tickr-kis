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
//   GET /health                      설정 상태 확인 (공개)
//   POST /auth/setup · /auth/login · /auth/reset   비밀번호 만들기 · 로그인 · 재설정
//   아래 시세 엔드포인트는 비밀번호를 만든 뒤에는 로그인 토큰이 있어야 응답해요
//   GET /index                       코스피 · 코스닥 · 코스피200 지수
//   GET /quotes?codes=005930,...     한국 종목 시세, 최대 30개 (&detail=1 이면 시가총액 포함, 최대 25개)
//   GET /chart?code=005930           한국 종목 오늘 1분봉, 최근 약 2시간
//   GET /us?symbols=AAPL,MSFT,...    미국 종목 시세 · 시가총액 · 환율, 최대 20개
//   GET /uschart?symbol=AAPL         미국 종목 1분봉 120개
//   GET /candles?code=005930&p=D|W|M (&idx=1 지수) · /uscandles?symbol=AAPL&p=D|W|M   일봉 · 주봉 · 월봉
//   GET /macrocandles?id=SPX&p=D|W|M   지표의 일 · 주 · 월봉
//   GET /macro                       대시보드 지표: 지수 · VIX · 달러 인덱스 · 환율 · 금 · 유가 · 국채 금리 (30일 흐름 포함)
//   GET /upbit/market/all · /upbit/ticker · /upbit/candles/...   업비트 공개 시세 조회 대행
//   GET /snapshot                    마지막으로 받은 전체 시세를 한 번에 (페이지 첫 화면용)
//   GET /setup · /toss/status        토스증권 연결(고정 IP 중계 서버 경유) 페이지와 연결 상태
//   GET /ws?t=<로그인 토큰>           토스 실시간 체결 웹소켓 (비밀번호 잠금이 켜져 있어야 열려요)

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
  if (!raw && hit && Date.now() - hit.t < (usOpenNow() ? 2500 : 5 * 60 * 1000)) return hit.v;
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

// ---------- TOSS (토스증권 Open API) ----------
// 토스는 등록된 허용 IP에서만 접속을 받아요. Cloudflare는 나가는 주소가 매번 바뀌므로,
// 고정 IP 서버(중계 서버, kis-worker/relay/)를 거쳐서 토스에 접속해요.
//   Worker → https://<고정 IP 서버>  (X-Relay-Key 로 본인 확인) → openapi.tossinvest.com
// 토스 데이터 이용 정책(제3자 배포 금지) 때문에, 로그인 잠금을 붙이기 전에는 토스 데이터를 내보내는 경로를 열지 않아요.
const DEFAULT_RELAY = 'https://168-110-61-138.sslip.io';
const relayOf = (env, c) => ((c && c.relay) || env.TOSS_RELAY || DEFAULT_RELAY).replace(/\/+$/, '');
// 토스 키와 중계 키는 연결 페이지(/setup)에서 저장한 값(KV)을 써요
let tossCreds = null, tossCredsAt = 0;
async function getTossCreds(env, fresh) {
  if (!fresh && Date.now() - tossCredsAt < 60000) return tossCreds;
  let c = null;
  if (env.TOKENS) {
    try { const v = await env.TOKENS.get('toss-creds', 'json'); if (v && v.id && v.secret && v.relayKey) c = { ...v, stored: true }; } catch (_) {}
  }
  tossCreds = c; tossCredsAt = Date.now();
  return c;
}
const hasToss = async env => !!(await getTossCreds(env));
// 토큰 요청. 공식 예시는 본문에 client_id/secret을 담지만, 그 방식이 거절되고
// HTTP Basic 인증 헤더로만 되는 경우가 있어서 둘 다 시도해요
async function tossTokenRequest(relay, relayKey, id, secret, prefer) {
  const methods = prefer === 'basic' ? ['basic', 'body'] : ['body', 'basic'];
  const errs = [];
  for (const m of methods) {
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-relay-key': relayKey };
    const form = { grant_type: 'client_credentials' };
    if (m === 'basic') headers.authorization = 'Basic ' + btoa(String.fromCharCode(...new TextEncoder().encode(id + ':' + secret)));
    else { form.client_id = id; form.client_secret = secret; }
    const r = await fetch(relay + '/oauth2/token', { method: 'POST', headers, body: new URLSearchParams(form) })
      .catch(e => ({ status: 0, text: async () => JSON.stringify({ error: String(e.message || e) }) }));
    const raw = await r.text().catch(() => '');
    let d = {};
    try { d = JSON.parse(raw); } catch (_) {}
    if (d.access_token) return { ok: true, auth: m, tok: { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 } };
    const e = d.error && typeof d.error === 'object' ? [d.error.code, d.error.message].filter(Boolean).join(' ') : [d.error, d.error_description].filter(Boolean).join(' ');
    errs.push(`${m}: HTTP ${r.status} ${e || raw.slice(0, 120)}`.trim());
    if (r.status === 403 || r.status === 429 || r.status === 0) break; // IP 차단·한도·연결 실패는 방식을 바꿔도 같아요
  }
  return { ok: false, err: errs.join(' / ') };
}
async function saveTossToken(env, t) {
  tossTok = t;
  if (env.TOKENS) {
    try { await env.TOKENS.put('toss-token', JSON.stringify(t), { expirationTtl: Math.max(60, Math.floor((t.exp - Date.now()) / 1000)) }); } catch (_) {}
  }
}
// 토스는 키 하나에 유효한 토큰이 1개뿐이라(재발급하면 이전 토큰은 무효), KV에 저장해 함께 써요
let tossTok = null, tossIssuing = null, tossFail = null;
const freshT = t => t && t.token && t.exp - Date.now() > 5 * 60 * 1000;
async function tossShared(env) {
  if (!env.TOKENS) return null;
  try { const t = await env.TOKENS.get('toss-token', 'json'); return freshT(t) ? t : null; } catch (_) { return null; }
}
async function tossToken(env, rejected) {
  if (!rejected && freshT(tossTok)) return tossTok.token;
  if (tossFail && Date.now() < tossFail.until) throw new Error(tossFail.msg);
  const shared = await tossShared(env);
  if (shared && shared.token !== rejected) { tossTok = shared; return shared.token; }
  if (!tossIssuing) {
    tossIssuing = (async () => {
      const c = await getTossCreds(env);
      if (!c) throw new Error('토스 키가 아직 없어요');
      const r = await tossTokenRequest(relayOf(env, c), c.relayKey, c.id, c.secret, c.auth);
      if (!r.ok) {
        // 틀린 키로 계속 시도하지 않게 2분 동안은 다시 묻지 않아요
        tossFail = { until: Date.now() + 120000, msg: '토스 토큰 발급 실패: ' + r.err };
        throw new Error(tossFail.msg);
      }
      await saveTossToken(env, r.tok);
      return r.tok.token;
    })().finally(() => { tossIssuing = null; });
  }
  return tossIssuing;
}
async function toss(env, path, params) {
  let token = await tossToken(env);
  const c = await getTossCreds(env);
  const url = relayOf(env, c) + path + (params ? '?' + new URLSearchParams(params) : '');
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + token, accept: 'application/json', 'x-relay-key': c.relayKey } });
    const d = await r.json().catch(() => null);
    if (r.ok && d) return d.result;
    if (r.status === 401 && attempt === 0) { // 다른 인스턴스가 토큰을 새로 받았을 수 있어요
      if (tossTok && tossTok.token === token) tossTok = null;
      token = await tossToken(env, token);
      continue;
    }
    if (r.status === 429) { await sleep(Math.min(3, Number(r.headers.get('retry-after')) || 1) * 1000); continue; }
    const err = d && d.error;
    const e = new Error('토스 ' + ((err && (err.code || err)) || 'HTTP ' + r.status) + (err && err.message ? ': ' + err.message : ''));
    e.status = r.status;
    throw e;
  }
  const e = new Error('토스 요청 한도를 넘었어요. 잠시 뒤 다시 시도해요.');
  e.status = 429;
  throw e;
}
// ---------- 토스 실시간 체결 (웹소켓 중계) ----------
// 브라우저 ↔ Worker ↔ 고정 IP 서버 ↔ wss://openapi-ws.tossinvest.com/ws/v1
// 토스 토큰과 중계 키는 Worker가 붙여요. 브라우저에는 전달되지 않아요.
async function tossWsConnect(env) {
  const c = await getTossCreds(env);
  if (!c) throw new Error('토스 키가 아직 없어요');
  let token = await tossToken(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const up = await fetch(relayOf(env, c) + '/ws/v1', { headers: { Upgrade: 'websocket', authorization: 'Bearer ' + token, 'x-relay-key': c.relayKey } });
    if (up.status === 101 && up.webSocket) return up;
    if (up.status === 401 && attempt === 0) { // 토큰이 바뀌었을 수 있어요
      if (tossTok && tossTok.token === token) tossTok = null;
      token = await tossToken(env, token);
      continue;
    }
    const body = await up.text().catch(() => '');
    throw new Error('토스 실시간 연결 실패: HTTP ' + up.status + ' ' + body.slice(0, 120));
  }
  throw new Error('토스 실시간 연결 실패');
}
async function tossWsCheck(env) { // 연결만 확인하고 바로 끊어요 (데이터는 내보내지 않아요)
  const up = await tossWsConnect(env);
  const ws = up.webSocket;
  ws.accept();
  const got = await new Promise(resolve => {
    const t = setTimeout(() => resolve('응답 없음'), 4000);
    ws.addEventListener('message', e => { clearTimeout(t); resolve(String(e.data).slice(0, 60)); });
    ws.addEventListener('close', () => { clearTimeout(t); resolve('바로 끊김'); });
    try { ws.send('PING'); } catch (_) { clearTimeout(t); resolve('보내기 실패'); }
  });
  try { ws.close(1000, 'check done'); } catch (_) {}
  return got;
}

// ---------- 기간별 시세: 일봉 · 주봉 · 월봉 ----------
// 한국투자증권은 한 번에 최대 100개(지수는 더 적게)만 줘서, 날짜를 거슬러 올라가며 여러 번 물어요.
const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');
const dayBefore = s8 => ymd(new Date(Date.UTC(+s8.slice(0, 4), +s8.slice(4, 6) - 1, +s8.slice(6, 8)) - 86400000));
const WANT = { D: 400, W: 300, M: 200 }; // 200일선까지 그리려면 일봉이 넉넉히 필요해요
async function krCandles(env, code, period, isIndex) {
  const rows = new Map();
  let end = ymd(new Date(Date.now() + 9 * 3600 * 1000));
  const span = period === 'D' ? 150 : period === 'W' ? 700 : 3000; // 한 번에 물어볼 날짜 범위(일)
  for (let i = 0; i < 10 && rows.size < WANT[period]; i++) {
    const e = new Date(Date.UTC(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6, 8)));
    const start = ymd(new Date(e.getTime() - span * 86400000));
    const d = isIndex
      ? await kis(env, '/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice', 'FHKUP03500100',
        { FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: code, FID_INPUT_DATE_1: start, FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: period })
      : await kis(env, '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100',
        { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code, FID_INPUT_DATE_1: start, FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: period, FID_ORG_ADJ_PRC: '0' });
    let oldest = null, added = 0;
    for (const r of Array.isArray(d.output2) ? d.output2 : []) {
      const dt = r.stck_bsop_date, c = Number(isIndex ? r.bstp_nmix_prpr : r.stck_clpr);
      if (!dt || !c) continue;
      if (!rows.has(dt)) added++;
      rows.set(dt, { d: dt, o: Number(isIndex ? r.bstp_nmix_oprc : r.stck_oprc) || c, h: Number(isIndex ? r.bstp_nmix_hgpr : r.stck_hgpr) || c, l: Number(isIndex ? r.bstp_nmix_lwpr : r.stck_lwpr) || c, c, v: Number(r.acml_vol) || 0 });
      if (!oldest || dt < oldest) oldest = dt;
    }
    if (!added || !oldest) break;
    end = dayBefore(oldest);
    await sleep(modeOf(env) === 'mock' ? 600 : 80);
  }
  return { period, rows: [...rows.values()].sort((a, b) => (a.d < b.d ? -1 : 1)) };
}
async function usCandles(env, sym, period) {
  await loadUsEx(env);
  const ex = usEx.get(sym) || guessEx(sym);
  const rows = new Map();
  let bymd = '';
  for (let i = 0; i < 5 && rows.size < WANT[period]; i++) {
    const d = await kis(env, '/uapi/overseas-price/v1/quotations/dailyprice', 'HHDFS76240000',
      { AUTH: '', EXCD: ex, SYMB: kisSym(sym), GUBN: { D: '0', W: '1', M: '2' }[period], BYMD: bymd, MODP: '1' });
    let oldest = null, added = 0;
    for (const r of Array.isArray(d.output2) ? d.output2 : []) {
      const dt = r.xymd, c = Number(r.clos);
      if (!dt || !c) continue;
      if (!rows.has(dt)) added++;
      rows.set(dt, { d: dt, o: Number(r.open) || c, h: Number(r.high) || c, l: Number(r.low) || c, c, v: Number(r.tvol) || 0 });
      if (!oldest || dt < oldest) oldest = dt;
    }
    if (!added || !oldest) break;
    bymd = dayBefore(oldest);
    await sleep(modeOf(env) === 'mock' ? 600 : 80);
  }
  return { period, rows: [...rows.values()].sort((a, b) => (a.d < b.d ? -1 : 1)) };
}

// ---------- 증시 지표 (대시보드 카드) ----------
// 한국투자증권 "해외 종목·지수·환율 기간별 시세"로 현재값과 최근 30일 흐름을 받아요.
// 시장 구분: N 해외지수·원자재·지수선물, X 환율, I 국채 금리
const MACRO = [
  { id: 'NQF', m: 'N', code: 'ENXH', name: '나스닥100 선물', dp: 1 },
  { id: 'SPX', m: 'N', code: 'SPX', name: 'S&P500', dp: 1 },
  { id: 'SOX', m: 'N', code: 'SOX', name: '필라델피아 반도체 SOX', dp: 1 },
  { id: 'VIX', m: 'N', code: 'VIX', name: 'VIX', dp: 2 },
  { id: 'DXY', name: '달러 인덱스 DXY', note: '6개 환율로 계산', dp: 2 },
  { id: 'USDKRW', m: 'X', code: 'FX@KRW', name: '원/달러', dp: 1 },
  { id: 'GOLD', m: 'N', code: 'XAUUSDCOMP', name: '골드', note: '$/oz', dp: 1 },
  { id: 'WTI', m: 'N', code: 'WTIF', name: '오일 WTI', note: '$/bbl', dp: 2 },
  { id: 'US10Y', m: 'I', code: 'Y0202', name: '미국 10년 국채', kind: 'yield' },
  { id: 'US1Y', m: 'I', code: 'Y0203', name: '미국 1년 국채', kind: 'yield' },
];
// 달러 인덱스는 한국투자증권에 없어서, 공식 산식대로 6개 환율에서 계산해요
const DXY_FX = [['FX@EUR', -0.576], ['FX@JPY', 0.136], ['FX@GBP', -0.119], ['FX@CAD', 0.091], ['FX@SEK', 0.042], ['FX@CHF', 0.036]];
// 봉 하나를 정리해요. 시가·고가·저가가 비어 있는 자료(금리·환율 일부)는 전날 종가를 시가로 삼아요
function fixBar(r, prevC) {
  const c = r.c, o = r.o || prevC || c;
  return { d: r.d, o, h: Math.max(r.h || 0, o, c), l: Math.min(r.l || Infinity, o, c), c };
}
async function macroFetch(env, m, code, period, start, end) {
  const d = await kis(env, '/uapi/overseas-price/v1/quotations/inquire-daily-chartprice', 'FHKST03030100',
    { FID_COND_MRKT_DIV_CODE: m, FID_INPUT_ISCD: code, FID_INPUT_DATE_1: start, FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: period });
  const rows = (Array.isArray(d.output2) ? d.output2 : [])
    .map(r => ({ d: r.stck_bsop_date, c: Number(r.ovrs_nmix_prpr), o: Number(r.ovrs_nmix_oprc), h: Number(r.ovrs_nmix_hgpr), l: Number(r.ovrs_nmix_lwpr) }))
    .filter(r => r.d && r.c).sort((a, b) => (a.d < b.d ? -1 : 1));
  return { o1: d.output1 || {}, rows };
}
async function macroOne(env, m, code) {
  const end = ymd(new Date(Date.now() + 9 * 3600 * 1000)), start = ymd(new Date(Date.now() - 50 * 86400000));
  const { o1: o, rows: raw } = await macroFetch(env, m, code, 'D', start, end);
  const rows = raw.map((r, i) => fixBar(r, i ? raw[i - 1].c : null));
  const price = Number(o.ovrs_nmix_prpr) || (rows.length ? rows[rows.length - 1].c : null);
  let prev = Number(o.ovrs_nmix_prdy_clpr) || null;
  if (!prev && price != null && o.ovrs_nmix_prdy_vrss) prev = price - signed(Number(o.ovrs_nmix_prdy_vrss), o.prdy_vrss_sign);
  if (!prev && rows.length > 1) prev = rows[rows.length - 2].c;
  return { price, prev, rows };
}
const dxyCalc = vals => 50.14348112 * vals.reduce((acc, [v, w]) => acc * Math.pow(v, w), 1);
function dxyRows(series) { // series: [[rows, weight], ...] → 날짜가 모두 있는 날만, 종가 기준 봉
  const maps = series.map(([rows, w]) => [new Map(rows.map(r => [r.d, r.c])), w]);
  const dates = series[0][0].map(r => r.d).filter(dt => maps.every(([mp]) => mp.has(dt)));
  const closes = dates.map(dt => ({ d: dt, c: +dxyCalc(maps.map(([mp, w]) => [mp.get(dt), w])).toFixed(3) }));
  return closes.map((r, i) => fixBar(r, i ? closes[i - 1].c : null));
}
async function macro(env) {
  const jobs = [...MACRO.filter(x => x.code).map(x => [x.id, x.m, x.code]), ...DXY_FX.map(([c]) => [c, 'X', c])];
  const got = {};
  for (let i = 0; i < jobs.length; i += 5) {
    await Promise.all(jobs.slice(i, i + 5).map(async ([id, m, code]) => { try { got[id] = await macroOne(env, m, code); } catch (_) { got[id] = null; } }));
    if (i + 5 < jobs.length) await sleep(modeOf(env) === 'mock' ? 1100 : 300);
  }
  const items = [];
  const bars = rows => rows.slice(-30).map(r => [r.o, r.h, r.l, r.c]); // 최근 30일 봉: [시, 고, 저, 종]
  for (const def of MACRO) {
    const base = { id: def.id, name: def.name, note: def.note || '', kind: def.kind || 'price', dp: def.dp == null ? 3 : def.dp };
    if (def.id === 'DXY') {
      const fx = DXY_FX.map(([c, w]) => [got[c], w]);
      if (fx.some(([g]) => !g || !g.price || !g.prev)) continue;
      const price = dxyCalc(fx.map(([g, w]) => [g.price, w])), prev = dxyCalc(fx.map(([g, w]) => [g.prev, w]));
      if (!(price > 60 && price < 160)) continue; // 환율 표기가 예상과 다르면 틀린 값을 보여 주지 않아요
      items.push({ ...base, price, prev, cs: bars(dxyRows(fx.map(([g, w]) => [g.rows, w]))) });
      continue;
    }
    const g = got[def.id];
    if (!g || g.price == null) continue;
    items.push({ ...base, price: g.price, prev: g.prev, cs: bars(g.rows) });
  }
  if (!items.length) throw new Error('지표를 받지 못했어요');
  return { items, at: Date.now() };
}
// 지표의 일 · 주 · 월봉 (카드를 눌렀을 때 여는 큰 차트용)
async function macroSeries(env, m, code, period, want) {
  const rows = new Map();
  let end = ymd(new Date(Date.now() + 9 * 3600 * 1000));
  const span = period === 'D' ? 140 : period === 'W' ? 650 : 2800;
  for (let i = 0; i < 6 && rows.size < want; i++) {
    const e = new Date(Date.UTC(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6, 8)));
    const got = await macroFetch(env, m, code, period, ymd(new Date(e.getTime() - span * 86400000)), end);
    let added = 0;
    for (const r of got.rows) { if (!rows.has(r.d)) added++; rows.set(r.d, r); }
    if (!added) break;
    end = dayBefore(got.rows[0].d);
    await sleep(modeOf(env) === 'mock' ? 600 : 80);
  }
  return [...rows.values()].sort((a, b) => (a.d < b.d ? -1 : 1));
}
async function macroCandles(env, id, period) {
  const def = MACRO.find(x => x.id === id);
  if (!def) throw new Error('모르는 지표예요');
  if (id === 'DXY') { // 6개 환율을 각각 받아 계산해요 (호출이 많아서 봉 수를 줄여요)
    const want = { D: 260, W: 180, M: 120 }[period];
    const series = [];
    for (const [c, w] of DXY_FX) series.push([await macroSeries(env, 'X', c, period, want), w]);
    return { period, closeOnly: true, rows: dxyRows(series) };
  }
  const raw = await macroSeries(env, def.m, def.code, period, WANT[period]);
  return { period, rows: raw.map((r, i) => fixBar(r, i ? raw[i - 1].c : null)) };
}

// ---------- 스냅샷: 마지막으로 받은 전체 시세를 한 번에 내주기 ----------
// 페이지를 열 때마다 종목을 하나씩 다시 묻지 않도록, 받은 시세를 모아 뒀다가 /snapshot 한 번으로 내줘요.
// 값이 바뀌었을 때만(장이 닫혀 있으면 거의 안 바뀜) 최대 5분에 한 번 KV에 저장해요.
const snap = { us: {}, kr: {}, idx: null, macro: null, at: 0, dirty: false, grew: false, savedAt: 0, loaded: false };
async function snapLoad(env) {
  if (snap.loaded) return;
  snap.loaded = true;
  if (!env.TOKENS) return;
  try {
    const v = await env.TOKENS.get('snapshot', 'json');
    if (!v) return;
    for (const k of ['us', 'kr']) for (const [code, it] of Object.entries(v[k] || {})) if (!snap[k][code]) snap[k][code] = it;
    if (!snap.idx && v.idx) snap.idx = v.idx;
    if (!snap.macro && v.macro) snap.macro = v.macro;
    if (!snap.at) snap.at = v.at || 0;
  } catch (_) {}
}
function snapPut(kind, items) {
  for (const it of items || []) {
    if (!it || it.code == null || it.price == null) continue;
    const old = snap[kind][it.code];
    const merged = { ...(old || {}) };
    for (const [k, v] of Object.entries(it)) if (v != null) merged[k] = v; // 시가총액처럼 가끔만 오는 값은 유지해요
    if (!old) snap.grew = true; // 처음 보는 종목이 생겼어요
    if (!old || old.price !== merged.price || old.prev !== merged.prev || old.cap !== merged.cap) snap.dirty = true;
    snap[kind][it.code] = merged;
  }
  snap.at = Date.now();
}
function snapSave(env, ctx) {
  if (!snap.dirty || !env.TOKENS) return;
  // 평소에는 5분에 한 번, 처음 채워지는 동안(새 종목이 늘어날 때)은 15초에 한 번까지 저장해요
  const since = Date.now() - snap.savedAt;
  if (since < (snap.grew ? 15000 : 5 * 60 * 1000)) return;
  snap.savedAt = Date.now(); snap.dirty = false; snap.grew = false;
  const p = env.TOKENS.put('snapshot', JSON.stringify({ us: snap.us, kr: snap.kr, idx: snap.idx, macro: snap.macro, at: snap.at })).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}
// 장이 닫혀 있을 때는 값이 안 바뀌므로 같은 질문에 오래 기억한 답을 줘요
function hourIn(tz) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(new Date());
  return { wd: p.find(x => x.type === 'weekday').value, h: +p.find(x => x.type === 'hour').value % 24 };
}
const usOpenNow = () => { const { wd, h } = hourIn('America/New_York'); return wd !== 'Sat' && wd !== 'Sun' && h >= 4 && h < 20; };
const krOpenNow = () => { const { wd, h } = hourIn('Asia/Seoul'); return wd !== 'Sat' && wd !== 'Sun' && h >= 8 && h < 20; };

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

// ---------- /setup: 토스 키를 브라우저에서 한 번에 등록 ----------
async function setupPost(req, env) {
  if (!env.TOKENS) return [500, { error: '저장소(KV)가 연결돼 있지 않아서 저장할 수 없어요.' }];
  const origin = req.headers.get('origin');
  if (origin && origin !== new URL(req.url).origin) return [403, { error: '이 페이지에서만 등록할 수 있어요.' }];
  const body = await req.json().catch(() => null);
  // 복사할 때 딸려 오는 공백·줄바꿈·보이지 않는 글자는 지워요
  const clean = x => String(x || '').replace(/[\s\u00A0\u200B-\u200D\u2060\uFEFF]/g, '');
  const a = clean(body && body.a), b = clean(body && body.b);
  // 영문·숫자·기호가 아닌 글자(예: 가려진 값의 ●●●, …)가 섞여 있으면 진짜 키가 아니에요
  const odd = x => /[^\x21-\x7E]/.test(x);
  if (odd(a) || odd(b)) {
    return [400, { error: (odd(a) ? '② client_id' : '③ client_secret') + ' 칸에 키가 아닌 글자(●, … 같은 가림 표시나 한글)가 섞여 있어요. 화면에 가려진 채로 보이는 값을 복사하면 이렇게 돼요. 토스증권 설정 > Open API에서 "복사" 버튼으로 다시 복사해 주세요. 시크릿이 더 이상 보이지 않으면 재발급해야 해요.' }];
  }
  const relayKey = clean(body && body.relayKey);
  const relay = relayOf(env, null);
  if (!/^[A-Za-z0-9]{16,128}$/.test(relayKey)) return [400, { error: '중계 키를 다시 확인해 주세요. 서버 설치가 끝났을 때 화면에 나온 값이에요.' }];
  if (!a || !b || a === b || a.length > 300 || b.length > 300) return [400, { error: '두 칸에 서로 다른 값을 각각 넣어 주세요.' }];
  const cur = await getTossCreds(env, true);
  if (cur && cur.stored && a !== cur.id && b !== cur.id) return [409, { error: '이미 다른 토스 키로 연결돼 있어요. 같은 client_id의 새 시크릿으로만 바꿀 수 있어요.' }];
  let att = null;
  try { att = await env.TOKENS.get('setup-attempts', 'json'); } catch (_) {}
  if (!att || Date.now() - att.t > 10 * 60 * 1000) att = { n: 0, t: Date.now() };
  if (att.n >= 6) return [429, { error: '시도가 너무 많았어요. 10분 뒤에 다시 해 주세요.' }];
  // 두 값을 어느 칸에 넣었든 맞는 순서를 찾아요
  const looksId = x => /^tsck_/i.test(x);
  const pairs = looksId(b) && !looksId(a) ? [[b, a], [a, b]] : [[a, b], [b, a]];
  let err = '';
  const tried = [];
  for (const [id, secret] of pairs) {
    const r = await tossTokenRequest(relay, relayKey, id, secret);
    if (r.ok) {
      await env.TOKENS.put('toss-creds', JSON.stringify({ id, secret, auth: r.auth, relay, relayKey, savedAt: Date.now() }));
      tossCreds = { id, secret, auth: r.auth, relay, relayKey, stored: true }; tossCredsAt = Date.now(); tossFail = null;
      await saveTossToken(env, r.tok);
      try { await env.TOKENS.delete('setup-attempts'); await env.TOKENS.delete('setup-last'); } catch (_) {}
      return [200, { ok: true }];
    }
    tried.push((looksId(id) ? 'id=tsck_…' : 'id=?') + `(${id.length}자) secret(${secret.length}자) → ${r.err}`);
    err = r.err;
    if (/HTTP (403|429|0)\b/.test(r.err)) break;
  }
  // 원인 파악용 기록: 오류 내용과 글자 수만 남기고, 키 값은 남기지 않아요
  try { await env.TOKENS.put('setup-last', JSON.stringify({ at: new Date().toISOString(), tried }), { expirationTtl: 86400 }); } catch (_) {}
  att.n++;
  try { await env.TOKENS.put('setup-attempts', JSON.stringify(att), { expirationTtl: 900 }); } catch (_) {}
  if (/HTTP 403 forbidden/.test(err)) return [400, { error: '중계 서버가 중계 키를 받아 주지 않았어요. 서버 설치 화면에 나온 중계 키를 그대로 붙여 넣었는지 확인해 주세요.' }];
  if (/HTTP 403\b/.test(err)) return [400, { error: '토스가 중계 서버의 접속을 막았어요. 토스증권 설정 > Open API > 허용 IP 관리에 중계 서버 IP가 등록돼 있는지 확인해 주세요. (' + err + ')' }];
  if (/HTTP 0\b|HTTP 5\d\d/.test(err)) return [400, { error: '중계 서버에 연결하지 못했어요. 서버 설치가 끝났는지, 80·443 포트가 열려 있는지 확인해 주세요. (' + err + ')' }];
  return [400, { error: '토스가 이 키를 확인하지 못했어요. 값을 다시 복사해서 넣어 주세요. (' + err + ')' }];
}
const SETUP_HTML = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TICKR 토스증권 연결</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;background:#07090b;color:#d7dde0;font:16px/1.6 system-ui,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;padding:24px 16px}
main{max-width:520px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
h1{font-size:20px;margin:0}.brand{background:#ffa028;color:#1a0f00;font:600 13px ui-monospace,monospace;padding:2px 8px;letter-spacing:.08em;align-self:flex-start}
p{margin:0;color:#9aa8b0;font-size:14px}
label{display:flex;flex-direction:column;gap:6px;font-weight:600}
label small{font-weight:400;color:#9aa8b0}
input{font:16px ui-monospace,monospace;padding:10px;background:#0d1114;border:1px solid #2a363e;color:#fff;border-radius:4px;width:100%}
input:focus{outline:2px solid #ffa028}
button{font:600 16px inherit;padding:12px;background:#ffa028;color:#1a0f00;border:0;border-radius:4px;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
#msg{padding:12px;border-radius:4px;font-size:15px}
#msg.ok{background:#11301f;color:#7dffb2}#msg.err{background:#3a1418;color:#ff9aa3}#msg.info{background:#11171b;color:#d7dde0}
a{color:#ffa028}
</style></head><body><main>
<span class="brand">TICKR</span>
<h1>토스증권 키 연결</h1>
<p>값 세 개를 아래에 붙여 넣고 버튼을 누르세요. 토스 값 두 개는 칸이 바뀌어도 알아서 맞춰요.</p>
<div id="msg" class="info">상태를 확인하는 중이에요…</div>
<form id="f" autocomplete="off">
<main style="gap:14px">
<label>① 중계 키 <small>서버 설치가 끝났을 때 화면에 나온 값</small><input id="k" type="password" autocomplete="off" spellcheck="false" autocapitalize="off"></label>
<label>② 토스 client_id <small>보통 tsck_ 로 시작하는 값</small><input id="a" autocomplete="off" spellcheck="false" autocapitalize="off"></label>
<label>③ 토스 client_secret <small>비밀 값. 입력하면 가려져요</small><input id="b" type="password" autocomplete="off" spellcheck="false" autocapitalize="off"></label>
<button id="go" type="submit">저장하고 연결하기</button>
</main></form>
<p>값은 내 Cloudflare 계정에만 저장되고, 내 중계 서버를 거쳐 토스증권에 맞는 키인지 확인할 때만 쓰여요.</p>
</main><script>
const $=id=>document.getElementById(id),msg=(t,c)=>{$('msg').textContent=t;$('msg').className=c};
const done=()=>{$('msg').textContent='토스증권과 연결됐어요! 이 창은 닫아도 돼요.';$('msg').className='ok'};
fetch('/health').then(r=>r.json()).then(h=>{h.toss?done():msg('아직 토스 키가 연결되지 않았어요.','info')}).catch(()=>msg('서버 상태를 확인하지 못했어요.','err'));
$('f').addEventListener('submit',async e=>{e.preventDefault();const a=$('a').value.trim(),b=$('b').value.trim(),relayKey=$('k').value.trim();
if(!a||!b||!relayKey){msg('세 칸을 모두 채워 주세요.','err');return}
$('go').disabled=true;msg('토스증권에 확인하는 중이에요…','info');
try{const r=await fetch('/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({a,b,relayKey})});const d=await r.json();
if(d.ok){$('a').value='';$('b').value='';$('k').value='';done()}else msg(d.error||'저장하지 못했어요.','err')}catch(_){msg('서버에 연결하지 못했어요. 잠시 뒤 다시 해 주세요.','err')}
$('go').disabled=false});
</script></body></html>`;

// ---------- 비밀번호 잠금 ----------
// 비밀번호를 만들면 시세 엔드포인트는 로그인 토큰이 있어야 응답해요.
// 비밀번호는 소금을 친 해시로만 KV에 저장하고, 토큰은 서버 비밀키로 서명해요 (30일 유효).
const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = x => Uint8Array.from(atob(x), c => c.charCodeAt(0));
const safeEq = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
async function pwHash(password, saltB64) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations: 2000 }, key, 256));
}
async function sign(keyB64, msg) {
  const k = await crypto.subtle.importKey('raw', unb64(keyB64), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(await crypto.subtle.sign('HMAC', k, enc.encode(msg))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
let authMem, authMemAt = 0;
async function getAuth(env, fresh) {
  if (!fresh && authMem !== undefined && Date.now() - authMemAt < 30000) return authMem;
  let a = null;
  if (env.TOKENS) { try { a = await env.TOKENS.get('auth', 'json'); } catch (_) { return authMem || null; } }
  authMem = a && a.hash && a.key ? a : null; authMemAt = Date.now();
  return authMem;
}
async function makeToken(a) { const body = 'v1.' + (Date.now() + 30 * 86400 * 1000); return body + '.' + await sign(a.key, body); }
async function checkToken(a, tok) {
  const m = /^(v1\.(\d+))\.([A-Za-z0-9_-]+)$/.exec(tok || '');
  if (!m || +m[2] < Date.now()) return false;
  return safeEq(m[3], await sign(a.key, m[1]));
}
async function setPassword(env, password) {
  const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
  const a = { salt, hash: await pwHash(password, salt), key: b64(crypto.getRandomValues(new Uint8Array(32))), at: Date.now() };
  await env.TOKENS.put('auth', JSON.stringify(a));
  authMem = a; authMemAt = Date.now();
  return a;
}
async function authPost(req, env, path) {
  if (!env.TOKENS) return [500, { error: '저장소(KV)가 연결돼 있지 않아요.' }];
  const body = (await req.json().catch(() => null)) || {};
  const pw = String(body.password || '');
  const attKey = 'att:' + (req.headers.get('cf-connecting-ip') || 'unknown');
  let att = null;
  try { att = await env.TOKENS.get(attKey, 'json'); } catch (_) {}
  if (!att || Date.now() - att.t > 10 * 60 * 1000) att = { n: 0, t: Date.now() };
  if (att.n >= 8) return [429, { error: '시도가 너무 많았어요. 10분 뒤에 다시 해 주세요.' }];
  const fail = async (status, error) => { att.n++; try { await env.TOKENS.put(attKey, JSON.stringify(att), { expirationTtl: 900 }); } catch (_) {} return [status, { error }]; };
  const badPw = pw.length < 8 || pw.length > 200;
  const cur = await getAuth(env, true);
  if (path === '/auth/setup') {
    if (cur) return [409, { error: '이미 비밀번호가 설정돼 있어요. 로그인해 주세요.' }];
    if (badPw) return [400, { error: '비밀번호는 8자 이상으로 정해 주세요.' }];
    return [200, { ok: true, token: await makeToken(await setPassword(env, pw)) }];
  }
  if (path === '/auth/login') {
    if (!cur) return [409, { error: '아직 비밀번호가 없어요.' }];
    if (safeEq(await pwHash(pw, cur.salt), cur.hash)) return [200, { ok: true, token: await makeToken(cur) }];
    return fail(401, '비밀번호가 맞지 않아요.');
  }
  if (path === '/auth/reset') { // 비밀번호를 잊었을 때: 한국투자증권 앱시크릿으로 본인 확인
    const sec = String(body.appsecret || '').trim();
    if (!sec || !env.KIS_APPSECRET || !safeEq(sec, String(env.KIS_APPSECRET).trim())) return fail(401, '앱시크릿이 맞지 않아요.');
    if (badPw) return [400, { error: '새 비밀번호는 8자 이상으로 정해 주세요.' }];
    return [200, { ok: true, token: await makeToken(await setPassword(env, pw)) }];
  }
  return [404, { error: '없는 경로예요' }];
}

// ---------- HTTP ----------
function cors(req, env) {
  const origin = req.headers.get('origin');
  const allowed = env.ALLOW_ORIGIN ? env.ALLOW_ORIGIN.split(',').map(s => s.trim()) : DEFAULT_ORIGINS;
  const h = { 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '86400', vary: 'origin' };
  if (origin && (allowed.includes('*') || allowed.includes(origin))) h['access-control-allow-origin'] = origin;
  return h;
}
const json = (body, status, headers) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

export default {
  async fetch(req, env, ctx) {
    const h = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const url = new URL(req.url);
    if (url.pathname === '/setup') {
      if (req.method === 'POST') {
        try { const [st, body] = await setupPost(req, env); return json(body, st, {}); }
        catch (e) { return json({ error: String(e.message || e) }, 500, {}); }
      }
      return new Response(SETUP_HTML, { headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'",
      } });
    }
    if (req.method === 'POST' && url.pathname.startsWith('/auth/')) {
      const origin = req.headers.get('origin');
      if (origin && !h['access-control-allow-origin']) return json({ error: '허용되지 않은 사이트예요.' }, 403, h);
      try { const [st, body] = await authPost(req, env, url.pathname); return json(body, st, h); }
      catch (e) { return json({ error: String(e.message || e) }, 500, h); }
    }
    if (req.method !== 'GET') return json({ error: 'GET만 지원해요' }, 405, h);
    if (url.pathname === '/ws') { // 토스 실시간 체결. 로그인 토큰은 주소의 t 값으로 받아요 (브라우저 웹소켓은 헤더를 못 붙여요)
      try {
        if ((req.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return json({ error: '웹소켓으로 연결해야 해요.' }, 426, h);
        const origin = req.headers.get('origin');
        if (origin && !h['access-control-allow-origin']) return json({ error: '허용되지 않은 사이트예요.' }, 403, h);
        const a = await getAuth(env);
        // 토스 데이터는 본인만 볼 수 있어야 해서, 비밀번호 잠금이 켜져 있을 때만 열어요
        if (!a) return json({ error: '비밀번호 잠금을 먼저 설정해야 해요.' }, 403, h);
        if (!(await checkToken(a, url.searchParams.get('t') || ''))) return json({ error: '로그인이 필요해요.', login: true }, 401, h);
        const up = await tossWsConnect(env);
        return new Response(null, { status: 101, webSocket: up.webSocket });
      } catch (e) { return json({ error: String(e.message || e) }, 502, h); }
    }
    try {
      const auth = await getAuth(env);
      if (url.pathname === '/health') {
        const [tossOk, setupLast] = await Promise.all([hasToss(env), env.TOKENS ? env.TOKENS.get('setup-last', 'json').catch(() => null) : null]);
        return json({ ok: !!(env.KIS_APPKEY && env.KIS_APPSECRET), env: mode || env.KIS_ENV || 'auto', kv: !!env.TOKENS, us: true, auth: !!auth, toss: tossOk,
          setupLast,
          missing: ['KIS_APPKEY', 'KIS_APPSECRET'].filter(k => !env[k]) }, 200, h);
      }
      if (url.pathname.startsWith('/upbit/')) { // 업비트 공개 시세 조회를 대신 해 줘요 (웹페이지에서 직접 물으면 10초에 1번으로 제한돼서)
        const sub = url.pathname.slice(7);
        if (!/^(market\/all|ticker|candles\/(minutes\/(1|3|5|10|15|30|60|240)|days|weeks|months))$/.test(sub)) return json({ error: '지원하지 않는 경로예요' }, 400, h);
        if (url.search.length > 3000) return json({ error: '요청이 너무 길어요' }, 400, h);
        const ttl = sub === 'market/all' ? 10 * 60 * 1000 : sub === 'ticker' ? 1000 : 20000;
        const data = await cached('up:' + sub + url.search, ttl, async () => {
          const r = await fetch('https://api.upbit.com/v1/' + sub + url.search, { headers: { accept: 'application/json' } });
          if (!r.ok) throw new Error('업비트 응답 오류: HTTP ' + r.status);
          return r.json();
        });
        return json(data, 200, h);
      }
      if (url.pathname === '/toss/status') { // 토스 연결 상태만 알려 줘요 (토스 데이터는 내보내지 않아요)
        if (!(await hasToss(env))) return json({ connected: false, reason: '토스 키가 아직 없어요. /setup 에서 연결하세요.' }, 200, h);
        try { await tossToken(env); }
        catch (e) { return json({ connected: false, reason: String(e.message || e) }, 200, h); }
        if (url.searchParams.get('ws') !== '1') return json({ connected: true }, 200, h);
        // 실시간(웹소켓) 경로까지 되는지 확인: PING에 pong이 오면 정상
        return json(await cached('wscheck', 20000, async () => {
          try { const got = await tossWsCheck(env); return { connected: true, ws: /pong/.test(got), wsReply: got }; }
          catch (e) { return { connected: true, ws: false, wsReply: String(e.message || e) }; }
        }), 200, h);
      }
      if (auth) { // 비밀번호가 설정돼 있으면 로그인한 사람만 시세를 받아요
        const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
        if (!(await checkToken(auth, tok))) return json({ error: '로그인이 필요해요.', login: true }, 401, h);
      }
      // ----- 한국투자증권 -----
      if (!env.KIS_APPKEY || !env.KIS_APPSECRET) return json({ error: 'KIS_APPKEY와 KIS_APPSECRET를 Worker 설정에 등록하세요' }, 500, h);
      await snapLoad(env);
      if (url.pathname === '/snapshot') { // 마지막으로 받은 전체 시세 (한 번에)
        return json({ us: Object.values(snap.us), kr: Object.values(snap.kr), idx: snap.idx || [], macro: snap.macro, at: snap.at }, 200, h);
      }
      const krTtl = krOpenNow() ? 2000 : 60000, usTtl = usOpenNow() ? 2000 : 60000;
      if (url.pathname === '/macrocandles') {
        const period = (url.searchParams.get('p') || 'D').toUpperCase(), id = (url.searchParams.get('id') || '').toUpperCase();
        if (!WANT[period] || !MACRO.some(x => x.id === id)) return json({ error: 'id와 p를 확인하세요' }, 400, h);
        return json(await cached('mcd:' + period + id, 5 * 60 * 1000, () => macroCandles(env, id, period)), 200, h);
      }
      if (url.pathname === '/macro') { // 대시보드 지표 카드 (1분마다 새로 받아요)
        const rm = await cached('macro', 60000, () => macro(env));
        if (!snap.macro || snap.macro.at !== rm.at) { if (!snap.macro) snap.grew = true; snap.macro = rm; snap.dirty = true; }
        snapSave(env, ctx);
        return json(rm, 200, h);
      }
      if (url.pathname === '/index') {
        const r = await cached('index', krTtl, () => indexes(env));
        const good = (r.items || []).filter(x => x.price != null);
        if (good.length && JSON.stringify(good) !== JSON.stringify(snap.idx)) { if (!snap.idx) snap.grew = true; snap.idx = good; snap.dirty = true; snap.at = Date.now(); }
        snapSave(env, ctx);
        return json(r, 200, h);
      }
      if (url.pathname === '/quotes') {
        const codes = [...new Set((url.searchParams.get('codes') || '').split(',').map(s => s.trim().toUpperCase()).filter(c => /^[0-9A-Z]{6}$/.test(c)))];
        if (!codes.length || codes.length > 30) return json({ error: 'codes에 6자리 종목코드를 1~30개 넣으세요' }, 400, h);
        const debug = url.searchParams.get('debug') === '1';
        if (debug) return json(await quotes(env, codes, true), 200, h);
        if (url.searchParams.get('detail') === '1') { // 종목별 조회: 시가총액 포함 (느려서 가끔만 호출)
          if (codes.length > 25) return json({ error: 'detail은 한 번에 25개까지예요' }, 400, h);
          const rd = await cached('qd:' + codes.join(','), 10 * 60 * 1000, () => quotes(env, codes, false, true));
          snapPut('kr', rd.items.map(({ name, ...rest }) => rest)); snapSave(env, ctx);
          return json(rd, 200, h);
        }
        const rq = await cached('q:' + codes.join(','), krTtl, () => quotes(env, codes, false));
        snapPut('kr', rq.items); snapSave(env, ctx);
        return json(rq, 200, h);
      }
      if (url.pathname === '/us') {
        const symbols = [...new Set((url.searchParams.get('symbols') || '').split(',').map(x => x.trim().toUpperCase()).filter(x => /^[A-Z][A-Z0-9.]{0,7}$/.test(x)))];
        if (!symbols.length || symbols.length > 20) return json({ error: 'symbols에 미국 종목을 1~20개 넣으세요' }, 400, h);
        if (url.searchParams.get('debug') === '1') return json(await usOne(env, symbols[0], true), 200, h);
        const ru = await cached('us:' + symbols.join(','), usTtl, () => usQuotes(env, symbols));
        snapPut('us', ru.items); snapSave(env, ctx);
        return json(ru, 200, h);
      }
      if (url.pathname === '/candles' || url.pathname === '/uscandles') { // 일봉 · 주봉 · 월봉
        const period = (url.searchParams.get('p') || 'D').toUpperCase();
        if (!WANT[period]) return json({ error: 'p는 D, W, M 중 하나예요' }, 400, h);
        if (url.pathname === '/uscandles') {
          const sym = (url.searchParams.get('symbol') || '').toUpperCase();
          if (!/^[A-Z][A-Z0-9.]{0,7}$/.test(sym)) return json({ error: 'symbol을 넣으세요' }, 400, h);
          return json(await cached('ucd:' + period + sym, 5 * 60 * 1000, () => usCandles(env, sym, period)), 200, h);
        }
        const code = (url.searchParams.get('code') || '').toUpperCase(), isIndex = url.searchParams.get('idx') === '1';
        if (!(isIndex ? /^[0-9]{4}$/ : /^[0-9A-Z]{6}$/).test(code)) return json({ error: 'code를 확인하세요' }, 400, h);
        return json(await cached('kcd:' + period + (isIndex ? 'I' : '') + code, 5 * 60 * 1000, () => krCandles(env, code, period, isIndex)), 200, h);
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
