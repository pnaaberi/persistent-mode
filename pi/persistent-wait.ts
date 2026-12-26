import { statSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Interruptible rests. Legacy until_cmd accepts file predicates only and never invokes a shell. */
export interface SleepResult {
  readonly wokeReason: "timer" | "signal" | "until_file" | "until_cmd";
  readonly sleptMs: number;
}

export interface SleepOptions {
  seconds: number;
  cwd: string;
  signal?: AbortSignal;
  untilFile?: string;
  untilCmd?: string;
  pollMs?: number;
  remainingMs?: number;
}

function inspect(file: string) {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function fingerprint(file: string): string | null {
  const stat = inspect(file);
  return stat ? [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(":") : null;
}

function filePredicate(cmd: string, cwd: string): () => boolean {
  const text = cmd.trim().replace(/^\[\s+(.+?)\s+\]$/, "test $1");
  const match = text.match(/^test\s+(!\s+)?-([efds])\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`$;&|<>\\()]+))$/);
  if (!match) {
    throw new Error("until_cmd supports only test -e, -f, -d or -s PATH. Use a regular tool for other checks.");
  }
  const file = path.resolve(cwd, match[3] ?? match[4] ?? match[5]);
  return () => {
    const stat = inspect(file);
    const present =
      match[2] === "f"
        ? stat?.isFile()
        : match[2] === "d"
          ? stat?.isDirectory()
          : match[2] === "s"
            ? (stat?.size ?? 0) > 0
            : Boolean(stat);
    return match[1] ? !present : Boolean(present);
  };
}

function prepareWait(opts: SleepOptions) {
  if (!Number.isFinite(opts.seconds) || opts.seconds <= 0) {
    throw new Error("seconds must be a positive number.");
  }
  const file = opts.untilFile ? path.resolve(opts.cwd, opts.untilFile) : null;
  const check = opts.untilCmd === undefined ? undefined : filePredicate(opts.untilCmd, opts.cwd);
  return { ...opts, file, check };
}

export async function runInterruptibleSleep(opts: SleepOptions): Promise<SleepResult> {
  const prepared = prepareWait(opts);
  const durationMs = Math.min(Math.max(1, Math.min(3600, prepared.seconds)) * 1000, prepared.remainingMs ?? Infinity);
  const pollMs = Number.isFinite(prepared.pollMs) ? Math.max(20, Math.min(5000, prepared.pollMs!)) : 2000;
  const started = performance.now();
  const { file, check } = prepared;
  const initial = file ? fingerprint(file) : null;
  const result = (wokeReason: SleepResult["wokeReason"]): SleepResult => ({
    wokeReason,
    sleptMs: Math.round(performance.now() - started),
  });

  for (;;) {
    if (prepared.signal?.aborted) return result("signal");
    if (file) {
      const current = fingerprint(file);
      if (current !== null && current !== initial) return result("until_file");
    }
    if (check?.()) return result("until_cmd");
    const remaining = durationMs - (performance.now() - started);
    if (remaining <= 0) return result("timer");
    try {
      await delay(Math.min(file || check ? pollMs : Infinity, remaining), undefined, { signal: prepared.signal });
    } catch (err) {
      if (!prepared.signal?.aborted) throw err;
    }
  }
}
