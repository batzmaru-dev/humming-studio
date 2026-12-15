# Humming Studio プライバシーポリシー改訂のための事実の棚卸し

> **2026-12-02 追記**: BGM / SE の AI 生成は廃止が決まった(つなぐポータルの BGM カタログに置き換える)。本番には鍵が無く、生成 API は一度も動いていない。このため、ポリシー案からは「BGM・効果音の生成」の節と、送信先としての ElevenLabs・Stability AI を外した。以下の該当箇所は、調査時点の実装の記録として残す。


調査日: 2026-12-01 / 読み取りのみ(コード・設定・Vault・git は一切変更していない)

## 0. 調査対象と前提(先に読むこと)

- アプリ: `/Users/kawakami/Documents/GitHub/podblock`(`PodBlock/` 以下・`project.yml`・各 entitlements)。以下 `app:` と略記。
- サーバー兼サイト: `/Users/kawakami/Documents/GitHub/humming-studio-wt-wording`(`src/`・`scripts/`・`static/`・`package.json`・`vercel.json`)。以下 `srv:` と略記。
- `.env` 類は開いていない。環境変数は名前だけをコードから拾った。秘密の値は書き写していない。
- 表記: 【事実】=コードから確定 / 【推測】=コードのコメントや状況からの推定 / 【不明】=コードからは確定できない。

### 0-1. 重要: 指定の作業ツリーには「計測の受け口」が無い

- 【事実】アプリは計測を `https://humming-studio.com/api/v1/events` へ送る(`app:PodBlock/Analytics/AnalyticsUploader.swift:13`)。
- 【事実】指定された作業ツリー `humming-studio-wt-wording`(ブランチ `fix/transcription-wording`)には `src/routes/api/v1/events/` が**存在しない**。`app_events` テーブルの定義も無い(`srv:src/lib/server/store.ts:584-629`)。
- 【事実】同じリポジトリの本体チェックアウト `/Users/kawakami/Documents/GitHub/humming-studio`(ブランチ `main`)には `src/routes/api/v1/events/+server.ts`・`src/lib/server/insights.ts`・`src/routes/admin/`・`src/routes/api/v1/admin/insights/`・`src/lib/server/asc.ts` がある。逆に `main` 側には Stripe・解放コード・entitlements・`/mac-plans`・`/tokushoho` が無い。**2 つのブランチは互いに相手に無い機能を持っている。**
- 【不明】本番(humming-studio.com)にどちらが(あるいは両方を統合したものが)デプロイされているか。計測のサーバー側の記述(1 章)は `main` チェックアウトを読んだ結果であり、`main:` と明記した。**ポリシーを書く前に、本番に載っているコードを確定させる必要がある。**

---

## 1. 利用状況の計測(アプリ内製の計測)

### 1-1. 既定値・同意の取り方・オフにする場所
- 【事実】既定は **ON(オプトアウト式)**。UserDefaults キー `analyticsEnabled` が未設定なら `true` を返す(`app:PodBlock/Analytics/AnalyticsConsent.swift:7,17-22`)。
- 【事実】同意のチェックは求めていない。オンボーディング最終ページ(利用規約の同意画面)に説明文を表示するだけ(`app:PodBlock/App/OnboardingView.swift:174-178`、コメント「既定オン・いつでもオフ。同意チェックは求めない」)。同じ画面の必須チェックは「利用規約とプライバシーポリシーに同意します(必須)」(同 `:189`)。
- 【事実】**初回起動時、オンボーディングの説明を見る前に最初のイベントが記録・送信されうる。** `Analytics.start()` はアプリの `init()` で呼ばれ(`app:PodBlock/App/PodBlockApp.swift:34`)、`app_open` を記録して即 `flush()` する(`app:PodBlock/Analytics/Analytics.swift:161-165`)。この時点で同意状態は既定 ON。
- 【事実】オフにする場所は「マイページ」のカード内トグル「利用状況を送る」(`app:PodBlock/Hosting/MyPageView.swift:647-670`)。サインイン不要で表示される(サインアウト行だけがサインイン時限定、同 `:635-641`)。
- 【事実】OFF にすると未送信のキュー(メモリ+ `Application Support/Analytics/pending.jsonl`)を破棄する(`AnalyticsConsent.swift:25-28`、`app:PodBlock/Analytics/AnalyticsQueue.swift:70-76`)。OFF 操作の直前に `analytics_opt_out` を 1 件記録するが、直後の purge で捨てられる可能性が高い(`MyPageView.swift:665-669`)【推測: 送信が間に合うかはタイミング依存】。
- 【事実】**送信済みデータを消す導線は無い。** `AnalyticsConsent.resetIdentity()`(install ID の削除)は定義のみで、どこからも呼ばれていない(`AnalyticsConsent.swift:57-66`、呼び出し元は grep で 0 件)。サーバー側に削除 API も無い。
- 【事実】ATT ダイアログは出していない(IDFA/IDFV 不使用の方針。`AnalyticsConsent.swift:8-9`)。

### 1-2. install ID の作り方
- 【事実】`UUID().uuidString.lowercased()` をランダム生成し、Keychain(service `com.tsunagibito.PodBlock.analytics` / account `install-id`、`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`)に保存(`AnalyticsConsent.swift:39-80`)。
- 【事実】Keychain 保存のため**アプリを削除・再インストールしても同じ ID が残る**(コメント `:44`「再インストールしても変わらない」)。他端末へは同期しない。

### 1-3. 送る項目(全イベント共通)
`app:PodBlock/Analytics/Analytics.swift:31-51,198-231`
- 【事実】`name` / `ts`(端末時計)/ `install_id` / `session_id`(起動ごとのランダム UUID、30 分以上バックグラウンドで更新 `:174-176`)/ `seq` / `app_version` / `build` / `platform`(ios・mac・catalyst)/ `device_class`(phone・pad・mac・other。型番は送らない)/ `os_major` / `locale`(`Locale.current.identifier`)/ `plan`(free・pro・unlock・staff・code_unlock・code_pro。`app:PodBlock/Store/ProStore.swift:161,201,414-417`)/ `props`。
- 【事実】**サインイン済みなら `Authorization: Bearer <セッショントークン>` を付けて送る**(`AnalyticsUploader.swift:57-59`)。→ サーバー側でアカウントと結び付く(1-5 参照)。「完全な匿名」とは言い切れない。

