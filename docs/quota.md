# R2 無料枠 kill-switch

cf-edgeNix は R2 の月次無料枠を超えそうな場合に read path を自動停止する。停止対象は `/nix-cache-info`、`/<store-hash>.narinfo`、`/nar/<file-hash>.nar.zst` で、`/api/*` は状態確認と手動解除のため停止しない。

## Workers Cache との関係

read path の手前には Workers Cache（`wrangler.toml` の `[cache]`）があり、edge ヒット時は Worker 自体が起動しないため quota guard を通らない。これは意図した挙動である。

- edge ヒットは R2 / D1 に一切到達しないため、kill-switch の目的（R2 無料枠超過の防止）と矛盾しない。`killed` 中もキャッシュ済みコンテンツが配信され続けることがあるが、R2 消費はゼロ。
- `killed` 時の 503 は `Cache-Control: no-store` を付けて返すため、エラー応答が edge にキャッシュされて解除後も 503 が返り続けることはない。

## 監視対象としきい値

quota用Cron Trigger（`*/5 * * * *`）が Cloudflare GraphQL Analytics API を読み、判定結果を D1 の `quota_state` に 1 件保存する。同じ Cron で [世代 GC](publish.md#過去世代を-gc-する) の実行時期を判定する。世代の保持数に影響するのはストレージ使用量だけである。

| 指標 | 無料枠 | `warn` | `killed` |
| --- | ---: | ---: | ---: |
| R2 storage | 10 GB | 80% | 95% |
| Class A operations | 1,000,000 / month | 80% | 95% |
| Class B operations | 10,000,000 / month | 80% | 95% |

いずれか 1 指標でも 95% 以上になると `killed` になり、read path は 503 を返す。80% 以上 95% 未満では `warn` だが配信は継続する。

操作回数は UTC 月初から集計する。ストレージは直近 1 時間の最新の `payloadSize` で判定する。月平均の課金額は算出しない。

## Cloudflare token

`CF_ANALYTICS_TOKEN` は Cloudflare Dashboard で Account Analytics を読める API token として作成する。

1. Cloudflare Dashboard の API Tokens で Custom token を作成する。
2. Account permissions に `Account Analytics: Read` を付ける。
3. 対象 account をこの Worker の account に限定する。
4. 生成した token を Worker secret に保存する。

```bash
wrangler secret put CF_ANALYTICS_TOKEN
```

ローカル開発では `.dev.vars` に置ける。

```dotenv
CF_ANALYTICS_TOKEN="dev-only-or-leave-empty"
CF_ACCOUNT_ID="your-cloudflare-account-id"
```

`CF_ACCOUNT_ID` と `QUOTA_R2_BUCKET_NAME` は Secret ではないため、通常は `wrangler.toml` の `[vars]` に置く。`CF_ANALYTICS_TOKEN` は Secret として扱い、`wrangler.toml` には書かない。


## 状態確認

現在の状態は認証なしで確認できる。

```bash
curl https://cf-edgenix.example.workers.dev/api/quota/status
```

初回集計前は `state` が `ok`、`checkedAt` が `null` で、配信を許可する。

## 手動解除

次の集計で全指標が 95% 未満になると配信が再開する。月が変わると前月の停止判定は無効になる。手動で再開するには次を実行する。

```bash
curl -X POST \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://cf-edgenix.example.workers.dev/api/quota/reset
```

各 isolate は初回と 60 秒の期限切れ時に D1 を読む。停止・解除の反映には通常 60 秒程度の遅れが加わり得る。使用量の集計や D1 の応答にかかる時間は別途発生する。状態取得に失敗した場合、Worker は配信を見合わせて 503 と `Retry-After: 60` を返し、次の要求で再取得する。

手動解除しても同じ月の使用量が 95% 以上のままなら、次の Cron で再び `killed` になる。

## Billing alert との違い

Cloudflare Billing alert は通知だけを行い、既存の read path を停止しない。Nix client は `.narinfo` と NAR を大量に取得するため、通知に気付くまでの間にも R2 操作数が増える。この kill-switch は Worker 経由の配信を止めることで、無料枠超過時の追加消費を自動的に抑える。
