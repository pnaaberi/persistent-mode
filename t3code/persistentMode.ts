import type { ModelSelection, ProviderOptionChoice } from "@t3tools/contracts";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import { prependT3OrchestrationInstructions } from "./orchestrationInstructions.ts";

export const T3_PERSISTENT_EFFORT_VALUE = "persistent" as const;

export const PERSISTENT_COMPLETE_SENTINEL = "<!-- PERSISTENT_COMPLETE -->" as const;
export const PERSISTENT_BLOCKED_SENTINEL = "<!-- PERSISTENT_BLOCKED -->" as const;
export const PERSISTENT_BUDGET_MS = 24 * 3_600_000;
export const PERSISTENT_REFRESH_MS = 12 * 3_600_000;

export const PERSISTENT_DEFAULT_MAX_ROUNDS = 24;
const PIVOT_AT_STALLS = 2;
const HALT_AT_STALLS = 4;

const NATIVE_REASONING_RANK: ReadonlyArray<string> = [
  "ultra",
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "on",
  "enabled",
  "auto",
  "default",
  "off",
];

const formatEpochIso = (epochMs: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMs));

export const T3_PERSISTENT_OPTION_CHOICE: ProviderOptionChoice = {
  id: T3_PERSISTENT_EFFORT_VALUE,
  label: "Persistent",
  description: "Keep working on long-running tasks",
};

/** Select the strongest native reasoning level supported by a model when Persistent is chosen. */
export function resolveHighestNativeReasoningLevel(
  values: ReadonlyArray<string>,
): string | undefined {
  const native = values.filter(
    (value) => value !== T3_PERSISTENT_EFFORT_VALUE && value.trim().length > 0,
  );
  if (native.length === 0) return undefined;
  for (const preferred of NATIVE_REASONING_RANK) {
    // Reasoning names vary in case, but the ID sent back to ACP must match exactly.
    const match = native.find((value) => value.toLowerCase() === preferred);
    if (match !== undefined) return match;
  }
  return native.at(-1);
}

/** True when a model selection requests Persistent mode on its reasoning option (or legacy boolean). */
export function isPersistentModeSelected(
  selection: ModelSelection | null | undefined,
  reasoningOptionId: string,
  fallbackOptionId?: string,
): boolean {
  const level =
    getModelSelectionStringOptionValue(selection, reasoningOptionId) ??
    (fallbackOptionId === undefined
      ? undefined
      : getModelSelectionStringOptionValue(selection, fallbackOptionId));
  return level === undefined
    ? getModelSelectionBooleanOptionValue(selection, T3_PERSISTENT_EFFORT_VALUE) === true
    : level === T3_PERSISTENT_EFFORT_VALUE;
}

const SCOPE_INSTRUCTIONS =
  "Stay within the current scope and permissions. Plan mode is read-only. Respect user limits, corrections and Stop immediately.";
const FINISH_INSTRUCTIONS = `End your reply with ${PERSISTENT_COMPLETE_SENTINEL} on its own line after verification and review. If you genuinely need input, permission or an external dependency, explain the blocker and end with ${PERSISTENT_BLOCKED_SENTINEL} on its own line instead.`;

export function buildPersistentModeInstructions(input: {
  readonly deadlineIso: string;
  readonly runtimeHarness: string;
  readonly supportsScheduleTool: boolean;
  readonly supportsPersistentClockTools: boolean;
}): string {
  const waitGuidance = input.supportsPersistentClockTools
    ? "Use `persistent_clock` for time checks, `persistent_update` for milestones and `persistent_sleep` with `up_next` for necessary waits."
    : input.supportsScheduleTool
      ? "Wait for builds or external events using in-turn tools such as asynchronous `run_command` or `schedule` only if available and permitted. Do not create unattended automations."
      : "Avoid busy-waiting and repeated polling.";

  return [
    "<persistent_mode>",
    `Persistent Mode (${input.runtimeHarness}) applies to this turn only. The rolling 24-hour deadline is ${input.deadlineIso} and refreshes every 12 hours. Finish as soon as the requested outcome is verified and reviewed.`,
    SCOPE_INSTRUCTIONS,
    "Check the result against every requirement. Review your first passing result for edge cases, regressions and missing evidence. Re-run relevant checks after changes. Never weaken requirements, tests or approval checks.",
    'Ask what you would do next if the user replied "keep going". If that would meaningfully improve or verify the requested outcome, do it now and reassess.',
    `Report meaningful milestones. Answer questions promptly, then resume outstanding work unless redirected. ${waitGuidance}`,
    FINISH_INSTRUCTIONS,
    "</persistent_mode>",
  ].join("\n");
}

export interface PersistentContinuationDecision {
  readonly reason: "ratchet_audit" | "stall_pivot" | "keep_going";
  /** Raw guidance for providers that need to re-send their own instructions after compaction. */
  readonly instructions: string;
  readonly message: string;
  readonly round: number;
  readonly maxRounds: number;
  readonly deadlineIso: string;
}

type StopReason = "complete" | "blocked" | "stalled" | "round_limit";

function terminalMarker(text: string) {
  const marker = [PERSISTENT_COMPLETE_SENTINEL, PERSISTENT_BLOCKED_SENTINEL].find((tag) =>
    text.endsWith(tag),
  );
  if (!marker) return;
  const before = text.slice(0, -marker.length);
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if ((before && !/\s$/.test(before)) || /^\s*>/.test(line)) return;
  // An indented code block starts at a blank line and may span several examples.
  const indent = /^(?: {4}| {0,3}\t)/;
  if (indent.test(line)) {
    const lines = before.split("\n");
    while (indent.test(lines.at(-1) ?? "")) lines.pop();
    if (!lines.at(-1)?.trim()) return;
  }
  // An example can be cut off before the closing fence.
  let fence: string | undefined;
  for (const match of before.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    const ticks = match[1]!;
    if (!fence) fence = ticks;
    else if (ticks.startsWith(fence) && !match[2]!.trim()) fence = undefined;
  }
  return fence ? undefined : marker;
}