### 1-4. イベントの種類と props(grep で確認できた全件)
| イベント | props | 根拠 |
|---|---|---|
| `app_open` / `app_background` | なし | `Analytics.swift:161-171` |
| `screen_view` | `screen`, `from`(タブ名・mypage・sticker_studio・editor) | `app:PodBlock/App/AppHomeView.swift:95-104` |
| `record_start` | `channels`, `sample_rate`, `monitoring` | `app:PodBlock/Audio/RecordingEngine.swift:686-690` |
| `record_stop` | `duration_s`, `paused_s`, `channels`, `write_healthy` | 同 `:747-752` |
| `transcribe_complete` | `audio_s`, `elapsed_s`, `block_count`, `language`, `engine` | `app:PodBlock/Transcription/TranscriptionService.swift:271-277` |
| `block_delete` | `action`, `kind`, `duration_s`, `method`, `count` | `app:PodBlock/UI/BlockListView.swift:575-581,609-615`、`UI/ProjectView.swift:653-659` |
| `export_complete` | `kind`, `format`, `elapsed_s`, `final_s` | `Analytics.swift:128-141`、`UI/TransportBar.swift:956,1164` |
| `project_snapshot` | 下記 | `app:PodBlock/Analytics/ProjectSnapshot.swift:169-202` |
| `publish_complete` | `chapter_count`, `has_transcript`, `duration_s`, `mb` | `Analytics.swift:148-156`、`Hosting/HostingStore.swift:344-346` |
| `paywall_show` | `source`, `has_full_access` | `app:PodBlock/Store/PaywallView.swift:170-171` |
| `purchase_start/complete/cancel/pending` | `product`(商品 ID) | `ProStore.swift:437-450` |
| `error` | `kind`(publish・purchase), `code`, `context`(hosting・商品 ID)。エラー本文は送らない | `Analytics.swift:114-119`、`HostingStore.swift:357,361`、`ProStore.swift:456` |
| `analytics_opt_in` / `analytics_opt_out` | なし | `MyPageView.swift:667-669` |

- 【事実】`project_snapshot` の中身: `trigger`, `project_ref`, `source_s`, `final_s`, `cut_ratio`, `block_total`, `block_deleted`, `deleted_speech_s`, `deleted_silence_s`, `speaker_count`, `track_count`, `mic_count`, `track_kinds`, `sample_rate`, `language`, `group_count`, `planned_topic_count`, `planned_topic_done`, `bgm_count`, `se_count`, `normalize_loudness`, `video_track_count`, `marker_<kind>`, `video_aspect`, `has_telop`, `edit_sessions`, `edit_minutes`。本文・番組名・話者名は入れていない。
- 【事実】`project_ref` は `SHA256("<install_id>|<プロジェクト名>")` の先頭 8 バイト(16 進 16 桁)。プロジェクト名そのものは送らない(`ProjectSnapshot.swift:209-213`)。
- 【事実】送信の仕組み: 20 件たまるか起動・バックグラウンド移行時に最大 100 件ずつ POST、失敗時は 30 秒〜32 分のバックオフ、端末内保持は最大 500 件(`AnalyticsQueue.swift:14-18`、`AnalyticsUploader.swift:82-96`)。

### 1-5. 送信先とサーバー側の保存(`main` チェックアウトの記述。0-1 参照)
- 【事実】送信先 URL: `https://humming-studio.com/api/v1/events`(`AnalyticsUploader.swift:13`)。
- 【事実】`main:src/routes/api/v1/events/+server.ts`: 認証は任意。Bearer があれば `sha256(SESSION_SECRET + ":" + Apple の sub)` の先頭 32 桁を `user_ref` として保存し、生の sub は保存しない(`:52-58,60-72,148`)。props は浅い 1 階層・キー 40 個・文字列 200 字までに切り詰め(`:86-106`)。
- 【事実】**IP アドレス・User-Agent はアプリのコードでは保存していない。** 該当ハンドラは `request.headers` から `authorization` しか読まず、`app_events` に IP/UA の列が無い(`main:.../events/+server.ts:15-17,108-175`、`main:src/lib/server/store.ts:686-703`)。
- 【不明】ホスティング基盤(Vercel)側のアクセスログに IP が残るか・保存期間。コードからは確認できない。
- 【事実】保存先: Postgres の `app_events` テーブル(列: `install_id`, `user_ref`, `session_id`, `seq`, `name`, `ts`, `server_ts`, `app_version`, `build`, `platform`, `device_class`, `os_major`, `locale`, `plan`, `props`)。DB ドライバは `@neondatabase/serverless`(Neon)(`main:store.ts:686-711`)。
- 【事実】**保存期間の定めは無い。** `app_events` を削除・期限切れにするコード/クーロンは見つからない(`vercel.json` のクーロンは `live-sweep` のみ)。
- 【事実】集計は管理者トークン保護の `GET /api/v1/admin/insights`(`main:src/routes/api/v1/admin/insights/+server.ts`)。DAU/WAU/MAU・新規・継続率・プラン別などを install_id 単位で集計(`main:src/lib/server/insights.ts`)。

### 1-6. Web サイト側の計測(アプリとは別)
- 【事実】サイト全ページで Vercel Web Analytics を読み込んでいる(`srv:src/routes/+layout.svelte:3,7-8`、依存 `@vercel/analytics`)。
- 【事実】サイトは Google Fonts を読み込む(`srv:src/app.html:8-13`)。閲覧者のブラウザから `fonts.googleapis.com` / `fonts.gstatic.com` へ通信が発生する。
- 【事実】`google-site-verification` メタタグあり(`srv:src/app.html:7`)。Search Console の所有確認用で、それ自体は閲覧者データを送らない。

---

## 2. クラウド文字起こし

- 【事実】流れ: アプリが音声を 10 分ごとの M4A(AAC)に書き出す → Vercel Blob に `audio/<UUID>.m4a` として**公開アクセス(`x-vercel-blob-access: public`)**でアップロード → `POST /api/v1/ai/transcribe` に Blob の URL を渡す → サーバーが取得して OpenAI へ転送(`app:PodBlock/Transcription/CloudTranscriber.swift:4-5,10,44-56`、`app:PodBlock/Hosting/HostingAPI.swift:560-565,592-598`)。
- 【事実】外部事業者: **OpenAI**。`https://api.openai.com/v1/audio/transcriptions`、モデルは `whisper-1`(既定・タイムスタンプ付き)または `gpt-4o-mini-transcribe`、環境変数 `OPENAI_API_KEY`(`srv:src/routes/api/v1/ai/transcribe/+server.ts:73-92`)。送るのは音声ファイル・モデル名・言語コード。
- 【事実】アップロード先の Blob: `https://vercel.com/api/blob/`(`HostingAPI.swift:102`)、公開 URL は `*.public.blob.vercel-storage.com`(`transcribe/+server.ts:47`)。事業者は **Vercel(Vercel Blob)**。URL はランダムサフィックス付き(`srv:src/routes/api/v1/upload/+server.ts:54`)だが、URL を知っていれば誰でも取得できる状態で一時的に置かれる。
- 【事実】サーバーは文字起こし結果(本文)を DB に保存しない。応答としてアプリに返すだけ(`transcribe/+server.ts:101-119`)。保存するのは使用秒数のみ(`ai_usage` テーブル: `sub`, `month`, `seconds`。`store.ts:315-324,598-603`)。
- 【事実】音声チャンクは**成功時のみ**、OpenAI の応答を受けた直後にベストエフォートで削除(`del(body.audioURL).catch(() => {})`、`transcribe/+server.ts:103-104`)。
- 【事実】**失敗時(OpenAI エラー・月間上限超過・Pro 検証失敗・25MB 超過など)は削除コードに到達せず、チャンクが Blob に残る**(`transcribe/+server.ts:54-100` の各 `throw` は `:104` より前)。残ったチャンクを掃除する処理は見つからない。
- 【不明】OpenAI 側での保持期間・学習利用の有無(契約・API 設定の問題で、コードからは確認できない)。
- 【事実】利用できる人: サインイン必須+ Pro(App Store の Pro サブスクの JWS、またはアカウントに紐づく Pro[別端末の App Store 購入・Stripe 月額]、または Pro の解放コード)。月 360 分まで(`transcribe/+server.ts:30,51-63`、`srv:src/lib/server/pro.ts:27-43`、`store.ts:146`)。`AI_FREE_SUBS` に入った sub は検証を素通り(審査・動作確認用。`transcribe/+server.ts:52-54`)。
- 【事実】**起動のしかたが 2 通りある。**
  - 手動: 「文字起こしの方法」ダイアログで「クラウドで文字起こし(高精度・外部送信)」を選ぶ。ダイアログ文言に「Humming Studio のサーバー経由で外部のAI(OpenAI)へ送信され、処理後に削除」とある(`app:PodBlock/UI/TransportBar.swift:333-341,581-598`)。
  - **自動: Pro かつサインイン済みなら、音声があって未文字起こしのプロジェクトを開いた時点で、確認なしにクラウド(OpenAI)を使う**(`app:PodBlock/UI/ProjectView.swift:938-967`、コメント「Pro 加入者かつサインイン済みなら、端末に負荷をかけないクラウド(OpenAI)を使う」)。収録終了直後の自動実行は「端末内が使えなければクラウド」(同 `:193-201`)。
