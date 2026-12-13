# publish 運用手順

cf-edgeNix の publish は「完全なclosureを分類し、自前cacheで配信するpathのNARとnarinfoをR2へ保存し、D1で公開を確定する」一連の処理である。

publish を実行する主体は GitHub Actions（`publish-cache.yml`）だが、手動実行やデバッグにも使う。

---

## 前提: 必要な環境変数・Secret

publish 実行に必要な値は、性質が違う 2 つに分かれる。

### A. 呼び出し側 repo に登録する Secret / Variable

GitHub Actions の Environment (`production`) に事前登録する値。

| 変数名 | 種別 | 説明 |
| --- | --- | --- |
| `CACHE_PRIVATE_KEY` | Secret | narinfoの署名秘密鍵。Nixの`nix store sign`がpathへ署名を追加する。 |
| `CACHE_PUBLIC_KEY` | Variable | 自前 cache をビルドに使うための署名公開鍵。 |
| `ADMIN_TOKEN` | Secret | Worker 管理 API（write 系）の Bearer トークン。 |
| `R2_ACCESS_KEY_ID` | Secret | R2 S3 互換 API のアクセスキー。 |
| `R2_SECRET_ACCESS_KEY` | Secret | R2 S3 互換 API のシークレットキー。 |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | Cloudflare アカウント ID。 |
| `API_BASE_URL` | Variable | デプロイ済み Worker の URL（例: `https://cf-edgenix.<account>.workers.dev`）。 |
| `SELF_CACHE_URL` | Variable | 自前 cache の公開 URL。省略時は `API_BASE_URL`。 |
| `R2_BUCKET_NAME` | Variable | R2 バケット名（例: `cf-edgenix-nar`）。 |

- Secret 類は `protected environment: production` の Environment Secrets に置く（fork PR からアクセス不可）。
- Variable 類は Environment Variables または Repository Variables に置く。
- ローカル開発では `.dev.vars` に `ADMIN_TOKEN` を書くことで write 系 API を叩ける。

### B. workflow / スクリプトが実行時に渡す値

呼び出しごとに変わる値。Secret/Variable として登録するものではなく、workflow input やスクリプト引数で渡す。

| 変数名 | 用途 |
| --- | --- |
| 位置引数 / `HOST` | 対象の nixosConfiguration 名。複数は位置引数、単一は従来どおり `HOST` でも指定可能。両方の同時指定は不可。 |
| `CACHE_DIR` | new pathのNARとnarinfoの出力先。既存ファイルの混入を防ぐため、実行開始時に空でなければならない。 |

---

## publish の全体フロー

```
引数の全 host を単一 nix build            ← NixOS system closure をビルド
  ↓
full closure の metadata を取得       ← dependency graph を保持
  ↓
実効 substituter と self cache を照会  ← external / self-existing / new に分類
  ↓
new path だけ NAR + zstd・署名narinfo 生成
  ↓
scripts/publish.ts --plan <JSON>      ← R2/D1 への一括反映
  │
  ├── Step 0: 全 host の D1 start → ingest（staging closure を先に GC 保護）
  ├── Step 1: host 別 closure.json / manifest.json を R2 に put
  ├── Step 2: NAR upload (R2)
  ├── Step 3: narinfo upload (R2)
  └── Step 4: host ごとに D1 finalize（latest 更新）
```

`scripts/publish.sh` は全hostを一度の build / classification / staging で処理し、秘密情報を含まない一時publish planを `scripts/publish.ts` へ渡す。host ごとの full closure は `closure.json` に残す。manifest は `closure.owned` と `closure.external` を持ち、各hostのpathだけを記録する。全pathが外部にあるhostも空の owned closure で finalize する。

### publish 前の分類

分類対象は全hostの full closure の和集合。`nix config show --json` にある実効 substituter を順に HEAD し、200なら `external` とする。self cache は別に GET して `StorePath` の一致を確認し、存在する path を `self-existing` とする。どちらにもなければ `new` とする。照会失敗は publish 対象から path を除外しない。

`new` だけを NAR + zstd にして署名narinfoを作る。参照先が staging cache にないと `nix copy --no-recursive` は失敗するため、Nix の NAR 出力・path metadata・署名コマンドを使う。`self-existing` のnarinfoは取得済みの内容を D1 ingest と R2再登録に利用し、NAR が R2 に残っていることも finalize 前に確認する。

Nix client 側は cf-edgeNix と分類に利用した外部 substituter の両方を設定する。`external` は cf-edgeNix が配信・GCしないため、復元時にも外部cacheが利用可能である必要がある。

挙動制御:

