# あたまの整理帳

思いついたまま書いたメモを、Gemini が「要点・テーマ・次の一歩・問い」に清書する個人用ツール。
「予定と移動」タブでは、予定と場所を記録すると移動の経路・出発時刻・所要時間・費用を計算し、LINE に送れる。

## ファイル構成

```
index.html          画面（履歴はブラウザの localStorage に保存）
api/organize.js     Vercel の関数（メモの清書・しごと探し）
api/plan.js         Vercel の関数（移動の計算・LINE送信）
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

## 予定と移動（移動時間・費用の計算と LINE 送信）

予定（日付・時刻・場所・移動手段）は端末の localStorage に保存。前の予定の場所（最初は「いつもの出発地」）から次の予定まで、
「開始時刻 − 余裕（分）」に着くように経路を計算し、出発時刻・所要時間・費用を出す。最後の予定のあとの帰り道も計算できる。

| 移動手段 | 費用の出し方 |
|---|---|
| 電車・バス | Google の運賃（IC運賃の目安）。時刻表どおりの出発・到着時刻 |
| 車 | 高速料金（Google の推定）＋ ガソリン代（距離 ÷ 燃費 × 単価。設定で変更可） |
| 徒歩・自転車 | 0円 |

追加の環境変数（どれも任意）：

- `GOOGLE_MAPS_API_KEY`：Google Cloud で **Routes API** を有効にしたキー。未設定だと Gemini による「目安」で代用（運賃・時間の精度は下がる）
- `LINE_CHANNEL_ACCESS_TOKEN` と `LINE_USER_ID`：自分の LINE に自動で送るとき。
  LINE Developers で Messaging API チャネルを作り、「チャネルアクセストークン（長期）」と「あなたのユーザーID」を入れる。そのチャネルの公式アカウントを友だち追加しておく
- 何も設定しなくても「LINEで送る」ボタン（LINE の共有画面が開く）で送れる

### 毎朝 LINE に送る

毎朝6時台（日本時間）に、その日の予定・出発時刻・移動・費用を自分の LINE に送る。予定が無い日は送らない。

1. Vercel のプロジェクト → **Storage**（または Marketplace）→ **Upstash for Redis** を追加してプロジェクトにつなぐ（無料枠で足りる）。
   `KV_REST_API_URL` と `KV_REST_API_TOKEN` が自動で入る
2. 環境変数 `CRON_SECRET` に好きな長い文字列を入れる（毎朝の呼び出しが本物か確かめるため）
3. `LINE_CHANNEL_ACCESS_TOKEN` と `LINE_USER_ID` を入れる（上の手順）
4. 再デプロイ。画面の「出発地と計算の設定」で「今日の分を今すぐ試しに送る」を押して届けば完了

- 予定は端末に保存しつつ、変えるたびにサーバーにも自動で保存する。別の端末で開くと新しい方を読み込む
- 送る時刻は `vercel.json` の `schedule`（UTC の cron 式）で変えられる。`0 21 * * *` が日本時間6時。
  Vercel の無料プランでは1日1回まで、時刻は指定した1時間の中のどこかになる
- 送るのをやめたいときは、設定の「毎朝、その日の予定と移動をLINEに送る」を外す