- 【事実】クラウドを使わない場合の文字起こしは端末内: 収録後は Apple の SpeechAnalyzer(iOS/iPadOS/macOS 26 以降)、収録中のライブ文字起こしは WhisperKit(`app:PodBlock/Transcription/TranscriptionService.swift:26-33,244,334-355`)。

---

## 3. AI を使う機能でサーバーや第三者に送るもの

### 3-1. トピック抽出・カット指示の検出(文字起こし本文を送る)
- 【事実】端末内優先: Apple の FoundationModels(Apple Intelligence)が使える端末では端末内で処理(`app:PodBlock/Transcription/TopicExtractor.swift:45-57`、`CutDetector.swift:39-57`)。
- 【事実】**使えない端末でサインイン済みの場合はクラウドへフォールバックする。** 削除されていない発話ブロックの**文字起こし本文(最大 500 ブロック)**を `POST /api/v1/ai/topics`・`/api/v1/ai/cuts` に送る(`app:PodBlock/UI/TransportBar.swift:628-664`、`HostingAPI.swift:361-393`)。
- 【事実】このフォールバックは**文字起こし後の自動パイプラインでも確認なしに走る**(`app:PodBlock/UI/ProjectView.swift:1080-1101,1205-1240`)。
- 【事実】外部事業者: **Anthropic**。`https://api.anthropic.com/v1/messages`、モデル `claude-haiku-4-5-20251001`、環境変数 `ANTHROPIC_API_KEY`(`srv:src/routes/api/v1/ai/topics/+server.ts:43-64`、`srv:src/routes/api/v1/ai/cuts/+server.ts:45-78`)。
- 【事実】サーバーは本文も結果も DB に保存しない(応答するだけ)。Pro 検証あり(`topics/+server.ts:30-35`、`cuts/+server.ts:32-37`)。
- 【不明】Anthropic 側での保持期間。

### 3-2. トピック(トークテーマ)の提案
- 【事実】端末内優先(`app:PodBlock/Transcription/TopicPlanner.swift:48-91`)。非対応端末でサインイン済みなら `POST /api/v1/ai/plan` に、利用者が入力した**番組テーマ(最大 2000 字)と既存の見出し(最大 30 件)**を送る(`app:PodBlock/UI/RecordingStartWizard.swift:415-426`、`UI/TopicPlannerPanel.swift:617-626`、`srv:src/routes/api/v1/ai/plan/+server.ts:35-39`)。
- 【事実】外部事業者: **Anthropic**(同上のエンドポイント・モデル。`plan/+server.ts:45-72`)。保存なし。Pro 限定。

### 3-3. 端末内だけで完結する AI(外部送信なし)
- 【事実】ショーノート(要約)生成: FoundationModels のみ。クラウド版の呼び出しは無い(`app:PodBlock/Transcription/ShowNotesGenerator.swift:60-88`)。
- 【事実】キーフレーズ抽出・話題の消化判定: FoundationModels のみ(`TopicPlanner.swift:109-152`)。
- 【事実】ショート候補の抽出: ローカル計算のみ(`app:PodBlock/Models/ShortsFinder.swift`、import は Foundation だけ)。
- 【事実】「タイトル案」を生成してサーバーに送る機能は見つからなかった(`aiTitle` 等の API なし)。
- 【不明】Apple Intelligence が Apple の Private Cloud Compute を使うかどうかは OS 側の挙動で、アプリのコードからは確認できない。

### 3-4. BGM / 効果音(SE)の生成(ステッカースタジオ)
- 【事実】送るもの: 利用者が入力した**生成プロンプト(最大 500 字)**・種別・秒数・StoreKit の購入証明(JWS)(`app:PodBlock/Sticker/StickerStudio.swift:364-376`、`HostingAPI.swift:416-424`、`srv:src/routes/api/v1/ai/generate-audio/+server.ts:37-48`)。音声は送らない。
- 【事実】外部事業者: SE は **ElevenLabs**(`https://api.elevenlabs.io/v1/sound-generation`、`ELEVENLABS_API_KEY`)、BGM は **Stability AI**(`https://api.stability.ai/v2beta/audio/stable-audio-2/text-to-audio`、`STABILITY_API_KEY`)(`generate-audio/+server.ts:119-166`)。渡るのはプロンプトと秒数。
- 【事実】生成物は Vercel Blob に `gen-audio/<kind>-<時刻>.mp3`(公開・ランダムサフィックス)で保存し URL を返す(`generate-audio/+server.ts:87-94`)。**削除するコードは無い**(無期限に残る)。
- 【事実】サーバーが保存するもの: 月ごとの生成回数(`audio_gen_usage`: `sub`, `month`, `count`)と、無料お試し使用済みフラグ(`users.doc.freeAudioGenUsed`)(`store.ts:339-358,604-609`、`generate-audio/+server.ts:98-103`)。プロンプトは DB に保存しない。
- 【事実】利用できる人: サインイン必須。Pro は月 5 回、未加入は生涯 1 回の無料お試し(`generate-audio/+server.ts:56-77`、`store.ts:148-150`)。
- 【事実】ステッカーの声の録音・ミックスは端末内(`StickerStudio.swift:254-306,67-141`)。

### 3-5. 「声を守る」ボイスプロファイル
- 【事実】声の周波数ビンごとの重み(数値配列、最大 2048 要素)と名前を、**サインイン済みなら自動で**サーバーへ保存・取得する(`app:PodBlock/Audio/VoiceProfile.swift:16-20,60-88`、`HostingAPI.swift:307-317`)。
- 【事実】保存先: `users.doc.voiceProfiles`(最大 20 件。`srv:src/routes/api/v1/me/voices/+server.ts:20-41`、`store.ts:85-90,113`)。第三者には渡していない。
- 【推測】声の特徴量にあたるため、ポリシーで言及する価値がある項目(音声そのものではない)。

---

## 4. サインイン(Sign in with Apple)と保存するアカウント情報

