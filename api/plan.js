// Vercel サーバーレス関数：予定の移動経路（所要時間・費用）を計算し、LINE に送る
// 必要な環境変数（Vercel > Settings > Environment Variables）
//   GOOGLE_MAPS_API_KEY       … Google Maps Platform のキー（Routes API を有効化）。未設定なら Gemini による目安で代用
//   GEMINI_API_KEY            … 上のキーが無いときの目安計算に使う（organize.js と同じキー）
//   LINE_CHANNEL_ACCESS_TOKEN … LINE Messaging API のチャネルアクセストークン（自動送信を使うとき）
//   LINE_USER_ID              … 送り先（自分）のユーザーID。LINE Developers のチャネル基本設定「あなたのユーザーID」
//   APP_PASSWORD              … 合言葉（organize.js と共通）
//   KV_REST_API_URL / KV_REST_API_TOKEN … 予定の保存先（Vercel Marketplace の Upstash Redis を追加すると自動で入る。UPSTASH_REDIS_REST_URL / _TOKEN でも可）
//   CRON_SECRET               … 毎朝の自動送信（Vercel Cron）と出発前のお知らせを本物か確かめる合言葉。好きな長い文字列
//   QSTASH_TOKEN              … 出発前のお知らせを時刻指定で予約する Upstash QStash のトークン（QSTASH_URL も入っていれば使う）
//   APP_URL                   … 任意。サイトのURL（未設定なら Vercel の本番URLを使う）
// 天気は Open-Meteo（キー不要）を使う

const MODES = { transit: 'TRANSIT', drive: 'DRIVE', walk: 'WALK', bicycle: 'BICYCLE' };
const MODE_JA = { transit: '電車・バス', drive: '車', walk: '徒歩', bicycle: '自転車' };
const STEP_JA = { WALK: '徒歩', DRIVE: '車', BICYCLE: '自転車', TRANSIT: '乗車' };
const DEFAULT_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3.5-flash-lite'];

const clip = (v, n) => String(v || '').slice(0, n || 300);
const secs = d => Math.round(parseFloat(String(d || '0').replace('s', '')) || 0);
const yen = m => (m && m.units != null) ? Number(m.units) + Math.round((m.nanos || 0) / 1e9) : null;

function validIso(s) { const d = new Date(s); return isNaN(d) ? null : d.toISOString(); }

