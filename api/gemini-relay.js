// もぐログ（kirimi11/mogulog）専用：mindjob の GEMINI_API_KEY で Gemini を呼ぶ取り次ぎ口。
// 合言葉（環境変数 RELAY_SECRET）が合うときだけ、generateContent だけを Google に送る。
import crypto from 'node:crypto';

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const want = process.env.RELAY_SECRET || '';
  const got = String(req.headers['x-relay-secret'] || '');
  if (!want || want.length !== got.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const path = String(req.headers['x-gemini-path'] || '');
  if (!/^models\/gemini-[\w.-]+:generateContent$/.test(path)) return res.status(400).json({ error: 'bad path' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'GEMINI_API_KEY が設定されていません' });
  const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body,
  });
  res.status(r.status).setHeader('Content-Type', 'application/json');
  res.end(await r.text());
}
