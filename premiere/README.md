# BGM広場(Premiere Pro パネル)

Humming Studio の BGM広場を Premiere Pro の中で使うための UXP パネル。曲を探して試聴し、選んだ場面(フル・オープニング・トーク用ループ・コーナー転換・エンディング)を再生ヘッドの位置に置く。

- 対象: Premiere Pro 26.3 以降(UXP)。開発・確認は 27.0
- 曲の一覧: `GET https://humming-studio.com/api/v1/bgm/public-catalog`(サインイン不要)
- 試聴・ダウンロード: `GET /bgm/file?...`(Accept: application/json で S3 の期限つき URL。IP ごとの回数制限はサイトと同じ)
- 置き方: プラグインのデータフォルダに保存 → プロジェクトの「BGM広場」ビンに読み込み → 再生ヘッドから曲の長さぶん空いている音声トラックに上書き。空きが無ければ新しい音声トラックを足す(既存のクリップは動かさない)

## 配布ファイルを作る

```bash
cd premiere/bgm-hiroba && zip -qr -X ../dist/com.tsunagibito.bgmhiroba.direct_premierepro.ccx . -x '.*'
```

- `.ccx` は中身を zip にした物(JS だけなので署名は要らない)
- 利用者は `.ccx` をダブルクリック → Creative Cloud が「マーケットプレイス以外の配布」の確認を出す → インストール → Premiere の ウィンドウ → UXP プラグイン → BGM広場
- コマンドで入れる(Mac): `"/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/macOS/UnifiedPluginInstallerAgent" --install <ccx>`
- 自社配布の ID は `com.tsunagibito.bgmhiroba.direct`。Adobe マーケットプレイスに出す時は、マーケットプレイスが発行する別の ID にする(Adobe の案内。同じ ID だと入れ替えで壊れる)

## 未確認

- 音声だけの素材を置く時の映像トラック番号(0 を渡している)と、空きが無い時に新しいトラックを足す動き(Adobe の資料に記載が無い)
- Windows での試聴(UXP の video 要素で mp3 が鳴らないという報告がある)