| 環境変数 | 既定 | 用途 |
| --- | --- | --- |
| `SELF_CACHE_URL` | `API_BASE_URL` | self cache の公開 URL。 |
| `CLASSIFY_CONCURRENCY` | `32` | 並列照会数 |
| `CLASSIFY_TIMEOUT` | `5` | 1 リクエストの最大秒数 |

upstream が不通の場合（DNS NXDOMAIN / timeout / 5xx 等）は `new` として保存する。self cache の照会失敗も `new` とし、R2の既存NARは upload 前の HEAD で再利用する。`self-existing` は今回 upload しなくても自前 R2 にあるため `owned` として D1 に登録し、新世代の GC live-set へつなぐ。

---

## 状態遷移: staging → ingest → finalize

publish の D1 確定は 3 段の状態遷移になっている。

```
POST /api/publish/start
  → builds テーブルに status='staging' 行を作成
  → latest は変わらない（read path に影響なし）

POST /api/publish/:build_id/ingest  （最大15件、chunk を分けて複数回呼べる）
  → store_paths / nar_files / build_closure を upsert
  → 同一 store_hash の NAR メタデータが変わった場合は最新 narinfo に更新
  → staging 状態の build にのみ適用可能

POST /api/publish/:build_id/finalize
  → build_manifests に manifest 情報を insert
  → builds.status を 'published'、published_at を更新
  → latest pointer を更新（1 つの db.batch() で atomic）
  → これが latest を動かす唯一の地点
```

`latest` が更新されるのは `finalize` のみ。`start` や `ingest` の途中で中断しても read path には影響しない。

`finalize` は staging 時の `host`、`system`、`gitRev`、`flakeLockHash`、`toplevelStorePath` と manifest の値が異なると 409 を返す。R2 へのアップロード完了は呼び出し側が確認する。Worker はオブジェクトの存在を再検査しない。

### 冪等性

- 同一 `build_id` で `start` を再実行 → staging のままなら冪等に 200 を返す。
- 同一 `build_id` で `ingest` を再実行 → 同一 payload は冪等、同一 `store_hash` の NAR メタデータ差分は最新 narinfo に更新。
- 同一 `build_id` で `finalize` を再実行 → manifest が同一なら冪等に 200、差分があれば 409 を返す。
- NAR upload は `narKey`（`nar/<file-hash>.nar.zst`）が content-addressed なので、存在する場合は上書きしても安全（同一内容）。重複 `narKey` を持つ narinfo は Set でまとめてから upload する。

---

## 公開順序の保証と理由

```
D1 start / ingest（staging closure を GC 保護）
  ↓
host 別 manifest (R2)
  ↓
NAR 本体 (R2)
  ↓  ← narinfo が先だと Nix client が存在しない NAR へ 404 を起こす
.narinfo (R2)
  ↓
D1 で published / latest を確定（control plane の正本）
```

この順序を破ると:
- `.narinfo` が先に見えると Nix client が NAR を取りに行って 404 になる。

`scripts/publish.ts` はこの順序をコードで保証し、`test/publish/publish-script.test.ts` で staging closure が R2 より先、finalize が R2 より後になることを検証している。

---

## 手動実行

```bash
# nix develop 内で実行すること。CACHE_DIR は空にする。
mkdir -p /tmp/nix-cache
CACHE_DIR=/tmp/nix-cache \
CACHE_PRIVATE_KEY="$(cat /path/to/cache-private-key.pem)" \
ZSTD_LEVEL=9 \
API_BASE_URL=https://cf-edgenix.<account>.workers.dev \
ADMIN_TOKEN=your-token \
R2_BUCKET_NAME=cf-edgenix-nar \
CLOUDFLARE_ACCOUNT_ID=<account-id> \
R2_ACCESS_KEY_ID=<r2-access-key> \
R2_SECRET_ACCESS_KEY=<r2-secret-key> \
bash scripts/publish.sh laptop desktop
```

単一hostは `HOST=myhost bash scripts/publish.sh` も引き続き利用できる。

`scripts/publish.sh` は内部で以下を順に実行する:
1. 全installableを単一の `nix build` でbuild
2. 各flake属性を `nix eval` し、hostとtoplevelを出力順に依存せず対応付け
3. host別closure JSONを生成
4. 全hostのclosureの和集合を external / self-existing / new に分類
5. new path だけを `CACHE_DIR` にNAR化し、self-existingのnarinfoを別ディレクトリに取得
6. `bun scripts/publish.ts --plan <plan.json>` を一度だけ実行

