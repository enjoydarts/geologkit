# SORACOM Air 通信量モニター

## SORACOM側の準備

対象は日本カバレッジのSIMです。専用のSAMユーザーを作成し、通信量取得APIだけを許可します。SAMのデフォルト権限やアタッチされたロールにも追加の書き込み権限がないことを確認してください。対象回線を絞る場合は、次のように `pathVariable('sim_id')` を使います。複数回線は条件を `or` で連結できます。

```json
{
  "statements": [
    {
      "effect": "allow",
      "api": ["Stats:getAirStatsOfSim"],
      "condition": "pathVariable('sim_id') == 'REPLACE_WITH_TARGET_SIM_ID'"
    }
  ]
}
```

参照: [SAM パーミッション構文](https://users.soracom.io/ja-jp/docs/sam/permission/)、[API名一覧](https://users.soracom.io/ja-jp/docs/sam/permission-names/)。このSAMユーザーの認証キーIDと認証キーシークレットを発行します。SIM ID はコンソールの対象SIMで確認し、数値への変換を行わず文字列で設定します。

## 設定と回線の履歴

初期状態は `SORACOM_USAGE_ENABLED=false` です。この状態では定期処理は認証、取得、通知を行いません。Webの「SIM通信量」画面（`/sim-usage`）には無効状態が表示されます。以下はステージングの設定方法です。APIキー、SIM ID、回線設定はソース、通常の環境変数設定ファイル、ログ、MCP応答に含めず、Worker Secretsに登録します。

| 設定 | 内容 |
| --- | --- |
| `SORACOM_USAGE_ENABLED` | 初期値 `false`。ステージング検証時のみ `true` |
| `SORACOM_AUTH_KEY_ID` | SAMユーザーの認証キーID（Secret） |
| `SORACOM_AUTH_KEY` | SAMユーザーの認証キーシークレット（Secret） |
| `SORACOM_USAGE_CONFIG` | 下記JSON（Secret）。最大16回線、合計96割当 |
| `ALERT_FROM`, `ALERT_TO`, `EMAIL` | 既存のメール配信設定を使用 |

`SORACOM_USAGE_CONFIG` は、実際の端末ID、回線の開始・終了日時、対象月の契約情報に合わせて作成します。次のJSONは架空の値を使った例です。`binding_nonce` は新規回線ごとに `openssl rand -hex 32` で生成したランダム値に置き換えます。認証キーをローテーションしても、この値と `line_key` は維持してください。実在するSIM IDやノンスをGitに登録しないでください。

```json
{
  "lines": [
    {
      "line_key": "logger-line-a",
      "sim_id": "REPLACE-WITH-SIM-ID",
      "binding_nonce": "0000000000000000000000000000000000000000000000000000000000000000",
      "display_name": "D-500MB 回線 A",
      "assignments": [
        {"device_id": "00000000-0000-4000-8000-000000000001", "from_ms": 1796083200000, "to_ms": null}
      ],
      "plans": [
        {"month": "2026-12", "quota_mb": 500, "bytes_per_mb": null, "basic_fee_jpy": 385, "overage_unit_mb": null, "overage_unit_fee_jpy": null, "verified": false, "carry_forward": false}
      ]
    }
  ]
}
```

時刻はUTCのUnixミリ秒です。上例の開始は2026-12-01 00:00 UTC。SIM交換時は既存割当の `to_ms` を実際の終了時刻へ設定し、新しい回線に新しい `line_key` と `binding_nonce`、新しい `sim_id` を追加します。同日に交換した場合も、時間単位の割当境界を保持します。過去の割当の開始時刻や端末ID、閉じた終了時刻は変更できません。回線または端末の重複割当、所有者をまたぐ回線割当は拒否します。月間通信量・契約枠は回線の料金月全体で表示し、端末の割当と統計期間が一致しない日は測位あたりの値を保留します。D1には回線キー、外部IDを復元できない鍵付き照合値、安全な表示名と割当履歴を保持します。回線のSIM IDや認証キー、ノンスそのものはD1へ保存しません。過去のプランを無効化する場合は、その月の `verified` を `false` にします。

SORACOMの現行公開料金では日本カバレッジ plan-D D-500MB は月500MB込みで385円（税込）、超過後は500MBごとに110円（税込）です。実際の契約枠とコンソールの表示・請求換算の一致を対象SIMで確認した後に `bytes_per_mb`、`quota_mb`、`basic_fee_jpy`、`overage_unit_mb`、`overage_unit_fee_jpy` を設定し `verified: true` とします。超過料金の設定値は対で指定します。未確認時はバイト数を表示しても料金予測を行いません。

同じ回線で契約を継続する場合は、確認済みの月別プランに `carry_forward: true` を指定できます。UTC月替わり後の定期処理で、その月の明示設定がなければ直近の引き継ぎ対象プランを新規登録し、画面に引き継ぎ元の料金月を表示します。既定値は `false` です。契約変更・終了時は対象月の明示設定で置き換え、以降の引き継ぎを止める場合は新しい設定の `carry_forward` を `false` にします。既に記録した料金月の設定は明示更新で訂正できます。

月末予測は、更新が新しく完了日データがある場合に表示します。月初から欠損のない実績が揃えば通常予測を行います。過去の欠損がある場合は、直近の完了UTC日があるときに取得済み合計と残り期間の参考推計を表示します。欠損分は含みません。直近の完了日がない、または同期が遅れている場合は保留します。料金予測は確認済み基本料と、設定された超過単価による通信料の推計です。SORACOM請求額、他サービス料金、割引、クーポンは含みません。

参照: [SORACOM Air 料金](https://www.soracom.jp/services/air/)、[SORACOM Air Japanサービス契約約款](https://www.soracom.jp/files/terms/air_terms_ja-jp.pdf)。

参照: [SORACOM Air 料金](https://soracom.jp/services/air/)、[通信量のバイト換算についてのサポート文書](https://support.soracom.io/hc/en-us/articles/58765598752025-Why-Is-My-Soracom-Air-for-Cellular-Data-Usage-or-Bill-Higher-Than-Expected)。実回線の契約とコンソール照合は未実施です。

## API仕様と同期

2026-12-20に取得した[公式OpenAPI（20261105-234054版）](https://docs.soracom.io/assets/openapi/soracom-api.en.yaml)を確認しました。日本カバレッジの `https://jp.api.soracom.io/v1/auth` に認証キーを送信し、返された `apiKey` と `token` をそれぞれ `X-Soracom-API-Key`、`X-Soracom-Token` に設定します。`tokenTimeoutSeconds` は86400秒で要求し、有効期限の30秒前まで同じプロバイダーインスタンスで再利用します。401時は再認証1回、429/一時的な5xxやタイムアウトは最大2回再試行します。Retry-Afterが長い場合は指定された時刻まで回線別の次回同期を保留します。403は再試行しません。

`Stats:getAirStatsOfSim` は `GET /v1/stats/air/sims/{sim_id}`、`period=day`、`from` と `to` はUnix秒。公式定義では `to` が属するUTC日の末尾まで含みます。内部の半開区間 `[from,to)` から `floor((to-1ms)/1000)` へ変換します。応答は `date`、`unixtime`、速度クラス別 `dataTrafficStatsMap` を持つ配列で、この操作にページングパラメーターはありません。各内訳の上り・下りの整数バイトを加算し、明示総計と内訳の整合も検証します。欠落日や空の内訳を無通信と断定せず、値のない `missing` として保存します。進行中の日の統計対象末はこの日別応答からは確定できないため `null` の暫定値になります。完成UTC日では翌日00:00を対象末とします。履歴の取得可能期間は18か月です。

毎時10分（UTC）に既存のMCP日次集計Cronとは別に同期します。初回は当月、通常は当日と直前2日、日次照合時は前月から当月を取得します。障害時の未処理開始日を `pending_from_ms` に保持し、1回62日以内で再取得します。日別の再取得結果は置換し、取得が失敗した場合は前回成功の値を維持します。取得済み値のある日がレスポンスから欠落した場合も、その値を保ったまま欠損として表示します。同期成功時刻と統計対象末は別フィールドです。回線別の期限付きリースと更新時のトークン照合で、古い同期処理の上書きを防ぎます。

初回成功前の回線に限り、既存の15分ごとのCronでも未試行・一時的な通信障害・レート制限の再試行を行います。プロバイダーの再試行待機時刻を尊重し、初回成功後は毎時10分の通常同期に移行します。

月の境界はUTCです（日本時間毎月1日09:00）。日別もUTC00:00で区切ります。月末予測には月初から欠損のない実績と1完了日以上が必要です。現在日の対象末が既知なら残りの小数日を使い、未知なら完了日平均×月の日数を使用します。3完了日未満は参考、更新遅延または欠損時は予測を保留します。有効測位はGNSSの成功、座標・精度の妥当性、観測時刻を用いた既存の品質条件で数えます。再送は記録IDの一意性で排除します。暦日と回線割当期間、統計期間が一致しない場合は参考値を返しません。生記録がアーカイブ済みの場合は有効な日次集計を使い、情報不足なら `null` を返します。

[通信量取得ガイド](https://users.soracom.io/ja-jp/docs/air/view-data-usage/)、[UTC料金期間](https://users.soracom.io/ja-jp/guides/accounting/check-usage/)。

## ステージング・ローカル検証

1. ステージング用の独立したWorker設定、D1、メール設定を用意します。既存本番環境へは適用しません。
2. 既存Wranglerプロジェクトの対話的なSecret登録で、値をコマンドライン引数や履歴に残さず各値を登録します。例（ステージング用設定ファイルのパスに置換）。

   ```sh
   pnpm --filter @geologkit/api exec wrangler secret put SORACOM_AUTH_KEY_ID --config <staging-config>
   pnpm --filter @geologkit/api exec wrangler secret put SORACOM_AUTH_KEY --config <staging-config>
   pnpm --filter @geologkit/api exec wrangler secret put SORACOM_USAGE_CONFIG --config <staging-config>
   ```

3. マイグレーション0026をステージングのD1へ適用します。ローカルでは `pnpm --filter @geologkit/api exec wrangler d1 migrations apply geologkit-local --local` で新規・既存DBを検証できます。
4. ステージングの `SORACOM_USAGE_ENABLED` を `true` にして定期処理を実行します。ローカルで実サービスに接続せずテストするときは、`pnpm --filter @geologkit/api test` のモックを使用します。
5. ステージングのSORACOMコンソール「SIM管理 → 詳細 → 通信量履歴 → 1日ごと」で同じUTC完了日の上下別・合計を比較してください。月の枠と料金の換算を確認してから `verified` を有効にしてください。

ローカルのD1検証、Web画面、MCPの `get_sim_usage(device_id, month?, include_daily?)` で同じ集計サービスを利用します。端末の送信用トークンは所有者APIの認証に使用できません。公開共有からも取得できません。

## 障害と運用

- 「SIM通信量」画面（`/sim-usage`）は回線別、月間・日別に表示します。「更新遅延」は2時間を超えた状態です。「同期エラー」は直近の失敗分類を表示し、前回成功データを残します。統計対象末、最終成功・試行日時を区別します。
- ローカル・ステージングのバックフィルは内部 `line_key` とUTC開始ミリ秒を指定して `soracom_sync_state.pending_from_ms` を設定し、次回の定期同期で処理します。`cf d1 query` の変更前に `--dry-run` を使い、対象がステージングD1であることを確認してください。例のSQL: `UPDATE soracom_sync_state SET pending_from_ms=1796083200000 WHERE line_key='logger-line-a'`。
- 通知は確認済みの当月枠に対する実績80%、90%で発行します。最初から90%を超えた場合は90%だけを送信し、80%も処理済みにします。成功後の再上昇では送信しません。明示的な送信エラーは次回成功同期で再試行します。メールサービスが受付したあとにD1の記録が失敗した場合や処理が中断した場合は `claimed/uncertain` の状態を維持し、配信ログと照合してください。再送の判断は既存通知の配信状態を確認したうえで行います。
- 停止は `SORACOM_USAGE_ENABLED=false` とします。保存済み統計は保持されます。回線契約、SIM停止、速度変更、書き込み系SORACOM APIの権限は不要です。

この機能はローカルとモックで開発・検証しています。実際の回線認証情報、コンソールの通信量照合、本番デプロイはこの実装の範囲外です。

本番への反映を別途承認された場合は、Secretの登録後にGitHubの `production` environment変数 `GEOLOGKIT_SORACOM_USAGE_ENABLED` を `true` にすると、mainの自動デプロイで有効になります。未設定時は `false` です。既存の本番設定Secretに認証情報を混ぜず、Worker Secretsを使用してください。停止時は同じ変数を `false` にします。

## 本番照合スナップショット（2026-12-21 JST）

この時点で本番の有効な契約設定を確認しました。月間通信枠は500 MiB（524,288,000 bytes）、基本料金は385円、超過料金は500 MiB単位で110円、翌月への契約設定の引き継ぎは有効です。今回のSIMへの設定割り当ては2026-12-20 00:25:05 UTCに開始しています。SORACOM同期の最終成功は2026-12-21 07:10:59 UTCで、その確認時点にエラーはありませんでした。

12月の観測済み通信量は14,690,978 bytes（約13.99 MiB、枠の2.80%）です。SIM設定の割り当て後に完了したUTC日が1日だけで、割り当て前の19日分は欠測です。当日はプロバイダーの日別統計がまだ確定しておらず、統計対象末も未確定です。そのため、欠測期間を0 bytesとして扱わず、通常の月末予測はまだ出せません。

参考値として、現在の対象期間の観測ペースを使う `summarizeUsage` の参照予測は138,751,836 bytes（約132.32 MiB）、予測基本料金385円、予測超過料金0円です。1日分だけの部分データから算出した参考値であり、公式予測欄は履歴不足のため未確定です。SORACOMの請求書との金額照合は未実施です。