/** Comments and invisible formatting alone do not constitute an answer or a blocker. */
function hasVisibleReply(text: string): boolean {
  return /[^\s\p{Cf}]/u.test(text.replace(/<!--[\s\S]*?-->/g, ""));
}

export function stripPersistentMarker(text: string): string {
  const trimmed = text.trimEnd();
  const marker = terminalMarker(trimmed);
  if (!marker) return text;
  return hasVisibleReply(trimmed) ? trimmed.slice(0, -marker.length).trimEnd() : "";
}

export class PersistentTurnController {
  private deadlineMs: number;
  private refreshCount = 0;
  private round = 0;
  private readonly maxRounds: number;
  private ratchetAudited = false;
  private hadToolActivity = false;
  private stopReason: StopReason | undefined;
  private lastReplySig: string | undefined;
  private stallStreak = 0;

  constructor(options: { readonly nowMs: number; readonly maxRounds?: number }) {
    const limit = options.maxRounds ?? PERSISTENT_DEFAULT_MAX_ROUNDS;
    this.maxRounds = Number.isFinite(limit)
      ? Math.max(2, Math.min(100, Math.floor(limit)))
      : PERSISTENT_DEFAULT_MAX_ROUNDS;
    this.deadlineMs = options.nowMs + PERSISTENT_BUDGET_MS;
  }

  refreshDeadline(nowMs: number): boolean {
    if (this.deadlineMs - nowMs <= PERSISTENT_REFRESH_MS) {
      this.deadlineMs = nowMs + PERSISTENT_BUDGET_MS;
      this.refreshCount += 1;
      return true;
    }
    return false;
  }

  getDeadlineIso(nowMs: number): string {
    this.refreshDeadline(nowMs);
    return formatEpochIso(this.deadlineMs);
  }

  getRefreshCount(): number {
    return this.refreshCount;
  }

  getStopReason(): StopReason | undefined {
    return this.stopReason;
  }

  /** Reset ratchet/stall tracking when the user steers in an additive follow-up mid-turn. */
  noteAdditiveSteer(nowMs: number): void {
    this.ratchetAudited = false;
    this.stallStreak = 0;
    this.lastReplySig = undefined;
    this.stopReason = undefined;
    this.refreshDeadline(nowMs);
  }

  evaluateTurnCompletion(input: {
    readonly replyText: string;
    readonly hadToolActivity: boolean;
    readonly nowMs: number;
    readonly truncated?: boolean;
  }): PersistentContinuationDecision | null {
    if (this.stopReason !== undefined) return null;
    this.hadToolActivity ||= input.hadToolActivity;
    const deadlineIso = this.getDeadlineIso(input.nowMs);
    const text = input.replyText.trimEnd();
    const tag = input.truncated ? undefined : terminalMarker(text);
    const missingAnswer = tag !== undefined && !hasVisibleReply(text);
    const marker = missingAnswer ? undefined : tag;

    if (marker === PERSISTENT_BLOCKED_SENTINEL) {
      this.stopReason = "blocked";
      return null;
    }

    if (marker === PERSISTENT_COMPLETE_SENTINEL) {
      if (!this.ratchetAudited && this.hadToolActivity) {
        this.ratchetAudited = true;
        this.lastReplySig = undefined;
        this.stallStreak = 0;
        return this.next(
          "ratchet_audit",
          deadlineIso,
          "[persistent mode: ratchet audit pass] Check your result against every requirement. Look for failure cases and missing evidence, then verify any corrections.",
        );
      }
      this.stopReason = "complete";
      return null;
    }

    const sig = missingAnswer ? "" : text.trimStart().replace(/\s+/g, " ").toLowerCase();
    if (sig === this.lastReplySig) {
      this.stallStreak += 1;
    } else {
      this.lastReplySig = sig;
      this.stallStreak = 0;
    }

    if (this.stallStreak >= HALT_AT_STALLS) {
      this.stopReason = "stalled";
      return null;
    }

    if (this.stallStreak >= PIVOT_AT_STALLS) {
      return this.next(
        "stall_pivot",
        deadlineIso,
        `[persistent mode: strategy pivot] You repeated the same stopping point ${this.stallStreak} times. Recheck your assumptions and try a different approach.`,
      );
    }

    const guidance = input.truncated
      ? "The reply reached the output limit. Resume where it stopped and complete any unfinished work."
      : missingAnswer
        ? "Include a visible summary of the verified result or explain the blocker before the marker."
        : "Continue any unfinished work or verification. If the task is already complete, report the verified outcome.";
    return this.next(
      "keep_going",
      deadlineIso,
      `[persistent mode: keep going | round ${this.round + 1}/${this.maxRounds} | deadline ${deadlineIso}] ${guidance}`,
    );
  }

  private next(
    reason: PersistentContinuationDecision["reason"],
    deadlineIso: string,
    message: string,
  ): PersistentContinuationDecision | null {
    if (this.round >= this.maxRounds) {
      this.stopReason = "round_limit";
      return null;
    }
    this.round += 1;
    const instructions = [message, SCOPE_INSTRUCTIONS, FINISH_INSTRUCTIONS].join(" ");
    return {
      reason,
      instructions,
      message: prependT3OrchestrationInstructions("", instructions),
      round: this.round,
      maxRounds: this.maxRounds,
      deadlineIso,
    };
  }
}
