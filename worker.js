// TICKR · 한국투자증권(KIS) Open API 시세 중계 서버 (Cloudflare Worker)
//
// 필요한 설정 (Cloudflare 대시보드 → Worker → Settings → Variables and Secrets)
//   KIS_APPKEY     (Secret)  KIS Developers에서 받은 앱키
//   KIS_APPSECRET  (Secret)  KIS Developers에서 받은 앱시크릿
//   KIS_ENV        (Text)    "real"(실전투자 키), "mock"(모의투자 키), "auto"(자동 판별). 없으면 auto
//   ALLOW_ORIGIN   (Text)    시세를 받아 갈 사이트 주소(쉼표로 여러 개). 없으면 아래 DEFAULT_ORIGINS
// KV 네임스페이스 TOKENS: 접근 토큰을 하루 동안 저장해 재사용해요 (wrangler.jsonc에서 자동 생성).
//
// 선택: 토스증권 Open API 키를 추가하면 미국 주식 · 환율 · 발행주식수도 중계해요
//   가장 쉬운 방법: 배포된 주소 뒤에 /setup 을 붙여 열고 두 값을 붙여 넣기 (KV에 저장)
//   또는 비밀값 TOSS_CLIENT_ID / TOSS_CLIENT_SECRET 로 등록
//
// 엔드포인트
//   GET /health                    설정 상태 확인
//   GET /index                     코스피 · 코스닥 · 코스피200 지수            (한국투자증권)
//   GET /quotes?codes=005930,...   한국 종목 시세, 최대 30개                   (한국투자증권)
//   GET /chart?code=005930         오늘 1분봉, 최근 약 2시간                   (한국투자증권)
//   GET /us?symbols=AAPL,MSFT,...  미국 종목 현재가 + 전일 종가, 최대 200개    (토스증권)
//   GET /meta?symbols=AAPL,005930  종목명 · 시장 · 발행주식수, 최대 200개      (토스증권)
//   GET /fx                        원/달러 환율, 1분 갱신                      (토스증권)
//   GET /tchart?symbol=AAPL        1분봉 200개                                 (토스증권)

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

