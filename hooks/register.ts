import type { EngineInterface, Register } from 'claude-code'

// Compact with a handoff, silently:
// 1. A trigger fires at the end of a main turn: a ticket finished, or the context too big.
// 2. The mod compacts, asking for the summary in handoff sections. No turn of its own, so
//    nothing shows in the transcript and no full-context turn is spent on it.
// 3. The summary is saved as the handoff file; it is already the context, so nothing is
//    handed back.

// A ticket is done only when it is closed: `gh issue close` in the main conversation. Never
// on the model's own word (Lucas 2026-12-15: a session wrote "TICKET DONE" after only
// planning a ticket and compacted mid-ticket). Between closes, only the ceiling compacts.
const CLOSE = /\bgh\s+issue\s+close\s+#?(\d+)/

// The ceiling stays this far under the session's auto-compact window, so the handoff runs
// at the end of a turn before auto-compaction cuts in mid-turn without one.
const WINDOW_MARGIN = 50_000
// The compaction waits this long after the turn ends, so it runs on an idle session.
const SETTLE_MS = 1500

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
async function compactNow($: EngineInterface, path: string, reason: string): Promise<void> {
  const r = await $.session.compact({ instructions: handoffInstructions(reason) })
  if ('skip' in r) {
    $.ui.toast(`ticket-compact skipped: ${r.skip}`)
    return
  }
  const summary = r.messages[0]?.text ?? ''
  if (summary !== '') await $.fs.write(path, `# Handoff (${reason})\n\n${summary}\n`)
}

// The session's auto-compact window when it is smaller than the model's window, else undefined.
async function compactWindow($: EngineInterface): Promise<number | undefined> {
  const u = await $.session.usage({ breakdown: 'summary' })
  const raw = u.context.breakdown?.rawMaxTokens
  return raw !== undefined && raw < u.context.window ? raw : undefined
}

// Where the handoff goes: `~/` from HOME, a relative folder from the project root.
async function handoffDir($: EngineInterface, dir: string): Promise<string> {
  if (dir.startsWith('/')) return dir
  if (dir.startsWith('~/')) return `${(await $.env.get('HOME')) ?? ''}/${dir.slice(2)}`
  return `${await $.session.root()}/${dir}`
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

export const register: Register = (on, options) => {
  // The context re-read on every call is most of a session's token use.
  const ceilingSet = num(options.ceilingK, 250) * 1000
  // Below this a finished ticket is not worth a summary call.
  const floor = num(options.floorK, 100) * 1000
  const dir = typeof options.handoffDir === 'string' && options.handoffDir !== '' ? options.handoffDir : '.handoffs'

  let pending = false
  let ticket: string | undefined
  // A headless run (`claude -p`, cron) is not worth a handoff: stay out.
  let interactive = true

  on('session.start', async ($, e, next) => {
    interactive = e.isInteractive
    // Drop builds other sessions left behind.
    const now = await $.clock.now()
    for (const key of await $.store.keys()) {
      const seen = await $.store.get(key)
      if (key.startsWith('build:') && (typeof seen !== 'number' || now - seen >= BUILD_STALE_MS)) await $.store.delete(key)
    }
    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    // The main conversation's own close only: a subagent closing an issue mid-build is not
    // the end of this session's ticket.
    const closed = e.agentId === undefined ? CLOSE.exec(e.command) : null
    if (closed && ran.deny === undefined && ran.isError !== true) ticket = `ticket #${closed[1]} closed`
    return ran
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

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined) return done

    // A ticket closed in this turn counts for this turn only, and ends a build.
    const closedTicket = ticket
    ticket = undefined
    const finished = e.isAborted ? undefined : closedTicket
    const build = await building($)
    if (build && finished !== undefined) await $.store.delete(await buildKey($))
    if (!interactive) return done

    if (pending) return done

    if (e.isAborted) return done

    const tokens = (await $.session.usage()).context.tokens ?? 0
    if (tokens < floor) return done

    let reason = finished
    if (reason === undefined) {
      // Mid-build: no ceiling handoff; the build's own ticket end compacts.
      if (build) return done
      const window = await compactWindow($)
      const ceiling = window === undefined ? ceilingSet : Math.max(floor, Math.min(ceilingSet, window - WINDOW_MARGIN))
      if (tokens < ceiling) return done
      reason = `context at ${Math.round(tokens / 1000)}k tokens`
    }

    const base = await handoffDir($, dir)
    // Keep handoffs out of git: the folder ignores itself.
    if (!(await $.fs.exists(`${base}/.gitignore`))) await $.fs.write(`${base}/.gitignore`, '*\n')
    const path = `${base}/handoff-${(await $.session.id()).slice(0, 8)}.md`
    const why = reason
    pending = true
    $.clock.after(SETTLE_MS, () => {
      compactNow($, path, why).then(
        () => {
          pending = false
        },
        () => {
          pending = false
          $.ui.status('ticket-compact: compaction failed')
        },
      )
    })
    return done
  })
}