- 【事実】iOS/iPadOS: `SignInWithAppleButton`、`requestedScopes = []`(**氏名もメールも要求していない**)(`app:PodBlock/Hosting/HostingPanel.swift:173-180`)。
- 【事実】Mac 直接配布版: Web 版 Sign in with Apple を `ASWebAuthenticationSession` で開く。`scope` は空文字(`app:PodBlock/Hosting/AppleWebSignIn.swift:30-43`)。`https://appleid.apple.com/auth/authorize` → `https://humming-studio.com/api/v1/auth/apple/callback` → `podblock://auth-callback?identityToken=...` へリレー(`srv:src/routes/api/v1/auth/apple/callback/+server.ts:18-37`)。id_token は URL フラグメントで戻るためサーバーには送られない(同コメント `:11-16`)。
- 【事実】アプリ → サーバー: Apple の `identityToken` を `POST /api/v1/auth/apple`(`HostingAPI.swift:280-285`)。
- 【事実】サーバーは Apple の公開鍵(`https://appleid.apple.com/auth/keys`)で検証し、`sub` と(トークンに含まれていれば)`email` を読み取る(`srv:src/lib/server/apple.ts:13-27`)。**しかし保存するのは `sub` だけで、`email` はどこにも保存していない**(`srv:src/routes/api/v1/auth/apple/+server.ts:21-23`、`store.ts:105-116,241-249`)。
- 【事実】`users` テーブルに入るもの: `sub`(Apple の利用者識別子)、`createdAt`、`storageUsed`、`shows`(slug 一覧)、`freeAudioGenUsed`、`voiceProfiles`、`broadcaster`(生放送のオンエア名・審査状態・ガイドライン同意時刻など)(`store.ts:92-116`)。
- 【事実】セッション: サーバーが HS256 の JWT(有効 90 日、`SESSION_SECRET`)を発行(`srv:src/lib/server/session.ts:15-23`)。アプリは Keychain(service `com.tsunagibito.PodBlock.hosting`)に保存(`HostingAPI.swift:806-844`)。サインアウトで端末から削除(`HostingStore.swift:66-72`)。
- 【事実】**メールアドレスが保存されるのは、利用者が番組情報エディタで「連絡先メール」を自分で入力した場合だけ**(`ownerEmail`。`app:PodBlock/Hosting/ShowDashboardView.swift:579`、`srv:src/routes/api/v1/shows/[slug]/+server.ts:47-57`)。これは RSS の `<itunes:email>` と `<podcast:locked owner=...>` として**インターネットに公開**され(`srv:src/lib/server/rss.ts:87-94`)、Castopod にも `owner_email` として渡る(6 章)。
- 【事実】メール送信の実装は無い(Resend・SendGrid・SMTP 等の依存・呼び出しは `src`・`scripts`・`package.json` に無い)。「重要なお知らせの送付」を行う仕組みはコード上存在しない。

---

## 5. 課金

### 5-1. App Store(StoreKit 2)
- 【事実】購入処理は StoreKit(Apple)。カード情報はアプリ・サーバーとも扱わない(`app:PodBlock/Store/ProStore.swift:431-458`)。
- 【事実】**購入証明(StoreKit 2 の `jwsRepresentation`)をサーバーへ送っている。**
  - クラウド AI・生放送予約の各リクエストに `transactionJWS` として同梱(`HostingAPI.swift:347-424,677-683`、`ProStore.swift:462-470`)。サーバーは検証するだけで保存しない(`srv:src/lib/server/appstore.ts:34-77`)。
  - サインイン済みの App Store 版は、起動時・サインイン直後・購入直後・前面復帰時に、現在の権利の JWS(最大 10 件)を `POST /api/v1/entitlements/appstore` へ送る(`ProStore.swift:310-332`、`HostingAPI.swift:254-257`)。
- 【事実】サーバーが保存するもの(`entitlements` テーブル): `source`(appstore/stripe)、`ref`(App Store は `originalTransactionId`)、`sub`、`plan`、`expires_at`、`revoked_at`、`customer_id`、`detail`、作成・更新時刻(`srv:src/lib/server/entitlements.ts:19-35`、`srv:src/routes/api/v1/entitlements/appstore/+server.ts:54-62`)。サンドボックス購入は登録しない(同 `:47-53`)。
- 【事実】App Store サーバー通知 V2 を受ける Webhook がある(`POST /api/v1/webhooks/appstore`)。Apple 署名を検証し、登録済みの購入の期限・返金状態を更新(`srv:src/routes/api/v1/webhooks/appstore/+server.ts:17-41`)。
- 【事実】検証用に Apple のルート証明書を `https://www.apple.com/certificateauthority/AppleRootCA-G3.cer` から取得(`appstore.ts:11,24-31`)。利用者データは送らない。
- 【事実】現行ポリシーの「App Store Server API を通じて確認」に相当する **App Store Server API の呼び出しはこの作業ツリーには無い**(あるのは JWS の署名検証と通知の受信)。`main` には App Store Connect API(`api.appstoreconnect.apple.com`)を呼ぶ `asc.ts` があるが、これは運営の売上・分析用【推測】で別物。

### 5-2. Mac 直接配布版の Stripe
- 【事実】月額(Pro 月額 600 円): アプリが `POST /api/v1/billing/checkout` → サーバーが Stripe Checkout セッションを作り URL を返す → 利用者はブラウザの Stripe ページで支払う(`ProStore.swift:336-352`、`srv:src/routes/api/v1/billing/checkout/+server.ts:23-49`)。
- 【事実】Stripe に渡すもの: `client_reference_id` と `metadata.sub` に **Apple の利用者識別子(sub)**、プラン名、戻り先 URL(`checkout/+server.ts:38-47`)。事業者は **Stripe**(`https://api.stripe.com/v1`、`STRIPE_SECRET_KEY`・`STRIPE_WEBHOOK_SECRET`。`srv:src/lib/server/stripe.ts:38-58`)。
- 【事実】サーバーが保存するもの: Stripe のサブスクリプション ID(`ref`)、**Stripe 顧客 ID(`customer_id`)**、期限、状態(`srv:src/routes/api/v1/webhooks/stripe/+server.ts:76-93`)。カード情報・氏名・メール・住所はサーバーに保存していない(Webhook から読み取っていない)。
- 【事実】Stripe 上に残る情報(メール・カード等)は Stripe が保持する【事実: 決済は Stripe のホスト画面】。当社は Stripe ダッシュボードで閲覧できる【推測】。
- 【事実】契約管理は Stripe の顧客ポータル(`POST /api/v1/billing/portal`。`srv:src/routes/api/v1/billing/portal/+server.ts`)。
- 【事実】申込み完了時に Slack へ「Mac の Pro 月額の申込みがありました(サブスクリプション ID)」を通知(`webhooks/stripe/+server.ts:50`、`SLACK_WEBHOOK_URL`)。
- 【事実】解放コード(買い切り Unlock 3,000 円・Pro 1 年 6,000 円)はサイトの `/mac-plans` から Stripe の決済リンク(`buy.stripe.com/...`)で販売(`srv:src/lib/macPlans.ts:21-48`)。決済リンクは `customer_creation: 'always'`(`srv:scripts/stripe-setup-mac-plans.mjs:143-153`)。
- 【推測】コードの発行と購入者への送付は運営の手作業(管理 API `issue` の `note` に「誰に・なぜ」を必須入力。`srv:src/routes/api/v1/admin/unlock-codes/+server.ts:37-41`)。購入者のメールは Stripe 側で取得し、コード送付に使っていると考えられるが、送付手段はコードに無い。

