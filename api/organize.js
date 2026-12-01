// Vercel サーバーレス関数：メモを Gemini に送って整理結果(JSON)を返す
// 必要な環境変数（Vercel > Settings > Environment Variables）
//   GEMINI_API_KEY  … Google AI Studio で発行したキー（必須）
//   APP_PASSWORD    … 合言葉（任意。設定すると他人に使われない）
//   GEMINI_MODEL    … モデル名（任意。未設定なら下の DEFAULT_MODELS を順に試し、全部ダメならキーで使えるモデルを自動で探す）

const DEFAULT_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3.5-flash-lite'];

// キーで使えるモデル一覧を Gemini に聞き、generateContent 対応の flash 系を新しい順に返す
async function discoverModels(key) {
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
    if (!r.ok) return [];
    const data = await r.json();
    return (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(n => /flash/.test(n) && !/(image|tts|audio|live|embedding|preview|exp)/.test(n))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  } catch (e) { return []; }
}

const MODES = {
  sort: '整理モード：内容をテーマごとにまとめ、事実と気持ちを分けて見える化する。',
  decide: '決断モード：選択肢を洗い出し、sections は選択肢ごとに「良い点／気になる点」を並べる。summary には今の本人の気持ちがどちらに傾いていそうかを、断定せずに書く。',
  dig: '深掘りモード：sections は短めにし、本人がまだ言語化できていない部分を引き出す questions を4つ、鋭く具体的に出す。'
};

function buildPrompt(input, mode, profile) {
  const who = profile
    ? '\nユーザーの考え方の傾向（本人が簡単な質問に答えた結果）：\n' + profile + '\nこの傾向に合わせて、まとめ方・言葉選び・actions と questions の数や粒度を調整する。ただし内容はメモに忠実に、傾向を本人に向けて説明しない。深掘りモードでは、傾向と逆側の視点からの問いも1つ混ぜる。\n'
    : '';
  return 'あなたは、人の頭の中を整理する聞き上手なアシスタントです。以下はユーザーが思いつくまま書いたメモです。\n' +
    (MODES[mode] || MODES.sort) + '\n' + who + '\n' +
    'ルール：\n' +
    '- ユーザーの言葉と意図に忠実に。書かれていない事実や数字を足さない。\n' +
    '- 説教や一般論は書かない。やさしく、具体的に。\n' +
    '- 日本語。points は1つ40字以内。sections は2〜5個。actions は今日〜今週できる小さな行動を0〜4個。questions は2〜4個。\n' +
    '- summary は「つまり何が起きているか」を1〜2文で。\n\n' +
    '次の形のJSONだけを出力：\n' +
    '{"title":"10字前後の題","summary":"…","sections":[{"heading":"…","points":["…"]}],"actions":["…"],"questions":["…"]}\n\n' +
    '--- メモ ---\n' + input;
}

function buildJobPrompt(job, profile) {
  return 'あなたは、高卒でアルバイト・フリーター経験のある人の「正社員就職」を手伝う、現実的で前向きなキャリア相談員です。\n' +
    (profile ? '本人の考え方の傾向（簡単な質問への回答から）：\n' + profile + '\nこの傾向に合う働き方を重視し、言葉選びも合わせる。傾向を本人に説明はしない。\n' : '') +
    '\n本人の情報：\n' +
    '- 住んでいる地域：' + (job.area || '未記入') + '\n' +
    '- バイト・仕事の経験：' + (job.exp || '未記入') + '\n' +
    '- 大事にしたい条件：' + (job.conds || '未記入') + '\n' +
    '- 気になっていること・メモ：' + (job.memo || '未記入') + '\n' +
    (job.talk ? '- チャットで聞いた内容：\n' + job.talk + '\n' : '') + '\n' +
    'ルール：\n' +
    '- 高卒・未経験から正社員で応募しやすい職種を中心に4〜6個提案する。実在の会社名、具体的な給料の数字、求人があると断言することは書かない。\n' +
    '- バイト経験から言える強みを、本人の言葉に沿って具体的に言い換える（盛りすぎない）。\n' +
    '- 職種ごとに、合いそうな理由・気をつけたい点・求人検索に使う短いキーワード（2〜3語、スペース区切り、「正社員」は入れない）を書く。\n' +
    '- next は今週できる就活の行動を3〜4個。\n' +
    '- 日本語。各項目は40字以内。説教しない。\n\n' +
    '次の形のJSONだけを出力：\n' +
    '{"title":"10字前後の題","summary":"1〜2文","must":["譲れない条件"],"flex":["妥協できそうな条件"],"strengths":["強み"],' +
    '"jobs":[{"name":"職種名","why":"合いそうな理由","watch":"気をつけたい点","keywords":"検索キーワード"}],"next":["行動"]}';
}

