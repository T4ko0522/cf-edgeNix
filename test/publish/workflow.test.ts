import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";

// Bun は publish の実行環境。テンプレート内の Bash をそのまま検証する。
const resolveHosts = execFileSync("bun", ["-e", `
  const yaml = await Bun.file(".github/templates/publish-cache.yml").text();
  const { jobs } = Bun.YAML.parse(yaml);
  console.log(jobs.targets.steps.find(step => step.id === "hosts").run);
`], { encoding: "utf8" });

function resolve(hosts: string, requested = "") {
  const script = `
    GITHUB_OUTPUT=$(mktemp)
    trap 'cat "$GITHUB_OUTPUT"; rm -f "$GITHUB_OUTPUT"' EXIT
    ${resolveHosts}
  `;
  return spawnSync("bash", ["-eo", "pipefail", "-c", script], {
    encoding: "utf8",
    env: { ...process.env, HOSTS: hosts, REQUESTED: requested },
  });
}

describe("publish-cache host matrix", () => {
  test("全ホストは設定順を保つ", () => {
    const result = resolve("laptop desktop");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('list=["laptop","desktop"]\n');
  });

  test("単一ホストは完全一致で選択する", () => {
    const result = resolve("laptop desktop", "desktop");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('list=["desktop"]\n');
  });

  test.each([
    ["", ""],
    ["laptop laptop", ""],
    ["laptop ..", ""],
    ["laptop desktop", "default"],
    ["laptop desktop", "laptop\nlist=[]"],
    ["laptop desktop", "*"],
  ])("無効な設定・指定を拒否する (%j, %j)", (hosts, requested) => {
    const result = resolve(hosts, requested);
    expect(result.status, result.stderr).toBeGreaterThan(0);
    expect(result.stdout).toBe("");
  });
});
