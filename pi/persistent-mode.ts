/** Pure persistent-mode state machine for deadlines, completion evidence, audit and stalls. */

import {
  PERSISTENT_COMPLETE_TAG, PERSISTENT_BLOCKED_TAG, PERSISTENT_DEFAULT_MAX_ROUNDS,
  clampRounds, parsePersistentCommand, terminalMarker, type PersistentCommand,
} from "./persistent-protocol.ts";
export { PERSISTENT_COMPLETE_TAG, PERSISTENT_BLOCKED_TAG, PERSISTENT_DEFAULT_MAX_ROUNDS, parsePersistentCommand, type PersistentCommand };
export const PERSISTENT_BUDGET_MS = 24 * 3600_000;
export const PERSISTENT_REFRESH_MS = 12 * 3600_000;
export const PERSISTENT_CONTEXT_ROLLOVER_RATIO = 0.72;

const PIVOT_AT_STALLS = 2, HALT_AT_STALLS = 4;
export type PersistentPhase = "idle" | "execute" | "verify" | "ratchet_audit" | "resting" | "complete" | "blocked";
export type PersistentDecideVerdict = "continue" | "pivot" | "done" | "halt";
type StopReason = "complete" | "blocked" | "stalled" | "round_limit" | "deadline" | "guard" | "cancelled";

export interface PersistentClockSnapshot {
  readonly active: boolean; readonly sessionEnabled: boolean; readonly nowIso: string;
  readonly startedAtMs: number; readonly elapsedMs: number; readonly remainingMs: number;
  readonly deadlineMs: number; readonly deadlineIso: string; readonly rolling: boolean;
  readonly refreshCount: number; readonly round: number; readonly maxRounds: number;
  readonly phase: PersistentPhase; readonly ratchetAudited: boolean; readonly upNext: string | null;
  readonly objective: string; readonly verifyCmd: string | null;
  readonly stopReason: StopReason | null; readonly stallStreak: number;
}

export interface PersistentSettleInput {
  readonly replyText: string; readonly stopAllTools: boolean; readonly blocks: number; readonly maxBlocks: number;
  readonly editedAfterLastVerify: boolean; readonly touchedFilesCount: number; readonly checksRunCount: number;
  readonly latestVerifyOk: boolean | null; readonly untestedNewModules: readonly string[];
  readonly diffHash?: string; readonly rejectedAttempts?: readonly string[];
  readonly decideVerdict?: PersistentDecideVerdict | null; readonly decideConfidence?: number;
}

export interface PersistentSettleDecision {
  readonly continue: true;
  readonly reason: "persistent_stale_verify" | "persistent_unverified" | "persistent_untested_modules" | "persistent_ratchet_audit" | "persistent_stall_pivot" | "persistent_continue";
  readonly message: string; readonly round: number; readonly maxRounds: number; readonly phase: PersistentPhase;
}

/** True when persistent context pressure should trigger proactive disk-ledger checkpoint + compaction. */
export function shouldTriggerContextRollover(opts: {
  persistentActive: boolean; usedTokens: number; contextWindow: number; compactionHalted: boolean; alreadyRolling: boolean; ratio?: number;
}): boolean {
  if (!opts.persistentActive || opts.compactionHalted || opts.alreadyRolling) return false;
  if (!Number.isFinite(opts.usedTokens) || !Number.isFinite(opts.contextWindow) || opts.contextWindow <= 0) return false;
  return opts.usedTokens / opts.contextWindow >= (opts.ratio ?? PERSISTENT_CONTEXT_ROLLOVER_RATIO);
}

/** Conditional prompt rule injected ONLY when persistent mode is active (0 bytes on normal turns). */
export function formatPersistentRule(snap: PersistentClockSnapshot): string {
  const budgetNote = snap.rolling
    ? `Rolling 24h deadline (${snap.deadlineIso}, refreshes every 12h so never rush or cut quality).`
    : `Fixed user time limit (${snap.deadlineIso}); respect this boundary.`;
  const verifyNote = snap.verifyCmd
    ? ` Required verify gate: \`${snap.verifyCmd}\` (must exit 0 after final edit).`
    : " Run a fresh real verification check after every final edit.";
  return (
    `[persistent mode] Active until disabled (up to ${snap.maxRounds} rounds). ${budgetNote}${verifyNote} ` +
    `Stay within scope and current permissions. In plan mode make no edits. Honor Stop immediately. ` +
    `Check weaknesses, edge cases, and higher-impact improvements before finishing. ` +
    `Before ending your turn, ask what you would do next if the user replied "keep going" and execute it if in scope. ` +
    `Use \`persistent_clock\` for time checks, \`persistent_sleep\` (with \`up_next\` and optional \`until_file\`/\`until_cmd\`) for zero-token waiting instead of shell sleep or crons, and \`persistent_update\` for mid-run updates without closing the turn. ` +
    `New user requests are additive: answer promptly and resume unfinished work. ` +
    `End the response with ${PERSISTENT_COMPLETE_TAG} on its own line only after fresh verification AND your adversarial diff/edge-case audit. If genuinely blocked, explain why and end with ${PERSISTENT_BLOCKED_TAG}.`
  );
}