### 5-3. 解放コード
- 【事実】アプリ → サーバー: `POST /api/v1/unlock/redeem` に `code` と `deviceId`、サインイン済みならセッショントークン(`HostingAPI.swift:153-159`)。起動時とサインイン直後に再検証で自動送信(`ProStore.swift:232-236`)。
- 【事実】`deviceId` はアプリが初回に作るランダム UUID で、Keychain(service `com.tsunagibito.PodBlock.license`)に保存。機種や個人を表す情報は含まない(`ProStore.swift:537-556`)。計測の install ID とは別の値。
- 【事実】サーバーが保存するもの(`unlock_codes`): コードの SHA-256(平文は保存しない)、末尾 4 文字、プラン、`note`(運営のメモ=誰に発行したか)、`device_id`、`sub`、`redeemed_at`、`last_seen_at`、`revoked_at`、`blocked_device_id`、`valid_days`、`expires_at`(`srv:src/lib/server/unlockCodes.ts:29-49,139-157`)。
- 【事実】App Store 版では解放コードの仕組みを読み込まない(`ProStore.swift:62-64,142-151`)。
- 【事実】社内配布パス(合言葉)は端末内で SHA256 照合するだけで、サーバーへ送らない(`ProStore.swift:157-161,488-516`)。

---

## 6. ホスティング・公開

### 6-1. アップロードされるもの(利用者が公開操作をしたとき)
- 【事実】音声ファイル(`audio/<UUID>.<ext>`、1 話 500MB まで)、アートワーク(`artwork/…`、JPEG/PNG 10MB まで)、文字起こし(`transcript/<UUID>.vtt`、5MB まで。**文字起こしがあれば自動で一緒にアップロードされ RSS に載る**)(`HostingStore.swift:316-340`、`srv:src/routes/api/v1/upload/+server.ts:30-56`)。
- 【事実】保存先: **Vercel Blob**(公開アクセス)。アプリから Vercel へ直接 PUT(`HostingAPI.swift:559-613`)。
- 【事実】番組情報: slug、タイトル、説明、発信者名、カテゴリ、言語、explicit、アートワーク URL、連絡先メール(任意)、ラジオ経済掲載フラグ(`srv:src/routes/api/v1/shows/+server.ts:19-33`、`shows/[slug]/+server.ts:47-59`)。
- 【事実】エピソード情報: タイトル、ショーノート、音声 URL、サイズ、尺、MIME、公開日時、チャプター、文字起こし URL(`srv:src/routes/api/v1/shows/[slug]/episodes/+server.ts:50-70`)。
- 【事実】DB: Postgres(**Neon**。`@neondatabase/serverless`、`DATABASE_URL`)。`users`・`shows`(JSONB)・`invites`・`ai_usage`・`audio_gen_usage`・`live_reservations`・`entitlements`・`unlock_codes`(`store.ts:584-629`、`entitlements.ts:19-35`、`unlockCodes.ts:29-49`)。
- 【事実】サーバー実行基盤: **Vercel**(`@sveltejs/adapter-vercel`、`vercel.json` のクーロン)。

### 6-2. 公開のされ方
- 【事実】RSS: `https://humming-studio.com/feed/<slug>.xml`(認証なし・公開。`srv:src/routes/feed/[slug].xml/+server.ts`)。音声 URL、文字起こし URL、チャプター、連絡先メール(設定時)を含む(`rss.ts:58-94`)。
- 【事実】公開ディレクトリ API `GET /api/v1/directory`(認証なし)が、ラジオ経済掲載オンの番組の slug・タイトル・説明・発信者名・アートワーク・話数・フィード URL を返す(`srv:src/routes/api/v1/directory/+server.ts`)。

### 6-3. Castopod / radio-keizai.com への連携
- 【事実】番組の「ラジオ経済で番組を紹介」(`radioKeizaiOptIn`)がオンのとき、エピソード公開時に **つなぐホスティング(Castopod、既定ホスト `podcast.radio-keizai.com`)**へサーバー間で送る(`episodes/+server.ts:85-100`、`srv:src/lib/server/tsunagu-hosting.ts:3-11,73-80`)。接続先は `TSUNAGU_HOSTING_BASE_URL`【不明: 実値は未確認。コード上の既定は podcast.radio-keizai.com】。
- 【事実】渡るもの:
  - 番組作成時: タイトル、handle(slug 由来)、説明、`owner_name`/`publisher`(発信者名)、`owner_email`(番組の連絡先メール。**未設定なら `info@tsunagu-hito.com`**)、カバー画像(`tsunagu-hosting.ts:91-92,180-190`)。
  - エピソード: タイトル、説明(ショーノート)、エピソード UUID、音声 URL、文字起こし URL、公開日時。**Castopod 側が音声と文字起こしを取りに行って自分側に保存する**(`tsunagu-hosting.ts:230-286`)。
- 【事実】移行後は `/feed/<slug>.xml` が Castopod のフィード(`<base>/@<handle>/feed.xml`)へ 301 転送され、フィードの正本が Castopod になる(`feed/[slug].xml/+server.ts:17-25`、`srv:src/lib/server/tsunaguSync.ts:35-70`)。
- 【事実】掲載オフの番組は送らない(`episodes/+server.ts:90`、`tsunaguSync.ts:86-91`)。
- 【事実】掲載の既定値: サーバーは番組作成時に既定オン(`shows/+server.ts:30`)。アプリは、オンボーディングで提携メディア掲載に同意していなければ作成直後にオフへ切り替える(`HostingStore.swift:101-104`、`app:PodBlock/App/Consent.swift:20-23`)。RSS インポートで作る番組にはこの切り替えが無い(`HostingStore.swift:268-281` に `setOptIn` 呼び出しなし)【事実】→ インポート番組は同意の有無に関わらず既定オンのまま【推測: 意図かどうか不明】。
- 【不明】Castopod サーバーの運営主体・設置場所(自社運用と推測されるが、コードからは確定できない)。

### 6-4. その他のサーバー保存
- 【事実】チーム: 招待コード(`invites`)、番組の `members`(メンバーの sub)。オーナーにはメンバーの sub 一覧が返る(`shows/[slug]/+server.ts:19-24`)。
- 【事実】番組テンプレート: 編集スタイル(書き出し設定・絵づくり)と**背景画像・フレーム画像(base64)**を番組ドキュメントに保存し、番組メンバー間で共有(`srv:src/routes/api/v1/shows/[slug]/templates/+server.ts:24-54`、`app:PodBlock/Video/VideoDesignView.swift:385-405`)。
- 【事実】RSS インポート: 利用者が入力した RSS の URL をサーバーが取得(User-Agent `HummingStudio/1.0`)。過去回は元の音源 URL を参照するだけで複製しない(`srv:src/lib/server/rssImport.ts:92-103`、`shows/import/+server.ts`)。

---

## 7. 生配信(ラジオ経済への出演)