`ZSTD_LEVEL` はNAR圧縮時のzstd levelで、省略時は`9`。zstdの既定levelを使う場合は`ZSTD_LEVEL=-1`を指定する。

`system` は各hostの `nixosConfigurations.<host>.pkgs.system` から取得する。`SYSTEM` を明示した場合だけ全targetへのoverrideとして扱う。

各実行は `[timing] build=...s`、`closure-metadata`、`availability`、`stage`、`publish`、`total` をログへ出す。圧縮・照会・uploadの所要時間をrun間で比較できる。

---

## GitHub Actions での実行

[テンプレート](../.github/templates/publish-cache.yml) は既定ブランチでのみ動作する。`push` の対象は初期設定で `main` と `master`。`workflow_dispatch` と `workflow_call` は `host` を指定するとその 1 台だけを公開する。

| Repository Variable | 用途 |
| --- | --- |
| `PUBLISH_HOSTS`（必須） | 公開対象の許可リスト。空白区切りで指定する。未指定のホストへの公開は拒否する。 |
| `NIX_BUILD_TARGETS` | 先にビルドする `packages.x86_64-linux.<name>` の名前を空白区切りで指定する。省略すると seed-cache をスキップする。 |
| `NIX_EXTRA_SUBSTITUTERS` / `NIX_EXTRA_TRUSTED_PUBLIC_KEYS` | クライアントでも利用できる外部 cache の URL と公開鍵。各値は空白区切り。 |

1. `targets` が対象ホストを確定する。
2. `seed-cache` は指定パッケージと未署名の依存を一時鍵で署名し、derivation の一覧をキーに Actions cache へ保存する。2 GB を超えた場合や作成に失敗した場合も公開処理に進む。
3. `publish` はホストごとに別の runner を使い、同時実行数を 1 に制限する。ビルド時だけ一時 cache を有効にし、署名・公開ステップでは `HOST` を渡して `scripts/publish.sh` を実行する。1 台が失敗しても残りは継続する。

公開ツールの更新時はテンプレートの `TOOLING_REF` を検証済みのコミット SHA に変更する。

---

## 再 publish（冪等再実行）

`build_id` は host・build metadata・full closure・external分類をSHA256でハッシュした先頭36字から決定的に生成される。分類結果が同じ再実行では同一IDになり、external/ownedの境界や照会先URLが変われば別IDになる。

これにより、中断した staging publish は同じ条件で再開できる:
- `start` は既に staging なら冪等に 200 を返して保護期限を更新する。published / failed / pruned なら 409。
- `ingest` は同一 payload なら冪等に通過し、同一 `store_hash` の NAR メタデータ差分は最新 narinfo に更新する。
- `finalize` は既に published でも manifest が同一なら冪等に 200、差分があれば 409 を返す。

staging で中断した場合は、同じ条件で再実行すれば途中から続行できる。完了済み published build の再実行は `start` で 409 になる。環境変数 `BUILD_ID` を手動指定する仕組みは不要である。

batchの一部だけがfinalize後に失敗した場合、完了済みbuildへの再startは409になる。現行APIは複数host全体のatomicなlatest更新を保証しないため、未完了hostだけを単一引数で再実行する。

---

## 過去世代を GC する

通常は host ごとに最新 5 世代のうち、保持を解除していない世代を残す。容量が逼迫しても最新 2 件の published build、pin、rollback root、作成から 24 時間以内の staging build は保護する。GC 対象は自前の NAR のみで、external path は含まない。

| R2 使用量 | GC 間隔 | 保持方針 |
| --- | --- | --- |
| 通常 | 60 分 | 5 世代 |
| 80% 以上で開始し、70% 以下で終了 | 15 分 | 70% を目標に古い世代から保持を解除 |
| 90% 以上 | 5 分 | 同上 |

既に削除予定の容量を差し引き、共有 NAR は最後の保持参照が外れる場合に一度だけ計上する。解除する世代数が同じなら、最近のアクセス、頻度、参照 build 数から推定した損失が小さい組み合わせを優先する。解除結果は D1 に残り、使用量が下がっても自動復元しない。観測値が欠けている場合や 1 時間より古い場合は通常の間隔で GC を続け、追加の保持解除を行わない。

Worker に届いた GET のうち NAR 全体は 10%、Range の 206 と narinfo は 1% を抽出する。D1 に時間別の Count-Min Sketch を 7 日分保持し、抽出率を補正した頻度を 24 時間ごとに半減する。エッジヒットや未送信のサンプルは含まれない。D1 の読み書き量は記録するセル数に依存する。

