import { terminalMarker } from "./persistent-protocol.ts";

/** Strip guard-generated controls only from the model's view. The SDK retains the full branch. */
const GENERATED_LEDGER = /^=== PERSISTENT MODE LEDGER ===\r?\n- Status: (?:active|idle) \| Phase: [\s\S]*?^=== END PERSISTENT MODE LEDGER ===[ \t]*\r?\n?/gm;

export function removeOldLedger(summary: string, currentLedger?: string): string {
  return summary.replace(GENERATED_LEDGER, block => currentLedger && block.trimEnd() === currentLedger ? block : "");
}

// Markers may span multiple text parts. Keep other parts and any metadata on the retained text.
export function contentBeforeMarker(parts: any[], text: string, marker: string): any[] {
  let keep = text.trimEnd().slice(0, -marker.length).trimEnd().length;
  const content = [];
  for (const part of parts) {
    if (part.type !== "text") content.push(part);
    else if (keep > 0) {
      const visible = part.text.slice(0, keep);
      content.push({ ...part, text: visible });
      keep -= visible.length;
    }
  }
  return content;
}

function stripAssistantMarker(message: any): any {
  if (message.stopReason !== "stop" || !/^strata(?:-|$)/.test(message.provider ?? "")) return message;
  const isString = typeof message.content === "string";
  const parts = isString ? [{ type: "text", text: message.content }] : message.content;
  if (!Array.isArray(parts) || parts.some(p => p.type === "toolCall")) return message;
  const text = parts.filter(p => p.type === "text").map(p => p.text).join("");
  const tag = terminalMarker(text, { allowBare: true });
  if (!tag) return message;
  const content = contentBeforeMarker(parts, text, tag);
  if (!content.some(p => p.type === "text" && p.text?.trim())) return undefined;
  return { ...message, content: isString ? content[0].text : content };
}

// Keep call/result pairs and historical timing. Expired snapshots contain the objective,
// active deadline and possibly a private --verify argument supplied to the slash command.
function projectToolResult(message: any, currentRun?: string): any {
  const { toolName, details } = message;
  const notes = details?.persistentGuardNotes;
  if (toolName === "bash" && Number.isInteger(notes?.start) && notes.start >= 0 &&
      typeof notes.runId === "string" && notes.runId !== currentRun && Array.isArray(message.content)) {
    const { persistentGuardNotes, ...rest } = details;
    const content = message.content.filter((part: any, index: number) =>
      index < persistentGuardNotes.start || part.type !== "text" || !part.text.startsWith("\n[persistent] "));
    return { ...message, details: rest, content };
  }
  if (message.isError || currentRun && details?.persistentRunId === currentRun) return message;
  const clock = toolName === "persistent_clock" ? details : toolName === "persistent_sleep" ? details?.clock : undefined;
  if (typeof clock?.deadlineIso !== "string" || typeof clock?.nowIso !== "string") return message;
  const historical = toolName === "persistent_sleep"
    ? { wokeReason: details.wokeReason, sleptSeconds: details.sleptSeconds }
    : { nowIso: clock.nowIso };
  return { ...message, details: historical, content: [{ type: "text", text: JSON.stringify(historical) }] };
}

// Pi converts custom and compaction messages to user text after the context hook.
// Filtering at that later point would also discard literal user requests and examples.
export function projectPersistentHistory(messages: any[], currentRun?: string, currentLedger?: string): any[] {
  let modified = false;
  const projected = [];
  for (const message of messages) {
    let next = message;
    if (message.role === "custom" && message.display === false &&
        (message.customType === "local-persistent-guard" || message.customType === "local-model-guard" &&
          typeof message.content === "string" && message.content.startsWith("[persistent] "))) {
      if (!currentRun || message.details?.persistentRunId !== currentRun) next = undefined;
    } else if (message.role === "assistant") {
      next = stripAssistantMarker(message);
    } else if (message.role === "toolResult") {
      next = projectToolResult(message, currentRun);
    } else if ((message.role === "compactionSummary" || message.role === "branchSummary") && typeof message.summary === "string") {
      const summary = removeOldLedger(message.summary, currentLedger);
      if (summary !== message.summary) next = { ...message, summary };
    }
    if (next !== message) modified = true;
    if (next) projected.push(next);
  }
  return modified ? projected : messages;
}

// Pi's summarizer converts raw branch messages separately and skips request-time context hooks.
export function preparePersistentCompaction(preparation: any): void {
  if (!preparation) return;
  for (const key of ["messagesToSummarize", "turnPrefixMessages"]) {
    if (Array.isArray(preparation[key])) preparation[key] = projectPersistentHistory(preparation[key]);
  }
  if (typeof preparation.previousSummary === "string") preparation.previousSummary = removeOldLedger(preparation.previousSummary);
}