export class PersistentModeTracker {
  private sessionEnabled = false;
  private active = false;
  private objective = "";
  private verifyCmd: string | null = null;
  private fixedDurationMs: number | null = null;
  private maxRounds = PERSISTENT_DEFAULT_MAX_ROUNDS;
  private priorGoalDefaults?: { verifyCmd: string | null; maxRounds: number };
  proofRevision = 0;
  private startedAtMs = 0;
  private deadlineMs = 0;
  private refreshCount = 0;
  private rounds = 0;
  private phase: PersistentPhase = "idle";
  private ratchetAudited = false;
  private auditAt: number | null = null;
  private stopReason: StopReason | null = null;
  private requiredPasses = 0;
  private lastErrorCount = 0;
  private unchangedRounds = 0;
  private upNext: string | null = null;
  private lastErrorSig = "";
  private lastDiffHash = "";
  private stallStreak = 0;
  private readonly now: () => number;
  constructor(now: () => number = () => Date.now()) { this.now = now; }

  setSessionEnabled(enabled: boolean, opts?: Partial<PersistentCommand>): void {
    this.sessionEnabled = Boolean(enabled);
    if (!this.sessionEnabled) {
      this.resetTurnOnly();
      this.verifyCmd = null; this.fixedDurationMs = null; this.maxRounds = PERSISTENT_DEFAULT_MAX_ROUNDS;
      return;
    }
    // Streaming slash commands change only explicit options. Verification belongs to one exact command.
    if (this.priorGoalDefaults && opts?.verifyCmd) this.priorGoalDefaults.verifyCmd = opts.verifyCmd;
    if (opts?.verifyCmd !== undefined && (!this.active || opts.verifyCmd) && opts.verifyCmd !== this.verifyCmd) {
      this.verifyCmd = opts.verifyCmd;
      this.invalidateProof();
    }
    if (opts?.fixedDurationMs !== undefined && (!this.active || opts.fixedDurationMs !== null)) {
      this.fixedDurationMs = opts.fixedDurationMs;
      if (this.active && this.fixedDurationMs !== null) this.deadlineMs = this.now() + this.fixedDurationMs;
    }
    if (typeof opts?.maxRounds === "number" && Number.isFinite(opts.maxRounds) && (!this.active || opts.maxRoundsSpecified !== false)) {
      this.maxRounds = clampRounds(opts.maxRounds);
      if (this.priorGoalDefaults) this.priorGoalDefaults.maxRounds = this.maxRounds;
    }
  }

  isSessionEnabled(): boolean { return this.sessionEnabled; }
  isActive(): boolean { return this.active; }
  onPrompt(prompt: string, opts?: { additive?: boolean }): PersistentCommand | null {
    const parsed = parsePersistentCommand(prompt);
    if (parsed?.action === "disable") { this.setSessionEnabled(false); return parsed; }
    if (parsed?.action === "status" || parsed?.action === "invalid") return parsed;
    if (parsed?.action === "enable") {
      this.setSessionEnabled(true, parsed);
      if (parsed.objective) this.beginObjective(parsed.objective, Boolean(opts?.additive));
      else if (this.active) this.refreshDeadline();
      return parsed;
    }
    if (this.sessionEnabled) {
      const clean = String(prompt ?? "").replace(/\s+/g, " ").trim();
      if (clean) this.beginObjective(clean, Boolean(opts?.additive && this.active));
    }
    return null;
  }

  private beginObjective(text: string, additive: boolean): void {
    const nowMs = this.now();
    if (additive && this.objective) {
      const combined = `${this.objective} | + ${text}`;
      this.objective = combined.length > 420 ? combined.slice(0, 210) + " ... " + combined.slice(-205) : combined;
      this.resetEvidence(); this.refreshDeadline(nowMs);
      return;
    }
    this.active = true; this.objective = text.slice(0, 420);
    this.startedAtMs = nowMs; this.deadlineMs = nowMs + (this.fixedDurationMs ?? PERSISTENT_BUDGET_MS);
    this.refreshCount = 0; this.phase = "execute"; this.resetRunCounters();
  }

  private resetRunCounters(): void {
    this.rounds = 0; this.upNext = null; this.stopReason = null;
    this.resetEvidence();
  }

