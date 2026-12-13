import { fits, parseSingleRange, resolveRange } from "./range";
import type { Env } from "../types";
import { get as cachedSize, set as rememberSize } from "./size-cache";
import * as r2 from "../infrastructure/r2";
import { narR2Key } from "../infrastructure/keys";

/**
 * GET|HEAD /nar/<file-hash>.nar.zst
 *
 * 配信は Worker 経由（spec §6.2 で決定）:
 *   Workers Cache(edge) → R2 binding(ReadableStream) → Nix client
 *
 * edge 層は Workers Cache（wrangler.toml [cache]）が担う。full 200 は
 * `immutable` ヘッダに従って edge にキャッシュされ、ヒット時は Worker が起動しない。
 * request collapsing も Workers Cache 側で効くため、手書きの Cache API
 * (caches.default) は廃止した。206 は Workers Cache の仕様上保存されないため
 * `no-store` を明示し、Range リクエストは常に R2 から返す。
 *
 * `.nar.zst` は HTTP の Content-Encoding ではなく、Nix binary cache 上の
 * 圧縮済みファイルとして bytes をそのまま返す（HTTP decompression を効かせない）。
 */
export async function handleNar(
  req: Request,
  env: Pick<Env, "NAR_BUCKET">,
  fileName: string,
): Promise<Response> {
  const key = narR2Key(fileName);

  if (req.method === "HEAD") {
    const head = await r2.headObject(env, key);
    if (!head) return notFound(fileName);
    rememberSize(fileName, head.size);
    const headers = baseHeaders(head, fileName);
    headers.set("content-length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = req.headers.get("range");

  const parsed = rangeHeader && parseSingleRange(rangeHeader);
  if (parsed && parsed.kind === "range") {
    let size = cachedSize(fileName);
    // 範囲外でも GC 後は 416 より 404 を優先するため R2 で再確認する。
    if (size === undefined || !fits(parsed.range, size)) {
      const head = await r2.headObject(env, key);
      if (!head) return notFound(fileName);
      size = head.size;
      rememberSize(fileName, size);
      if (!fits(parsed.range, size)) {
        return new Response(null, {
          status: 416,
          headers: { "content-range": `bytes */${size}`, "cache-control": "no-store" },
        });
      }
    }

    const range = resolveRange(parsed.range, size);
    const obj = await r2.getObject(env, key, { range });
    if (!obj) return notFound(fileName);
    const { offset, length } = range;
    const headers = baseHeaders(obj, fileName);
    headers.set("cache-control", "no-store");
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${size}`);
    headers.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }

  const obj = await r2.getObject(env, key, {});
  if (!obj) return notFound(fileName);
  rememberSize(fileName, obj.size);

  const headers = baseHeaders(obj, fileName);
  headers.set("content-length", String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

/**
 * 404 も短 TTL で edge にキャッシュする（negative cache・narinfo と同方針）。
 * Cache-Tag `nar:<fileName>` を positive 側と共有し、publish / GC の purge で
 * negative エントリも同時に消せるようにする。
 */
function notFound(fileName: string): Response {
  return new Response("not found\n", {
    status: 404,
    headers: {
      "cache-control": "public, max-age=60",
      "cache-tag": `nar-miss,nar:${fileName}`,
    },
  });
}

function baseHeaders(obj: R2Object, fileName: string): Headers {
  const headers = new Headers();
  // .nar.zst をそのまま bytes 配信する（compression は内容の一部・C6）。
  headers.set("content-type", "application/x-nix-nar");
  // content-addressed なので immutable（Workers Cache が edge で保持する）。
  headers.set("cache-control", "public, max-age=31536000, immutable");
  headers.set("cache-tag", `nar,nar:${fileName}`);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  return headers;
}
