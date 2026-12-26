import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PERSISTENT_COMPLETE_TAG, type PersistentClockSnapshot } from "./persistent-mode.ts";

/** Atomic local checkpoint and bounded prompt summary for one Pi session. */
export const PERSISTENT_LEDGER_HEADER = "=== PERSISTENT MODE LEDGER ===";
const PERSISTENT_LEDGER_FOOTER = "=== END PERSISTENT MODE LEDGER ===";
const MAX_MILESTONES = 12;

export interface PersistentLedgerRecord {
  version: 1; cwd: string; updatedAt: number; active: boolean; sessionEnabled: boolean;
  phase: string; objective: string; verifyCmd: string | null; deadlineIso: string;
  rolling: boolean; round: number; maxRounds: number; ratchetAudited: boolean;
  upNext: string | null; milestones: Array<{ at: string; text: string }>;
  stopReason: PersistentClockSnapshot["stopReason"];
}

export class PersistentDiskLedger {
  private readonly dir: string;
  private readonly sessionTag: string;
  private milestones: Array<{ at: string; text: string }> = [];

  constructor(opts?: { stateDir?: string; sessionTag?: string }) {
    this.dir = opts?.stateDir ?? process.env.PI_PERSISTENT_STATE_DIR ?? path.join(os.homedir(), ".local/share/pi-persistent");
    this.sessionTag = opts?.sessionTag ?? randomUUID();
  }

  getLedgerPath(cwd: string): string {
    const hash = createHash("sha256").update(`${this.sessionTag}::${path.resolve(cwd || process.cwd())}`).digest("hex").slice(0, 16);
    return path.join(this.dir, `persistent-${hash}.json`);
  }

  reset(): void { this.milestones = []; }

  addMilestone(text: string): void {
    const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 180);
    if (!clean) return;
    this.milestones.push({ at: new Date().toISOString(), text: clean });
    if (this.milestones.length > MAX_MILESTONES) this.milestones = this.milestones.slice(-MAX_MILESTONES);
  }

  persist(cwd: string, snap: PersistentClockSnapshot): PersistentLedgerRecord {
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const rec: PersistentLedgerRecord = {
      version: 1, cwd: resolvedCwd, updatedAt: Date.now(), active: snap.active, sessionEnabled: snap.sessionEnabled,
      phase: snap.phase, objective: snap.objective, verifyCmd: snap.verifyCmd, deadlineIso: snap.deadlineIso,
      rolling: snap.rolling, round: snap.round, maxRounds: snap.maxRounds, ratchetAudited: snap.ratchetAudited,
      upNext: snap.upNext, milestones: [...this.milestones], stopReason: snap.stopReason,
    };
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const target = this.getLedgerPath(resolvedCwd);
      const tmp = `${target}.tmp.${randomUUID()}`;
      writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, target);
    } catch { /* best-effort disk persistence */ }
    return rec;
  }

  readPersisted(cwd: string): PersistentLedgerRecord | null {
    try {
      const p = this.getLedgerPath(cwd);
      return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as PersistentLedgerRecord) : null;
    } catch { return null; }
  }

  formatLedgerBlock(cwd: string, snap: PersistentClockSnapshot, maxChars = 900): string {
    const rec = this.persist(cwd, snap);
    const lines = [
      PERSISTENT_LEDGER_HEADER,
      `- Status: ${rec.active ? "active" : "idle"} | Phase: ${rec.phase} | Round: ${rec.round}/${rec.maxRounds} | Ratchet: ${rec.ratchetAudited ? "yes" : "no"}`,
      `- Deadline: ${rec.deadlineIso} (${rec.rolling ? "rolling 24h / 12h refresh" : "fixed"})`,
    ];
    const tail = [
      `- Sentinel: ${PERSISTENT_COMPLETE_TAG} (only after fresh verify + ratchet audit)`,
      PERSISTENT_LEDGER_FOOTER,
    ];
    let remaining = maxChars - [...lines, ...tail].join("\n").length;
    if (remaining < 0) return "";
    const add = (line: string) => {
      if (line.length + 1 > remaining) return false;
      lines.push(line);
      remaining -= line.length + 1;
      return true;
    };
    // Drop whole fields only. An incomplete shell command can do something different.
    if (rec.verifyCmd) {
      const gate = `- Verify gate: ${rec.verifyCmd}`;
      if (/[\r\n]/.test(gate) || gate.length > remaining / 2) {
        add("- Get the exact verification command from persistent_clock.");
      } else add(gate);
    }
    if (rec.objective && !add(`- Objective: ${rec.objective}`)) add("- Read the objective from persistent_clock.");
    if (rec.upNext) add(`- Up next: ${rec.upNext}`);
    for (const m of rec.milestones.slice(-5).reverse()) {
      if (!add(`- Milestone (${m.at}): ${m.text}`)) break;
    }
    return [...lines, ...tail].join("\n");
  }
}
