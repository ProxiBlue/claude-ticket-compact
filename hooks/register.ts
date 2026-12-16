import type { EngineInterface, Register } from 'claude-code'

// Compact with a handoff, silently:
// 1. A trigger fires at the end of a main turn: a ticket closed, a job switch, or the
//    context too big. /next-job fires it at once.
// 2. The mod compacts, asking for the summary in handoff sections. No turn of its own, so
//    nothing shows in the transcript and no full-context turn is spent on it.
// 3. The summary is saved as the handoff file; it is already the context, so nothing is
//    handed back.

// A ticket is done only when it is closed: `gh issue close` in the main conversation. Never
// on the model's own word (Lucas 2026-12-15: a session wrote "TICKET DONE" after only
// planning a ticket and compacted mid-ticket). Between closes, only the ceiling compacts.
const CLOSE = /\bgh\s+issue\s+close\s+#?(\d+)/

// A job switch also ends a job (Lucas 2026-12-15: tickets are rarely closed in the session
// that works them; compact when we switch from job to job, so the new job starts fresh).
// A switch is a branch change made by the main conversation's `git checkout` / `git switch`,
// read before and after the call, so `git checkout -- file` and a same-branch call do not
// count; or the /next-job command.
const SWITCH = /\bgit\s+(?:-C\s+\S+\s+)?(?:checkout|switch)\b/
const NEXT_JOB = 'next-job'

// The ceiling stays this far under the session's auto-compact window, so the handoff runs
// at the end of a turn before auto-compaction cuts in mid-turn without one.
const WINDOW_MARGIN = 50_000
// The compaction waits this long after the turn ends, so it runs on an idle session.
const SETTLE_MS = 1500

// Idle trigger (Lucas 2026-12-16, host-tickets #26): a main session left idle past the 1h
// prompt-cache TTL re-writes its whole context at 2x input price on the next prompt (24h host
// data: 29 such misses, 6.7M write tokens). Compacting just before the TTL runs out reads the
// still-warm cache once, so the return re-writes only the summary. Armed at the end of each
// main turn, cancelled when the next main turn starts.
const IDLE_DEFAULT_MIN = 50

// An HCF plan build runs for many turns; its context must not be cleared part way (owner
// rule). A build starts with plan-orchestrate (a Skill call, or a typed slash command,
// ralph-wiggum's wrapper included) and ends when its ticket is closed (gh issue close).
// While it runs, the ceiling trigger and Claude Code's own auto-compaction are held.
const BUILD = /\bplan-orchestrate\b/
// A build with no sign of life for this long is taken as abandoned.
const BUILD_STALE_MS = 12 * 60 * 60 * 1000
// The hold gives way near the model's own limit: a skipped compaction there fails the request.
const BUILD_HOLD_MAX = 0.8

// Whether a compaction is held: the main conversation's automatic one, mid-build, while
// the context is below the hold's limit. Exported for the tests.
export const holdsCompaction = (trigger: string, agentId: string | undefined, building: boolean, tokens: number, window: number) =>
  building && agentId === undefined && (trigger === 'auto' || trigger === 'precompute') && tokens < window * BUILD_HOLD_MAX

// Ask for decisions "and the reason given": what is written in the conversation. Never ask
// for "reasoning" or "thought process", which reads as asking for private thinking.
export const handoffInstructions = (reason: string) =>
  `${reason}. This summary is also saved as the session's handoff file. Write it in four ` +
  'sections:\n' +
  '- Done: what was finished, with issue, commit and file references.\n' +
  '- Decisions: each decision made in this session and the reason given for it, owner ' +
  'rules and corrections included.\n' +
  '- Next: the queue and the next step.\n' +
  '- Open: anything unfinished or promised, and blockers.\n' +
  'Plain facts from the conversation, short lines, no code dumps. Keep paths of plan, ' +
  'handover and output files. Drop the working details of finished tickets (they live in ' +
  'GitHub, git and the files).'

const num = (v: unknown, fallback: number) => (typeof v === 'number' && v > 0 ? v : fallback)

// Compacts, then saves the summary as the handoff. Silent unless the compaction was vetoed.
// Resolves whether a handoff was saved.
async function compactNow($: EngineInterface, path: string, reason: string): Promise<boolean> {
  const r = await $.session.compact({ instructions: handoffInstructions(reason) })
  if ('skip' in r) {
    $.ui.toast(`ticket-compact skipped: ${r.skip}`)
    return false
  }
  const summary = r.messages[0]?.text ?? ''
  if (summary === '') return false
  await $.fs.write(path, `# Handoff (${reason})\n\n${summary}\n`)
  return true
}

