# あたまの整理帳

思いついたまま書いたメモを、Gemini が「要点・テーマ・次の一歩・問い」に清書する個人用ツール。

## ファイル構成

```
index.html          画面（履歴はブラウザの localStorage に保存）
api/organize.js     Vercel の関数（APIキーはここだけで使う）
package.json        ESM 指定のみ
```

## 公開手順

1. GitHub で新しいリポジトリを作り、上の3ファイルを同じ構成で置く（`api/organize.js` はファイル名に `api/` を含めて作成）
2. Vercel で「Add New → Project」からそのリポジトリを Import（Framework Preset は Other のまま）
3. Settings → Environment Variables に追加
   - `GEMINI_API_KEY`：Google AI Studio のキー（DmLog と同じキーで可）
   - `APP_PASSWORD`：好きな合言葉（URLを知った他人に無料枠を使われないため）
4. Deployments から Redeploy（環境変数は再デプロイ後に反映）
5. 初回に「清書する」を押すと合言葉欄が出るので入力。以後はその端末に記憶される

## モデルを変えたいとき

環境変数 `GEMINI_MODEL` にモデル名を入れて再デプロイ。未設定なら gemini-3.5-flash → gemini-flash-latest → gemini-2.5-flash の順に試す。