  private resetEvidence(): void {
    this.invalidateProof();
    this.lastErrorCount = 0; this.unchangedRounds = 0;
    this.lastErrorSig = ""; this.lastDiffHash = ""; this.stallStreak = 0;
  }

  invalidateProof(): void { this.proofRevision++; this.requiredPasses = 0; this.auditAt = null; this.ratchetAudited = false; }
  isRequiredCommand(cmd: string): boolean { return this.active && Boolean(this.verifyCmd) && cmd.trim() === this.verifyCmd; }
  needsRequiredCheck(cmd: string): boolean { return this.isRequiredCommand(cmd) && this.requiredPasses <= (this.auditAt ?? 0); }
  awaitingAuditCheck(): boolean { return this.active && this.auditAt !== null; }
  mustStop(reply: string): boolean {
    return this.active && (terminalMarker(reply) === PERSISTENT_BLOCKED_TAG ||
      this.rounds >= this.maxRounds || this.fixedDurationMs !== null && this.now() >= this.deadlineMs);
  }

  applyGoal(goal: { objective: string; verifyCmd: string | null; maxRounds: number }, additive = false): void {
    this.beginObjective(goal.objective, additive && this.active);
    this.priorGoalDefaults ??= { verifyCmd: this.verifyCmd, maxRounds: this.maxRounds };
    if (goal.verifyCmd) this.verifyCmd = goal.verifyCmd;
    this.maxRounds = Math.min(this.maxRounds, goal.maxRounds);
  }

  resetTurnOnly(): void {
    if (this.priorGoalDefaults) Object.assign(this, this.priorGoalDefaults);
    this.priorGoalDefaults = undefined;
    this.active = false; this.phase = "idle"; this.resetRunCounters();
    this.objective = ""; this.startedAtMs = 0; this.deadlineMs = 0; this.refreshCount = 0;
  }
  cancel(reason: StopReason = "cancelled"): void { if (this.active) this.finish(reason); }

  refreshDeadline(nowMs = this.now()): boolean {
    if (!this.active || this.fixedDurationMs !== null) return false;
    if (this.deadlineMs - nowMs <= PERSISTENT_REFRESH_MS) {
      this.deadlineMs = nowMs + PERSISTENT_BUDGET_MS;
      this.refreshCount += 1;
      return true;
    }
    return false;
  }

  setUpNext(upNext: string | null, phase?: PersistentPhase): void {
    this.upNext = upNext ? upNext.replace(/\s+/g, " ").trim().slice(0, 180) : null;
    if (phase) this.phase = phase;
  }

  recordVerifyOutcome(ok: boolean, errorSig = "", command = ""): void {
    if (!this.active) return;
    if (ok) {
      if (this.isRequiredCommand(command)) this.requiredPasses++;
      else if (this.priorGoalDefaults && !this.verifyCmd) this.requiredPasses++;
      this.lastErrorSig = ""; this.lastErrorCount = 0; this.stallStreak = 0;
      return;
    }
    this.invalidateProof();
    const sig = String(errorSig || "verify_fail").trim().slice(0, 120);
    this.lastErrorCount = sig === this.lastErrorSig ? this.lastErrorCount + 1 : 1;
    this.stallStreak = Math.max(this.unchangedRounds, this.lastErrorCount);
    this.lastErrorSig = sig;
  }

  getClockSnapshot(nowMs = this.now()): PersistentClockSnapshot {
    this.refreshDeadline(nowMs);
    const dl = this.deadlineMs > 0 ? this.deadlineMs : nowMs + PERSISTENT_BUDGET_MS;
    return {
      active: this.active, sessionEnabled: this.sessionEnabled, nowIso: new Date(nowMs).toISOString(),
      startedAtMs: this.startedAtMs, elapsedMs: this.startedAtMs > 0 ? Math.max(0, nowMs - this.startedAtMs) : 0,
      remainingMs: Math.max(0, dl - nowMs), deadlineMs: dl, deadlineIso: new Date(dl).toISOString(),
      rolling: this.fixedDurationMs === null, refreshCount: this.refreshCount, round: this.rounds,
      maxRounds: this.maxRounds, phase: this.phase, ratchetAudited: this.ratchetAudited,
      upNext: this.upNext, objective: this.objective, verifyCmd: this.verifyCmd,
      stopReason: this.stopReason, stallStreak: this.stallStreak,
    };
  }

