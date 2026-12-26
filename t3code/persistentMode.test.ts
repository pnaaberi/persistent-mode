import { ProviderInstanceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  buildPersistentModeInstructions,
  isPersistentModeSelected,
  PERSISTENT_BLOCKED_SENTINEL,
  PERSISTENT_BUDGET_MS,
  PERSISTENT_COMPLETE_SENTINEL,
  PERSISTENT_REFRESH_MS,
  PersistentTurnController,
  resolveHighestNativeReasoningLevel,
  stripPersistentMarker,
  T3_PERSISTENT_EFFORT_VALUE,
} from "./persistentMode.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("persistentMode", () => {
  it("detects persistent effort selection on reasoning options like OpenAI", () => {
    expect(isPersistentModeSelected(undefined, "thinking")).toBe(false);
    expect(
      isPersistentModeSelected(
        {
          instanceId: ProviderInstanceId.make("pi"),
          model: "strata-qwen4/qwen4",
          options: [
            { id: "thinking", value: "off" },
            { id: "variant", value: "persistent" },
            { id: "persistent", value: true },
          ],
        },
        "thinking",
      ),
    ).toBe(false);
    expect(
      isPersistentModeSelected(
        {
          instanceId: ProviderInstanceId.make("pi"),
          model: "strata-qwen4/qwen4",
          options: [{ id: "thinking", value: T3_PERSISTENT_EFFORT_VALUE }],
        },
        "thinking",
      ),
    ).toBe(true);
    expect(
      isPersistentModeSelected(
        {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
          options: [{ id: "custom-level", value: T3_PERSISTENT_EFFORT_VALUE }],
        },
        "custom-level",
      ),
    ).toBe(true);
    expect(
      isPersistentModeSelected(
        {
          instanceId: ProviderInstanceId.make("pi"),
          model: "test",
          options: [{ id: "persistent", value: true }],
        },
        "thinking",
      ),
    ).toBe(true);
    expect(resolveHighestNativeReasoningLevel(["low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(resolveHighestNativeReasoningLevel(["low", "medium", "high"])).toBe("high");
    expect(resolveHighestNativeReasoningLevel(["low", "persistent"])).toBe("low");
    expect(resolveHighestNativeReasoningLevel(["HIGH", "MEDIUM", "LOW"])).toBe("HIGH");
    expect(resolveHighestNativeReasoningLevel(["on", "off"])).toBe("on");
    expect(resolveHighestNativeReasoningLevel(["off"])).toBe("off");
    expect(resolveHighestNativeReasoningLevel(["persistent"])).toBeUndefined();
  });

  it("keeps a cold selection when the live reasoning ID changes, until explicitly overridden", () => {
    const cold = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "test",
      options: [{ id: "thought_level", value: "persistent" }],
    };
    expect(isPersistentModeSelected(cold, "thinking-depth", "thought_level")).toBe(true);
    expect(
      isPersistentModeSelected(
        {
          ...cold,
          options: [...cold.options, { id: "thinking-depth", value: "low" }],
        },
        "thinking-depth",
        "thought_level",
      ),
    ).toBe(false);
  });

  it("refreshes the rolling 24h deadline every 12h", () => {
    let now = 1_700_000_000_000;
    const ctrl = new PersistentTurnController({ nowMs: now });
    expect(ctrl.getDeadlineIso(now)).toBe(iso(now + PERSISTENT_BUDGET_MS));
    expect(ctrl.getRefreshCount()).toBe(0);

    now += PERSISTENT_REFRESH_MS;
    expect(ctrl.getDeadlineIso(now)).toBe(iso(now + PERSISTENT_BUDGET_MS));
    expect(ctrl.getRefreshCount()).toBe(1);
  });

  it("ignores markers quoted in examples or followed by unfinished work", () => {
    for (const tag of [
      PERSISTENT_COMPLETE_SENTINEL,
      PERSISTENT_BLOCKED_SENTINEL,
      `\u200b\n${PERSISTENT_COMPLETE_SENTINEL}`,
      `<!-- working -->\n${PERSISTENT_BLOCKED_SENTINEL}`,
      `${PERSISTENT_BLOCKED_SENTINEL}\n${PERSISTENT_COMPLETE_SENTINEL}`,
    ]) {
      const turn = new PersistentTurnController({ nowMs: 0 });
      const next = turn.evaluateTurnCompletion({
        replyText: `  \n${tag}\n`,
        hadToolActivity: false,
        nowMs: 0,
      });
      expect(next?.reason).toBe("keep_going");
      expect(next?.instructions).toContain("visible");
      expect(stripPersistentMarker(tag)).toBe("");
    }
    for (const replyText of [
      `The marker is \`${PERSISTENT_BLOCKED_SENTINEL}\`.`,
      `${PERSISTENT_COMPLETE_SENTINEL}\nI still have a failing test.`,
      `> ${PERSISTENT_BLOCKED_SENTINEL}`,
      `~~~html\n${PERSISTENT_COMPLETE_SENTINEL}`,
      `Literal:\n\n    ${PERSISTENT_COMPLETE_SENTINEL}`,
      `Example:\r\n\r\n\t${PERSISTENT_BLOCKED_SENTINEL}`,
      `Examples:\n\n    begin\n    ${PERSISTENT_COMPLETE_SENTINEL}`,
    ]) {
      const ctrl = new PersistentTurnController({ nowMs: 0 });
      expect(stripPersistentMarker(replyText)).toBe(replyText);
      expect(
        ctrl.evaluateTurnCompletion({ replyText, hadToolActivity: false, nowMs: 0 })?.reason,
      ).toBe("keep_going");
    }
  });

  it("strips only a trailing control marker, preserving the user's formatting and examples", () => {
    const example = `    example\n\n\`\`\`html\n${PERSISTENT_BLOCKED_SENTINEL}\n\`\`\``;
    expect(stripPersistentMarker(`${example}\r\n\r\n${PERSISTENT_COMPLETE_SENTINEL}\n`)).toBe(
      example,
    );
    expect(stripPersistentMarker(`Missing access. ${PERSISTENT_BLOCKED_SENTINEL}`)).toBe(
      "Missing access.",
    );
    expect(stripPersistentMarker("Keep this trailing space.  \n")).toBe(
      "Keep this trailing space.  \n",
    );
  });

  it("keeps the audit requirement across rounds and resets it after a steer", () => {
    const ctrl = new PersistentTurnController({ nowMs: 0 });
    const finish = {
      replyText: `Verified. ${PERSISTENT_COMPLETE_SENTINEL}\n`,
      hadToolActivity: false,
      nowMs: 1,
    };
    ctrl.evaluateTurnCompletion({ replyText: "Edited", hadToolActivity: true, nowMs: 0 });
    expect(ctrl.evaluateTurnCompletion(finish)?.reason).toBe("ratchet_audit");
    ctrl.noteAdditiveSteer(1);
    expect(ctrl.evaluateTurnCompletion(finish)?.reason).toBe("ratchet_audit");
    expect(ctrl.evaluateTurnCompletion(finish)).toBeNull();
    expect(ctrl.getStopReason()).toBe("complete");
  });

  it("distinguishes real progress after a common prefix from repeated empty replies", () => {
    const ctrl = new PersistentTurnController({ nowMs: 0 });
    const evaluate = (replyText: string) =>
      ctrl.evaluateTurnCompletion({ replyText, hadToolActivity: false, nowMs: 0 });
    for (let i = 0; i < 5; i++) {
      expect(evaluate(`${"progress ".repeat(30)}item ${i}`)?.reason).toBe("keep_going");
    }
    expect(evaluate("")).not.toBeNull();
    expect(evaluate(" ")).not.toBeNull();
    expect(evaluate("\n")?.reason).toBe("stall_pivot");
    expect(evaluate("")).not.toBeNull();
    expect(evaluate("")).toBeNull();
    expect(ctrl.getStopReason()).toBe("stalled");
    expect(evaluate("A late reply")).toBeNull();
  });

  it("resumes a truncated answer even if it ended at a control marker", () => {
    const turn = new PersistentTurnController({ nowMs: 0 });
    for (const suffix of ["", PERSISTENT_COMPLETE_SENTINEL, PERSISTENT_BLOCKED_SENTINEL]) {
      const resume = turn.evaluateTurnCompletion({
        replyText: `Partial reply.\n${suffix}`,
        hadToolActivity: false,
        truncated: true,
        nowMs: 1,
      });
      expect(resume?.reason).toBe("keep_going");
      expect(resume?.instructions).toContain("output limit");
      expect(turn.getStopReason()).toBeUndefined();
    }
    expect(
      turn.evaluateTurnCompletion({
        replyText: `The answer is complete.\n${PERSISTENT_COMPLETE_SENTINEL}`,
        hadToolActivity: false,
        nowMs: 2,
      }),
    ).toBeNull();
    expect(turn.getStopReason()).toBe("complete");
  });

  it("reports an exhausted continuation budget separately from completion or a user question", () => {
    const ctrl = new PersistentTurnController({ nowMs: 0, maxRounds: 2 });
    const evaluate = (replyText: string) =>
      ctrl.evaluateTurnCompletion({ replyText, hadToolActivity: true, nowMs: 0 });
    expect(evaluate("First")?.round).toBe(1);
    expect(evaluate("Second")?.round).toBe(2);
    expect(evaluate(PERSISTENT_COMPLETE_SENTINEL)).toBeNull();
    expect(ctrl.getStopReason()).toBe("round_limit");
  });

  it("enforces keep-going, mandatory ratchet audit pass, stall pivot, and blocked exit", () => {
    const now = 1_700_000_000_000;
    const ctrl = new PersistentTurnController({ nowMs: now });

    const keepGoing = ctrl.evaluateTurnCompletion({
      replyText: "First pass done.",
      hadToolActivity: true,
      nowMs: now,
    });
    expect(keepGoing?.reason).toBe("keep_going");

    // First PERSISTENT_COMPLETE after edits triggers mandatory ratchet audit pass
    const ratchet = ctrl.evaluateTurnCompletion({
      replyText: `All verified. ${PERSISTENT_COMPLETE_SENTINEL}`,
      hadToolActivity: true,
      nowMs: now,
    });
    expect(ratchet?.reason).toBe("ratchet_audit");

    // Second PERSISTENT_COMPLETE after ratchet audit finishes cleanly
    expect(
      ctrl.evaluateTurnCompletion({
        replyText: `Audited diff and re-verified. ${PERSISTENT_COMPLETE_SENTINEL}`,
        hadToolActivity: true,
        nowMs: now,
      }),
    ).toBeNull();

    // Repeated identical stopping points trigger strategy pivot then halt
    const ctrl2 = new PersistentTurnController({ nowMs: now });
    expect(
      ctrl2.evaluateTurnCompletion({
        replyText: "Waiting on check",
        hadToolActivity: true,
        nowMs: now,
      })?.reason,
    ).toBe("keep_going");
    expect(
      ctrl2.evaluateTurnCompletion({
        replyText: "Waiting on check",
        hadToolActivity: true,
        nowMs: now,
      })?.reason,
    ).toBe("keep_going");
    expect(
      ctrl2.evaluateTurnCompletion({
        replyText: "Waiting on check",
        hadToolActivity: true,
        nowMs: now,
      })?.reason,
    ).toBe("stall_pivot");
    expect(
      ctrl2.evaluateTurnCompletion({
        replyText: "Waiting on check",
        hadToolActivity: true,
        nowMs: now,
      })?.reason,
    ).toBe("stall_pivot");
    expect(
      ctrl2.evaluateTurnCompletion({
        replyText: "Waiting on check",
        hadToolActivity: true,
        nowMs: now,
      }),
    ).toBeNull();

    // Explicit blocked exits immediately
    const ctrl3 = new PersistentTurnController({ nowMs: now });
    expect(
      ctrl3.evaluateTurnCompletion({
        replyText: `Need credentials. ${PERSISTENT_BLOCKED_SENTINEL}`,
        hadToolActivity: false,
        nowMs: now,
      }),
    ).toBeNull();
    expect(ctrl3.getStopReason()).toBe("blocked");
  });

  it("tailors waiting guidance to Antigravity schedule vs Pi persistent_sleep", () => {
    const agy = buildPersistentModeInstructions({
      deadlineIso: "2026-12-27T09:00:00.000Z",
      runtimeHarness: "Antigravity",
      supportsScheduleTool: true,
      supportsPersistentClockTools: false,
    });
    expect(agy).toContain("schedule");
    expect(agy).toContain(PERSISTENT_COMPLETE_SENTINEL);
    expect(agy).toContain("this turn only");
    expect(agy).toContain("read-only");
    expect(agy).toContain("only if available");
    expect(agy).toContain("Stop");

    const pi = buildPersistentModeInstructions({
      deadlineIso: "2026-12-27T09:00:00.000Z",
      runtimeHarness: "Pi",
      supportsScheduleTool: false,
      supportsPersistentClockTools: true,
    });
    expect(pi).toContain("persistent_sleep");
    expect(pi).toContain("persistent_update");
  });

  it("keeps every automatic follow-up within the current interaction mode and task", () => {
    const turn = new PersistentTurnController({ nowMs: 0 });
    for (const replyText of [
      "Waiting",
      "Waiting",
      "Waiting",
      `Result. ${PERSISTENT_COMPLETE_SENTINEL}`,
    ]) {
      const decision = turn.evaluateTurnCompletion({ nowMs: 0, hadToolActivity: true, replyText });
      expect(decision?.instructions).toContain("scope and permissions");
      expect(decision?.instructions).toContain("read-only");
      expect(decision?.instructions).toContain(PERSISTENT_BLOCKED_SENTINEL);
    }
  });
});
