/**
 * U3: workspaceAdvisory — từng run cả phiên làm việc ngay trong $HOME
 * (20261128-135232): list_files quét `Library/…`, file rác vứt ra home.
 * Hàm thuần, inject được homedir để test không đụng HOME thật.
 *
 * Chạy: npm run build && node --test test/workspace-check.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceAdvisory } from "../dist/cli/workspace-check.js";

describe("workspaceAdvisory", () => {
  it("workdir === homedir → level home, message nêu gợi ý --workdir", () => {
    const a = workspaceAdvisory("/Users/x", "/Users/x");
    assert.equal(a.level, "home");
    assert.match(a.message, /HOME/);
    assert.match(a.message, /--workdir/);
  });

  it("trailing slash vẫn nhận là home (hợp đồng normalize)", () => {
    assert.equal(workspaceAdvisory("/Users/x/", "/Users/x").level, "home");
    assert.equal(workspaceAdvisory("/", "/").level, "home");
  });

  it("thư mục tạm có project marker → ok, không message", () => {
    const d = mkdtempSync(join(tmpdir(), "sc-ws-"));
    try {
      writeFileSync(join(d, "package.json"), "{}");
      assert.deepEqual(workspaceAdvisory(d, "/nonexistent-home"), { level: "ok", message: null });
      mkdirSync(join(d, ".git"));
      rmSync(join(d, "package.json"));
      assert.equal(workspaceAdvisory(d, "/nonexistent-home").level, "ok");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("không home, không marker → no-project", () => {
    const d = mkdtempSync(join(tmpdir(), "sc-ws-"));
    try {
      const a = workspaceAdvisory(d, "/nonexistent-home");
      assert.equal(a.level, "no-project");
      assert.match(a.message, /project marker/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("home thắng cả khi trong home có marker (vẫn là HOME)", () => {
    const a = workspaceAdvisory("/home/u", "/home/u");
    assert.equal(a.level, "home");
  });
});