  evaluateSettle(input: PersistentSettleInput): PersistentSettleDecision | null {
    if (!this.active) return null;
    const nowMs = this.now();
    this.refreshDeadline(nowMs);
    const marker = terminalMarker(String(input.replyText ?? ""));
    if (marker === PERSISTENT_BLOCKED_TAG) { this.finish("blocked"); return null; }
    if (input.stopAllTools || input.blocks >= input.maxBlocks) { this.finish("guard"); return null; }
    if (this.fixedDurationMs !== null && nowMs >= this.deadlineMs) { this.finish("deadline"); return null; }
    const verifyHint = this.verifyCmd ? `\`${this.verifyCmd}\`` : "a fresh real verification command";

    let rejection: PersistentSettleDecision["reason"] | null = null;
    const scopedProof = this.verifyCmd || this.priorGoalDefaults;
    const passes = scopedProof ? this.requiredPasses : input.checksRunCount;
    if (marker === PERSISTENT_COMPLETE_TAG) {
      if (input.editedAfterLastVerify) {
        rejection = "persistent_stale_verify";
      } else if (input.latestVerifyOk === false || (input.touchedFilesCount > 0 || scopedProof) &&
          (passes === 0 || input.latestVerifyOk !== true || (this.auditAt !== null && passes <= this.auditAt))) {
        rejection = "persistent_unverified";
      } else if (input.untestedNewModules.length > 0) {
        rejection = "persistent_untested_modules";
      } else {
        this.ratchetAudited = this.auditAt !== null;
        if (!this.ratchetAudited && input.touchedFilesCount > 0) {
          this.auditAt = passes;
          this.unchangedRounds = 0; this.lastDiffHash = "";
          return this.next("persistent_ratchet_audit", "ratchet_audit", `[persistent] First passing result is a starting point (ratchet audit pass). Inspect the diff against every requirement and check edge cases. Improve the work if needed, re-run ${verifyHint}, then end with ${PERSISTENT_COMPLETE_TAG}.`);
        }
        this.finish("complete");
        return null;
      }
    }

    if (input.diffHash !== undefined) {
      this.unchangedRounds = input.diffHash === this.lastDiffHash && this.rounds >= 1 ? this.unchangedRounds + 1 : 0;
      this.lastDiffHash = input.diffHash;
      this.stallStreak = Math.max(this.lastErrorCount, this.unchangedRounds);
    }
    if (this.stallStreak >= HALT_AT_STALLS || (input.decideVerdict === "halt" && (input.decideConfidence ?? 0) >= 0.8 && this.stallStreak >= PIVOT_AT_STALLS)) {
      this.finish("stalled"); return null;
    }
    if (this.stallStreak >= PIVOT_AT_STALLS || (input.decideVerdict === "pivot" && (input.decideConfidence ?? 0) >= 0.8)) {
      const deadEnds = (input.rejectedAttempts ?? []).slice(-3);
      const avoid = deadEnds.length ? ` Avoid dead ends: ${deadEnds.join("; ")}.` : "";
      const why = this.lastErrorSig ? `error "${this.lastErrorSig}"` : "zero net diff progress";
      return this.next("persistent_stall_pivot", "execute", `[persistent] Stall detected (${this.stallStreak}x ${why}). Stop repeating the same attempt: challenge your assumption, try a different approach,${avoid} and verify with ${verifyHint}.`);
    }
    if (rejection) {
      const why = rejection === "persistent_stale_verify" ? "files changed after last verify"
        : rejection === "persistent_untested_modules" ? `new modules lack tests (${input.untestedNewModules.slice(0, 5).join(", ")}). Add focused tests`
        : "no fresh passing verification receipt";
      return this.next(rejection, "verify", `[persistent] Rejected completion because ${why}. Run ${verifyHint}, confirm 0 failures, then end with ${PERSISTENT_COMPLETE_TAG}.`);
    }
    const snap = this.getClockSnapshot(nowMs);
    return this.next("persistent_continue", "execute", `[persistent] Keep going (round ${this.rounds + 1}/${this.maxRounds}, deadline ${snap.deadlineIso}): "${this.objective}". Ask what you would do next if the user replied "keep going", make the highest-impact improvement or check with ${verifyHint}, and emit ${PERSISTENT_COMPLETE_TAG} once audited (or ${PERSISTENT_BLOCKED_TAG} if blocked).`);
  }

  private finish(reason: StopReason): void {
    this.stopReason = reason; this.phase = reason === "complete" ? "complete" : "blocked"; this.active = false; this.upNext = null;
  }

  private next(reason: PersistentSettleDecision["reason"], phase: PersistentPhase, message: string): PersistentSettleDecision | null {
    if (!this.active) return null;
    if (this.rounds >= this.maxRounds) { this.finish("round_limit"); return null; }
    this.rounds += 1;
    this.phase = phase;
    return { continue: true, reason, message, round: this.rounds, maxRounds: this.maxRounds, phase };
  }
}
