---
name: persistent-mode
description: "Guide an explicitly requested Persistent run in T3 Code for Pi, Strata, or Gemini through Antigravity. Use the current provider's controls for long tasks, verification, waits and recovery."
---

# Persistent mode

Use this workflow when the user requests it or the current turn activates Persistent. A previous turn's prompts, quoted examples and task length do not activate the mode.

## Starting and stopping

- In T3 Code, pick **Persistent** in the model's thinking or reasoning menu. The adapter uses a supported native level when available. Choose a normal level to disable it for subsequent turns. Use **Stop** to interrupt the current run.
- In standalone Pi with the local guard active, use `/persistent on`, `/persistent status` or `/persistent off`. For a task with explicit checks, an example is `/persistent Fix the parser --verify "npm test" --minutes 30 --max-rounds 12`. Use either `--minutes` or `--hours` for a fixed time limit. Use a command appropriate to the workspace. Keep secrets out of objectives, verification commands and milestones.
- Follow the current harness's instructions. This skill alone cannot start a background worker, grant tools or guarantee a restart. Outside the T3 and Pi integrations, use the review steps below and the host's own completion protocol.

## Working through a task

1. Identify the requested outcome, relevant constraints and evidence that would show success. Stay within the current scope and permissions. Plan mode is read-only. Honor cancellations and time limits immediately.
2. Inspect real state. Reproduce failures before changing code, preserve unrelated work and verify the result after the final change. Run any user-specified verification command and inspect its output and exit status. Never weaken a test or bypass an approval to finish.
3. Review the first passing result against the request. Examine failure paths, recovery and integration with existing behavior. Ask what you would do if the user said "keep going". If it would meaningfully improve or verify the outcome, do it and check again. When attempts repeat, investigate the failed assumption and change strategy.
4. Report useful milestones and answer questions promptly. Continue unfinished work unless the user redirects or cancels it. When waiting is necessary, prefer an available in-turn wait or completion notification. Avoid busy polling and do not create automations.
5. Conclude with the outcome, evidence and any remaining limitations. If progress requires user input, explain precisely what is missing. A stalled run, a time limit or exhausted rounds do not establish success.

## Provider controls

- **T3 with Antigravity or the Pi fallback** can request up to 24 automatic follow-ups by default. A first completion after tool activity triggers an extra review. Repeated replies can stop the run earlier. Use only tools advertised for the current turn.
- **Pi with the local guard** defaults to 40 follow-ups. When edits are tracked, the guard checks for fresh verification and requests another check after review. Use `persistent_clock` for the actual budget and `persistent_update` for milestones. Use `persistent_sleep` with `seconds` and `up_next` for an interruptible wait. The optional `until_file` wakes on creation or change. The optional `until_cmd` accepts file tests such as `test -f ready.flag` with `-e`, `-f`, `-d` or `-s`. It never runs a shell.
- The rolling 24-hour budget refreshes on checks after 12 hours. A fixed user limit takes priority. The guarded Pi integration can checkpoint around 72% context usage and keeps a local ledger under `~/.local/share/pi-persistent/` by default. After compaction, check the workspace against the checkpoint and resume unfinished work. Recheck any evidence that might have gone stale.

## Completion markers

Only when the active provider explicitly requests these markers, put one on its own final line after the visible answer. Use `<!-- PERSISTENT_COMPLETE -->` after verification and review, or `<!-- PERSISTENT_BLOCKED -->` after explaining a genuine blocker. Keep them out of ordinary turns, documents and progress updates.
