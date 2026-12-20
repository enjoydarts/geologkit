# OnomondoからSORACOM AirへのSIM切り替え

この手順はThingy:91 XのGeoLogKit LTE-M端末用です。SORACOM Air JapanのAPNは `soracom.io`、認証方式はCHAP、ユーザー名とパスワードはどちらも `sora` です。ファームウェアはこの設定を適用し、Onomondoプロファイルでは以前のPAP/CHAP設定をクリアします。[SORACOM LTE-M接続ガイド](https://developers.soracom.io/en/start/connect/sony-spresense/)、[CHAP設定](https://developers.soracom.io/en/docs/air/chap-authentication/)

## SIM交換前

1. USB接続中に、現在のOnomondoプロファイルでGeoLogKitが送信を完了していることを確認します。
2. 次を実行し、端末の送信を停止します。コマンド応答 `GLT1:OK` を確認するまでは電源を切ったりSIMを交換したりしないでください。

   ```sh
   python3 scripts/provision-device.py --port /dev/cu.usbmodemXXXX --stop
   ```

   STOPは送信を止め、保存状態の `started=false` を記録します。現在のファームウェアは有効なSIM束縛情報を保持したまま待機します。

3. SIMをSORACOM Air Japanに交換します。SORACOM User ConsoleでSIMが利用可能な状態で、LTE-M接続が契約・カバレッジ上利用できることを確認します。接続時にReadyまたはStandby SIMはActiveになる場合があります。Inactive、Suspended、Terminatedなら先にConsoleで復旧してください。[接続診断](https://developers.soracom.io/en/docs/air/diagnostics/)

## USBで再登録

USBを再接続してから、現在のUSBシリアルポート名を確認します。信頼済みCAと `firmware/.env.production.local` を使い、既存の端末IDと認証トークンのままプロファイルだけSORACOMに指定します。

```sh
python3 scripts/provision-device.py \
  --config firmware/.env.production.local \
  --ca /path/to/trusted-root.pem \
  --profile soracom_air_jp \
  --dry-run
```

入力検証に成功したら、実際に設定して明示的にSTARTします。

```sh
python3 scripts/provision-device.py \
  --config firmware/.env.production.local \
  --ca /path/to/trusted-root.pem \
  --profile soracom_air_jp \
  --port /dev/cu.usbmodemXXXX \
  --start
```

`GLP1:OK`の段階では端末はまだSTOP状態です。実装済みv1.5のrebind手順では、同じ端末IDと保存済みmodem公開鍵を使って新SIM向けの候補束縛を記録します。USB登録後、既存Bearerで一度アップロードしてサーバーから鍵登録ACKを受け取ったら、新しいSIM束縛を永続化して初めて自動送信を再開します。ACK前に失敗した場合は旧束縛を残して停止状態を維持します。明示的STARTを含むCLIの応答 `GLS1:OK` に加えて、SORACOM LTE-M登録、GeoLogKit APIのHTTPS 200応答とレコードACKも確認してください。鍵の置換や削除は行いません。

バッテリーで起動し直し、USBなしでLTE送信とAPI ACKが継続することを確認します。成功後はSORACOM Air Japanの契約・データ使用量をConsoleで確認してください。

この切り替えはWeb/APIやD1変更を必要としません。SIM、APN、CHAP設定が対象です。認証失敗時は繰り返しSIMや鍵を変更せず、端末の状態とエラーコードを採取してください。

## 実機検証（2026-12-20 JST）

SORACOM Air plan-DのSIMで再登録し、LTE-Mのホーム網登録（PLMN 44010）、HTTPS 200、モデム鍵の再紐付けACK、nRF Cloudの測位支援成功を確認しました。USBを外して通常の電源OFF/ONを行った後も、USB再設定なしでLTE送信とモデム鍵認証が成功し、バッテリー駆動のHealth記録が本番D1に到着しました。実測値はRSRP −100 dBm、RSRQ −11 dB、SNR 3 dBでした。
