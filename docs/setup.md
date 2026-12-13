# セットアップガイド

cf-edgeNix を初めて立ち上げる人向けの完全な導線。`nix develop` で devShell に入ってから実行すること。

---

## 1. 署名鍵の生成

```bash
# 署名鍵を生成（キー名は "nix-cache.example.com-1" など。-1 は rotation 番号）
nix-store --generate-binary-cache-key nix-cache.example.com-1 \
  /path/to/cache-private-key.pem \
  /path/to/cache-public-key.pem

cat /path/to/cache-public-key.pem   # → "nix-cache.example.com-1:xxxx=" をメモ
```

生成した公開鍵は NixOS 設定の `extra-trusted-public-keys` に追加する（後述）。
秘密鍵は GitHub Actions の `CACHE_PRIVATE_KEY` secret にのみ置き、リポジトリにコミットしない。

## 2. Cloudflare リソース作成

```bash
wrangler r2 bucket create cf-edgenix-nar
wrangler d1 create cf-edgenix-control         # 出た id を wrangler.toml の CONTROL_DB database_id へ
```

## 3. D1 migration 適用

```bash
bun run db:migrate:remote
```

### 旧 KV 構成からの更新

Worker 更新前に `0005_quota_state.sql` まで適用する。旧 KV のみに独自の `nix-cache-info` があれば、同じキーで R2 にコピーする。

Quota を移行しない場合、初回集計が成功するまで配信が許可される。停止中の環境では次の手順で状態を引き継ぐ。

1. 切り替え直前に旧 KV の `quota:state` を読み、当月の `killed` を確認する。移行中の手動 reset は避ける。
2. D1 コンソールで次の SQL の `<JSON>` を取得した値に置き換えて実行する。値の中の単一引用符は二重にする。返された JSON が元の値と一致することを確認する。

```sql
INSERT INTO quota_state (id, snapshot) VALUES (1, '<JSON>')
ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot
RETURNING snapshot;
```

3. 旧 Cron による更新があれば最新の値でやり直す。デプロイ後に `GET /api/quota/status` で状態と `checkedAt` を確認する。

## 4. Worker デプロイ

deploy 前に `wrangler.toml` の `[vars]` にある `CF_ACCOUNT_ID` を自分の Cloudflare Account ID に設定する。

### 初回デプロイ（手動・疎通確認用）

```bash
bun run deploy
# 出力の URL（例: https://cf-edgenix.<account>.workers.dev）を API_BASE_URL として記録する
```

更新後は [Quota の設定](quota.md) を確認し、初回 Cron の後に `GET /api/quota/status` の `checkedAt` が更新されたことを確認する。

### 以後の自動デプロイ（Cloudflare Workers Builds）

`main` への push を契機に Cloudflare 側で自動 deploy する。GitHub Actions の deploy workflow は持たない。

Cloudflare Dashboard → Workers & Pages → `cf-edgenix` → Settings → **Build** で GitHub repo を connect し、以下を設定する:

- **Production branch**: `main`
- **Build command**: `bun install`
- **Deploy command**: `npx wrangler d1 migrations apply CONTROL_DB --remote && npx wrangler deploy`
- **Root directory**: `/`

CF 側に置く必要があるのは Workers Builds 用の Cloudflare 権限のみで、GitHub Secret に Cloudflare token は不要になる。

## 5. クライアント側設定（NixOS）

```nix
{
  nix.settings = {
    extra-substituters = [ "https://cf-edgenix.<account>.workers.dev" ];
    extra-trusted-public-keys = [ "nix-cache.example.com-1:xxxx=" ];
  };
}
```

`sudo nixos-rebuild switch --flake .#<host>` で反映。コマンドラインで一度だけ試したい場合は `--option extra-substituters ...` / `--option extra-trusted-public-keys ...` を渡す。

実際にどのエンドポイントが叩かれるか / 疎通確認方法は README §Using the cache from `nixos-rebuild` を参照。

## 6. 初回 publish

[テンプレート](../.github/templates/publish-cache.yml) を flake 側の `.github/workflows/publish-cache.yml` にコピーする。既定ブランチが `main` / `master` 以外なら `on.push.branches` にその名前を指定する。

Repository Variables の `PUBLISH_HOSTS` に公開する `nixosConfigurations` の名前を空白区切りで指定する（例 `laptop desktop`）。`default` などが別のホストの別名なら、片方だけ指定すると重複ビルドを避けられる。対象解決ジョブから参照するため、この値は Environment に置かない。

テンプレートを追加する最初の push から公開が始まる。既定ブランチに反映する前に Environment `production` に以下の値を登録する。

| 名前 | 種別 | 用途 |
| --- | --- | --- |
| `CACHE_PRIVATE_KEY` | Secret | NAR 署名用秘密鍵（§1 で生成したもの） |
| `CACHE_PUBLIC_KEY` | Variable | §1 の公開鍵。前回の公開物をビルドに再利用する。 |
| `ADMIN_TOKEN` | Secret | Worker 管理 API の Bearer トークン |
| `R2_ACCESS_KEY_ID` | Secret | R2 S3 互換 API のアクセスキー |
| `R2_SECRET_ACCESS_KEY` | Secret | R2 S3 互換 API のシークレットキー |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | Cloudflare アカウント ID |
| `API_BASE_URL` | Variable | §4 で記録した Worker の URL |
| `R2_BUCKET_NAME` | Variable | R2 バケット名（例: `cf-edgenix-nar`） |

各値の詳細・トークン権限・publish フロー全体は [`publish.md`](publish.md) を参照。