// Compacts once the session has settled, outside any hook's turn; `settled` runs either way.
function compactSoon($: EngineInterface, path: string, reason: string, settled: () => void): void {
  $.clock.after(SETTLE_MS, () => {
    compactNow($, path, reason).then(settled, () => {
      settled()
      $.ui.status('ticket-compact: compaction failed')
    })
  })
}

// The session's auto-compact window when it is smaller than the model's window, else undefined.
async function compactWindow($: EngineInterface): Promise<number | undefined> {
  const u = await $.session.usage({ breakdown: 'summary' })
  const raw = u.context.breakdown?.rawMaxTokens
  return raw !== undefined && raw < u.context.window ? raw : undefined
}

// The branch checked out in the session root, or undefined (not a repo, git missing).
async function branch($: EngineInterface): Promise<string | undefined> {
  try {
    const r = await $.process.run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: await $.session.root(), timeoutMs: 5000 })
    const name = r.stdout.trim()
    return r.exitCode === 0 && name !== '' ? name : undefined
  } catch {
    return undefined
  }
}

// Where the handoff goes: `~/` from HOME, a relative folder from the project root.
async function handoffDir($: EngineInterface, dir: string): Promise<string> {
  if (dir.startsWith('/')) return dir
  if (dir.startsWith('~/')) return `${(await $.env.get('HOME')) ?? ''}/${dir.slice(2)}`
  return `${await $.session.root()}/${dir}`
}

// The handoff file for this session, its folder ignoring itself so handoffs stay out of git.
async function handoffPath($: EngineInterface, dir: string): Promise<string> {
  const base = await handoffDir($, dir)
  if (!(await $.fs.exists(`${base}/.gitignore`))) await $.fs.write(`${base}/.gitignore`, '*\n')
  return `${base}/handoff-${(await $.session.id()).slice(0, 8)}.md`
}

// Builds live in the plugin's store, keyed by session, so a reload or a resumed session
// keeps the hold. The value is when the build was last seen.
const buildKey = async ($: EngineInterface) => `build:${await $.session.id()}`

async function buildSeen($: EngineInterface): Promise<void> {
  const key = await buildKey($)
  const was = await $.store.get(key)
  await $.store.set(key, await $.clock.now())
  if (was === undefined) $.ui.toast('HCF plan build: compaction held until the ticket is done')
}

async function building($: EngineInterface): Promise<boolean> {
  const key = await buildKey($)
  const seen = await $.store.get(key)
  if (typeof seen !== 'number') return false
  if ((await $.clock.now()) - seen < BUILD_STALE_MS) return true
  await $.store.delete(key)
  return false
}

// The idle compaction: same rules as the other triggers (floor, held mid-build), so a small
// or building session is left alone. Resolves whether it compacted.
async function idleCompact($: EngineInterface, dir: string, floor: number, idleMs: number): Promise<boolean> {
  if (await building($)) return false
  const tokens = (await $.session.usage()).context.tokens ?? 0
  if (tokens < floor) return false
  return compactNow($, await handoffPath($, dir), `idle ${Math.round(idleMs / 60_000)} min, prompt cache about to expire`)
}

