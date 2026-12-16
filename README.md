# ticket-compact

A Claude Code mod that compacts your session between tickets, and keeps what matters across the compaction.

## Why

Most of a long session's token use is not what Claude writes. It is Claude re-reading the whole conversation on every call.

I measured 14 days of my own Claude Code transcripts (45,000 API calls):

- Cache reads (the context re-read on every call) were 71 % of the weighted usage.
- Main sessions averaged 472k tokens of context per call. The biggest reached 967k.
- 1M-context sessions only compact near 400k by default, so a session that runs for days keeps re-reading old tickets it no longer needs.

Replaying those sessions with compaction at 200k (down to about 70k) left 21 % of the main-session context tokens. Compacting earlier is the biggest single lever I found.

Compacting by hand works, but I forget, and the model can't run `/compact` itself. A mod can.

## What it does

At the end of each main turn the mod checks for a trigger:

- the turn closed a GitHub issue (`gh issue close N`, in the main conversation),
- the turn switched jobs: the main conversation's `git checkout` or `git switch` changed the branch in the project root (`git checkout -- file` doesn't count, nor does a subagent's checkout), or
- the context is past the ceiling (250k by default).

And one more, off the turn's end: the session sits idle 50 minutes (`idleMin`). The prompt cache lives an hour; a prompt after that re-writes the whole context at the cache-write price. Compacting just before reads the warm cache once, so the return re-writes only the summary. A new turn stops the timer.

A ticket is done only when it is closed. The model saying it is done ("TICKET DONE", "all tasks complete") is not a trigger: a session that only planned a ticket would otherwise compact in the middle of it.

Tickets are rarely closed in the session that works them, so a job switch compacts too, and the next job starts fresh. Switching jobs without a branch change? Type `/next-job`: it compacts right after the command and saves the handoff file. Below the floor or mid-build it says so and leaves the session alone.

A finished ticket or job switch only counts once the context is at least 100k. Below that, the summary call costs more than it saves.

When a trigger fires, the mod compacts the session silently, a moment after the turn ends:

1. It asks the compaction for its summary in four sections: **Done**, **Decisions** (each decision and the reason given for it), **Next** and **Open**.
2. It saves that summary as the handoff file (`.handoffs/handoff-<session>.md`).

No turn of its own, so nothing shows in your transcript: no prompt, no file write, no reply. The summary is already the context after compaction, so nothing is handed back with your next prompt. You only hear from the mod when a compaction is vetoed (a toast says why) or fails (a status line).

Up to 0.5.0 the mod ran a visible handoff turn first. That turn re-read the whole context once more and filled the transcript with a handoff you didn't need to see.

### HCF plan builds compact per ticket only

A [HCF](https://github.com/markshust/hcf) plan build runs for many turns, and clearing its context part way loses the thread. So while a build runs, the mod holds compaction until the build's ticket is done:

- A build starts with `plan-orchestrate`: a Skill call, a typed `/hcf:plan-orchestrate`, or a wrapper command that names it (`/ralph-wiggum:loop "plan-orchestrate <plan>"`).
- While it runs, the ceiling and job-switch triggers (and `/next-job`) are off, and Claude Code's own auto-compaction (and its precompute) is skipped for the main conversation.
- It ends when its ticket is closed: `gh issue close N` in the main conversation. A finished build that is not closed yet is still held. Then the normal compaction and handoff run. A worker closing a sub-issue doesn't end it.
- `/compact` typed by hand still runs, and so do workers' own compactions.
- Near the model's limit (80% of the window) the hold gives way, because a skipped compaction there fails the request.
- A build not seen for 12 hours counts as abandoned. The mark lives in the plugin's store, so it survives `/reload-plugins` and a resumed session.

The wording matters. It asks for "decisions and the reason given for each", which is what is already written in the conversation. Asking for "reasoning" or "thought process" reads like a request for the model's private thinking, and can get flagged.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install ticket-compact --marketplace ProxiBlue/claude-ticket-compact
```

Answer `y` to add the marketplace, then pick a scope (user covers all your projects).

From a shell:

```
claude plugin install ticket-compact --marketplace ProxiBlue/claude-ticket-compact
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `ProxiBlue/claude-ticket-compact`, then Add plugin.

## Settings

Set these in the install dialog, or in `/config`:

| Option | Default | What it does |
|---|---|---|
| `handoffDir` | `.handoffs` | Where handoff files go: relative to the project root, absolute, or `~/...`. The mod puts a `.gitignore` in the folder, so handoffs stay out of git. Don't point it inside `.claude/`: that is a protected path, so every handoff write would ask for approval. |
| `ceilingK` | `250` | Hand off and compact when the context passes this many thousand tokens. |
| `idleMin` | `50` | Compact a main session idle this many minutes, before the 1h prompt cache expires. `0` turns it off. |
| `floorK` | `100` | A finished ticket only triggers a handoff from this many thousand tokens up. |

When your session's auto-compact window is smaller than the model's window, the mod keeps its ceiling 50k under that window. The handoff then runs at the end of a turn, before Claude Code's own auto-compaction cuts in mid-turn without one.

## Works well with

- A smaller auto-compact window, for example `"autoCompactWindow": 250000` in `~/.claude/settings.json`. The default for 1M-context models is near 400k.
- Plan files and handover notes on disk, so the facts a compaction drops still exist somewhere.

## Cost

A compaction is one summary call, and it takes time (about 50 s at 450k in my test). At 200k+ it pays back within a handful of calls. It also cuts context rot: long contexts make the model worse, not just more expensive.

## Licence

Apache 2.0. See `LICENSE` and `NOTICE`.