function buildChatPrompt(topic, messages, seed, profile) {
  const goal = topic === 'job'
    ? '目的：高卒でアルバイト経験のある本人が、正社員の就職先の候補を考えるための情報を集める。聞きたいこと：働きたい地域や通勤、これまでのバイト経験とそこで褒められたこと、好きな作業・苦手な作業、ゆずれない条件（休み・夜勤・給料など）、就職への不安。すでに分かったことは聞き直さない。'
    : '目的：本人のメモの、あいまいな点・本当の気持ち・決め手を一緒にはっきりさせる。メモに書いてあることは聞き直さない。';
  const log = (messages || []).map(m => (m.role === 'ai' ? 'あなた：' : '本人：') + m.text).join('\n');
  return 'あなたは、やさしくてテンポのいい聞き役です。チャットで1問ずつ質問します。\n' + goal + '\n' +
    (profile ? '本人の考え方の傾向：\n' + profile + '\n質問の聞き方をこれに合わせる（説明はしない）。\n' : '') +
    (seed ? '\n本人の最初のメモ：\n' + seed + '\n' : '') +
    '\nこれまでの会話：\n' + (log || '（まだなし）') + '\n\n' +
    'ルール：\n- 前の答えに短く一言反応してから、次の質問を1つだけ。全体で70字以内。\n- 答えやすい選択肢を2〜4個（各15字以内）。自由に書いてもいいことが伝わるように。\n- 本人の答えが5〜6個集まったら、または本人が「もういい」等と言ったら done を true にし、reply は「ありがとう、まとめますね」のような一言にする。\n- 説教しない。日本語。\n\n' +
    '次の形のJSONだけを出力：\n{"reply":"…","choices":["…"],"done":false}';
}

async function callGemini(model, key, prompt) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.6 }
    })
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

function parseJson(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no json');
  return JSON.parse(text.slice(a, b + 1));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'GEMINI_API_KEY が設定されていません' });

  const pass = process.env.APP_PASSWORD;
  if (pass && req.headers['x-app-password'] !== pass) {
    return res.status(401).json({ error: '合言葉が違います' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const profile = String(body.profile || '').slice(0, 800);
  let prompt;
  const clip = (v, n) => String(v || '').slice(0, n || 1500);
  if (body.kind === 'job') {
    const j = body.job || {};
    prompt = buildJobPrompt({ area: clip(j.area), exp: clip(j.exp), conds: clip(j.conds), memo: clip(j.memo), talk: clip(j.talk, 6000) }, profile);
  } else if (body.kind === 'chat') {
    const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(-30).map(m => ({ role: m.role === 'ai' ? 'ai' : 'me', text: clip(m.text, 600) }));
    prompt = buildChatPrompt(body.topic === 'job' ? 'job' : 'think', msgs, clip(body.seed, 4000), profile);
  } else {
    const input = String(body.input || '').trim().slice(0, 8000);
    if (!input) return res.status(400).json({ error: 'メモが空です' });
    prompt = buildPrompt(input, String(body.mode || 'sort'), profile);
  }

  let models = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : DEFAULT_MODELS.slice();
  const errors = [];
  let discovered = false;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      const { status, data } = await callGemini(model, key, prompt);
      const msg = (data.error && data.error.message) || '';
      if (status === 429) return res.status(429).json({ error: '無料枠の回数制限に達しました。少し待ってからどうぞ。' });
      if (status === 400 && /API key/i.test(msg)) return res.status(500).json({ error: 'Gemini のAPIキーが正しくありません。Vercel の GEMINI_API_KEY を確認してください。' });
      if (status === 403) return res.status(500).json({ error: 'このAPIキーでは Gemini API が使えません（' + msg.slice(0, 120) + '）' });
      if (status !== 200) {
        errors.push(model + '：' + (status === 404 ? '見つかりません' : status + ' ' + msg.slice(0, 80)));
        // 用意したモデルが全部ダメなら、キーで使えるモデルを調べて追加で試す
        if (i === models.length - 1 && !discovered && !process.env.GEMINI_MODEL) {
          discovered = true;
          const found = (await discoverModels(key)).filter(n => !models.includes(n)).slice(0, 3);
          models = models.concat(found);
        }
        continue;
      }
      const text = (((data.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '';
      const result = parseJson(text);
      return res.status(200).json({ result, model });
    } catch (e) {
      errors.push(model + '：結果を読み取れませんでした');
    }
  }
  return res.status(502).json({ error: '使えるモデルが見つかりませんでした。' + errors.join(' / ') });
}
