import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { SqliteStore } from "../src/store.ts";

test("backup copies a live WAL database consistently and refuses to overwrite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-"));
  try {
    const live = new SqliteStore(join(dir, "live.db")); // stays open, as when the app is running
    live.userCreate({ username: "a", displayName: "A", role: "admin", extension: null, passHash: "h" });
    live.customerCreate({ name: "علی", phones: ["98930"], note: "" });
    const out = join(dir, "copy.db");
    const run = () => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/backup.ts", join(dir, "live.db"), out], { encoding: "utf8" });
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    const copy = new SqliteStore(out);
    assert.equal(copy.userCount(), 1);
    assert.equal(copy.customerByPhone("98930")?.name, "علی");
    copy.close();
    assert.equal(run().status, 1); // existing backup is never overwritten
    assert.equal(spawnSync(process.execPath, ["src/backup.ts", join(dir, "nope.db"), join(dir, "x.db")], { encoding: "utf8" }).status, 1);
    assert.ok(!existsSync(join(dir, "x.db")));
    live.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