定期 GC には `ADMIN_TOKEN` が必要。毎回、非公開化から 1 時間以上経過した NAR を再検証して最大 10 件削除し、次に最大 10 件の NAR に対応する narinfo を非公開化する。保護対象と猶予期間があるため、目標容量への到達は保証されない。ログに `capacity planning limit exceeded` が出た場合は、集計上限を超えたため追加の保持解除を見送っている。

旧migration由来closureのbackfillはエラー確認と再実行が必要な移行操作なので自動化せず、以下の管理API手順を使う。

migration `0003_safe_generational_gc.sql` の適用直後は、旧 closure の `nar_key` が未解決である間、GC は fail-closed で全 NAR を live として扱う。`0004_gc_review_fixes.sql` は既存 build を `restorable=0` から開始して復元可否を永続化し、`build_closure.nar_key` の index を追加する。backfill が closure 全体の整合性を確認できた build だけを `restorable=1` にする。R2 manifest の旧 `storePaths` または新 `closure.owned` から参照を復元し、`closure_rows_remaining` が 0 になるまで backfill を繰り返す。

```bash
curl -X POST https://cf-edgenix.<account>.workers.dev/api/gc/backfill \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"max_rows":20}'
```

published build の manifest が欠落・破損している場合、D1 の `manifest_hash` と一致しない場合、または manifest 未作成の staging が24時間の保護期間内にある場合は `errors` に残る。manifest を持たない failed / pruned / 期限切れ staging は `closure_rows_pruned` として安全に整理される。`next_cursor` が返った場合は、次回リクエストの `cursor` に指定すると失敗行を飛ばして後続を処理できる。最終的には cursor なしで再実行し、`closure_rows_remaining` が 0 になることを確認する。

### dry-run

```bash
curl -X POST https://cf-edgenix.<account>.workers.dev/api/gc/dry-run \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{}'
```

レスポンス:
```json
{
  "live_nar_keys": ["nar/abc123.nar.zst", ...],
  "dead_candidates": ["nar/old456.nar.zst", ...]
}
```

`dead_candidates` は保持対象 build から到達できない NAR の一覧。内容を確認してから二段階の削除を開始する。

`ingest` upsert で `store_paths.narKey` が最新 NAR に置き換わった場合、古い `nar_files` 行と R2 の `nar/<old-fileHash>.nar.zst` は `store_paths` からは辿れなくなる。GC は `store_paths.narKey` に加えて `nar_files.narKey` と `build_closure.narKey` も dead 判定源として走査する。orphan の grace を開始する前に、関連する R2 narinfo の `URL` が対象 NAR を指していないことを確認する。publish 途中で古い narinfo がまだ公開されている場合は tombstone を pending のまま残し、次回 batch で再確認する。

### Phase 1: narinfo を非公開化

```bash
curl -X POST https://cf-edgenix.<account>.workers.dev/api/gc/execute \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"phase":"narinfo","max_deletes":10}'
```

`dead_remaining` が 0 になるまで繰り返す。処理済み NAR は `gc_marks` に記録されるため、次の呼び出しは未処理候補へ進む。

### Phase 2: 1時間後に NAR を物理削除

最後の Phase 1 実行から 1 時間以上待って実行する。API 自体も tombstone の時刻を検証するため、早く実行しても NAR は削除されない。

```bash
curl -X POST https://cf-edgenix.<account>.workers.dev/api/gc/execute \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"phase":"nar","max_deletes":10}'
```

物理削除直前に live-set を再計算する。GC tombstone が付いた build への pin、rollback、ingest、finalize は 409 になるため、GC バッチ完了後に publish を再実行する。手動操作等で再び live になった NAR は削除対象から外れ、tombstone も破棄される。NAR が1件でも削除対象になった build は履歴上 `pruned` になり、manifest API の `restorable` が `false` になる。

---

## トラブルシューティング

### staging に止まった build がある

`finalize` が走っていない状態。原因は ingest 途中の中断、または finalize のネットワークエラー。

- `GET /api/hosts/<host>/latest` を確認し、latest が旧 build のままなら問題なし（read path は正常）。
- GC dry-run で当該 `build_id` に対応する NAR が `dead_candidates` に入るのを確認してから無視するか、同じ `build_id` で `finalize` だけ再送する。

### narinfo は見えるが NAR が 404 になる

publish の公開順序（NAR → narinfo）が守られていれば起きないはずだが、R2 upload が途中で失敗した場合に起こりうる。

- R2 に対象 NAR が存在するか確認: `wrangler r2 object get <bucket>/<nar-key> --head`。
- 存在しない場合は `publish.sh` を再実行して NAR を再 upload する（content-addressed なので安全）。
