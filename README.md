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