async function googleRoute(key, q) {
  const body = {
    origin: { address: q.from },
    destination: { address: q.to },
    travelMode: MODES[q.mode],
    languageCode: 'ja',
    regionCode: 'JP',
    units: 'METRIC'
  };
  const arrive = validIso(q.arriveBy), depart = validIso(q.departAt);
  const future = t => t && new Date(t).getTime() > Date.now() + 60000;
  if (q.mode === 'transit') {
    if (arrive) body.arrivalTime = arrive; else if (depart) body.departureTime = depart;
  } else if (q.mode === 'drive') {
    body.extraComputations = ['TOLLS'];
    body.routeModifiers = { vehicleInfo: { emissionType: 'GASOLINE' } };
    // 交通状況を考慮できるのは未来の出発時刻だけ。到着指定なら目安として交通状況なしで計算
    if (!arrive && future(depart)) { body.departureTime = depart; body.routingPreference = 'TRAFFIC_AWARE'; }
  }
  const fields = [
    'routes.duration', 'routes.distanceMeters',
    'routes.travelAdvisory.transitFare', 'routes.travelAdvisory.tollInfo',
    'routes.legs.steps.travelMode', 'routes.legs.steps.staticDuration', 'routes.legs.steps.distanceMeters',
    'routes.legs.steps.transitDetails'
  ].join(',');
  const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': fields },
    body: JSON.stringify(body)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (data.error && data.error.message) || ('HTTP ' + r.status);
    throw Object.assign(new Error('Google Maps：' + msg.slice(0, 160)), { status: r.status === 429 ? 429 : 502 });
  }
  const route = (data.routes || [])[0];
  if (!route) throw Object.assign(new Error(MODE_JA[q.mode] + 'の経路が見つかりませんでした。場所の書き方か移動手段を変えてみてください。'), { status: 404 });

  // ステップを、同じ移動手段が続くところはまとめて読みやすくする
  const raw = ((route.legs || [])[0] || {}).steps || [];
  const steps = [];
  let firstTransit = -1, lastTransit = -1;
  raw.forEach((s, i) => {
    const min = Math.max(1, Math.round(secs(s.staticDuration) / 60));
    const td = s.transitDetails;
    if (td) {
      if (firstTransit < 0) firstTransit = i;
      lastTransit = i;
      const line = td.transitLine || {};
      const sd = td.stopDetails || {};
      const name = line.nameShort || line.name || ((line.vehicle || {}).name || {}).text || '乗車';
      steps.push({
        mode: 'TRANSIT', min,
        text: name + (td.headsign ? '（' + td.headsign + '行）' : '') + '：' +
          ((sd.departureStop || {}).name || '') + ' → ' + ((sd.arrivalStop || {}).name || '') +
          (td.stopCount ? '（' + td.stopCount + '駅）' : ''),
        dep: sd.departureTime || null, arr: sd.arrivalTime || null
      });
    } else {
      const prev = steps[steps.length - 1];
      if (prev && prev.mode === s.travelMode && !prev.dep) { prev.min += min; prev.m += s.distanceMeters || 0; }
      else steps.push({ mode: s.travelMode, min, m: s.distanceMeters || 0 });
    }
  });
  steps.forEach(s => { if (!s.text) { s.text = (STEP_JA[s.mode] || '移動') + (s.m ? ' 約' + (s.m >= 1000 ? (s.m / 1000).toFixed(1) + 'km' : s.m + 'm') : ''); delete s.m; } });

  // 電車・バスは時刻表どおりの出発・到着時刻を出す（乗る前後の徒歩を足す）
  let departIso = null, arriveIso = null;
  if (firstTransit >= 0) {
    const before = raw.slice(0, firstTransit).reduce((a, s) => a + secs(s.staticDuration), 0);
    const after = raw.slice(lastTransit + 1).reduce((a, s) => a + secs(s.staticDuration), 0);
    const d0 = raw[firstTransit].transitDetails.stopDetails.departureTime;
    const a1 = raw[lastTransit].transitDetails.stopDetails.arrivalTime;
    if (d0) departIso = new Date(new Date(d0).getTime() - before * 1000).toISOString();
    if (a1) arriveIso = new Date(new Date(a1).getTime() + after * 1000).toISOString();
  }
  const toll = route.travelAdvisory && route.travelAdvisory.tollInfo;
  return {
    source: 'google',
    durationMin: Math.round(secs(route.duration) / 60),
    distanceM: route.distanceMeters || 0,
    fare: yen(route.travelAdvisory && route.travelAdvisory.transitFare),
    toll: toll ? (yen((toll.estimatedPrice || [])[0]) ?? 0) : (q.mode === 'drive' ? null : 0),
    depart: departIso, arrive: arriveIso,
    steps
  };
}

