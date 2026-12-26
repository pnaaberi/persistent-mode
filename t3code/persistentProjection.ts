import type { ContextEvent, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

// Included verbatim in both standalone Pi extensions. Keep this free of runtime imports.
export function createPersistentProjection(tags: readonly string[]) {
  function persistentMarker(text: string) {
    return tags.find((tag) => {
      if (!text.endsWith(tag)) return false;
      const before = text.slice(0, -tag.length);
      const line = before.slice(before.lastIndexOf("\n") + 1);
      if ((before && !/\s$/.test(before)) || /^\s*>/.test(line)) return false;
      const indent = /^(?: {4}| {0,3}\t)/;
      if (indent.test(line)) {
        const lines = before.split("\n");
        while (indent.test(lines.at(-1) ?? "")) lines.pop();
        if (!lines.at(-1)?.trim()) return false;
      }
      let fence: string | undefined;
      for (const match of before.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
        if (!fence) fence = match[1];
        else if (match[1]!.startsWith(fence) && !match[2]!.trim()) fence = undefined;
      }
      return !fence;
    });
  }

  function hasVisibleReply(text: string): boolean {
    return /[^\s\p{Cf}]/u.test(text.replace(/<!--[\s\S]*?-->/g, ""));
  }

  const ledger =
    /^=== PERSISTENT MODE LEDGER ===\r?\n- Status: (?:active|idle) \| Phase: [\s\S]*?^=== END PERSISTENT MODE LEDGER ===[ \t]*\r?\n?/gm;
  type Message = ContextEvent["messages"][number];

  // Retain the call/result pair and timing, without replaying an old objective, gate or deadline.
  function historicalToolResult(message: Extract<Message, { role: "toolResult" }>): Message {
    const { toolName, details } = message;
    if (!details || typeof details !== "object") return message;
    // The local guard tags its appended instructions. Preserve even identical text in stdout.
    if (toolName === "bash" && "persistentGuardNotes" in details) {
      const { persistentGuardNotes: notes, ...rest } = details;
      if (
        !notes ||
        typeof notes !== "object" ||
        !("runId" in notes) ||
        typeof notes.runId !== "string" ||
        !("start" in notes)
      )
        return message;
      const start = notes.start;
      if (typeof start !== "number" || !Number.isInteger(start) || start < 0) return message;
      const content = message.content.filter(
        (part, index) =>
          index < start || part.type !== "text" || !part.text.startsWith("\n[persistent] "),
      );
      return { ...message, details: rest, content };
    }
    if (message.isError || (toolName !== "persistent_sleep" && toolName !== "persistent_clock"))
      return message;
    const sleep = toolName === "persistent_sleep";
    const clock = sleep && "clock" in details ? details.clock : details;
    if (
      !clock ||
      typeof clock !== "object" ||
      !("nowIso" in clock) ||
      !("deadlineIso" in clock) ||
      typeof clock.nowIso !== "string" ||
      typeof clock.deadlineIso !== "string"
    )
      return message;
    const historical =
      sleep && "wokeReason" in details && "sleptSeconds" in details
        ? { wokeReason: details.wokeReason, sleptSeconds: details.sleptSeconds }
        : { nowIso: clock.nowIso };
    return {
      ...message,
      details: historical,
      content: [{ type: "text", text: JSON.stringify(historical) }],
    };
  }

  // Pi converts hidden custom messages to user prompts. Keep the current round intact and
  // change only the model's copy. The native session still needs the original tool receipts.
  function historyForModel(messages: Message[], active?: "guarded" | "fallback") {
    const boundary = active
      ? messages.findLastIndex((message) => message.role === "user")
      : messages.length;
    const history: Message[] = [];
    let changed = false;
    for (const [index, message] of messages.entries()) {
      if (index < boundary) {
        if (
          message.role === "custom" &&
          !message.display &&
          (message.customType === "t3-persistent" ||
            (active !== "guarded" &&
              (message.customType === "local-persistent-guard" ||
                (message.customType === "local-model-guard" &&
                  typeof message.content === "string" &&
                  message.content.startsWith("[persistent] ")))))
        ) {
          changed = true;
          continue;
        }
        // The guard knows which receipts and ledger belong to this run across a user steer.
        if (active !== "guarded" && message.role === "toolResult") {
          const result = historicalToolResult(message);
          changed ||= result !== message;
          history.push(result);
          continue;
        }
        if (
          active !== "guarded" &&
          (message.role === "branchSummary" || message.role === "compactionSummary")
        ) {
          const summary = message.summary.replace(ledger, "");
          if (summary !== message.summary) {
            changed = true;
            history.push({ ...message, summary });
            continue;
          }
        }
        if (
          message.role === "assistant" &&
          message.stopReason === "stop" &&
          !message.content.some((part) => part.type === "toolCall")
        ) {
          const text = message.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
            .trimEnd();
          const marker = persistentMarker(text);
          if (marker) {
            let keep = hasVisibleReply(text) ? text.slice(0, -marker.length).trimEnd().length : 0;
            const content: typeof message.content = [];
            for (const part of message.content) {
              if (part.type !== "text") content.push(part);
              else if (keep > 0) {
                const visible = part.text.slice(0, keep);
                content.push({ ...part, text: visible });
                keep -= visible.length;
              }
            }
            if (content.length) history.push({ ...message, content });
            changed = true;
            continue;
          }
        }
      }
      history.push(message);
    }
    return changed ? history : messages;
  }

  // Pi compacts raw branch entries without running the live context hook.
  function prepareCompaction(
    preparation: SessionBeforeCompactEvent["preparation"],
    guarded = false,
  ) {
    for (const key of ["messagesToSummarize", "turnPrefixMessages"] as const) {
      if (Array.isArray(preparation[key])) preparation[key] = historyForModel(preparation[key]);
    }
    // A live guard can already have replaced the old ledger with the current checkpoint.
    if (!guarded && preparation.previousSummary) {
      preparation.previousSummary = preparation.previousSummary.replace(ledger, "");
    }
  }
  return { persistentMarker, hasVisibleReply, historyForModel, prepareCompaction };
}
