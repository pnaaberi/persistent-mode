import assert from "node:assert/strict";
import test from "node:test";
import {
  PersistentModeTracker, PERSISTENT_BLOCKED_TAG as blocked, PERSISTENT_COMPLETE_TAG as complete,
  parsePersistentCommand,
} from "../pi/persistent-mode.ts";

const settle = (tracker, overrides = {}) => tracker.evaluateSettle({
  replyText: "Finished. " + complete, stopAllTools: false, blocks: 0, maxBlocks: 3,
  editedAfterLastVerify: false, touchedFilesCount: 0, checksRunCount: 0, latestVerifyOk: null, untestedNewModules: [],
  ...overrides,
});
const passing = { touchedFilesCount: 1, checksRunCount: 1, latestVerifyOk: true };

test("quoted examples and markers inside unfinished code cannot settle persistent runs", () => {
  for (const text of [
    "I may finish with " + complete + " when ready", "quoted " + blocked + " here", "Example:\n> " + complete,
    "Literal:\n\n    " + complete, "Literal:\r\n  \r\n\t" + blocked,
    "Examples:\n\n    begin\n    " + complete, "Examples:\n\n\tline 1\n    line 2\n\t" + blocked,
    "~~~html\n" + blocked, "No separator" + complete, "Example:\n```\n" + complete, "`" + complete + "`",
  ]) {
    const tracker = new PersistentModeTracker();
    tracker.onPrompt("/persistent Explain my command");
    assert.ok(settle(tracker, { replyText: text })?.continue, text);
  }
  const tracker = new PersistentModeTracker();
  tracker.onPrompt("/persistent Explain my command");
  assert.equal(settle(tracker, { replyText: "Example:\n```\n" + blocked + "\n```\n" + complete }), null);
  assert.equal(tracker.getClockSnapshot().phase, "complete");
});

test("exhausted continuation and fixed-time budgets never certify incomplete work", () => {
  let now = 100;
  const tracker = new PersistentModeTracker(() => now);
  tracker.onPrompt("/persistent Harden --max-rounds 2");
  for (let i = 0; i < 2; i++) assert.ok(settle(tracker, { replyText: "Draft" })?.continue);
  assert.equal(settle(tracker, { replyText: "Draft" }), null);
  assert.equal(tracker.getClockSnapshot().phase, "blocked");
  assert.equal(tracker.getClockSnapshot().round, 2);
  tracker.onPrompt("/persistent Sanity check --minutes 1");
  now += 60_000;
  assert.equal(settle(tracker, { editedAfterLastVerify: true }), null);
  assert.equal(tracker.getClockSnapshot().phase, "blocked");
});

test("a second marker alone cannot stand in for verification during the audit", () => {
  const tracker = new PersistentModeTracker();
  tracker.onPrompt("/persistent Harden app");
  assert.equal(settle(tracker, passing)?.reason, "persistent_ratchet_audit");
  assert.equal(settle(tracker, passing)?.reason, "persistent_unverified");
  assert.equal(settle(tracker, { ...passing, checksRunCount: 2 }), null);
  assert.equal(tracker.getClockSnapshot().phase, "complete");
});

test("a failed verification without edits cannot be reported as complete", () => {
  const tracker = new PersistentModeTracker();
  tracker.onPrompt("/persistent Investigate a failure");
  assert.equal(settle(tracker, { latestVerifyOk: false })?.reason, "persistent_unverified");
});

test("the configured command must be the one that passed, including after audit", () => {
  const tracker = new PersistentModeTracker();
  tracker.onPrompt('/persistent Harden --verify "npm test"');
  tracker.recordVerifyOutcome(true, "", "npm test:lint");
  assert.equal(settle(tracker, passing)?.reason, "persistent_unverified");
  tracker.recordVerifyOutcome(true, "", "npm test");
  assert.equal(settle(tracker, passing)?.reason, "persistent_ratchet_audit");
  tracker.recordVerifyOutcome(true, "", "npm test:lint");
  assert.equal(settle(tracker, passing)?.reason, "persistent_unverified");
  tracker.recordVerifyOutcome(true, "", "npm test");
  assert.equal(settle(tracker, passing), null);
});

test("premature completion loops pivot after two stalls and halt at four", () => {
  const tracker = new PersistentModeTracker();
  tracker.onPrompt("/persistent Harden app");
  const unverified = { touchedFilesCount: 1, diffHash: "unchanged" };
  assert.equal(settle(tracker, unverified)?.reason, "persistent_unverified");
  assert.ok(settle(tracker, unverified)?.continue);
  assert.equal(settle(tracker, unverified)?.reason, "persistent_stall_pivot");
  assert.ok(settle(tracker, unverified)?.continue);
  assert.equal(settle(tracker, unverified), null);
  assert.equal(tracker.getClockSnapshot().phase, "blocked");
});

test("a changed objective resets stale failures and preserves the original objective", () => {
  const tracker = new PersistentModeTracker();
  tracker.onPrompt("/persistent Save the original");
  tracker.recordVerifyOutcome(false, "failure");
  tracker.recordVerifyOutcome(false, "failure");
  tracker.onPrompt("also " + "x".repeat(900) + " save this", { additive: true });
  assert.match(tracker.getClockSnapshot().objective, /^Save the original.*save this$/);
  tracker.recordVerifyOutcome(false, "failure");
  assert.equal(settle(tracker, { replyText: "Working" })?.reason, "persistent_continue");
});

test("command parsing preserves multi-line objectives, quoted checks and flag-like words", () => {
  const command = parsePersistentCommand('/persistent Update pre--hours 6\n  keep   spaces --verify "npm test -- \\"a b\\"" --minutes 3');
  assert.equal(command.verifyCmd, 'npm test -- "a b"');
  assert.equal(command.fixedDurationMs, 180_000);
  assert.equal(command.objective, "Update pre--hours 6\n  keep   spaces");
});

test("malformed bounds cannot accidentally create an unlimited run", () => {
  for (const arg of ["--hours -2", "--minutes foo", "--max-rounds 2nope", '--verify "broken gate', '--verify ""']) {
    const tracker = new PersistentModeTracker();
    assert.equal(tracker.onPrompt("/persistent Run " + arg)?.action, "invalid", arg);
    assert.equal(tracker.isSessionEnabled(), false);
  }
});