async function geminiRoute(key, q) {
  const prompt = 'あなたは日本の交通に詳しいアシスタントです。次の移動について、一般的なルートでの目安を出してください。\n' +
    '出発地：' + q.from + '\n目的地：' + q.to + '\n移動手段：' + MODE_JA[q.mode] + '\n' +
    'ルール：\n- 分からない場合も、もっともありそうな目安を出す。\n- 電車・バスは乗り換えを含む代表的な経路、運賃は大人1人のIC運賃の目安（円）。\n' +
    '- 車は一般的な経路の距離・時間、高速を使うのが普通なら高速料金の目安（円）、使わないなら0。\n- 徒歩・自転車は費用0。\n' +
    '- steps は乗り換えごとの短い説明（30字以内）と分数。\n\n次の形のJSONだけを出力：\n' +
    '{"durationMin":0,"distanceKm":0,"fareYen":0,"tollYen":0,"steps":[{"mode":"TRANSIT|WALK|DRIVE|BICYCLE","text":"…","min":0}]}';
  const models = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : DEFAULT_MODELS;
  for (const model of models) {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } })
    });
    if (r.status === 429) throw Object.assign(new Error('Gemini の無料枠の回数制限に達しました。少し待ってからどうぞ。'), { status: 429 });
    if (!r.ok) continue;
    const data = await r.json().catch(() => ({}));
    const text = (((data.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '';
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (a < 0) continue;
    try {
      const j = JSON.parse(text.slice(a, b + 1));
      const n = v => Math.max(0, Math.round(Number(v) || 0));
      return {
        source: 'ai',
        durationMin: n(j.durationMin),
        distanceM: n((Number(j.distanceKm) || 0) * 1000),
        fare: q.mode === 'transit' ? n(j.fareYen) : null,
        toll: q.mode === 'drive' ? n(j.tollYen) : 0,
        depart: null, arrive: null,
        steps: (Array.isArray(j.steps) ? j.steps : []).slice(0, 12).map(s => ({ mode: String(s.mode || 'WALK'), text: clip(s.text, 60), min: n(s.min) }))
      };
    } catch (e) { continue; }
  }
  throw Object.assign(new Error('目安を計算できませんでした。'), { status: 502 });
}

// ---- 予定の保存（Upstash Redis の REST API）----
const KV_URL = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KV_TOKEN = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KV_KEY = 'atama:plans';
async function kv(cmd) {
  if (!KV_URL() || !KV_TOKEN()) throw Object.assign(new Error('予定の保存先（Upstash Redis）が未設定です。'), { status: 400 });
  const r = await fetch(KV_URL(), { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN(), 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw Object.assign(new Error('保存先：' + clip(d.error || ('HTTP ' + r.status), 120)), { status: 502 });
  return d.result;
}
async function loadData() { const v = await kv(['GET', KV_KEY]); return v ? JSON.parse(v) : null; }

// ---- 毎朝の要約（画面の「LINEで送る」と同じ形）----
const ICON = { transit: '🚃', drive: '🚗', walk: '🚶', bicycle: '🚲' };
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const JST = 9 * 3600000;
const atJ = (date, time) => new Date(date + 'T' + time + ':00+09:00');
const hmJ = d => new Date(d.getTime() + JST).toISOString().slice(11, 16);
const todayJ = () => new Date(Date.now() + JST).toISOString().slice(0, 10);
const dayLabel = s => { const d = atJ(s, '12:00'); const j = new Date(d.getTime() + JST); return (j.getUTCMonth() + 1) + '/' + j.getUTCDate() + '(' + WD[j.getUTCDay()] + ')'; };
const dur = m => m >= 60 ? Math.floor(m / 60) + '時間' + (m % 60 ? m % 60 + '分' : '') : m + '分';
const money = n => '¥' + Math.round(n).toLocaleString('ja-JP');

async function routeFor(q) {
  const mapsKey = process.env.GOOGLE_MAPS_API_KEY, aiKey = process.env.GEMINI_API_KEY;
  if (mapsKey) {
    try { return await googleRoute(mapsKey, q); } catch (e) { if (e.status !== 404 || !aiKey) throw e; }
  }
  if (!aiKey) throw new Error('経路計算のキーが未設定');
  return geminiRoute(aiKey, q);
}

function legCost(mode, r, cfg) {
  if (mode === 'transit') return r.fare == null ? { yen: 0, unknown: true, label: '運賃不明' } : { yen: r.fare, unknown: false, label: money(r.fare) };
  if (mode === 'drive') {
    const fuel = Math.round(r.distanceM / 1000 / (cfg.kmpl || 15) * (cfg.gas || 170) / 10) * 10, toll = r.toll || 0;
    return { yen: fuel + toll, unknown: r.toll == null, label: money(fuel + toll) + (toll ? '（高速' + money(toll) + '＋ガソリン' + money(fuel) + '）' : '（ガソリン代）') };
  }
  return { yen: 0, unknown: false, label: '¥0' };
}

// ---- 天気（Open-Meteo、キー不要）----
const WMO = { 0: '快晴', 1: '晴れ', 2: '晴れ時々くもり', 3: 'くもり', 45: '霧', 48: '霧', 51: '弱い霧雨', 53: '霧雨', 55: '強い霧雨', 56: '冷たい霧雨', 57: '冷たい霧雨',
  61: '小雨', 63: '雨', 65: '大雨', 66: '冷たい雨', 67: '冷たい雨', 71: '小雪', 73: '雪', 75: '大雪', 77: '雪', 80: 'にわか雨', 81: 'にわか雨', 82: '激しいにわか雨',
  85: 'にわか雪', 86: '激しいにわか雪', 95: '雷雨', 96: 'ひょうを伴う雷雨', 99: 'ひょうを伴う激しい雷雨' };
const wIcon = c => c <= 1 ? '☀️' : c === 2 ? '🌤' : c === 3 ? '☁️' : c < 50 ? '🌫' : (c >= 71 && c <= 77) || c === 85 || c === 86 ? '❄️' : c >= 95 ? '⛈' : '☔';

async function geocode(name) {
  const n0 = String(name || '').trim();
  if (!n0) return null;
  const city = (n0.match(/([^\s都道府県]+?[市区町村])/) || [])[1];
  const cands = [...new Set([n0, n0.replace(/駅$/, ''), city, city && city.replace(/[市区町村]$/, '')].filter(Boolean))];
  for (const c of cands) {
    try {
      const r = await fetch('https://geocoding-api.open-meteo.com/v1/search?count=1&language=ja&countryCode=JP&name=' + encodeURIComponent(c));
      const d = await r.json();
      const g = (d.results || [])[0];
      if (g) return { lat: g.latitude, lon: g.longitude, name: g.name + (g.admin1 && g.admin1 !== g.name ? '（' + g.admin1 + '）' : '') };
    } catch (e) { /* 次の候補へ */ }
  }
  return null;
}

async function weatherFor(cfg, date) {
  let loc = cfg.wlat != null && cfg.wlon != null ? { lat: cfg.wlat, lon: cfg.wlon, name: cfg.wname || '' } : await geocode(cfg.warea || cfg.home);
  if (!loc) return null;
  const u = 'https://api.open-meteo.com/v1/forecast?latitude=' + loc.lat + '&longitude=' + loc.lon +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&hourly=temperature_2m,precipitation_probability' +
    '&timezone=Asia%2FTokyo&start_date=' + date + '&end_date=' + date;
  const r = await fetch(u);
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  if (!d || !d.daily || !d.daily.time || !d.daily.time.length) return null;
  const code = d.daily.weather_code[0], hours = {};
  (d.hourly.time || []).forEach((t, i) => { const hh = +t.slice(11, 13); if ([9, 12, 15, 18].includes(hh)) hours[hh] = { t: Math.round(d.hourly.temperature_2m[i]), pop: d.hourly.precipitation_probability[i] }; });
  return { name: loc.name, icon: wIcon(code), text: WMO[code] || '—', max: Math.round(d.daily.temperature_2m_max[0]), min: Math.round(d.daily.temperature_2m_min[0]), pop: d.daily.precipitation_probability_max[0], hours };
}

function weatherLines(w) {
  if (!w) return [];
  const out = [w.icon + ' ' + w.text + '　最高' + w.max + '℃／最低' + w.min + '℃' + (w.pop != null ? '　降水確率' + w.pop + '%' : '') + (w.name ? '（' + w.name + '）' : '')];
  const hs = Object.keys(w.hours).map(Number).sort((a, b) => a - b).map(h => h + '時 ' + w.hours[h].t + '℃');
  if (hs.length) out.push('　' + hs.join('・'));
  if (w.pop >= 50) out.push('　☂ 傘を持っていくと安心です');
  return out;
}

async function daySummary(data, date, header) {
  const cfg = Object.assign({ home: '', back: true, buffer: 10, kmpl: 15, gas: 170 }, data.cfg || {});
  const home = String(cfg.home || '').trim();
  const list = (data.plans || []).filter(p => p.date === date).sort((a, b) => a.start.localeCompare(b.start));
  if (!list.length) return null;
  const lines = [header || ('☀️ おはようございます。' + dayLabel(date) + ' の予定です')];
  try { lines.push(...weatherLines(await weatherFor(cfg, date))); } catch (e) { /* 天気が取れなくても予定は送る */ }
  let total = 0, mins = 0, unknown = false, prevPlace = home, prevEnd = null, first = true;
  const leg = async (q, key, saved) => {
    try {
      const r = saved && saved.key === key && saved.route ? saved.route : await routeFor(q);
      const c = legCost(q.mode, r, cfg);
      let dep, arr;
      if (r.depart && r.arrive) { dep = new Date(r.depart); arr = new Date(r.arrive); }
      else if (q.departAt) { dep = new Date(q.departAt); arr = new Date(dep.getTime() + r.durationMin * 60000); }
      else { arr = new Date(q.arriveBy); dep = new Date(arr.getTime() - r.durationMin * 60000); }
      total += c.yen; mins += r.durationMin; unknown = unknown || c.unknown;
      const steps = (r.steps || []).filter(s => s.mode === 'TRANSIT' || r.steps.length <= 3).map(s => '　' + s.text);
      return { dep, arr, text: [ICON[q.mode] + ' ' + hmJ(dep) + '→' + hmJ(arr) + '（' + dur(r.durationMin) + '）' + c.label].concat(steps) };
    } catch (e) { return { text: [ICON[q.mode] + ' ' + q.from + ' → ' + q.to + '（経路を計算できませんでした）'] }; }
  };
  for (const p of list) {
    if (prevPlace && prevPlace !== p.place) {
      const arriveBy = new Date(atJ(p.date, p.start).getTime() - (cfg.buffer || 0) * 60000);
      const key = [prevPlace, p.place, p.mode, arriveBy.toISOString()].join('|');
      const l = await leg({ from: prevPlace, to: p.place, mode: p.mode, arriveBy: arriveBy.toISOString() }, key, p.leg);
      if (first && l.dep) lines.push('🏠 ' + hmJ(l.dep) + ' ' + prevPlace + ' を出発');
      if (l.dep && prevEnd && l.dep < prevEnd) l.text.push('　⚠ 前の予定が終わる前に出る必要があります');
      lines.push(...l.text);
    }
    first = false;
    lines.push('📍 ' + p.start + (p.end ? '–' + p.end : '') + ' ' + p.title + '（' + p.place + '）' + (p.memo ? '\n　📝 ' + p.memo : ''));
    prevPlace = p.place;
    prevEnd = atJ(p.date, p.end || p.start);
  }
  if (cfg.back && home && prevPlace !== home) {
    const last = list[list.length - 1];
    const key = [prevPlace, home, last.mode, prevEnd.toISOString()].join('|');
    const l = await leg({ from: prevPlace, to: home, mode: last.mode, departAt: prevEnd.toISOString() }, key, (data.backs || {})[date]);
    lines.push(...l.text);
    if (l.arr) lines.push('🏠 ' + hmJ(l.arr) + ' 帰着');
  }
  lines.push('──', '移動 合計 ' + dur(mins) + '／費用 合計 ' + money(total) + (unknown ? '＋α（運賃不明あり）' : ''));
  return lines.join('\n');
}

// ---- 出発前のお知らせ（Upstash QStash で時刻指定の予約）----
const cfgOf = data => Object.assign({ home: '', back: true, buffer: 10, kmpl: 15, gas: 170, remind: true, remindMin: 90 }, data.cfg || {});

async function firstDeparture(data, date) {
  const cfg = cfgOf(data), home = String(cfg.home || '').trim();
  const p = (data.plans || []).filter(x => x.date === date).sort((a, b) => a.start.localeCompare(b.start))[0];
  if (!p) return null;
  const arriveBy = new Date(atJ(p.date, p.start).getTime() - (cfg.buffer || 0) * 60000);
  if (!home || home === p.place) return { dep: arriveBy, plan: p };
  const key = [home, p.place, p.mode, arriveBy.toISOString()].join('|');
  const r = p.leg && p.leg.key === key && p.leg.route ? p.leg.route : await routeFor({ from: home, to: p.place, mode: p.mode, arriveBy: arriveBy.toISOString() });
  return { dep: r.depart ? new Date(r.depart) : new Date(arriveBy.getTime() - r.durationMin * 60000), plan: p };
}

const remindReady = () => !!(process.env.QSTASH_TOKEN && process.env.CRON_SECRET);

async function scheduleReminders(data) {
  const cfg = cfgOf(data);
  if (!remindReady() || cfg.remind === false) return null;
  const base = process.env.APP_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : '');
  if (!base) return null;
  const lead = Math.max(5, Number(cfg.remindMin) || 90);
  const today = todayJ(), tomorrow = new Date(Date.now() + JST + 86400000).toISOString().slice(0, 10);
  let next = null;
  for (const date of [today, tomorrow]) {
    let fd;
    try { fd = await firstDeparture(data, date); } catch (e) { continue; }
    if (!fd) continue;
    const at = Math.round((fd.dep.getTime() - lead * 60000) / 60000);
    if (at * 60000 <= Date.now() + 60000) continue;
    const dest = base.replace(/\/$/, '') + '/api/plan?remind=' + date + '&at=' + at;
    const r = await fetch((process.env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/$/, '') + '/v2/publish/' + dest, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.QSTASH_TOKEN,
        'Upstash-Not-Before': String(at * 60),
        'Upstash-Deduplication-Id': 'remind-' + date + '-' + at,
        'Upstash-Forward-Authorization': 'Bearer ' + process.env.CRON_SECRET,
        'Upstash-Retries': '2'
      }
    });
    if (!r.ok) throw new Error('QStash：HTTP ' + r.status);
    if (!next) next = { date, at: new Date(at * 60000).toISOString(), depart: fd.dep.toISOString() };
  }
  return next;
}