async function quotes(env, codes, debug) {
  // 1) 관심종목(멀티종목) 시세: 한 번에 최대 30종목
  const params = {};
  codes.forEach((c, i) => { params['FID_COND_MRKT_DIV_CODE_' + (i + 1)] = 'J'; params['FID_INPUT_ISCD_' + (i + 1)] = c; });
  try {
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

// ---------- TOSS (토스증권 Open API) ----------
const TOSS = 'https://openapi.tossinvest.com';
// 이름의 대소문자·띄어쓰기·밑줄이 조금 달라도 찾아 주고, 값 앞뒤 공백도 지워요
function envFind(env, want) {
  const norm = x => String(x).toUpperCase().replace(/[^A-Z0-9]/g, '');
  for (const k of Object.keys(env)) if (norm(k) === norm(want) && typeof env[k] === 'string' && env[k].trim()) return env[k].trim();
  return '';
}
// 토스 키를 찾는 순서: 설정 페이지(/setup)에서 저장한 값(KV) → Worker 비밀값
let tossCreds = null, tossCredsAt = 0;
async function getTossCreds(env, fresh) {
  if (!fresh && Date.now() - tossCredsAt < 60000) return tossCreds;
  let c = null;
  if (env.TOKENS) {
    try { const v = await env.TOKENS.get('toss-creds', 'json'); if (v && v.id && v.secret) c = { id: v.id, secret: v.secret, auth: v.auth, stored: true }; } catch (_) {}
  }
  if (!c) {
    const id = envFind(env, 'TOSS_CLIENT_ID'), secret = envFind(env, 'TOSS_CLIENT_SECRET');
    if (id && secret) c = { id, secret };
  }
  tossCreds = c; tossCredsAt = Date.now();
  return c;
}
const hasToss = async env => !!(await getTossCreds(env));
// 토큰 요청. 공식 예시는 본문에 client_id/secret을 담지만, 그 방식이 거절되고
// HTTP Basic 인증 헤더로만 되는 경우가 있어서 둘 다 시도해요
async function tossTokenRequest(id, secret, prefer) {
  const methods = prefer === 'basic' ? ['basic', 'body'] : ['body', 'basic'];
  const errs = [];
  for (const m of methods) {
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    const form = { grant_type: 'client_credentials' };
    if (m === 'basic') headers.authorization = 'Basic ' + btoa(id + ':' + secret);
    else { form.client_id = id; form.client_secret = secret; }
    const r = await fetch(TOSS + '/oauth2/token', { method: 'POST', headers, body: new URLSearchParams(form) })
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
      const r = await tossTokenRequest(c.id, c.secret, c.auth);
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
  const url = TOSS + path + (params ? '?' + new URLSearchParams(params) : '');
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + token, accept: 'application/json' } });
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
// 여러 종목 조회: 모르는 종목이 섞여 요청이 통째로 거절되면 반씩 나눠서 문제 종목만 걸러 내요
const tossBad = new Set();
async function tossBatch(env, path, symbols) {
  const list = symbols.filter(x => !tossBad.has(x));
  if (!list.length) return [];
  try { return (await toss(env, path, { symbols: list.join(',') })) || []; }
  catch (e) {
    if (e.status !== 400 && e.status !== 404) throw e;
    if (list.length === 1) { tossBad.add(list[0]); return []; }
    const mid = list.length >> 1;
    return [...await tossBatch(env, path, list.slice(0, mid)), ...await tossBatch(env, path, list.slice(mid))];
  }
}
// 지금 가격이 속한 미국 거래일 (데이마켓 시작 ~ 다음 거래일 데이마켓 시작 전)
async function usDay(env) {
  return cached('uscal', 5 * 60 * 1000, async () => {
    const c = await toss(env, '/api/v1/market-calendar/US');
    const now = Date.now();
    const days = [c.nextBusinessDay, c.today, c.previousBusinessDay].filter(Boolean).map(d => {
      const ses = ['dayMarket', 'preMarket', 'regularMarket', 'afterMarket'].map(k => d[k]).filter(x => x && x.startTime && x.endTime);
      if (!ses.length) return null;
      const first = ses.reduce((a, b) => (Date.parse(b.startTime) < Date.parse(a.startTime) ? b : a));
      return { date: d.date, start: Date.parse(first.startTime), startIso: first.startTime, sessions: ses.map(x => [Date.parse(x.startTime), Date.parse(x.endTime)]) };
    }).filter(Boolean);
    return days.find(d => d.start <= now) || null;
  });
}
// 전일 종가: 현재 거래일 시작 전의 마지막 일봉 종가. 거래일마다 한 번만 조회해서 KV에 모아 둬요
let prevMem = { date: null, map: {}, syncedAt: 0 };
async function usPrev(env, day, symbols) {
  const key = 'usprev:' + day.date;
  if (prevMem.date !== day.date) prevMem = { date: day.date, map: {}, syncedAt: 0 };
  const need = () => symbols.filter(x => !(x in prevMem.map) && !tossBad.has(x));
  if (need().length && env.TOKENS && Date.now() - prevMem.syncedAt > 15000) {
    prevMem.syncedAt = Date.now();
    try { Object.assign(prevMem.map, (await env.TOKENS.get(key, 'json')) || {}); } catch (_) {}
  }
  const batch = need().slice(0, 6);
  if (batch.length) {
    let added = 0;
    await Promise.all(batch.map(async sym => {
      try {
        const r = await toss(env, '/api/v1/candles', { symbol: sym, interval: '1d', count: '1', before: day.startIso });
        const c = r && r.candles && r.candles[0];
        prevMem.map[sym] = c ? Number(c.closePrice) : null;
        added++;
      } catch (e) {
        if (e.status === 400 || e.status === 404) { prevMem.map[sym] = null; added++; }
      }
    }));
    if (added && env.TOKENS) {
      try { await env.TOKENS.put(key, JSON.stringify(prevMem.map), { expirationTtl: 4 * 86400 }); } catch (_) {}
    }
  }
  return { prev: prevMem.map, pending: need().length };
}
async function usQuotes(env, symbols) {
  const [prices, day] = await Promise.all([tossBatch(env, '/api/v1/prices', symbols), usDay(env).catch(() => null)]);
  let prev = {}, pending = 0;
  if (day) ({ prev, pending } = await usPrev(env, day, symbols));
  const now = Date.now();
  return {
    open: day ? day.sessions.some(([a, b]) => now >= a && now < b) : false,
    day: day ? day.date : null,
    pending,
    items: prices.map(p => {
      const price = Number(p.lastPrice), pc = prev[p.symbol] || null;
      return { code: p.symbol, price, prev: pc, change: pc ? price - pc : null, rate: pc ? (price - pc) / pc * 100 : null, time: p.timestamp ? Date.parse(p.timestamp) : null };
    }),
  };
}
async function tossMeta(env, symbols) {
  const r = await tossBatch(env, '/api/v1/stocks', symbols);
  return { items: r.map(x => ({ code: x.symbol, name: x.name, market: x.market, shares: Number(x.sharesOutstanding) || null })) };
}
async function tossFx(env) {
  const r = await toss(env, '/api/v1/exchange-rate', { baseCurrency: 'USD', quoteCurrency: 'KRW' });
  return { rate: Number(r.midRate) || Number(r.rate), buy: Number(r.rate), time: r.validFrom ? Date.parse(r.validFrom) : Date.now() };
}
async function tossChart(env, symbol) {
  const r = await toss(env, '/api/v1/candles', { symbol, interval: '1m', count: '200' });
  const points = ((r && r.candles) || []).map(c => ({ t: Date.parse(c.timestamp), p: Number(c.closePrice) })).filter(x => x.t && x.p).sort((a, b) => a.t - b.t);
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

// ---------- /setup: 토스 키를 브라우저에서 한 번에 등록 ----------
async function setupPost(req, env) {
  if (!env.TOKENS) return [500, { error: '저장소(KV)가 연결돼 있지 않아서 저장할 수 없어요.' }];
  const origin = req.headers.get('origin');
  if (origin && origin !== new URL(req.url).origin) return [403, { error: '이 페이지에서만 등록할 수 있어요.' }];
  const body = await req.json().catch(() => null);
  const a = String((body && body.a) || '').trim(), b = String((body && body.b) || '').trim();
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
    const r = await tossTokenRequest(id, secret);
    if (r.ok) {
      await env.TOKENS.put('toss-creds', JSON.stringify({ id, secret, auth: r.auth, savedAt: Date.now() }));
      tossCreds = { id, secret, auth: r.auth, stored: true }; tossCredsAt = Date.now(); tossFail = null;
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
  if (/HTTP 403\b/.test(err)) return [400, { error: '토스가 이 서버에서 오는 접속을 막았어요. 토스증권 Open API 설정의 "허용 IP" 때문일 수 있어요. (' + err + ')' }];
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
<p>토스증권 Open API에서 받은 값 두 개를 아래에 붙여 넣고 버튼을 누르세요. 칸이 바뀌어도 알아서 맞춰요.</p>
<div id="msg" class="info">상태를 확인하는 중이에요…</div>
<form id="f" autocomplete="off">
<main style="gap:14px">
<label>① client_id <small>보통 tsck_ 로 시작하는 값</small><input id="a" autocomplete="off" spellcheck="false" autocapitalize="off"></label>
<label>② client_secret <small>비밀 값. 입력하면 가려져요</small><input id="b" type="password" autocomplete="off" spellcheck="false" autocapitalize="off"></label>
<button id="go" type="submit">저장하고 연결하기</button>
</main></form>
<p>값은 이 서버(내 Cloudflare 계정)에만 저장되고, 토스증권 서버에 맞는 키인지 확인할 때만 쓰여요.</p>
</main><script>
const $=id=>document.getElementById(id),msg=(t,c)=>{$('msg').textContent=t;$('msg').className=c};
const done=()=>{$('msg').innerHTML='연결됐어요! 이제 <a href="https://juj7673-lab.github.io/nagoya-trip/terminal/">시세 터미널</a>을 새로고침하면 미국 주식이 나와요.';$('msg').className='ok'};
fetch('/health').then(r=>r.json()).then(h=>{h.toss?done():msg('아직 토스 키가 연결되지 않았어요.','info')}).catch(()=>msg('서버 상태를 확인하지 못했어요.','err'));
$('f').addEventListener('submit',async e=>{e.preventDefault();const a=$('a').value.trim(),b=$('b').value.trim();
if(!a||!b){msg('두 칸을 모두 채워 주세요.','err');return}
$('go').disabled=true;msg('토스증권에 확인하는 중이에요…','info');
try{const r=await fetch('/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({a,b})});const d=await r.json();
if(d.ok){$('a').value='';$('b').value='';done()}else msg(d.error||'저장하지 못했어요.','err')}catch(_){msg('서버에 연결하지 못했어요. 잠시 뒤 다시 해 주세요.','err')}
$('go').disabled=false});
</script></body></html>`;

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
    if (req.method !== 'GET') return json({ error: 'GET만 지원해요' }, 405, h);
    try {
      if (url.pathname === '/egress') { // 이 서버가 밖으로 나갈 때 쓰는 IP 주소 확인용
        const ask = u => fetch(u, { cf: { cacheTtl: 0 } }).then(r => r.text()).then(t => t.trim().slice(0, 60)).catch(() => 'error');
        // Cloudflare를 거치지 않는 서비스에 물어야 실제로 나가는 주소가 보여요
        const urls = ['https://checkip.amazonaws.com/', 'https://ifconfig.me/ip', 'https://ipinfo.io/ip', 'https://checkip.amazonaws.com/', 'https://ifconfig.me/ip', 'https://ipinfo.io/ip'];
        const got = await Promise.all(urls.map((u, i) => ask(u + '?n=' + i + Date.now())));
        return json({ colo: (req.cf && req.cf.colo) || null, ips: [...new Set(got)], at: new Date().toISOString() }, 200, h);
      }
      if (url.pathname === '/health') {
        return json({ ok: !!(env.KIS_APPKEY && env.KIS_APPSECRET), env: mode || env.KIS_ENV || 'auto', kv: !!env.TOKENS, toss: await hasToss(env),
          setupLast: env.TOKENS ? await env.TOKENS.get('setup-last', 'json').catch(() => null) : null,
          missing: ['KIS_APPKEY', 'KIS_APPSECRET'].filter(k => !env[k]) }, 200, h);
      }
      // ----- 토스증권 -----
      if (['/us', '/meta', '/fx', '/tchart'].includes(url.pathname)) {
        if (!(await hasToss(env))) return json({ error: '토스 키가 아직 없어요. 이 서버의 /setup 페이지에서 등록하세요.' }, 501, h);
        const symOk = x => /^[A-Za-z0-9.\-]{1,12}$/.test(x);
        if (url.pathname === '/fx') return json(await cached('fx', 30000, () => tossFx(env)), 200, h);
        if (url.pathname === '/tchart') {
          const sym = url.searchParams.get('symbol') || '';
          if (!symOk(sym)) return json({ error: 'symbol을 넣으세요' }, 400, h);
          return json(await cached('tc:' + sym, 30000, () => tossChart(env, sym)), 200, h);
        }
        const symbols = [...new Set((url.searchParams.get('symbols') || '').split(',').map(x => x.trim()).filter(symOk))];
        if (!symbols.length || symbols.length > 200) return json({ error: 'symbols에 종목을 1~200개 넣으세요' }, 400, h);
        if (url.pathname === '/meta') return json(await cached('meta:' + symbols.join(','), 6 * 3600 * 1000, () => tossMeta(env, symbols)), 200, h);
        return json(await cached('us:' + symbols.join(','), 2000, () => usQuotes(env, symbols)), 200, h);
      }
      // ----- 한국투자증권 -----
      if (!env.KIS_APPKEY || !env.KIS_APPSECRET) return json({ error: 'KIS_APPKEY와 KIS_APPSECRET를 Worker 설정에 등록하세요' }, 500, h);
      if (url.pathname === '/index') return json(await cached('index', 2000, () => indexes(env)), 200, h);
      if (url.pathname === '/quotes') {
        const codes = [...new Set((url.searchParams.get('codes') || '').split(',').map(s => s.trim().toUpperCase()).filter(c => /^[0-9A-Z]{6}$/.test(c)))];
        if (!codes.length || codes.length > 30) return json({ error: 'codes에 6자리 종목코드를 1~30개 넣으세요' }, 400, h);
        const debug = url.searchParams.get('debug') === '1';
        if (debug) return json(await quotes(env, codes, true), 200, h);
        return json(await cached('q:' + codes.join(','), 2000, () => quotes(env, codes, false)), 200, h);
      }
      if (url.pathname === '/chart') {
        const code = (url.searchParams.get('code') || '').toUpperCase();
        if (!/^[0-9A-Z]{6}$/.test(code)) return json({ error: 'code에 6자리 종목코드를 넣으세요' }, 400, h);
        return json(await cached('c:' + code, 30000, () => chart(env, code)), 200, h);
      }
      return json({ error: '없는 경로예요', paths: ['/health', '/index', '/quotes?codes=005930', '/chart?code=005930', '/us?symbols=AAPL', '/meta?symbols=AAPL,005930', '/fx', '/tchart?symbol=AAPL'] }, 404, h);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502, h);
    }
  },
};