- 【事実】音声の送り先: **AzuraCast**(ラジオ経済の配信サーバー)。アプリが Icecast の SOURCE プロトコルで AAC(既定)を直接 TCP 送出する(`app:PodBlock/Live/IcecastStreamer.swift:12-14,61-71,126-135`)。
- 【事実】接続先ホストは `AZURACAST_BASE_URL` のホスト名、ポートは `AZURACAST_DJ_PORT`(既定 8005)(`srv:src/routes/api/v1/live/reservations/[id]/+server.ts:21-38`)。【不明】実際のホスト名(サーバー側コメントには「ラジオ経済 / stream.yotsuya-fm.com」とある。`srv:src/lib/server/azuracast.ts:3`)。
- 【事実】**既定では TLS なしの平文接続**(`AZURACAST_DJ_TLS === 'true'` のときだけ TLS。アプリ側コメント「dj_port=8005, 平文」。`IcecastStreamer.swift:12,70`、`reservations/[id]/+server.ts:36`)。認証は Basic(予約ごとに発行した機械用の ID/パスワード)。【不明】本番の `AZURACAST_DJ_TLS` の値。
- 【事実】配信された音声は**そのままラジオとして公に放送**される。AzuraCast 側で録音され(`azuracast.ts:6`「録音は局側で有効化済み」)、枠終了後にクーロンが録音をダウンロードして Vercel Blob(`live/<予約ID>.mp3`・公開)に置き、紐づけた番組のエピソードとして**自動公開**する(`srv:src/routes/api/v1/cron/live-sweep/+server.ts:34-88`、`vercel.json`)。
- 【事実】サーバーが保存するもの: 放送者プロフィール(オンエア名・審査状態・ガイドライン同意時刻・申請時刻・審査メモ。`store.ts:92-103,368-401`)、予約(`live_reservations`: sub、枠、番組 slug、タイトル、メモ、AzuraCast のストリーマー ID・ユーザー名・**パスワード(平文)**。`store.ts:610-623`)。
- 【事実】AzuraCast に渡すもの: ストリーマー名(`hs_<予約ID>`)、パスワード、表示名(番組タイトルまたはオンエア名)、コメント(予約 ID・番組 slug・タイトル)、枠の時間(`srv:src/routes/api/v1/live/reservations/+server.ts:116-126`)。
- 【事実】Slack に通知するもの: 放送者申請(オンエア名と **sub の先頭 12 文字**)、予約確定(日時・タイトル・オンエア名)、審査結果、緊急停止(`srv:src/routes/api/v1/live/onboarding/+server.ts:33-35`、`live/reservations/+server.ts:140-142`、`admin/live/...`)。事業者は **Slack**(`SLACK_WEBHOOK_URL`。`pro.ts:54-68`)。
- 【事実】公開 API `GET /api/v1/live/now`(認証なし)が、放送中のオンエア名・タイトル・番組名・説明・サムネイルを返す(`srv:src/routes/api/v1/live/now/+server.ts`)。
- 【事実】利用できる人: サインイン+ Pro +運営の初回審査(`live/reservations/+server.ts:56-70`)。
- 【事実】開始ジングルを `AZURACAST_OPENING_JINGLE_URL` から端末へダウンロードする(`IcecastStreamer.swift:252`)。利用者データは送らない。

---

## 8. iPhone ワイヤレスカメラと各権限

### 8-1. ワイヤレスカメラ
- 【事実】**端末間のみ。外部サーバーへは出ない。** 制御は MultipeerConnectivity(サービス種別 `hs-camera`、`encryptionPreference: .required`)、録画ファイルの転送は Bonjour で見つけた相手との TCP(`_hscam-xfer._tcp`、`includePeerToPeer = true`)(`app:PodBlock/Video/RemoteCamera.swift:16-23,104,115-118,181-185,275,599`)。
- 【事実】`RemoteCamera.swift` に URLSession・外部ホストへの接続は無い。iPhone 側でローカル録画し、停止後に相手端末へ転送する(同 `:16-19` のコメント)。
- 【事実】クリップ転送の TCP(`NWParameters.tcp`)には TLS を設定していない(同 `:115,183`)。同一ローカルネットワーク/ピアツーピア上の通信。
- 【事実】広告時に端末名がサービス名として近くの端末に見える(同 `:43` 「転送サービス名(= 端末名)」)。

### 8-2. 権限の用途(`app:project.yml`)
- 【事実】`NSMicrophoneUsageDescription`: 「録音のためにマイク/オーディオインターフェースへアクセスします。」(`project.yml:71`)
- 【事実】`NSCameraUsageDescription`: 「ビデオポッドキャスト収録のためにカメラへアクセスします。」(`:72`)
- 【事実】`NSLocalNetworkUsageDescription`: 「iPhone をワイヤレスカメラとして接続するためにローカルネットワークを使用します。」(`:73`)、`NSBonjourServices: ["_hs-camera._tcp", "_hs-camera._udp"]`(`:74`)。
  - 【事実】クリップ転送で使う `_hscam-xfer._tcp`(`RemoteCamera.swift:104`)は `NSBonjourServices` に**入っていない**(プライバシーではなく動作上の指摘)。
- 【事実】写真ライブラリ: `PhotosPicker`(動画のみ)で利用者が選んだ動画だけを読み込む(`app:PodBlock/UI/HomeView.swift:122-127,472-477`)。システムのピッカーなので `NSPhotoLibraryUsageDescription` は無く、ライブラリ全体へのアクセス権は取らない。`PHPhotoLibrary` の使用なし。
- 【事実】音声認識の使用許可(`NSSpeechRecognitionUsageDescription`)・位置情報・連絡先・トラッキング(ATT)のキーは `project.yml` に無い。
- 【事実】`PrivacyInfo.xcprivacy`(プライバシーマニフェスト)はリポジトリ内(`build/`・`Vendor/` を除く)に見つからない。
- 【事実】Mac のサンドボックス権限: 音声入力・カメラ・利用者が選んだファイルの読み書き・ネットワーク(クライアント/サーバー)(`project.yml:124-135`)。`network.server` は Mac 上の MCP ブリッジ(Unix ドメインソケット、同一 Mac 内のみ・起動ごとのトークン認証)のため(`app:PodBlock/Bridge/EditorBridgeServer.swift:8-10,40-56`)。外部には開かない。
- 【事実】iOS は App Group `group.com.tsunagibito.PodBlock`(共有シートから受け取った音声/動画を本体へ渡す用。端末内のみ。`app:PodBlock/App/SharedInbox.swift:6-10`)。共有拡張・ウィジェットにネットワーク通信なし。

---

## 9. アプリの自動アップデート確認(Sparkle・Mac 直接配布版のみ)

- 【事実】Sparkle は `os(macOS) && !MAS` のときだけ組み込む(`app:PodBlock/App/PodBlockApp.swift:5-9,17-22`)。iOS と Mac App Store 版には無い。
- 【事実】appcast の URL: `https://humming-studio.com/appcast.xml`(`project.yml:79`)。自動確認オン、間隔 86400 秒(1 日)(`project.yml:81-82`)。`startingUpdater: true` で起動時から動く。メニュー「アップデートを確認…」でも実行。
- 【事実】更新ファイル(DMG)の取得先は Vercel Blob(`https://iprukt1z2pyeb6bl.public.blob.vercel-storage.com/HummingStudio-…dmg`。`srv:static/appcast.xml:23`)。
- 【事実】`SUEnableSystemProfiling` は設定されていない(`project.yml` に該当キーなし)→ Sparkle のシステムプロファイル送信は無効【推測: Sparkle の既定動作に基づく】。通信に含まれるのは通常の HTTP リクエスト情報(IP・User-Agent にアプリ版)【推測】。

---

## 10. 文字起こしモデル・音声認識データの取得