async function remind(date, at) {
  const data = await loadData();
  if (!data) return { sent: false, reason: 'no data' };
  const cfg = cfgOf(data);
  if (cfg.remind === false) return { sent: false, reason: 'off' };
  const fd = await firstDeparture(data, date);
  if (!fd) return { sent: false, reason: 'no plans' };
  const lead = Math.max(5, Number(cfg.remindMin) || 90);
  const now = Math.round((fd.dep.getTime() - lead * 60000) / 60000);
  // 予約したあとに予定が変わっていたら、この古いお知らせは送らない（新しい時刻のものが別に予約されている）
  if (Math.abs(now - at) > 2) return { sent: false, reason: 'changed' };
  const flag = 'atama:reminded:' + date;
  if (String(await kv(['GET', flag])) === String(at)) return { sent: false, reason: 'already sent' };
  await kv(['SET', flag, String(at), 'EX', '172800']);
  const text = await daySummary(data, date, '⏰ 出発の' + dur(lead) + '前です（' + hmJ(fd.dep) + ' 出発）\n' + dayLabel(date) + '「' + fd.plan.title + '」');
  await pushLine(text);
  return { sent: true };
}

async function morning() {
  const data = await loadData();
  if (!data) return { sent: false, reason: '保存された予定がありません' };
  try { await scheduleReminders(data); } catch (e) { /* 予約に失敗しても朝の送信は続ける */ }
  if (data.cfg && data.cfg.morning === false) return { sent: false, reason: '毎朝の送信はオフです' };
  const date = todayJ();
  const text = await daySummary(data, date);
  if (!text) return { sent: false, reason: '今日の予定はありません' };
  await pushLine(text);
  return { sent: true, date };
}

