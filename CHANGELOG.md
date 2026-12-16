# Changelog

## 0.9.0 (2026-12-16)

- Idle trigger: a main session idle `idleMin` minutes (default 50) compacts silently, before the 1h prompt cache expires. Coming back after the TTL otherwise re-writes the whole context at the cache-write price (host 24h: 29 such misses, 6.7M write tokens). Armed at each main turn end, stopped when the next main turn starts; subagent turns don't touch it.
- Same rules as the other triggers: 100k floor, interactive only, one at a time, held mid HCF build. `idleMin: 0` turns it off.
- Tests: 30.

## 0.8.0 (2026-12-15)

- Compacts on a job switch, since tickets are rarely closed in the session that works them:
  - a branch change by the main conversation's `git checkout` / `git switch` (branch read in the project root before and after the call; `git checkout -- file`, a same-branch call and a subagent's checkout do not count);
  - `/next-job`, a new command: compacts right after it runs and saves the handoff file (the engine refuses a compaction inside the command's own run, so it runs on the settle timer).
- Same rules as the other triggers: 100k floor, interactive sessions only, one compaction at a time, held mid HCF build until its ticket is closed.
- Tests: 24.

## 0.7.0 (2026-12-15)

- A ticket is done only when it is closed (`gh issue close` in the main conversation). A `TICKET DONE` line is no longer a trigger: a session wrote one after only planning a ticket and compacted mid-ticket.
- An HCF plan build stays held until its ticket is closed, not when the model says the build is done.
- Tests: 13.

## 0.6.0 (2026-12-14)

- Silent handoff. No turn of its own any more: the mod compacts with the handoff sections (Done, Decisions, Next, Open) as the summary instructions, and saves the summary as the handoff file. Nothing shows in the transcript, and the full-context handoff turn is no longer spent.
- Nothing is handed back with the next prompt: the summary is the context already.
- No toast on a normal compaction. A vetoed one still toasts why; a failed one sets a status line.
- A trigger while a compaction is pending does not start a second one.
- Tests: 12.

## 0.5.0 (2026-12-11)

- HCF plan builds compact per ticket only. From `plan-orchestrate` until the build's ticket is done (`gh issue close` or `TICKET DONE`), the ceiling trigger is off and Claude Code's auto-compaction is skipped for the main conversation. `/compact` by hand still runs; the hold gives way at 80% of the model's window; a build not seen for 12 hours is dropped.
- A `gh issue close` inside a subagent no longer counts as this session's ticket.
- Tests: 10 (the build hold, its end, the wrapper command, staleness, which compactions are held).

## 0.4.0 (2026-12-11)

- Default handoff folder `.handoffs` in the project root, which the mod gitignores. Replaces `.claude/handoffs`, a protected path where every write asked for approval.
- `handoffDir` accepts `~/...`.
- The ceiling stays 50k under the session's auto-compact window when that window is smaller, so the handoff runs before auto-compaction.
- A closed ticket counts for its own turn only. It no longer fires a later turn once the context passes the floor.
- A handoff turn that never started stops blocking after 15 minutes.
- `TICKET DONE` is matched with markdown around it (bold, code, list marker).
- Headless sessions (`claude -p`, cron jobs) are left alone: no next prompt to hand a handoff to.
- Times come from the engine's clock (`$.clock.now()`), not `Date.now()`.
- Tests (`claude plugin test .`): the full handoff flow, the floor, the ceiling under a smaller auto-compact window, headless runs.
- First public release: Apache 2.0, marketplace file, README.

## 0.3.0 (2026-12-10)

- Settings: `handoffDir`, `ceilingK`, `floorK`.

## 0.2.0 (2026-12-10)

- Handoff before compaction: the mod asks for a handoff file (Done, Decisions with the reason given, Next, Open), compacts, then hands the file back with the next prompt.
- A finished ticket only triggers from 100k. Ceiling lowered from 300k to 250k.

## 0.1.0 (2026-12-10)

- Guided compaction after `gh issue close`, a `TICKET DONE` line, or past 300k context.
