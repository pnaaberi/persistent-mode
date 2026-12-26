/** Persistent Pi slash commands and terminal markers. No command is executed here. */
export const PERSISTENT_COMPLETE_TAG = "<!-- PERSISTENT_COMPLETE -->";
export const PERSISTENT_BLOCKED_TAG = "<!-- PERSISTENT_BLOCKED -->";
export const PERSISTENT_DEFAULT_MAX_ROUNDS = 40;
const MAX_FIXED_MS = 72 * 3600_000;

export interface PersistentCommand {
  readonly action: "enable" | "disable" | "status" | "invalid"; readonly objective: string;
  readonly verifyCmd: string | null; readonly fixedDurationMs: number | null;
  readonly maxRounds: number; readonly maxRoundsSpecified?: boolean; readonly raw: string; readonly problem?: string;
}

export const clampRounds = (n: number) => Math.max(2, Math.min(120, Math.floor(n)));

const FLAG = /(?:^|[ \t])--(verify|hours|minutes|max-rounds)(?=\s|$|=)/i;
const VALUE = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^'"\s]\S*))(?=\s|$)/;

/** Consume a single option value before looking for another flag inside the remainder. */
export function readOptionValue(input: string): { value: string; rest: string } | null {
  const token = VALUE.exec(input);
  if (!token || token[3]?.startsWith("--")) return null;
  const value = (token[1]?.replace(/\\(["\\])/g, "$1") ?? token[2]?.replace(/\\(['\\])/g, "$1") ?? token[3]).trim();
  return value ? { value, rest: input.slice(token[0].length) } : null;
}

export function parsePersistentCommand(prompt: string): PersistentCommand | null {
  const raw = String(prompt ?? "").trim();
  const match = raw.match(/^\/persistent(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const base = { raw, objective: "", verifyCmd: null, fixedDurationMs: null, maxRounds: PERSISTENT_DEFAULT_MAX_ROUNDS };
  const args = (match[1] ?? "").trim();
  if (/^(?:off|stop|cancel|disable|clear|false|0)$/i.test(args)) return { ...base, action: "disable" };
  if (/^status$/i.test(args)) return { ...base, action: "status" };
  let rest = args.replace(/^on(?:\s+|$)/i, "");
  let verifyCmd: string | null = null, fixedDurationMs: number | null = null;
  let objective = "", maxRounds = PERSISTENT_DEFAULT_MAX_ROUNDS;
  const seen = new Set<string>();
  while (rest) {
    const option = FLAG.exec(rest);
    if (!option) { objective += rest; break; }
    objective += rest.slice(0, option.index);
    const name = option[1].toLowerCase();
    const invalid: PersistentCommand = { ...base, action: "invalid", problem: `Invalid or repeated --${name} option.` };
    if (seen.has(name)) return invalid;
    seen.add(name);
    rest = rest.slice(option.index + option[0].length).replace(/^(?:=|\s+)/, "");
    const token = readOptionValue(rest);
    if (!token) return invalid;
    const { value } = token;
    rest = token.rest;
    if (name === "verify") verifyCmd = value;
    else {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return invalid;
      if (name === "max-rounds" && /^\d+$/.test(value)) maxRounds = clampRounds(n);
      else if (name !== "max-rounds" && fixedDurationMs === null && /^(?:\d+\.?\d*|\.\d+)$/.test(value)) {
        fixedDurationMs = Math.max(1, Math.min(MAX_FIXED_MS, Math.round(n * (name === "hours" ? 3600_000 : 60_000))));
      } else return invalid;
    }
  }
  return { action: "enable", objective: objective.trim(), verifyCmd, fixedDurationMs, maxRounds, maxRoundsSpecified: seen.has("max-rounds"), raw };
}

/** A control comment, even with invisible padding, is not a user-facing answer. */
export function hasVisibleReply(reply: string): boolean {
  return /[^\s\p{Cf}]/u.test(reply.replace(/<!--[\s\S]*?-->/g, ""));
}

const MARKDOWN_INDENT = /^(?: {4}| {0,3}\t)/;
function inIndentedExample(before: string): boolean {
  if (!MARKDOWN_INDENT.test(before.slice(before.lastIndexOf("\n") + 1))) return false;
  const lines = before.split(/\r?\n/);
  while (lines.length && MARKDOWN_INDENT.test(lines.at(-1)!)) lines.pop();
  return !lines.at(-1)?.trim();
}

/** Match only a final marker at a whitespace boundary, outside quotes and Markdown examples. */
export function terminalMarker(reply: string, opts?: { allowBare?: boolean }): string | undefined {
  const text = reply.trimEnd();
  const tag = [PERSISTENT_COMPLETE_TAG, PERSISTENT_BLOCKED_TAG].find(marker => text.endsWith(marker));
  if (!tag) return;
  const before = text.slice(0, -tag.length);
  if ((before && !/\s$/.test(before)) || /^\s*>/.test(before.slice(before.lastIndexOf("\n") + 1))) return;
  if (inIndentedExample(before)) return;
  if (!opts?.allowBare && !hasVisibleReply(before)) return;
  let fence: string | undefined;
  for (const match of before.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    if (!fence) fence = match[1];
    else if (match[1].startsWith(fence) && !match[2].trim()) fence = undefined;
  }
  return fence ? undefined : tag;
}
