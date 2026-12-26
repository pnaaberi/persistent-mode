import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PersistentModeTracker, PERSISTENT_COMPLETE_TAG } from "../pi/persistent-mode.ts";
import { PersistentDiskLedger } from "../pi/persistent-ledger.ts";
import { contentBeforeMarker, removeOldLedger } from "../pi/persistent-context.ts";
import { runInterruptibleSleep } from "../pi/persistent-wait.ts";

test("PersistentDiskLedger writes atomically and reads back latest checkpoint", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "persistent-ledger-test-"));
  try {
    const tracker = new PersistentModeTracker(() => 1_700_000_000_000);
    tracker.onPrompt('/persistent Fix parser --verify "npm test" --minutes 15');
    const ledger = new PersistentDiskLedger({ stateDir: dir, sessionTag: "unit-session" });
    ledger.addMilestone("Reproduced failing parser case");
    ledger.persist(dir, tracker.getClockSnapshot());

    const reloaded = ledger.readPersisted(dir);
    assert.ok(reloaded);
    assert.equal(reloaded.objective, "Fix parser");
    assert.equal(reloaded.verifyCmd, "npm test");
    assert.equal(reloaded.milestones.length, 1);
    assert.equal(reloaded.milestones[0].text, "Reproduced failing parser case");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("contentBeforeMarker strips trailing marker split across text parts", () => {
  const parts = [
    { type: "text", text: "Verified.\n<!-- PERSISTENT_" },
    { type: "text", text: "COMPLETE -->" },
  ];
  const combined = parts.map((p) => p.text).join("");
  const cleaned = contentBeforeMarker(parts, combined, PERSISTENT_COMPLETE_TAG);
  assert.equal(cleaned.map((p) => p.text).join(""), "Verified.");
});

test("removeOldLedger drops obsolete ledger blocks while retaining the current one", () => {
  const oldBlock =
    "=== PERSISTENT MODE LEDGER ===\n- Status: active | Phase: execute\n=== END PERSISTENT MODE LEDGER ===";
  const currentBlock =
    "=== PERSISTENT MODE LEDGER ===\n- Status: active | Phase: verify\n=== END PERSISTENT MODE LEDGER ===";
  const summary = `${oldBlock}\n\nNotes\n\n${currentBlock}\n`;
  const result = removeOldLedger(summary, currentBlock);
  assert.doesNotMatch(result, /Phase: execute/);
  assert.match(result, /Phase: verify/);
  assert.match(result, /Notes/);
});

test("runInterruptibleSleep wakes on untilFile, untilCmd, and rejects shell syntax", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "persistent-wait-test-"));
  try {
    const flag = path.join(dir, "ready.flag");
    setTimeout(() => writeFileSync(flag, "ok"), 40);
    const resFile = await runInterruptibleSleep({
      seconds: 5,
      cwd: dir,
      untilFile: "ready.flag",
      pollMs: 25,
    });
    assert.equal(resFile.wokeReason, "until_file");

    const resCmd = await runInterruptibleSleep({
      seconds: 5,
      cwd: dir,
      untilCmd: "test -f ready.flag",
      pollMs: 25,
    });
    assert.equal(resCmd.wokeReason, "until_cmd");

    await assert.rejects(
      () => runInterruptibleSleep({ seconds: 1, cwd: dir, untilCmd: "echo pwned" }),
      /until_cmd supports only/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
