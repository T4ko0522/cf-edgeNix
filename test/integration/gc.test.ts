/**
 * test/integration/gc.test.ts
 *
 * computeLiveSet の統合テスト（G8）。
 * rollback_roots + published build の closure が live に含まれ、
 * 到達不能 NAR が dead 候補になることを確認する。
 *
 * 受入条件: G8 / POST /api/gc/dry-run
 */
import { beforeEach, describe, expect, test } from "vitest";
import { env } from "cloudflare:test";
import { apiApp } from "../../src/http/app";
import { getDb } from "../../src/infrastructure/db/client";
import { planGc } from "../../src/gc/plan";
import { computeLiveSet } from "../../src/gc/plan";
import { handleNarinfo } from "../../src/delivery/narinfo";
import type { Env } from "../../src/types";

// ─── ヘルパ ─────────────────────────────────────────────────────────────────

async function applyMigrations(db1: D1Database) {
  const stmts = [
    `CREATE TABLE IF NOT EXISTS \`build_closure\` (\`build_id\` text NOT NULL, \`store_hash\` text NOT NULL, \`nar_key\` text, PRIMARY KEY(\`build_id\`, \`store_hash\`))`,
    `CREATE INDEX IF NOT EXISTS \`idx_build_closure_store\` ON \`build_closure\` (\`store_hash\`)`,
    `CREATE TABLE IF NOT EXISTS \`build_manifests\` (\`build_id\` text PRIMARY KEY NOT NULL, \`host\` text NOT NULL, \`system\` text NOT NULL, \`git_rev\` text NOT NULL, \`flake_lock_hash\` text NOT NULL, \`toplevel_store_path\` text NOT NULL, \`closure_json_key\` text NOT NULL, \`manifest_key\` text NOT NULL, \`manifest_hash\` text NOT NULL, \`created_at\` integer NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS \`idx_build_manifests_host\` ON \`build_manifests\` (\`host\`, \`created_at\`)`,
    `CREATE TABLE IF NOT EXISTS \`builds\` (\`id\` text PRIMARY KEY NOT NULL, \`host\` text NOT NULL, \`system\` text NOT NULL, \`git_rev\` text NOT NULL, \`flake_lock_hash\` text NOT NULL, \`toplevel_store_path\` text NOT NULL, \`status\` text DEFAULT 'staging' NOT NULL, \`retention_class\` text, \`restorable\` integer DEFAULT 0 NOT NULL, \`created_at\` integer NOT NULL, \`published_at\` integer)`,
    `CREATE INDEX IF NOT EXISTS \`idx_builds_host_published\` ON \`builds\` (\`host\`, \`published_at\`)`,
    `CREATE TABLE IF NOT EXISTS \`nar_files\` (\`file_hash\` text PRIMARY KEY NOT NULL, \`nar_key\` text NOT NULL, \`file_size\` integer NOT NULL, \`compression\` text NOT NULL, \`created_at\` integer NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS \`pinned_builds\` (\`build_id\` text PRIMARY KEY NOT NULL, \`pinned_at\` integer NOT NULL, \`reason\` text)`,
    `CREATE TABLE IF NOT EXISTS \`gc_marks\` (\`nar_key\` text PRIMARY KEY NOT NULL, \`marked_at\` integer NOT NULL, \`narinfo_deleted_at\` integer)`,
    `CREATE TABLE IF NOT EXISTS \`rollback_roots\` (\`id\` text PRIMARY KEY NOT NULL, \`host\` text NOT NULL, \`build_id\` text NOT NULL, \`reason\` text, \`pinned\` integer DEFAULT 0 NOT NULL, \`keep_until\` integer, \`created_at\` integer NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS \`store_paths\` (\`store_hash\` text PRIMARY KEY NOT NULL, \`store_path\` text NOT NULL, \`narinfo_key\` text NOT NULL, \`nar_key\` text NOT NULL, \`nar_hash\` text NOT NULL, \`nar_size\` integer NOT NULL, \`file_hash\` text NOT NULL, \`file_size\` integer NOT NULL, \`compression\` text NOT NULL, \`first_seen_build_id\` text, \`created_at\` integer NOT NULL)`,
  ];
  for (const stmt of stmts) {
    await db1.prepare(stmt).run();
  }
}

function authedEnv() {
  return { ...(env as object), ADMIN_TOKEN: "gc-test-token" } as unknown as Env;
}

function makeWriteReq(path: string, body: unknown) {
  return new Request(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer gc-test-token",
    },
    body: JSON.stringify(body),
  });
}

function makePatchReq(path: string, body: unknown) {
  return new Request(`https://example.com${path}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer gc-test-token",
    },
    body: JSON.stringify(body),
  });
}

function makeReadReq(path: string) {
  return new Request(`https://example.com${path}`, {
    headers: { authorization: "Bearer gc-test-token" },
  });
}

// ─── フィクスチャ ─────────────────────────────────────────────────────────────

const HOST = "gc-test-host";
const BUILD_ID = "gc-test-build-001";

// フィクスチャ: 実形式（Nix base32 小文字英数字）
const GC_HASH = "0000000000000000aaaa1111bbbb2222";
const GC_NAR_HASH = "sha256:" + "a".repeat(64);
const GC_FILE_HASH = "sha256:" + "b".repeat(64);
const GC_MANIFEST_HASH = "sha256:" + "c".repeat(64);

const liveNarKey = `nar/${GC_HASH}.nar.zst`;
// dead: store_paths に存在するが live build の closure に含まれない NAR
const deadHash = "dddd4444dddd4444eeee5555eeee5555";
const deadNarKey = `nar/${deadHash}.nar.zst`;
const deadNarinfoKey = `${deadHash}.narinfo`;

const startBody = {
  build: {
    id: BUILD_ID,
    host: HOST,
    system: "x86_64-linux",
    gitRev: "gcrev",
    flakeLockHash: "sha256:gclock",
    toplevelStorePath: `/nix/store/${GC_HASH}-pkg`,
    createdAt: 1700000200000,
  },
};

const liveStorePath = {
  storeHash: GC_HASH,
  storePath: `/nix/store/${GC_HASH}-pkg`,
  narinfoKey: `${GC_HASH}.narinfo`,
  narKey: liveNarKey,
  narHash: GC_NAR_HASH,
  narSize: 5000,
  fileHash: GC_FILE_HASH,
  fileSize: 2500,
  compression: "zstd",
};

const ingestBody = { storePaths: [liveStorePath] };

const finalizeBody = {
  manifest: {
    host: HOST,
    system: "x86_64-linux",
    gitRev: "gcrev",
    flakeLockHash: "sha256:gclock",
    toplevelStorePath: `/nix/store/${GC_HASH}-pkg`,
    closureJsonKey: "manifests/gc-test-build-001/closure.json",
    manifestKey: "manifests/gc-test-build-001/manifest.json",
    manifestHash: GC_MANIFEST_HASH,
  },
};

async function cleanupTables(db1: D1Database) {
  for (const table of [
    "build_closure",
    "build_manifests",
    "nar_files",
    "pinned_builds",
    "gc_marks",
    "rollback_roots",
    "store_paths",
    "builds",
  ]) {
    await db1.prepare(`DELETE FROM ${table}`).run();
  }
}