- 【事実】ライブ文字起こし用: WhisperKit の `small` モデル(`argmaxinc/whisperkit-coreml/openai_whisper-small`)を `WhisperKit.download()` で取得(`app:PodBlock/Transcription/TranscriptionService.swift:43,128-158`)。取得元は Hugging Face【事実: コメント `:27`「初回はモデルを HuggingFace から取得」および `project.yml:130` のコメント「WhisperKit モデルのダウンロード(huggingface.co)」。ホスト名は WhisperKit ライブラリ内にあり、`Vendor/` 外のコードには直接書かれていない】。
- 【事実】Mac 版はモデルを同梱しており(`Vendor/WhisperModelsMac`)、同梱分を使えるときはネットワークに触れない(`TranscriptionService.swift:95-104,132-145`)。iOS/iPadOS は初回にダウンロード。
- 【事実】保存先は Application Support 配下(`huggingface/`)でバックアップ対象外(`TranscriptionService.swift:45-61`)。
- 【事実】収録後の文字起こし用: Apple の SpeechTranscriber。言語アセットが未導入なら `AssetInventory.assetInstallationRequest(...).downloadAndInstall()` で OS 経由(Apple)で取得(`TranscriptionService.swift:344-352`)。
- 【事実】SwiftPM 依存 `https://github.com/argmaxinc/WhisperKit` はビルド時の取得で、実行時の通信ではない(`project.yml:14`)。

---

## 11. 通知・エラー報告

- 【事実】通知は**ローカル通知のみ**(`UNUserNotificationCenter`、カレンダートリガー)。文字起こし完了・生放送リマインド・編集リマインド(`app:PodBlock/App/AppNotifier.swift:7-27,36-47,82-150`)。許可は文字起こし開始時に初めて求める(`ProjectView.swift:996`)。
- 【事実】プッシュ通知なし。`registerForRemoteNotifications`・`aps-environment`・Live Activity の `pushType` は使われていない。Live Activity は端末内で更新。
- 【事実】クラッシュ報告・エラー報告の SDK は入っていない(Sentry・Crashlytics・Firebase・MetricKit・Bugsnag 等は grep で 0 件)。
- 【事実】エラー関連で外部へ出るのは、計測の `error` イベント(種別・コード・文脈のみ。本文は送らない。1-4 参照)だけ。計測 OFF なら出ない。
- 【不明】Apple が標準で収集するクラッシュレポート(利用者が「App デベロッパと共有」を許可した場合)は OS の機能で、コードからは見えない。

---

## 12. サーバー側の共通事項

### 12-1. 事業者一覧(コード・依存・環境変数名から確認できたもの)
| 用途 | 事業者 | 根拠 |
|---|---|---|
| 実行基盤・クーロン・Web 解析 | Vercel | `svelte.config.js`、`vercel.json`、`+layout.svelte:3-8` |
| ファイル保存 | Vercel Blob | `package.json`(`@vercel/blob`)、`upload/+server.ts` |
| データベース | Neon(Postgres) | `package.json`(`@neondatabase/serverless`)、`store.ts:1` |
| クラウド文字起こし | OpenAI | `ai/transcribe/+server.ts:88` |
| トピック抽出・カット検出・テーマ提案 | Anthropic | `ai/topics`・`ai/cuts`・`ai/plan` |
| 効果音生成 | ElevenLabs | `ai/generate-audio/+server.ts:124` |
| BGM 生成 | Stability AI | 同 `:155` |
| 決済(Mac 直接配布版) | Stripe | `stripe.ts`、`macPlans.ts` |
| 決済(App Store)・サインイン | Apple | `appstore.ts`、`apple.ts` |
| 運営への通知 | Slack | `pro.ts:54-68` |
| ポッドキャスト配信(提携) | Castopod(podcast.radio-keizai.com) | `tsunagu-hosting.ts` |
| 生配信 | AzuraCast(ラジオ経済) | `azuracast.ts` |
| お知らせ記事の取得(読み取りのみ) | Notion | `cms.ts:3-8,67`(利用者データは送らない) |
| サイトのフォント | Google Fonts | `app.html:8-13` |
| モデル配布 | Hugging Face / Apple | 10 章 |

### 12-2. アクセスログ
- 【事実】アプリケーションコードは IP アドレス・User-Agent を読まず、保存もしない(`getClientAddress`・`x-forwarded-for`・`x-real-ip` の参照は `src` に 0 件)。
- 【事実】`console.error` が 13 か所。内容は番組 slug・エピソード ID・外部 API のエラー本文の先頭 500 字・Stripe のサブスクリプション ID など(例: `ai/transcribe/+server.ts:95`、`episodes/+server.ts:95-98`、`webhooks/stripe/+server.ts:95`)。
- 【不明】Vercel のランタイムログ・アクセスログの保存内容と期間、Neon・Vercel Blob のリージョン(データの所在国)。コードからは確認できない。

### 12-3. メール送信
- 【事実】メール送信の実装・事業者は無い(4 章参照)。問い合わせは `mailto:info@tsunagu-hito.com` を開くだけ(`app:PodBlock/Store/PaywallView.swift:277-283`、`srv:src/routes/mac-plans/+page.svelte:4`)。

### 12-4. 管理画面・運営が見られる情報(`ADMIN_TOKEN` の Bearer で保護)
- 【事実】この作業ツリーには管理**画面**は無く、管理 API のみ。
  - `GET /api/v1/admin/live`: 審査待ち放送者(sub・オンエア名・申請時刻など)、今後の予約(sub・枠・タイトル)(`srv:src/routes/api/v1/admin/live/+server.ts`)。
  - `GET /api/v1/admin/unlock-codes`: 発行済みコードの末尾 4 文字・プラン・メモ・引き換え/最終確認時刻・アカウント紐づけの有無(`unlockCodes.ts:208-229`)。
  - `GET /api/v1/admin/tsunagu`: 全番組の slug・タイトル・話数・掲載フラグ・Castopod 連携状況(`srv:src/routes/api/v1/admin/tsunagu/+server.ts:27-48`)。
- 【事実】`main` チェックアウトには `/admin` ページと `admin/insights`(計測の集計)・`admin/appstore`(App Store Connect)がある(0-1 参照)。
- 【推測】運営は DB(Neon)・Blob(Vercel)・Stripe・Slack の各管理画面からも保存データを閲覧できる。

### 12-5. アカウント削除と猶予期間
- 【事実】**アカウント削除の機能は、アプリにもサーバーにも実装されていない。**
  - アプリ: 「アカウント削除」「退会」「deleteAccount」に該当する UI・処理は grep で 0 件。マイページにあるのはサインアウトだけ(`MyPageView.swift:635-641`)。
  - サーバー: `/api/v1/me` は GET のみ(`srv:src/routes/api/v1/me/+server.ts`)。`users`・`shows`・`entitlements`・`ai_usage`・`unlock_codes`・`live_reservations` を削除するコードは無い(`DELETE FROM` は招待コードの消費 1 か所のみ。`store.ts:306`)。
  - 30 日の猶予期間を扱う処理(削除予約・クーロン)も無い(`vercel.json` のクーロンは `live-sweep` のみ)。
