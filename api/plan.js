// Vercel サーバーレス関数：予定の移動経路（所要時間・費用）を計算し、LINE に送る
// 必要な環境変数（Vercel > Settings > Environment Variables）
//   GOOGLE_MAPS_API_KEY       … Google Maps Platform のキー（Routes API を有効化）。未設定なら Gemini による目安で代用
//   GEMINI_API_KEY            … 上のキーが無いときの目安計算に使う（organize.js と同じキー）
//   LINE_CHANNEL_ACCESS_TOKEN … LINE Messaging API のチャネルアクセストークン（自動送信を使うとき）
//   LINE_USER_ID              … 送り先（自分）のユーザーID。LINE Developers のチャネル基本設定「あなたのユーザーID」
//   APP_PASSWORD              … 合言葉（organize.js と共通）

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
  steps.forEach(s => { if (s.mode !== 'TRANSIT') { s.text = (STEP_JA[s.mode] || '移動') + (s.m ? ' 約' + (s.m >= 1000 ? (s.m / 1000).toFixed(1) + 'km' : s.m + 'm') : ''); delete s.m; } });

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
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const pass = process.env.APP_PASSWORD;
  if (pass && req.headers['x-app-password'] !== pass) return res.status(401).json({ error: '合言葉が違います' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  try {
    if (body.kind === 'config') {
      return res.status(200).json({
        maps: !!process.env.GOOGLE_MAPS_API_KEY,
        ai: !!process.env.GEMINI_API_KEY,
        line: !!(process.env.LINE_CHANNEL_ACCESS_TOKEN && process.env.LINE_USER_ID)
      });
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