// dead store_path を直接 D1 に INSERT するヘルパ（live build の closure には含めない）
async function insertDeadStorePath(
  db1: D1Database,
  input: {
    storeHash?: string;
    narKey?: string;
    fileHash?: string;
  } = {},
) {
  const storeHash = input.storeHash ?? deadHash;
  const narKey = input.narKey ?? deadNarKey;
  const fileHash = input.fileHash ?? "sha256:" + "e".repeat(64);
  await db1.prepare(
    `INSERT INTO store_paths (store_hash, store_path, narinfo_key, nar_key, nar_hash, nar_size, file_hash, file_size, compression, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    storeHash,
    `/nix/store/${storeHash}-dead`,
    `${storeHash}.narinfo`,
    narKey,
    "sha256:" + "d".repeat(64),
    9999,
    fileHash,
    4999,
    "zstd",
    Date.now(),
  ).run();
  // narinfo ファイルも追加
  await db1.prepare(
    `INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(fileHash, narKey, 4999, "zstd", Date.now()).run();
}

async function countRows(db1: D1Database, table: string, column: string, value: string) {
  const row = await db1.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`)
    .bind(value)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function putDeadObjects(eenv: Env, storeHash = deadHash, narKey = deadNarKey) {
  await eenv.NAR_BUCKET.put(`${storeHash}.narinfo`, `StorePath: /nix/store/${storeHash}-dead`);
  await eenv.NAR_BUCKET.put(narKey, "dead nar");
}

async function markGraceElapsed(db1: D1Database, narKeys: string[]) {
  const elapsed = Date.now() - 60 * 60 * 1000 - 1;
  for (const narKey of narKeys) {
    await db1.prepare(
      `INSERT INTO gc_marks (nar_key, marked_at, narinfo_deleted_at) VALUES (?, ?, ?)`,
    ).bind(narKey, elapsed, elapsed).run();
  }
}

async function createStagingBuild(
  eenv: Env,
  input: {
    buildId: string;
    storeHash: string;
    createdAt: number;
    fileHashChar: string;
  },
) {
  const narKey = `nar/${input.storeHash}.nar.zst`;
  const startRes = await apiApp.fetch(
    makeWriteReq("/api/publish/start", {
      build: {
        id: input.buildId,
        host: HOST,
        system: "x86_64-linux",
        gitRev: `rev-${input.buildId}`,
        flakeLockHash: `sha256:lock-${input.buildId}`,
        toplevelStorePath: `/nix/store/${input.storeHash}-pkg`,
        createdAt: input.createdAt,
      },
    }),
    eenv,
  );
  expect(startRes.status).toBe(200);

  const ingestRes = await apiApp.fetch(
    makeWriteReq(`/api/publish/${input.buildId}/ingest`, {
      storePaths: [{
        storeHash: input.storeHash,
        storePath: `/nix/store/${input.storeHash}-pkg`,
        narinfoKey: `${input.storeHash}.narinfo`,
        narKey,
        narHash: "sha256:" + input.fileHashChar.repeat(64),
        narSize: 3000,
        fileHash: "sha256:" + input.fileHashChar.repeat(64),
        fileSize: 1500,
        compression: "zstd",
      }],
    }),
    eenv,
  );
  expect(ingestRes.status).toBe(200);

  return { narKey };
}

async function insertBuildWithClosure(
  db1: D1Database,
  input: {
    buildId: string;
    storeHash: string;
    createdAt: number;
    publishedAt: number | null;
    fileHashChar: string;
    status?: "published" | "failed";
  },
) {
  const narKey = `nar/${input.storeHash}.nar.zst`;
  await db1.prepare(
    `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.buildId,
    HOST,
    "x86_64-linux",
    `rev-${input.buildId}`,
    `sha256:lock-${input.buildId}`,
    `/nix/store/${input.storeHash}-pkg`,
    input.status ?? "failed",
    input.createdAt,
    input.publishedAt,
  ).run();
  await db1.prepare(
    `INSERT INTO store_paths (store_hash, store_path, narinfo_key, nar_key, nar_hash, nar_size, file_hash, file_size, compression, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.storeHash,
    `/nix/store/${input.storeHash}-pkg`,
    `${input.storeHash}.narinfo`,
    narKey,
    "sha256:" + input.fileHashChar.repeat(64),
    3000,
    "sha256:" + input.fileHashChar.repeat(64),
    1500,
    "zstd",
    input.createdAt,
  ).run();
  await db1.prepare(
    `INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind("sha256:" + input.fileHashChar.repeat(64), narKey, 1500, "zstd", input.createdAt).run();
  await db1.prepare(
    `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, ?)`,
  ).bind(input.buildId, input.storeHash, narKey).run();

  return { narKey };
}

// ingest upsert 後の orphan 状態を D1/R2 に直接組み上げるヘルパ。
// store_paths(narKey=live) は published build から参照される live 状態、
// nar_files には live + orphan の 2 行、R2 には narinfo と両方の NAR を置く。
async function insertOrphanState(
  db1: D1Database,
  eenv: Env,
  input: {
    storeHash: string;
    liveNarKey: string;
    liveFileHash: string;
    orphanNarKey: string;
    orphanFileHash: string;
    buildId: string;
  },
) {
  const now = Date.now();
  await db1.prepare(
    `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.buildId,
    HOST,
    "x86_64-linux",
    `rev-${input.buildId}`,
    `sha256:lock-${input.buildId}`,
    `/nix/store/${input.storeHash}-pkg`,
    "published",
    now,
    now,
  ).run();
  await db1.prepare(
    `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, ?)`,
  ).bind(input.buildId, input.storeHash, input.liveNarKey).run();
  await db1.prepare(
    `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
     VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, ?)`,
  ).bind(
    `${input.buildId}-old`,
    HOST,
    "x86_64-linux",
    `rev-${input.buildId}-old`,
    `sha256:lock-${input.buildId}-old`,
    `/nix/store/${input.storeHash}-pkg`,
    now - 1,
    now - 1,
  ).run();
  await db1.prepare(
    `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, ?)`,
  ).bind(`${input.buildId}-old`, input.storeHash, input.orphanNarKey).run();
  await db1.prepare(
    `INSERT INTO store_paths (store_hash, store_path, narinfo_key, nar_key, nar_hash, nar_size, file_hash, file_size, compression, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.storeHash,
    `/nix/store/${input.storeHash}-pkg`,
    `${input.storeHash}.narinfo`,
    input.liveNarKey,
    "sha256:" + "a".repeat(64),
    5000,
    input.liveFileHash,
    2500,
    "zstd",
    now,
  ).run();
  await db1.prepare(
    `INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(input.liveFileHash, input.liveNarKey, 2500, "zstd", now).run();
  await db1.prepare(
    `INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(input.orphanFileHash, input.orphanNarKey, 2200, "zstd", now).run();
  await eenv.NAR_BUCKET.put(`${input.storeHash}.narinfo`, `URL: ${input.liveNarKey}\n`);
  await eenv.NAR_BUCKET.put(input.liveNarKey, "live nar");
  await eenv.NAR_BUCKET.put(input.orphanNarKey, "orphan nar");
}

beforeEach(async () => {
  const db1 = (env as unknown as Env).CONTROL_DB;
  await applyMigrations(db1);
  await cleanupTables(db1);
});

// ─── POST /api/gc/dry-run ─────────────────────────────────────────────────────

