# persistent-mode

Persistent execution mode for long-running coding tasks in **T3 Code** (Gemini via Antigravity and local models via Pi/Strata) and standalone **Pi**.

It pairs an agent skill (`skills/persistent-mode/SKILL.md`) with deterministic runtime controls: rolling 24-hour deadlines (or fixed user time limits), mandatory post-edit verification, a ratchet audit pass before settling, stall detection with strategy pivots, interruptible shell-free waits, and clean marker stripping so internal control tags never leak into visible replies.

## What is included

- `skills/persistent-mode/SKILL.md` - The agent skill describing how to enter, execute, verify, review, wait, and conclude a Persistent run.
- `pi/` - Standalone TypeScript modules for Pi:
  - `persistent-protocol.ts` - Slash command parser (`/persistent ... --verify --minutes/--hours --max-rounds`) and strict terminal marker detection (rejects quoted examples, fenced/indented code blocks, and bare markers).
  - `persistent-mode.ts` - Pure state machine (`PersistentModeTracker`) enforcing rolling/fixed budgets, 4-stage stop gating, ratchet audit passes, and stall/pivot halts.
  - `persistent-context.ts` - Context projection, split-chunk marker stripping, and stale ledger cleanup across compaction.
  - `persistent-ledger.ts` - Atomic local checkpoint ledger (`PersistentDiskLedger`).
  - `persistent-wait.ts` - Interruptible wait helper (`runInterruptibleSleep`) supporting `AbortSignal`, file creation/modification, and safe file-test predicates (`test -e/-f/-d/-s`, never invoking a shell).
- `t3code/` - Reference T3 Code integration modules:
  - `persistentMode.ts` & `persistentMode.test.ts` - `PersistentTurnController`, highest native reasoning level resolution, and continuation orchestration for ACP/Antigravity and Pi adapters.
  - `persistentProjection.ts` - Pi adapter message projection helper.
- `tests/` - Zero-dependency Node.js test suite covering adversarial marker parsing, budget exhaustion, verification gating, ratchet audit, stall/pivot limits, atomic ledger persistence, and interruptible waits.

## Quick start

### Install the skill

Copy `skills/persistent-mode/` into your agent's skills directory (for example `~/.pi/agent/skills/persistent-mode` or `~/.gemini/config/skills/persistent-mode`):

```bash
mkdir -p ~/.pi/agent/skills/persistent-mode
cp skills/persistent-mode/SKILL.md ~/.pi/agent/skills/persistent-mode/SKILL.md
```

### Run the test suite

Requires Node.js 22.18+ (uses built-in TypeScript stripping and `node:test`, zero npm dependencies):

```bash
npm test
```

## Verification status

Verified across unit tests, offline adapter/SDK suites, and live end-to-end model inference:

- **Standalone suite (`npm test`):** 13/13 tests passing (`persistent-proof.test.mjs` + `persistent-core.test.mjs`).
- **Local model live proof (Pi + Qwen4 35B-A3B in T3 Code with `thinking=persistent`):** Fixed a failing module, verified with `node --test`, executed the mandatory ratchet audit pass, stripped `<!-- PERSISTENT_COMPLETE -->` from visible output, and completed a subsequent ordinary `thinking=off` turn without Persistent carrying over.
- **Gemini live proof (Antigravity + Gemini Carbon in T3 Code with `thought_level=persistent`):** Fixed a failing module, verified with `node --test`, executed the mandatory ratchet audit pass, stripped `<!-- PERSISTENT_COMPLETE -->` from visible output, and completed a subsequent ordinary `thought_level=low` turn cleanly.

## License

MIT