export const register: Register = (on, options) => {
  // The context re-read on every call is most of a session's token use.
  const ceilingSet = num(options.ceilingK, 250) * 1000
  // Below this a finished ticket is not worth a summary call.
  const floor = num(options.floorK, 100) * 1000
  // 0 turns the idle trigger off.
  const idleMs = (typeof options.idleMin === 'number' && options.idleMin >= 0 ? options.idleMin : IDLE_DEFAULT_MIN) * 60_000
  const dir = typeof options.handoffDir === 'string' && options.handoffDir !== '' ? options.handoffDir : '.handoffs'

  let pending = false
  let ticket: string | undefined
  let switched: string | undefined
  // A headless run (`claude -p`, cron) is not worth a handoff: stay out.
  let interactive = true
  // The idle timer, and whether a main turn runs now (a background task's turn starts with
  // no prompt, so the timer is stopped at turn.start, not at prompt.submit).
  let idle: { cancel: () => void } | undefined
  let busy = false

  const stopIdle = () => {
    idle?.cancel()
    idle = undefined
  }

  on('session.start', async ($, e, next) => {
    interactive = e.isInteractive
    await $.command.register({
      name: NEXT_JOB,
      description: 'Switching to another job: compact now and save the handoff file',
    })
    // Drop builds other sessions left behind.
    const now = await $.clock.now()
    for (const key of await $.store.keys()) {
      const seen = await $.store.get(key)
      if (key.startsWith('build:') && (typeof seen !== 'number' || now - seen >= BUILD_STALE_MS)) await $.store.delete(key)
    }
    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    // The main conversation's own close or switch only: a subagent closing an issue or
    // checking out a branch mid-build is not the end of this session's job.
    const main = e.agentId === undefined
    const before = main && SWITCH.test(e.command) ? await branch($) : undefined
    const ran = await next(e)
    const closed = main ? CLOSE.exec(e.command) : null
    if (closed && ran.deny === undefined && ran.isError !== true) ticket = `ticket #${closed[1]} closed`
    if (before !== undefined) {
      const after = await branch($)
      if (after !== undefined && after !== before) switched = `switched from ${before} to ${after}`
    }
    return ran
  })

  // /next-job: the person says the job is switching. Compacts right after the command, under
  // the same rules (the engine refuses a compaction inside the command's own run).
  on('command.run', { command: NEXT_JOB }, async $ => {
    if (!interactive) return { text: 'ticket-compact: headless session, nothing compacted' }
    if (pending) return { text: 'ticket-compact: a compaction is already running' }
    if (await building($)) {
      return { text: 'ticket-compact: HCF plan build running, compaction held until its ticket is closed (/compact by hand still runs)' }
    }
    const tokens = (await $.session.usage()).context.tokens ?? 0
    if (tokens < floor) {
      return { text: `ticket-compact: context at ${Math.round(tokens / 1000)}k, under the ${floor / 1000}k floor: nothing to compact` }
    }
    const path = await handoffPath($, dir)
    pending = true
    compactSoon($, path, 'job switch (/next-job)', () => {
      pending = false
    })
    return { text: `ticket-compact: compacting for the next job, handoff to ${path}` }
  })

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const call = e as unknown as { skill?: unknown; args?: unknown; agentId?: string }
    const named = [call.skill, call.args].some(v => typeof v === 'string' && BUILD.test(v))
    if (named && call.agentId === undefined) await buildSeen($)
    return next(e)
  })

  // Hold Claude Code's own auto-compaction (and its precompute) while a build runs, until
  // the context nears the model's limit. /compact typed by hand and this mod's own still run.
  on('session.compact', async ($, e, next) => {
    if (!holdsCompaction(e.trigger, e.agentId, true, 0, 1)) return next(e)
    if (!(await building($))) return next(e)
    const ctx = (await $.session.usage()).context
    if (!holdsCompaction(e.trigger, e.agentId, true, ctx.tokens ?? 0, ctx.window)) return next(e)
    return { skip: 'HCF plan build running: ticket-compact holds compaction until the ticket is done' }
  })

  on('prompt.submit', async ($, e, next) => {
    // A typed slash command: /hcf:plan-orchestrate, or a wrapper such as
    // /ralph-wiggum:loop "plan-orchestrate <plan>".
    if (e.command !== undefined && (BUILD.test(e.command.name) || BUILD.test(e.command.args))) await buildSeen($)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      busy = true
      stopIdle()
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined) return done
    busy = false
    stopIdle()
    if (interactive && idleMs > 0) {
      idle = $.clock.after(idleMs, () => {
        idle = undefined
        if (busy || pending) return
        pending = true
        idleCompact($, dir, floor, idleMs).then(
          () => {
            pending = false
          },
          () => {
            pending = false
            $.ui.status('ticket-compact: idle compaction failed')
          },
        )
      })
    }

    // A ticket closed in this turn counts for this turn only, and ends a build.
    // A branch switch likewise, but it does not end a build.
    const closedTicket = ticket
    const switchedJob = switched
    ticket = undefined
    switched = undefined
    const finished = e.isAborted ? undefined : closedTicket
    const build = await building($)
    if (build && finished !== undefined) await $.store.delete(await buildKey($))
    if (!interactive) return done

    if (pending) return done

    if (e.isAborted) return done

    const tokens = (await $.session.usage()).context.tokens ?? 0
    if (tokens < floor) return done

    // Mid-build: no switch or ceiling handoff; the build's own ticket end compacts.
    let reason = finished ?? (build ? undefined : switchedJob)
    if (reason === undefined) {
      if (build) return done
      const window = await compactWindow($)
      const ceiling = window === undefined ? ceilingSet : Math.max(floor, Math.min(ceilingSet, window - WINDOW_MARGIN))
      if (tokens < ceiling) return done
      reason = `context at ${Math.round(tokens / 1000)}k tokens`
    }

    const path = await handoffPath($, dir)
    pending = true
    compactSoon($, path, reason, () => {
      pending = false
    })
    return done
  })
}