describe("POST /api/gc/dry-run（G8）", () => {
  test("published build なし: GC dry-run が 200 を返す", async () => {
    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/dry-run", {}),
      authedEnv(),
    );
    // computeLiveSet は実装済みなので 200 を厳格に期待する
    expect(res.status).toBe(200);
  });

  test("published build なし: live_nar_keys は空配列", async () => {
    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/dry-run", {}),
      authedEnv(),
    );
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Array.isArray(body["live_nar_keys"])).toBe(true);
    expect((body["live_nar_keys"] as string[]).length).toBe(0);
  });

  test("ADMIN_TOKEN なしで 403", async () => {
    const e = { ...(env as object) } as Record<string, unknown>;
    delete e["ADMIN_TOKEN"];
    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/dry-run", {}),
      e as unknown as Env,
    );
    expect(res.status).toBe(403);
  });

  test("published build の NAR key が live_nar_keys に含まれる", async () => {
    const eenv = authedEnv();

    // publish フロー
    const startRes = await apiApp.fetch(makeWriteReq("/api/publish/start", {
      build: { ...startBody.build, createdAt: Date.now() },
    }), eenv);
    expect(startRes.status).toBe(200);
    const ingestRes = await apiApp.fetch(
      makeWriteReq(`/api/publish/${BUILD_ID}/ingest`, ingestBody),
      eenv,
    );
    expect(ingestRes.status).toBe(200);
    const finalizeRes = await apiApp.fetch(
      makeWriteReq(`/api/publish/${BUILD_ID}/finalize`, finalizeBody),
      eenv,
    );
    expect(finalizeRes.status).toBe(200);

    // GC dry-run
    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/dry-run", {}),
      eenv,
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    const liveKeys = body["live_nar_keys"] as string[];
    expect(Array.isArray(liveKeys)).toBe(true);
    expect(liveKeys).toContain(liveNarKey);
  });

  test("24時間を超えた staging build は dead_candidates に含まれる", async () => {
    const eenv = authedEnv();
    const staleCreatedAt = Date.now() - 24 * 60 * 60 * 1000 - 1;
    const { narKey } = await createStagingBuild(eenv, {
      buildId: "gc-stale-staging",
      storeHash: "stageoldstageoldstageoldstageold",
      createdAt: staleCreatedAt,
      fileHashChar: "f",
    });
    await eenv.CONTROL_DB.prepare(
      "UPDATE builds SET created_at = ? WHERE id = 'gc-stale-staging'",
    ).bind(staleCreatedAt).run();

    const liveSet = await computeLiveSet(getDb(eenv));
    expect(liveSet.liveNarKeys).not.toContain(narKey);
    expect(liveSet.deadCandidates).toContain(narKey);
  });

  test("stale staging を start で再開すると server time で保護期間を更新する", async () => {
    const eenv = authedEnv();
    const buildId = "gc-resumed-staging";
    const storeHash = "stageresumestageresumestageresume";
    const { narKey } = await createStagingBuild(eenv, {
      buildId,
      storeHash,
      createdAt: 1,
      fileHashChar: "e",
    });
    await eenv.CONTROL_DB.prepare("UPDATE builds SET created_at = 1 WHERE id = ?")
      .bind(buildId).run();

    const restart = await apiApp.fetch(makeWriteReq("/api/publish/start", {
      build: {
        id: buildId,
        host: HOST,
        system: "x86_64-linux",
        gitRev: `rev-${buildId}`,
        flakeLockHash: `sha256:lock-${buildId}`,
        toplevelStorePath: `/nix/store/${storeHash}-pkg`,
        createdAt: 1,
      },
    }), eenv);
    expect(restart.status).toBe(200);

    const liveSet = await computeLiveSet(getDb(eenv));
    expect(liveSet.liveNarKeys).toContain(narKey);
  });

  test("GC mark 済み staging の heartbeat は 409 で拒否する", async () => {
    const eenv = authedEnv();
    const buildId = "gc-marked-staging";
    const storeHash = "stagemarkedstagemarkedstagemarked";
    const { narKey } = await createStagingBuild(eenv, {
      buildId,
      storeHash,
      createdAt: 1,
      fileHashChar: "d",
    });
    await markGraceElapsed(eenv.CONTROL_DB, [narKey]);

    const restart = await apiApp.fetch(makeWriteReq("/api/publish/start", {
      build: {
        id: buildId,
        host: HOST,
        system: "x86_64-linux",
        gitRev: `rev-${buildId}`,
        flakeLockHash: `sha256:lock-${buildId}`,
        toplevelStorePath: `/nix/store/${storeHash}-pkg`,
        createdAt: 1,
      },
    }), eenv);
    expect(restart.status).toBe(409);
  });

  test("24時間以内の staging build は live_nar_keys に含まれる", async () => {
    const eenv = authedEnv();

    // start のみ（finalize しない）
    const startRes = await apiApp.fetch(makeWriteReq("/api/publish/start", {
      build: { ...startBody.build, createdAt: Date.now() },
    }), eenv);
    expect(startRes.status).toBe(200);
    const ingestRes = await apiApp.fetch(
      makeWriteReq(`/api/publish/${BUILD_ID}/ingest`, ingestBody),
      eenv,
    );
    expect(ingestRes.status).toBe(200);

    // GC dry-run
    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/dry-run", {}),
      eenv,
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    const liveKeys = body["live_nar_keys"] as string[];
    expect(liveKeys).toContain(liveNarKey);
  });

  test("dead_candidates に到達不能 NAR が含まれる", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;

    // live build を publish
    await apiApp.fetch(makeWriteReq("/api/publish/start", startBody), eenv);
    await apiApp.fetch(makeWriteReq(`/api/publish/${BUILD_ID}/ingest`, ingestBody), eenv);
    await apiApp.fetch(makeWriteReq(`/api/publish/${BUILD_ID}/finalize`, finalizeBody), eenv);

    // dead store_path を直接 INSERT（どの live build の closure にも含まれない）
    await insertDeadStorePath(db1);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/dry-run", {}),
      eenv,
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    const liveKeys = body["live_nar_keys"] as string[];
    const deadCandidates = body["dead_candidates"] as string[];

    expect(liveKeys).toContain(liveNarKey);
    expect(deadCandidates).toContain(deadNarKey);
    // live NAR は dead_candidates に入らない
    expect(deadCandidates).not.toContain(liveNarKey);
  });

  test("rollback_root として登録された staging build の NAR は live に含まれる（rollback 独立寄与）", async () => {
    const eenv = authedEnv();

    // Build A: published (live に含まれる）
    const BUILD_A_HASH = "aaaa1111aaaa1111bbbb2222bbbb2222";
    const BUILD_A_ID = "gc-rollback-build-A";
    const buildANarKey = `nar/${BUILD_A_HASH}.nar.zst`;

    const startBodyA = {
      build: {
        id: BUILD_A_ID,
        host: HOST,
        system: "x86_64-linux",
        gitRev: "revA",
        flakeLockHash: "sha256:lockA",
        toplevelStorePath: `/nix/store/${BUILD_A_HASH}-pkg`,
        createdAt: 1700000100000,
      },
    };
    const ingestBodyA = {
      storePaths: [{
        storeHash: BUILD_A_HASH,
        storePath: `/nix/store/${BUILD_A_HASH}-pkg`,
        narinfoKey: `${BUILD_A_HASH}.narinfo`,
        narKey: buildANarKey,
        narHash: "sha256:" + "1".repeat(64),
        narSize: 3000,
        fileHash: "sha256:" + "2".repeat(64),
        fileSize: 1500,
        compression: "zstd",
      }],
    };
    const finalizeBodyA = {
      manifest: {
        host: HOST,
        system: "x86_64-linux",
        gitRev: "revA",
        flakeLockHash: "sha256:lockA",
        toplevelStorePath: `/nix/store/${BUILD_A_HASH}-pkg`,
        closureJsonKey: `manifests/${BUILD_A_ID}/closure.json`,
        manifestKey: `manifests/${BUILD_A_ID}/manifest.json`,
        manifestHash: "sha256:" + "3".repeat(64),
      },
    };

    await apiApp.fetch(makeWriteReq("/api/publish/start", startBodyA), eenv);
    await apiApp.fetch(makeWriteReq(`/api/publish/${BUILD_A_ID}/ingest`, ingestBodyA), eenv);
    await apiApp.fetch(makeWriteReq(`/api/publish/${BUILD_A_ID}/finalize`, finalizeBodyA), eenv);

    // Build B: staging のまま（published しない）。rollback root に登録する。
    const BUILD_B_HASH = "cccc3333cccc3333dddd4444dddd4444";
    const BUILD_B_ID = "gc-rollback-build-B";
    const buildBNarKey = `nar/${BUILD_B_HASH}.nar.zst`;

    const startBodyB = {
      build: {
        id: BUILD_B_ID,
        host: HOST,
        system: "x86_64-linux",
        gitRev: "revB",
        flakeLockHash: "sha256:lockB",
        toplevelStorePath: `/nix/store/${BUILD_B_HASH}-pkg`,
        createdAt: 1700000050000,
      },
    };
    const ingestBodyB = {
      storePaths: [{
        storeHash: BUILD_B_HASH,
        storePath: `/nix/store/${BUILD_B_HASH}-pkg`,
        narinfoKey: `${BUILD_B_HASH}.narinfo`,
        narKey: buildBNarKey,
        narHash: "sha256:" + "4".repeat(64),
        narSize: 4000,
        fileHash: "sha256:" + "5".repeat(64),
        fileSize: 2000,
        compression: "zstd",
      }],
    };

    await apiApp.fetch(makeWriteReq("/api/publish/start", startBodyB), eenv);
    await apiApp.fetch(makeWriteReq(`/api/publish/${BUILD_B_ID}/ingest`, ingestBodyB), eenv);
    // finalize しない（staging のまま）

    // Build B を rollback_root に登録する
    const rollbackRes = await apiApp.fetch(
      makeWriteReq(`/api/hosts/${HOST}/rollback`, {
        build_id: BUILD_B_ID,
        reason: "rollback isolation test",
        pinned: true,
      }),
      eenv,
    );
    expect(rollbackRes.status).toBe(200);

    // GC dry-run
    const gcRes = await apiApp.fetch(
      makeWriteReq("/api/gc/dry-run", {}),
      eenv,
    );
    expect(gcRes.status).toBe(200);

    const body = await gcRes.json() as Record<string, unknown>;
    const liveKeys = body["live_nar_keys"] as string[];

    // Build A（published）の NAR は live に入る
    expect(liveKeys).toContain(buildANarKey);

    // Build B（staging だが rollback_root 登録）の NAR は live に含まれる
    // ここが rollback_roots 分岐の独立寄与を検証するポイント。
    // Build B は published でないため、rollback_roots テーブルの寄与がなければ dead になる。
    expect(liveKeys).toContain(buildBNarKey);
  });

  test("keep_generations: host ごとに最新 3 published 世代が保護される", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;

    const buildsToCreate = [
      {
        buildId: "gc-keep-build-1",
        storeHash: "keep0001keep0001keep0001keep0001",
        createdAt: 1700000001000,
        publishedAt: 1000,
        fileHashChar: "1",
        status: "published" as const,
      },
      {
        buildId: "gc-keep-build-2",
        storeHash: "keep0002keep0002keep0002keep0002",
        createdAt: 1700000002000,
        publishedAt: 2000,
        fileHashChar: "2",
        status: "published" as const,
      },
      {
        buildId: "gc-keep-build-3",
        storeHash: "keep0003keep0003keep0003keep0003",
        createdAt: 1700000003000,
        publishedAt: 3000,
        fileHashChar: "3",
        status: "published" as const,
      },
      {
        buildId: "gc-keep-build-4",
        storeHash: "keep0004keep0004keep0004keep0004",
        createdAt: 1700000004000,
        publishedAt: 4000,
        fileHashChar: "4",
        status: "published" as const,
      },
    ];

    const created: Awaited<ReturnType<typeof insertBuildWithClosure>>[] = [];
    for (const build of buildsToCreate) {
      created.push(await insertBuildWithClosure(db1, build));
    }

    const liveSet = await computeLiveSet(getDb(eenv));
    const liveKeys = liveSet.liveNarKeys;
    const deadCandidates = liveSet.deadCandidates;

    expect(liveKeys).toEqual(expect.arrayContaining([
      created[1]!.narKey,
      created[2]!.narKey,
      created[3]!.narKey,
    ]));
    expect(deadCandidates).toContain(created[0]!.narKey);
    expect(deadCandidates).not.toEqual(expect.arrayContaining([
      created[1]!.narKey,
      created[2]!.narKey,
      created[3]!.narKey,
    ]));
  });

  test("pinned_builds: pin された build の closure が live 扱いになる", async () => {
    const eenv = authedEnv();
    const { narKey } = await createStagingBuild(eenv, {
      buildId: "gc-pinned-build-1",
      storeHash: "pin00001pin00001pin00001pin00001",
      createdAt: 1700000001000,
      fileHashChar: "5",
    });

    const patchRes = await apiApp.fetch(
      makePatchReq("/api/builds/gc-pinned-build-1", {
        pinned: true,
        reason: "integration test pin",
      }),
      eenv,
    );
    expect(patchRes.status).toBe(200);

    const liveSet = await computeLiveSet(getDb(eenv), 0);
    expect(liveSet.liveNarKeys).toContain(narKey);
    expect(liveSet.deadCandidates).not.toContain(narKey);
  });

  test("dead_candidates は staleness が古い順に並ぶ", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;

    const newest = await insertBuildWithClosure(db1, {
      buildId: "gc-stale-build-newest",
      storeHash: "stale003stale003stale003stale003",
      createdAt: 1700000003000,
      publishedAt: 3000,
      fileHashChar: "6",
    });
    const oldest = await insertBuildWithClosure(db1, {
      buildId: "gc-stale-build-oldest",
      storeHash: "stale001stale001stale001stale001",
      createdAt: 1700000001000,
      publishedAt: 1000,
      fileHashChar: "7",
    });
    const middle = await insertBuildWithClosure(db1, {
      buildId: "gc-stale-build-middle",
      storeHash: "stale002stale002stale002stale002",
      createdAt: 1700000002000,
      publishedAt: 2000,
      fileHashChar: "8",
    });

    const liveSet = await computeLiveSet(getDb(eenv), 0);
    expect(liveSet.deadCandidates).toEqual([
      oldest.narKey,
      middle.narKey,
      newest.narKey,
    ]);
  });

  test("ingest upsert 後の orphan narKey が dead_candidates に入る", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;

    const orphanStoreHash = "orph0001orph0001orph0001orph0001";
    const orphanLiveNarKey = `nar/orph-live-1.nar.zst`;
    const orphanOldNarKey = `nar/orph-old-1.nar.zst`;

    await insertOrphanState(db1, eenv, {
      storeHash: orphanStoreHash,
      liveNarKey: orphanLiveNarKey,
      liveFileHash: "sha256:" + "a".repeat(64),
      orphanNarKey: orphanOldNarKey,
      orphanFileHash: "sha256:" + "b".repeat(64),
      buildId: "gc-orphan-dry-run-build",
    });

    const res = await apiApp.fetch(makeWriteReq("/api/gc/dry-run", {}), eenv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    const liveKeys = body["live_nar_keys"] as string[];
    const deadCandidates = body["dead_candidates"] as string[];

    expect(liveKeys).toContain(orphanLiveNarKey);
    expect(deadCandidates).toContain(orphanOldNarKey);
    expect(deadCandidates).not.toContain(orphanLiveNarKey);
  });

  test("同一 store hash は過去世代 NAR と current narinfo の NAR を両方保持する", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const storeHash = "samehashsamehashsamehashsamehash";
    const oldNarKey = "nar/oldversion.nar.zst";
    const newNarKey = "nar/newversion.nar.zst";

    for (const [id, narKey, publishedAt] of [
      ["same-hash-old", oldNarKey, 1000],
      ["same-hash-new", newNarKey, 2000],
    ] as const) {
      await db1.prepare(
        `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
         VALUES (?, ?, 'x86_64-linux', ?, 'lock', ?, 'published', ?, ?)`,
      ).bind(id, HOST, id, `/nix/store/${storeHash}-pkg`, publishedAt, publishedAt).run();
      await db1.prepare(
        `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, ?)`,
      ).bind(id, storeHash, narKey).run();
    }
    await db1.prepare(
      `INSERT INTO store_paths (store_hash, store_path, narinfo_key, nar_key, nar_hash, nar_size, file_hash, file_size, compression, created_at)
       VALUES (?, ?, ?, ?, ?, 10, ?, 5, 'zstd', 2000)`,
    ).bind(
      storeHash,
      `/nix/store/${storeHash}-pkg`,
      `${storeHash}.narinfo`,
      newNarKey,
      "sha256:" + "a".repeat(64),
      "sha256:" + "b".repeat(64),
    ).run();
    for (const [narKey, char] of [[oldNarKey, "c"], [newNarKey, "b"]] as const) {
      await db1.prepare(
        `INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at) VALUES (?, ?, 5, 'zstd', 2000)`,
      ).bind(`sha256:${char.repeat(64)}`, narKey).run();
    }
    await db1.prepare(
      `INSERT INTO pinned_builds (build_id, pinned_at, reason) VALUES ('same-hash-old', 2000, 'keep')`,
    ).run();
    await db1.prepare(
      `UPDATE builds SET restorable = 0 WHERE id = 'same-hash-old'`,
    ).run();

    const liveSet = await computeLiveSet(getDb(eenv), 0);
    expect(liveSet.liveNarKeys).toEqual(expect.arrayContaining([oldNarKey, newNarKey]));
    expect(liveSet.deadCandidates).not.toContain(newNarKey);
    expect(liveSet.deadCandidates).not.toContain(oldNarKey);
    await db1.prepare(
      `INSERT INTO build_manifests (build_id, host, system, git_rev, flake_lock_hash, toplevel_store_path, closure_json_key, manifest_key, manifest_hash, created_at)
       VALUES ('same-hash-old', ?, 'x86_64-linux', 'same-hash-old', 'lock', ?, 'manifests/same-hash-old/closure.json', 'manifests/same-hash-old/manifest.json', ?, 1)`,
    ).bind(HOST, `/nix/store/${storeHash}-pkg`, "sha256:" + "d".repeat(64)).run();
    const manifestRes = await apiApp.fetch(
      makeReadReq("/api/builds/same-hash-old/manifest.json"),
      eenv,
    );
    expect(await manifestRes.json()).toEqual(expect.objectContaining({ restorable: false }));
    const repinRes = await apiApp.fetch(
      makePatchReq("/api/builds/same-hash-old", { pinned: true }),
      eenv,
    );
    expect(repinRes.status).toBe(409);
  });

  test("未バックフィルの closure がある間は fail-closed で削除候補を返さない", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    await insertDeadStorePath(db1);
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES ('legacy-build', ?, NULL)`,
    ).bind(deadHash).run();

    const liveSet = await computeLiveSet(getDb(eenv), 0);
    expect(liveSet.deadCandidates).toEqual([]);
    expect(liveSet.liveNarKeys).toContain(deadNarKey);
  });

  test.each(["legacy", "ownership"] as const)("backfill API が %s manifest から所有NAR参照を復元する", async (format) => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const buildId = "legacy-backfill-build";
    const manifestKey = `manifests/${buildId}/manifest.json`;
    const manifestText = JSON.stringify(format === "legacy" ? {
      buildId,
      storePaths: [{ storeHash: deadHash, narKey: deadNarKey }],
    } : {
      version: 2,
      buildId,
      closure: {
        owned: [{ storeHash: deadHash, narKey: deadNarKey }],
        external: [{ storePath: "/nix/store/external-external", substituterUrl: "https://cache.nixos.org" }],
      },
    });
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(manifestText)),
    );
    const manifestHash = `sha256:${[...digest]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")}`;
    await insertDeadStorePath(db1);
    await db1.prepare(
      `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
       VALUES (?, ?, 'x86_64-linux', 'rev', 'lock', ?, 'published', 1, 1)`,
    ).bind(buildId, HOST, `/nix/store/${deadHash}-dead`).run();
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, NULL)`,
    ).bind(buildId, deadHash).run();
    await db1.prepare(
      `INSERT INTO build_manifests (build_id, host, system, git_rev, flake_lock_hash, toplevel_store_path, closure_json_key, manifest_key, manifest_hash, created_at)
       VALUES (?, ?, 'x86_64-linux', 'rev', 'lock', ?, ?, ?, ?, 1)`,
    ).bind(
      buildId,
      HOST,
      `/nix/store/${deadHash}-dead`,
      `manifests/${buildId}/closure.json`,
      manifestKey,
      manifestHash,
    ).run();
    await eenv.NAR_BUCKET.put(manifestKey, manifestText);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/backfill", { max_rows: 5 }),
      eenv,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      builds_processed: 1,
      closure_rows_updated: 1,
      closure_rows_pruned: 0,
      closure_rows_remaining: 0,
      next_cursor: null,
      errors: [],
    });
    const closure = await db1.prepare(
      "SELECT nar_key FROM build_closure WHERE build_id = ? AND store_hash = ?",
    ).bind(buildId, deadHash).first<{ nar_key: string | null }>();
    expect(closure?.nar_key).toBe(deadNarKey);
  });

  test("manifest のない期限切れ staging closure を pruned 化して fail-closed を解除する", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const buildId = "legacy-abandoned-staging";
    await insertDeadStorePath(db1);
    await db1.prepare(
      `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, restorable, created_at)
       VALUES (?, ?, 'x86_64-linux', 'rev', 'lock', ?, 'staging', 0, ?)`,
    ).bind(buildId, HOST, `/nix/store/${deadHash}-dead`, Date.now() - 24 * 60 * 60 * 1000 - 1).run();
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, NULL)`,
    ).bind(buildId, deadHash).run();

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/backfill", { max_rows: 20 }),
      eenv,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      builds_processed: 1,
      closure_rows_updated: 0,
      closure_rows_pruned: 1,
      closure_rows_remaining: 0,
      next_cursor: null,
      errors: [],
    });
    const build = await db1.prepare("SELECT status, restorable FROM builds WHERE id = ?")
      .bind(buildId).first<{ status: string; restorable: number }>();
    expect(build).toEqual({ status: "pruned", restorable: 0 });
    expect((await computeLiveSet(getDb(eenv))).deadCandidates).toContain(deadNarKey);
  });

  test("manifest のない期限切れ staging は R2 narinfo から NAR provenance を回復する", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const buildId = "legacy-staging-with-narinfo";
    const storeHash = "legacy01legacy01legacy01legacy01";
    const publishedNarKey = "nar/legacyold.nar.zst";
    const currentNarKey = "nar/legacynew.nar.zst";
    await insertDeadStorePath(db1, {
      storeHash,
      narKey: currentNarKey,
      fileHash: "sha256:" + "a".repeat(64),
    });
    await db1.prepare(
      `INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at)
       VALUES (?, ?, 100, 'zstd', 1)`,
    ).bind("sha256:" + "b".repeat(64), publishedNarKey).run();
    await db1.prepare(
      `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, restorable, created_at)
       VALUES (?, ?, 'x86_64-linux', 'rev', 'lock', ?, 'staging', 0, ?)`,
    ).bind(buildId, HOST, `/nix/store/${storeHash}-pkg`, Date.now() - 24 * 60 * 60 * 1000 - 1).run();
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, NULL)`,
    ).bind(buildId, storeHash).run();
    await eenv.NAR_BUCKET.put(`${storeHash}.narinfo`, `URL: ${publishedNarKey}\n`);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/backfill", { max_rows: 20 }),
      eenv,
    );
    const body = await res.json() as {
      closure_rows_updated: number;
      closure_rows_pruned: number;
      closure_rows_remaining: number;
    };
    expect(body).toEqual(expect.objectContaining({
      closure_rows_updated: 1,
      closure_rows_pruned: 0,
      closure_rows_remaining: 0,
    }));
    const closure = await db1.prepare(
      "SELECT nar_key FROM build_closure WHERE build_id = ? AND store_hash = ?",
    ).bind(buildId, storeHash).first<{ nar_key: string | null }>();
    expect(closure?.nar_key).toBe(publishedNarKey);
    const build = await db1.prepare("SELECT status, restorable FROM builds WHERE id = ?")
      .bind(buildId).first<{ status: string; restorable: number }>();
    expect(build).toEqual({ status: "pruned", restorable: 0 });
  });

  test("manifest のない24時間以内の staging closure は backfill で削除しない", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const buildId = "legacy-active-staging";
    await insertDeadStorePath(db1);
    await db1.prepare(
      `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, restorable, created_at)
       VALUES (?, ?, 'x86_64-linux', 'rev', 'lock', ?, 'staging', 0, ?)`,
    ).bind(buildId, HOST, `/nix/store/${deadHash}-dead`, Date.now()).run();
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, NULL)`,
    ).bind(buildId, deadHash).run();

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/backfill", { max_rows: 20 }),
      eenv,
    );
    const body = await res.json() as {
      closure_rows_pruned: number;
      closure_rows_remaining: number;
      errors: Array<{ build_id: string }>;
    };
    expect(body.closure_rows_pruned).toBe(0);
    expect(body.closure_rows_remaining).toBe(1);
    expect(body.errors).toContainEqual(expect.objectContaining({ build_id: buildId }));
    const pin = await apiApp.fetch(
      makePatchReq(`/api/builds/${buildId}`, { pinned: true }),
      eenv,
    );
    expect(pin.status).toBe(409);
  });

  test("manifest のない期限切れ staging でも既存 pin があれば prune しない", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const buildId = "legacy-pinned-staging";
    const storeHash = "legacypinlegacypinlegacypin0001";
    await insertDeadStorePath(db1, { storeHash, narKey: `nar/${storeHash}.nar.zst` });
    await db1.prepare(
      `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, restorable, created_at)
       VALUES (?, ?, 'x86_64-linux', 'rev', 'lock', ?, 'staging', 0, ?)`,
    ).bind(buildId, HOST, `/nix/store/${storeHash}-pkg`, Date.now() - 24 * 60 * 60 * 1000 - 1).run();
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, NULL)`,
    ).bind(buildId, storeHash).run();
    await db1.prepare(
      `INSERT INTO pinned_builds (build_id, pinned_at, reason) VALUES (?, ?, 'legacy pin')`,
    ).bind(buildId, Date.now()).run();

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/backfill", { max_rows: 20 }),
      eenv,
    );
    const body = await res.json() as {
      closure_rows_pruned: number;
      closure_rows_remaining: number;
      errors: Array<{ build_id: string }>;
    };
    expect(body.closure_rows_pruned).toBe(0);
    expect(body.closure_rows_remaining).toBe(1);
    expect(body.errors).toContainEqual(expect.objectContaining({ build_id: buildId }));
    const build = await db1.prepare("SELECT status FROM builds WHERE id = ?")
      .bind(buildId).first<{ status: string }>();
    expect(build?.status).toBe("staging");
  });
});

// ─── PATCH /api/builds/:id ───────────────────────────────────────────────────

describe("PATCH /api/builds/:id", () => {
  test("pin/unpin が pinned_builds を更新し、存在しない build_id は 404 を返す", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;

    await createStagingBuild(eenv, {
      buildId: "gc-api-pin-build-1",
      storeHash: "apipin01apipin01apipin01apipin01",
      createdAt: 1700000001000,
      fileHashChar: "9",
    });

    const pinRes = await apiApp.fetch(
      makePatchReq("/api/builds/gc-api-pin-build-1", {
        pinned: true,
        reason: "manual keep",
      }),
      eenv,
    );
    expect(pinRes.status).toBe(200);
    expect(await pinRes.json()).toEqual({
      ok: true,
      build_id: "gc-api-pin-build-1",
      pinned: true,
    });
    expect(await countRows(db1, "pinned_builds", "build_id", "gc-api-pin-build-1")).toBe(1);

    const unpinRes = await apiApp.fetch(
      makePatchReq("/api/builds/gc-api-pin-build-1", { pinned: false }),
      eenv,
    );
    expect(unpinRes.status).toBe(200);
    expect(await unpinRes.json()).toEqual({
      ok: true,
      build_id: "gc-api-pin-build-1",
      pinned: false,
    });
    expect(await countRows(db1, "pinned_builds", "build_id", "gc-api-pin-build-1")).toBe(0);

    const missingRes = await apiApp.fetch(
      makePatchReq("/api/builds/gc-api-missing-build", { pinned: true }),
      eenv,
    );
    expect(missingRes.status).toBe(404);
  });
});

// ─── POST /api/gc/execute ─────────────────────────────────────────────────────

describe("POST /api/gc/execute", () => {
  test("dry_run=true: 削除せず件数だけ返す", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;
    await insertDeadStorePath(db1);
    await putDeadObjects(eenv);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { dry_run: true }),
      eenv,
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body["phase"]).toBe("narinfo");
    expect(body["processed"]).toBe(1);
    expect(body["deleted"]).toEqual({
      r2_narinfo_attempted: 0,
      r2_nar_attempted: 0,
      d1_store_paths: 0,
      d1_nar_files: 0,
      d1_build_closure: 0,
      d1_builds_pruned: 0,
    });
    expect(await eenv.NAR_BUCKET.get(deadNarinfoKey)).not.toBeNull();
    expect(await countRows(db1, "store_paths", "store_hash", deadHash)).toBe(1);
  });

  test("phase=narinfo: R2 narinfo を削除し NAR は保持する", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;
    await insertDeadStorePath(db1);
    await putDeadObjects(eenv);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "narinfo" }),
      eenv,
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body["deleted"]).toEqual({
      r2_narinfo_attempted: 1,
      r2_nar_attempted: 0,
      d1_store_paths: 0,
      d1_nar_files: 0,
      d1_build_closure: 0,
      d1_builds_pruned: 0,
    });
    expect(await eenv.NAR_BUCKET.get(deadNarinfoKey)).toBeNull();
    expect(await eenv.NAR_BUCKET.get(deadNarKey)).not.toBeNull();
    expect(await countRows(db1, "store_paths", "store_hash", deadHash)).toBe(1);
    expect(await countRows(db1, "nar_files", "nar_key", deadNarKey)).toBe(1);
  });

  test("phase=narinfo: 削除後は read path が即座に 404 を返す（isolate stale なし）", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;
    await insertDeadStorePath(db1);
    await putDeadObjects(eenv);

    // 一度 read path に載せる（L0 は廃止済みなので warm しても isolate に残らない）
    const warm = await handleNarinfo(eenv, deadHash);
    expect(warm.status).toBe(200);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "narinfo" }),
      eenv,
    );

    expect(res.status).toBe(200);
    // R2 から消えれば即 404（メタデータ L0 が無いため stale hit しない）
    const stale = await handleNarinfo(eenv, deadHash);
    expect(stale.status).toBe(404);
  });

  test("phase=nar: grace 経過済みの NAR / D1 を削除し live NAR は残す", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;

    await apiApp.fetch(makeWriteReq("/api/publish/start", startBody), eenv);
    await apiApp.fetch(makeWriteReq(`/api/publish/${BUILD_ID}/ingest`, ingestBody), eenv);
    await apiApp.fetch(makeWriteReq(`/api/publish/${BUILD_ID}/finalize`, finalizeBody), eenv);
    await eenv.NAR_BUCKET.put(liveNarKey, "live nar");

    await insertDeadStorePath(db1);
    await putDeadObjects(eenv);
    await db1.prepare(
      `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
       VALUES ('dead-build', ?, 'x86_64-linux', 'rev', 'lock', ?, 'failed', 1, 1)`,
    ).bind(HOST, `/nix/store/${deadHash}-dead`).run();
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, ?)`
    ).bind("dead-build", deadHash, deadNarKey).run();
    await db1.prepare(
      `INSERT INTO build_manifests (build_id, host, system, git_rev, flake_lock_hash, toplevel_store_path, closure_json_key, manifest_key, manifest_hash, created_at)
       VALUES ('dead-build', ?, 'x86_64-linux', 'rev', 'lock', ?, 'manifests/dead-build/closure.json', 'manifests/dead-build/manifest.json', ?, 1)`,
    ).bind(HOST, `/nix/store/${deadHash}-dead`, "sha256:" + "a".repeat(64)).run();
    await apiApp.fetch(makeWriteReq("/api/gc/execute", { phase: "narinfo" }), eenv);
    await db1.prepare(
      "UPDATE gc_marks SET narinfo_deleted_at = ? WHERE nar_key = ?",
    ).bind(Date.now() - 60 * 60 * 1000 - 1, deadNarKey).run();

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar" }),
      eenv,
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body["dead_total"]).toBe(1);
    expect(body["processed"]).toBe(1);
    expect(body["dead_remaining"]).toBe(0);
    expect(body["deleted"]).toEqual({
      r2_narinfo_attempted: 0,
      r2_nar_attempted: 1,
      d1_store_paths: 1,
      d1_nar_files: 1,
      d1_build_closure: 1,
      d1_builds_pruned: 1,
    });
    expect(await eenv.NAR_BUCKET.get(deadNarinfoKey)).toBeNull();
    expect(await eenv.NAR_BUCKET.get(deadNarKey)).toBeNull();
    expect(await eenv.NAR_BUCKET.get(liveNarKey)).not.toBeNull();
    expect(await countRows(db1, "store_paths", "store_hash", deadHash)).toBe(0);
    expect(await countRows(db1, "nar_files", "nar_key", deadNarKey)).toBe(0);
    expect(await countRows(db1, "build_closure", "store_hash", deadHash)).toBe(0);
    const deadBuild = await db1.prepare("SELECT status FROM builds WHERE id = 'dead-build'")
      .first<{ status: string }>();
    expect(deadBuild?.status).toBe("pruned");
    const buildsRes = await apiApp.fetch(makeReadReq(`/api/hosts/${HOST}/builds`), eenv);
    const buildsBody = await buildsRes.json() as { builds: Array<{ id: string; status: string }> };
    expect(buildsBody.builds).toContainEqual(expect.objectContaining({
      id: "dead-build",
      status: "pruned",
    }));
    const manifestRes = await apiApp.fetch(makeReadReq("/api/builds/dead-build/manifest.json"), eenv);
    expect(manifestRes.status).toBe(200);
    expect(await manifestRes.json()).toEqual(expect.objectContaining({ restorable: false }));
    const pinRes = await apiApp.fetch(
      makePatchReq("/api/builds/dead-build", { pinned: true }),
      eenv,
    );
    expect(pinRes.status).toBe(404);
    const rollbackRes = await apiApp.fetch(
      makeWriteReq(`/api/hosts/${HOST}/rollback`, { build_id: "dead-build" }),
      eenv,
    );
    expect(rollbackRes.status).toBe(404);
  });

  test("phase=nar: mark や grace 経過がなければ物理削除しない", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    await insertDeadStorePath(db1);
    await putDeadObjects(eenv);

    const unmarked = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar" }),
      eenv,
    );
    expect(unmarked.status).toBe(200);
    expect(await eenv.NAR_BUCKET.get(deadNarKey)).not.toBeNull();

    await apiApp.fetch(makeWriteReq("/api/gc/execute", { phase: "narinfo" }), eenv);
    const withinGrace = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar" }),
      eenv,
    );
    expect(withinGrace.status).toBe(200);
    expect(await eenv.NAR_BUCKET.get(deadNarKey)).not.toBeNull();
    expect(await countRows(db1, "store_paths", "store_hash", deadHash)).toBe(1);
  });

  test("phase=nar: grace 中に pin されて再 live 化した NAR は削除しない", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    await insertDeadStorePath(db1);
    await putDeadObjects(eenv);
    await apiApp.fetch(makeWriteReq("/api/gc/execute", { phase: "narinfo" }), eenv);
    await db1.prepare(
      `UPDATE gc_marks SET narinfo_deleted_at = ? WHERE nar_key = ?`,
    ).bind(Date.now() - 60 * 60 * 1000 - 1, deadNarKey).run();
    await db1.prepare(
      `INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
       VALUES ('revived-build', ?, 'x86_64-linux', 'rev', 'lock', ?, 'failed', 1, 1)`,
    ).bind(HOST, `/nix/store/${deadHash}-dead`).run();
    await db1.prepare(
      `INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES ('revived-build', ?, ?)`,
    ).bind(deadHash, deadNarKey).run();
    await db1.prepare(
      `INSERT INTO pinned_builds (build_id, pinned_at, reason) VALUES ('revived-build', 1, 'revived')`,
    ).run();

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar" }),
      eenv,
    );
    expect(res.status).toBe(200);
    expect(await eenv.NAR_BUCKET.get(deadNarKey)).not.toBeNull();
    expect(await countRows(db1, "store_paths", "store_hash", deadHash)).toBe(1);
    expect(await countRows(db1, "gc_marks", "nar_key", deadNarKey)).toBe(0);
  });

  test("max_deletes で処理件数を制限する", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;
    const hashes = [
      "dead0001dead0001dead0001dead0001",
      "dead0002dead0002dead0002dead0002",
      "dead0003dead0003dead0003dead0003",
    ];

    for (const [index, storeHash] of hashes.entries()) {
      const narKey = `nar/${storeHash}.nar.zst`;
      await insertDeadStorePath(db1, {
        storeHash,
        narKey,
        fileHash: "sha256:" + String(index + 1).repeat(64),
      });
      await putDeadObjects(eenv, storeHash, narKey);
    }
    await markGraceElapsed(db1, hashes.map((storeHash) => `nar/${storeHash}.nar.zst`));

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar", max_deletes: 1 }),
      eenv,
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body["processed"]).toBe(1);
    expect(body["dead_remaining"]).toBe(2);

    const remaining = await db1.prepare("SELECT COUNT(*) AS count FROM store_paths").first<{ count: number }>();
    expect(remaining?.count).toBe(2);
    const remainingObjects = await Promise.all(
      hashes.map((storeHash) => eenv.NAR_BUCKET.get(`nar/${storeHash}.nar.zst`)),
    );
    expect(remainingObjects.filter((obj) => obj !== null)).toHaveLength(2);
  });

  test("phase=narinfo は tombstone 済み候補を飛ばして次の batch を処理する", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const hashes = [
      "page0001page0001page0001page0001",
      "page0002page0002page0002page0002",
      "page0003page0003page0003page0003",
    ];
    for (const [index, storeHash] of hashes.entries()) {
      const narKey = `nar/${storeHash}.nar.zst`;
      await insertDeadStorePath(db1, {
        storeHash,
        narKey,
        fileHash: "sha256:" + String(index + 4).repeat(64),
      });
      await putDeadObjects(eenv, storeHash, narKey);
    }

    const first = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "narinfo", max_deletes: 1 }),
      eenv,
    );
    const firstBody = await first.json() as Record<string, number>;
    expect(firstBody["dead_total"]).toBe(3);
    expect(firstBody["dead_remaining"]).toBe(2);

    const second = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "narinfo", max_deletes: 1 }),
      eenv,
    );
    const secondBody = await second.json() as Record<string, number>;
    expect(secondBody["dead_total"]).toBe(2);
    expect(secondBody["dead_remaining"]).toBe(1);
    const marks = await db1.prepare("SELECT COUNT(*) AS count FROM gc_marks").first<{ count: number }>();
    expect(marks?.count).toBe(2);
  });

  test("ADMIN_TOKEN なしで 403", async () => {
    const e = { ...(env as object) } as Record<string, unknown>;
    delete e["ADMIN_TOKEN"];
    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", {}),
      e as unknown as Env,
    );
    expect(res.status).toBe(403);
  });

  test("phase=nar: grace 経過後に ingest upsert で残った orphan nar_files/R2 も掃く", async () => {
    const eenv = authedEnv();
    const db1 = (env as unknown as Env).CONTROL_DB;

    const orphanStoreHash = "orph0002orph0002orph0002orph0002";
    const orphanLiveNarKey = `nar/orph-live-2.nar.zst`;
    const orphanOldNarKey = `nar/orph-old-2.nar.zst`;
    const orphanLiveFileHash = "sha256:" + "c".repeat(64);
    const orphanOldFileHash = "sha256:" + "d".repeat(64);

    await insertOrphanState(db1, eenv, {
      storeHash: orphanStoreHash,
      liveNarKey: orphanLiveNarKey,
      liveFileHash: orphanLiveFileHash,
      orphanNarKey: orphanOldNarKey,
      orphanFileHash: orphanOldFileHash,
      buildId: "gc-orphan-execute-build",
    });
    await markGraceElapsed(db1, [orphanOldNarKey]);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar" }),
      eenv,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // orphan は store_paths を持たないため narinfo フェーズの対象は 0 件。
    // NAR フェーズで R2 の古い .nar.zst と nar_files 行が消える。
    expect(body["dead_total"]).toBe(1);
    expect(body["processed"]).toBe(1);
    expect(body["deleted"]).toEqual({
      r2_narinfo_attempted: 0,
      r2_nar_attempted: 1,
      d1_store_paths: 0,
      d1_nar_files: 1,
      d1_build_closure: 1,
      d1_builds_pruned: 1,
    });
    // live 側は温存される。
    expect(await eenv.NAR_BUCKET.get(orphanLiveNarKey)).not.toBeNull();
    expect(await eenv.NAR_BUCKET.get(`${orphanStoreHash}.narinfo`)).not.toBeNull();
    expect(await countRows(db1, "store_paths", "store_hash", orphanStoreHash)).toBe(1);
    expect(await countRows(db1, "nar_files", "nar_key", orphanLiveNarKey)).toBe(1);
    // orphan 側は R2/D1 とも消える。
    expect(await eenv.NAR_BUCKET.get(orphanOldNarKey)).toBeNull();
    expect(await countRows(db1, "nar_files", "nar_key", orphanOldNarKey)).toBe(0);
    expect(await countRows(db1, "nar_files", "file_hash", orphanOldFileHash)).toBe(0);
  });

  test("orphan NAR を R2 narinfo が参照中なら grace を開始しない", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    const storeHash = "orph0003orph0003orph0003orph0003";
    const currentNarKey = "nar/orph-live-3.nar.zst";
    const orphanNarKey = "nar/orph-old-3.nar.zst";
    await insertOrphanState(db1, eenv, {
      storeHash,
      liveNarKey: currentNarKey,
      liveFileHash: "sha256:" + "e".repeat(64),
      orphanNarKey,
      orphanFileHash: "sha256:" + "f".repeat(64),
      buildId: "gc-orphan-public-reference",
    });
    await eenv.NAR_BUCKET.put(`${storeHash}.narinfo`, `URL: ${orphanNarKey}\n`);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "narinfo" }),
      eenv,
    );
    expect(res.status).toBe(200);
    const mark = await db1.prepare(
      "SELECT narinfo_deleted_at FROM gc_marks WHERE nar_key = ?",
    ).bind(orphanNarKey).first<{ narinfo_deleted_at: number | null }>();
    expect(mark?.narinfo_deleted_at).toBeNull();
    expect(await eenv.NAR_BUCKET.get(orphanNarKey)).not.toBeNull();
    expect(await eenv.NAR_BUCKET.get(`${storeHash}.narinfo`)).not.toBeNull();

    await eenv.NAR_BUCKET.put(`${storeHash}.narinfo`, `URL: ${currentNarKey}\n`);
    const retry = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "narinfo" }),
      eenv,
    );
    expect(retry.status).toBe(200);
    const confirmedMark = await db1.prepare(
      "SELECT narinfo_deleted_at FROM gc_marks WHERE nar_key = ?",
    ).bind(orphanNarKey).first<{ narinfo_deleted_at: number | null }>();
    expect(confirmedMark?.narinfo_deleted_at).not.toBeNull();

    await db1.prepare("UPDATE gc_marks SET narinfo_deleted_at = ? WHERE nar_key = ?")
      .bind(Date.now() - 60 * 60 * 1000 - 1, orphanNarKey).run();
    const sweep = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar" }),
      eenv,
    );
    expect(sweep.status).toBe(200);
    expect(await eenv.NAR_BUCKET.get(orphanNarKey)).toBeNull();
    expect(await eenv.NAR_BUCKET.get(`${storeHash}.narinfo`)).not.toBeNull();
  });

  test("dead が 0 件でも 200 と削除 0 件を返す", async () => {
    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", {}),
      authedEnv(),
    );

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body["phase"]).toBe("narinfo");
    expect(body["dead_total"]).toBe(0);
    expect(body["processed"]).toBe(0);
    expect(body["deleted"]).toEqual({
      r2_narinfo_attempted: 0,
      r2_nar_attempted: 0,
      d1_store_paths: 0,
      d1_nar_files: 0,
      d1_build_closure: 0,
      d1_builds_pruned: 0,
    });
  });

  test("dry_run は既存 tombstone を変更しない", async () => {
    const eenv = authedEnv();
    const db1 = eenv.CONTROL_DB;
    await insertDeadStorePath(db1);
    await markGraceElapsed(db1, [deadNarKey]);

    const res = await apiApp.fetch(
      makeWriteReq("/api/gc/execute", { phase: "nar", dry_run: true }),
      eenv,
    );
    expect(res.status).toBe(200);
    expect(await countRows(db1, "gc_marks", "nar_key", deadNarKey)).toBe(1);
  });
});


describe("GC candidate page", () => {
  test("候補数を返しながら取得件数を制限する", async () => {
    const db1 = (env as unknown as Env).CONTROL_DB;
    await applyMigrations(db1);
    await cleanupTables(db1);
    for (const suffix of ["a", "b", "c"]) {
      await db1.prepare("INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at) VALUES (?, ?, 1, 'zstd', 0)")
        .bind(suffix, `nar/${suffix}.nar.zst`).run();
    }
    const page = await planGc(getDb(authedEnv()), "narinfo", 2);
    expect(page).toEqual({ total: 3, narKeys: ["nar/a.nar.zst", "nar/b.nar.zst"] });
    await cleanupTables(db1);
  });
});