async function pushLine(text) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN, to = process.env.LINE_USER_ID;
  if (!token || !to) throw Object.assign(new Error('LINE の自動送信は未設定です（LINE_CHANNEL_ACCESS_TOKEN と LINE_USER_ID）。'), { status: 400 });
  const r = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ to, messages: [{ type: 'text', text: clip(text, 4900) }] })
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw Object.assign(new Error('LINE：' + clip(d.message || ('HTTP ' + r.status), 160)), { status: 502 });
  }
}

export default async function handler(req, res) {
  // Vercel Cron（毎朝）：CRON_SECRET を Authorization に付けて GET で呼ばれる
  // QStash（出発前のお知らせ）：予約した時刻に CRON_SECRET 付きで呼ばれる
  if (req.query && req.query.remind) {
    const secret = process.env.CRON_SECRET;
    if (!secret || req.headers.authorization !== 'Bearer ' + secret) return res.status(401).json({ error: 'unauthorized' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.query.remind)) return res.status(400).json({ error: 'bad date' });
    try { return res.status(200).json(await remind(req.query.remind, Number(req.query.at))); }
    catch (e) { return res.status(500).json({ error: e.message }); }
  }
  if (req.method === 'GET' && req.query && req.query.cron) {
    const secret = process.env.CRON_SECRET;
    if (!secret || req.headers.authorization !== 'Bearer ' + secret) return res.status(401).json({ error: 'unauthorized' });
    try { return res.status(200).json(await morning()); }
    catch (e) { return res.status(500).json({ error: e.message }); }
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const pass = process.env.APP_PASSWORD;
  if (pass && req.headers['x-app-password'] !== pass) return res.status(401).json({ error: '合言葉が違います' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  try {
    if (body.kind === 'config') {
      return res.status(200).json({
        maps: !!process.env.GOOGLE_MAPS_API_KEY,
        ai: !!process.env.GEMINI_API_KEY,
        line: !!(process.env.LINE_CHANNEL_ACCESS_TOKEN && process.env.LINE_USER_ID),
        store: !!(KV_URL() && KV_TOKEN()),
        cron: !!process.env.CRON_SECRET,
        remind: remindReady()
      });
    }
    if (body.kind === 'geo') {
      const g = await geocode(clip(body.name, 100));
      if (!g) return res.status(404).json({ error: 'その地域が見つかりませんでした。市区町村名（例：川口市）で入れてみてください。' });
      return res.status(200).json({ geo: g });
    }
    if (body.kind === 'weather') {
      const date = String(body.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'bad date' });
      const c = body.cfg || {};
      const w = await weatherFor({ wlat: c.wlat, wlon: c.wlon, wname: clip(c.wname, 60), warea: clip(c.warea, 100), home: clip(c.home, 200) }, date).catch(() => null);
      return res.status(200).json({ weather: w, lines: weatherLines(w) });
    }
    if (body.kind === 'load') {
      const data = await loadData();
      return res.status(200).json({ data: data || null });
    }
    if (body.kind === 'sync') {
      const d = body.data || {};
      const data = { updatedAt: Number(d.updatedAt) || Date.now(), plans: Array.isArray(d.plans) ? d.plans.slice(-500) : [], cfg: d.cfg || {}, backs: d.backs || {} };
      const json = JSON.stringify(data);
      if (json.length > 900000) return res.status(413).json({ error: '予定が多すぎて保存できません' });
      await kv(['SET', KV_KEY, json]);
      let reminder = null, reminderError = null;
      try { reminder = await scheduleReminders(data); } catch (e) { reminderError = e.message; }
      return res.status(200).json({ ok: true, reminder, reminderError });
    }
    if (body.kind === 'morning') {
      return res.status(200).json(await morning());
    }
    if (body.kind === 'line') {
      const text = String(body.text || '').trim();
      if (!text) return res.status(400).json({ error: '送る内容が空です' });
      await pushLine(text);
      return res.status(200).json({ ok: true });
    }
    // kind: 'route'
    const q = { from: clip(body.from), to: clip(body.to), mode: MODES[body.mode] ? body.mode : 'transit', arriveBy: body.arriveBy, departAt: body.departAt };
    if (!q.from || !q.to) return res.status(400).json({ error: '出発地と目的地を入れてください' });
    const mapsKey = process.env.GOOGLE_MAPS_API_KEY, aiKey = process.env.GEMINI_API_KEY;
    if (mapsKey) {
      try { return res.status(200).json({ route: await googleRoute(mapsKey, q) }); }
      catch (e) {
        // キーの設定ミスなどは目安に逃がさず、そのまま知らせる
        if (e.status !== 404 || !aiKey) throw e;
      }
    }
    if (!aiKey) return res.status(500).json({ error: 'GOOGLE_MAPS_API_KEY か GEMINI_API_KEY を設定してください。' });
    return res.status(200).json({ route: await geminiRoute(aiKey, q) });
  } catch (e) {
    return res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message || 'うまくいきませんでした' });
  }
}