- 【事実】個別に消せるもの: エピソード(DB から除去+音声 Blob を削除+ Castopod 側も削除。`srv:src/routes/api/v1/shows/[slug]/episodes/[id]/+server.ts:57-106`)。
  - 【事実】エピソード削除時、**文字起こし(VTT)の Blob は削除していない**(`del` の対象は `episode.audioURL` のみ。同 `:99-103`)。アートワークの Blob を消す処理も無い。
  - 【事実】**番組そのものを削除する API は無い**(`shows/[slug]` は GET と PATCH のみ)。現行ポリシーの「番組はアプリ内からいつでも削除できます」に対応する実装が見当たらない。
- 【事実】サインアウトは端末のトークン・キャッシュを消すだけで、サーバーのデータは残る(`HostingStore.swift:66-72`)。
- 【事実】セッショントークンは失効させる仕組みが無く、発行から 90 日有効(`session.ts:20-22`)。

---

## 現在のポリシー(`srv:src/routes/privacy/+page.svelte`)と食い違っている点

1. **「本アプリはアクセス解析や広告トラッキングを行いません」(1 章 4 項目)** → 既定 ON の利用状況計測がある(1 章)。広告トラッキングは無いが、「アクセス解析を行わない」は実装と矛盾。サイト側も Vercel Web Analytics を使用。計測の項目・install ID・オフにする方法・保存期間の記載がポリシーに無い。
2. **計測の同意タイミング** → 説明はオンボーディングで表示するだけで、初回起動時は説明の前に `app_open` が送られうる。サインイン済みならアカウントの(ハッシュ化した)識別子と結び付く。install ID は再インストール後も残る。送信済みデータの削除手段が無い。ポリシーに記載なし。
3. **「文字起こしは端末内で処理…クラウド文字起こしを選んだ場合を除きます」(1 章 2 項目)** → Pro かつサインイン済みだと、**利用者が都度選ばなくても自動でクラウド(OpenAI)に送られる**経路がある(`ProjectView.swift:938-967`)。「選んだ場合」という表現は実装より狭い。
4. **「AI トピック抽出・トピックプランナーは Apple Intelligence(オンデバイス処理)を使用」(1 章 3 項目)** → Apple Intelligence 非対応端末でサインイン済みの場合、文字起こし本文・番組テーマが当社サーバー経由で **Anthropic** に送られる(自動パイプラインでも発生)。カット指示の検出も同様。記載なし。
5. **「2. 外部へ送信される情報」は 2 項目(モデル取得・ホスティング公開)に「限り」と書いている** → 実際にはほかに、利用状況計測、クラウド文字起こし(OpenAI)、クラウド AI(Anthropic)、BGM/SE 生成(ElevenLabs・Stability AI)、ボイスプロファイルの同期、番組テンプレート(画像含む)の同期、購入証明の送信、解放コードと端末 ID の送信、Stripe 決済、生配信(AzuraCast)、Castopod 連携、Sparkle の更新確認がある。
6. **第三者提供先の記載が無い** → OpenAI・Anthropic・ElevenLabs・Stability AI・Stripe・Vercel・Neon・Slack・Castopod(radio-keizai.com)・AzuraCast のいずれも現行ポリシーに登場しない(登場するのは Apple と Hugging Face のみ)。
7. **「メールアドレス(…)を取得・保存します」(3 章)** → サインイン時にメールを要求していない(`requestedScopes = []`、Web 版も scope 空)。サーバーは `sub` しか保存しない。メールが保存されるのは、利用者が番組の連絡先メールを自分で入力した場合のみで、それは RSS で**公開**され Castopod にも渡る。この点はポリシーに記載なし。
8. **「重要なお知らせの送付にのみ使用」(3 章)** → メール送信の仕組み自体が無い。
9. **「第三者に提供しません」(3 章)** → Apple の利用者識別子(sub)は Stripe のメタデータに入り(月額申込み時)、sub の先頭 12 文字は Slack 通知に入る。
10. **「当社は購読状態(有効/無効)のみを App Store Server API を通じて確認します」(4 章)** → 実際はアプリが購入証明(JWS)をサーバーへ送り、サーバーは `originalTransactionId`・プラン・期限・返金状態をアカウントに紐づけて保存する。App Store サーバー通知も受信する。App Store Server API の呼び出しはこの作業ツリーに無い。
11. **4 章は App Store 課金だけを書いている** → Mac 直接配布版の Stripe 決済(月額・解放コード)、Stripe 顧客 ID の保存、解放コードと端末 ID・最終確認時刻の保存が記載なし。
12. **「5. マイクへのアクセス」しか権限の記載が無い** → カメラ(ビデオ収録)、ローカルネットワーク(iPhone ワイヤレスカメラ。端末間のみ)、写真(動画の選択)、通知(ローカル)の記載が無い。
13. **「アカウントを削除すると…30 日間の猶予期間の後に削除されます」(6 章)** → アカウント削除の機能がアプリにもサーバーにも無い。30 日の猶予を扱う処理も無い(利用規約 `terms/+page.svelte:32` にも同じ記述がある)。
14. **「個別のエピソード・番組はアプリ内からいつでも削除できます」(6 章)** → エピソードは削除できるが、番組を削除する API が無い。エピソード削除時も文字起こし(VTT)・アートワークの Blob は残る。Castopod 側は削除を試みるが失敗時は残る(ログに出すのみ)。
15. **保存期間の記載が無い** → 計測データ(無期限)、生成した BGM/SE(Blob に無期限)、クラウド文字起こしの失敗時に残る音声チャンク、AI 使用量、解放コードの記録、予約記録のいずれも期限・削除の定めがコードに無い。
16. **生配信の記載が無い** → 音声が AzuraCast へ(既定では平文 TCP で)送られて公に放送され、局側で録音され、アーカイブとして自動的にエピソード公開される。オンエア名・審査状態の保存、Slack 通知も未記載。
17. **「録音した音声はお使いの端末内にのみ保存されます」(1 章 1 項目)** → 公開操作・クラウド文字起こし・生配信を行った場合は外部に出る。但し書きが 2 章の公開の項にしか無く、クラウド文字起こし(公開アクセスの Blob に一時保存)と生配信が抜けている。
18. **Hugging Face の記述** → 「Mac 版はモデルを同梱しているため Hugging Face への通信はありません」は実装と概ね一致(同梱分が使える限り)。ただし同梱モデルが見つからない場合はダウンロードにフォールバックするコードになっている(`TranscriptionService.swift:142-158`)。
19. **Mac 直接配布版の自動アップデート確認(1 日 1 回、humming-studio.com と Vercel Blob への通信)** → 記載なし。
20. **サイト自体の取り扱い(Vercel Web Analytics・Google Fonts)** → ポリシーは「アプリおよび関連サービス」を対象としているが、サイト閲覧時の記載が無い。

### ポリシーを書く前に確定が必要な【不明】事項
- 本番にデプロイされているのはどのブランチか(計測の受け口 `/api/v1/events` が本番に存在するか)。
- OpenAI・Anthropic・ElevenLabs・Stability AI 側のデータ保持・学習利用の契約条件。
- Vercel・Neon・Vercel Blob のリージョン(国外移転の記載要否)とログ保存期間。
- Castopod(podcast.radio-keizai.com)・AzuraCast の運営主体と設置場所、本番の `AZURACAST_DJ_TLS` の値。
- 解放コードの購入者への送付手段(Stripe で取得したメールの利用目的)。
- Mac App Store 版(`MAS` ビルド)を実際に配布しているか。
