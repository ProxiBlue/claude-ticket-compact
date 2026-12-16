import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { holdsCompaction } from '../hooks/register'

type World = {
  tokens: number
  compactWindow?: number
  skip?: string
  submits: { text: string; plugin: boolean }[]
  userContext: (readonly string[] | undefined)[]
  compacts: (string | undefined)[]
  writes: Record<string, string>
  toasts: string[]
  clock: ReturnType<typeof mock.clock>
  // The branch `git rev-parse --abbrev-ref HEAD` answers, read in turn; the last repeats.
  branches: string[]
  gitRuns: { argv: readonly string[]; cwd?: string }[]
}

// The engine beneath the plugin: usage, files, compaction and prompts, all in memory.
function world(on: On, tokens: number, compactWindow?: number, store?: Record<string, unknown>): World {
  const clock = mock.clock(on, { now: 1_000 })
  const w: World = {
    tokens, compactWindow, submits: [], userContext: [], compacts: [], writes: {}, toasts: [], clock,
    branches: ['main'], gitRuns: [],
  }
  mock.store(on, store)
  on('session.usage', (_, e) => ({
    value: {
      startedAt: 0,
      rateLimits: [],
      context: {
        tokens: w.tokens,
        window: 1_000_000,
        ...(e.breakdown === undefined
          ? {}
          : { breakdown: { rawMaxTokens: w.compactWindow ?? 1_000_000 } as never }),
      },
    },
  }))
  on('session.id', () => ({ value: 'abcdef1234567890' }))
  on('session.root', () => ({ value: '/proj' }))
  on('fs.exists', () => ({ value: false }))
  on('fs.write', (_, e) => {
    w.writes[e.path] = e.text
    return { value: undefined }
  })
  on('session.compact', (_, e) => {
    w.compacts.push(e.instructions)
    if (w.skip !== undefined) return { skip: w.skip }
    return {
      messages: [
        { role: 'user', text: 'Done: shipped the mod. Next: ticket 6.', toolUses: [] },
        { role: 'user', text: 'kept tail', toolUses: [] },
      ],
      tokensBefore: w.tokens,
      tokensAfter: 20_000,
    }
  })
  on('prompt.submit', (_, e) => {
    const plugin = e.origin.kind === 'plugin'
    w.submits.push({ text: e.text, plugin })
    if (!plugin) w.userContext.push(e.context)
    return { text: e.text, context: e.context }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.toast', (_, e) => {
    w.toasts.push(String((e as { text?: unknown }).text ?? e))
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }) as never)
  on('process.run', (_, e) => {
    w.gitRuns.push({ argv: e.argv, cwd: e.init?.cwd })
    const stdout = `${w.branches.length > 1 ? w.branches.shift() : w.branches[0]}\n`
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  return w
}

const turn = (answer: string) => ({ answer, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' as const })

// Lets the delayed compaction run.
async function after(w: World): Promise<void> {
  await w.clock.advance(1_500)
  await w.clock.settle()
}

const HANDOFF = '/proj/.handoffs/handoff-abcdef12.md'

test('closing the ticket compacts with no turn of its own and saves the summary as the handoff', async ($, on) => {
  const w = world(on, 150_000)

  await $.tool.call({ tool: 'Bash', command: 'gh issue close 5' } as never)
  await $.turn.complete(turn('Closed #5: shipped the mod.'))
  await after(w)

  // Nothing in the transcript: no prompt of its own, no toast.
  expect(w.submits).toHaveLength(0)
  expect(w.toasts).toHaveLength(0)

  expect(w.compacts).toHaveLength(1)
  expect(w.compacts[0]).toContain('ticket #5 closed')
  expect(w.compacts[0]).toContain('Decisions')
  expect(w.writes['/proj/.handoffs/.gitignore']).toBe('*\n')
  expect(w.writes[HANDOFF]).toContain('ticket #5 closed')
  expect(w.writes[HANDOFF]).toContain('Done: shipped the mod. Next: ticket 6.')
  expect(w.writes[HANDOFF]).not.toContain('kept tail')

  // The summary is the context already: nothing rides along with the next prompt.
  await $.prompt.submit({ text: 'next ticket', wait: false, origin: { kind: 'composer' } as never })
  expect(w.userContext.at(-1) ?? []).toHaveLength(0)
})

test('a TICKET DONE line is not a close: a ticket is done only when it is closed', async ($, on) => {
  // Lucas 2026-12-15: lcd wrote TICKET DONE after only planning an upgrade ticket, and the
  // session compacted mid-ticket. Only the close ends a ticket.
  const w = world(on, 150_000)

  await $.turn.complete(turn('Plan written.\n\nTICKET DONE #12: upgrade planned'))
  await after(w)

  expect(w.compacts).toHaveLength(0)
  expect(w.writes[HANDOFF]).toBeUndefined()
})

test('a vetoed compaction writes no handoff and says why', async ($, on) => {
  const w = world(on, 150_000)
  w.skip = 'a PreCompact hook blocked it'

  await $.tool.call({ tool: 'Bash', command: 'gh issue close 5' } as never)
  await $.turn.complete(turn('Closed.'))
  await after(w)

  expect(w.writes[HANDOFF]).toBeUndefined()
  expect(w.toasts.join('\n')).toContain('a PreCompact hook blocked it')
})

test('a finished ticket below the floor does nothing, and does not fire later', async ($, on) => {
  const w = world(on, 50_000)

  await $.tool.call({ tool: 'Bash', command: 'gh issue close 7' } as never)
  await $.turn.complete(turn('Closed it.'))
  await after(w)
  expect(w.compacts).toHaveLength(0)

  // Later the context grows past the floor, but that close belonged to the earlier turn.
  w.tokens = 150_000
  await $.turn.complete(turn('Working on the next one.'))
  await after(w)
  expect(w.compacts).toHaveLength(0)
})

test('the ceiling stays 50k under a smaller auto-compact window', async ($, on) => {
  const w = world(on, 210_000, 250_000)

  await $.turn.complete(turn('Still going.'))
  await after(w)

  expect(w.compacts[0]).toContain('context at 210k tokens')
})

test('a headless session (claude -p) is left alone', async ($, on) => {
  const w = world(on, 300_000)
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/proj', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'gh issue close 1' } as never)
  await $.turn.complete(turn('Closed.'))
  await after(w)

  expect(w.compacts).toHaveLength(0)
})

test('the configured ceiling holds when the window is larger', async ($, on) => {
  const w = world(on, 210_000, 400_000)

  await $.turn.complete(turn('Still going.'))
  await after(w)

  expect(w.compacts).toHaveLength(0)
})

test('a second trigger while a compaction is pending does not compact twice', async ($, on) => {
  const w = world(on, 300_000)

  await $.tool.call({ tool: 'Bash', command: 'gh issue close 1' } as never)
  await $.turn.complete(turn('Closed one.'))
  await $.tool.call({ tool: 'Bash', command: 'gh issue close 2' } as never)
  await $.turn.complete(turn('Closed two.'))
  await after(w)

  expect(w.compacts).toHaveLength(1)
})

const HOUR = 60 * 60 * 1000

test('a plan build holds the ceiling until its ticket is closed', async ($, on) => {
  const w = world(on, 300_000, 250_000)

  await $.tool.call({ tool: 'Skill', skill: 'hcf:plan-orchestrate', args: 'my-plan' } as never)
  await $.turn.complete(turn('Batch 2 merged, starting batch 3.'))
  await after(w)
  expect(w.compacts).toHaveLength(0)

  // A worker closing a sub-issue is not this session's ticket.
  await $.tool.call({ tool: 'Bash', command: 'gh issue close 41', agentId: 'worker-1' } as never)
  await $.turn.complete(turn('Batch 3 merged.'))
  await after(w)
  expect(w.compacts).toHaveLength(0)

  // Built but not closed: still the ticket's run, still held.
  await $.turn.complete(turn('ALL_TASKS_COMPLETE\n\nTICKET DONE #9: plan built'))
  await after(w)
  expect(w.compacts).toHaveLength(0)

  await $.tool.call({ tool: 'Bash', command: 'gh issue close 9' } as never)
  await $.turn.complete(turn('Closed #9.'))
  await after(w)
  expect(w.compacts[0]).toContain('ticket #9 closed')
})

test('a typed wrapper command naming plan-orchestrate starts a build', async ($, on) => {
  const w = world(on, 300_000, 250_000)

  await $.prompt.submit({
    text: '/ralph-wiggum:loop "plan-orchestrate my-plan"',
    command: { name: 'ralph-wiggum:loop', args: '"plan-orchestrate my-plan"' },
    wait: false,
    origin: { kind: 'composer' },
  } as never)
  await $.turn.complete(turn('Batch 1 merged.'))
  await after(w)
  expect(w.compacts).toHaveLength(0)
})

test('a build not seen for 12 hours no longer holds', async ($, on) => {
  const w = world(on, 300_000, 250_000, { 'build:abcdef1234567890': 1_000 - 13 * HOUR })

  await $.turn.complete(turn('Still going.'))
  await after(w)
  expect(w.compacts[0]).toContain('context at 300k tokens')
})

test('mid-build, auto-compaction is held; /compact by hand and near the limit still run', async ($, on) => {
  const w = world(on, 300_000, 250_000)
  const compact = (trigger: 'auto' | 'manual', instructions: string) =>
    $.session.compact({ trigger, messages: [], instructions })

  // No build yet: auto-compaction runs.
  expect('skip' in (await compact('auto', 'before'))).toBe(false)

  await $.tool.call({ tool: 'Skill', skill: 'hcf:plan-orchestrate' } as never)
  const held = await compact('auto', 'held')
  expect(held.skip).toContain('HCF plan build')
  expect('skip' in (await compact('manual', 'by hand'))).toBe(false)

  // Near the model's limit a skipped compaction would fail the request: let it run.
  w.tokens = 850_000
  expect('skip' in (await compact('auto', 'near limit'))).toBe(false)
  expect(w.compacts).toEqual(['before', 'by hand', 'near limit'])
})

test('which compactions a build holds', async () => {
  // Claude Code's auto-compaction and its precompute, main conversation, mid-build.
  expect(holdsCompaction('auto', undefined, true, 300_000, 1_000_000)).toBe(true)
  expect(holdsCompaction('precompute', undefined, true, 300_000, 1_000_000)).toBe(true)
  // Not a /compact typed by hand, nor this or another plugin's.
  expect(holdsCompaction('manual', undefined, true, 300_000, 1_000_000)).toBe(false)
  expect(holdsCompaction('plugin', undefined, true, 300_000, 1_000_000)).toBe(false)
  // Not a worker's own context.
  expect(holdsCompaction('auto', 'worker-1', true, 300_000, 1_000_000)).toBe(false)
  // Not without a build, and not near the model's limit, where a skip fails the request.
  expect(holdsCompaction('auto', undefined, false, 300_000, 1_000_000)).toBe(false)
  expect(holdsCompaction('auto', undefined, true, 800_000, 1_000_000)).toBe(false)
  expect(holdsCompaction('auto', undefined, true, 170_000, 200_000)).toBe(false)
})

// Job switch (0.8.0): tickets are rarely closed in the session that works them, so a switch
// to another job compacts too, and the new job starts fresh.

test('a branch change in the main conversation compacts', async ($, on) => {
  const w = world(on, 150_000)
  w.branches = ['main', 'ticket-12']

  await $.tool.call({ tool: 'Bash', command: 'git checkout ticket-12' } as never)
  await $.turn.complete(turn('On ticket-12 now.'))
  await after(w)

  // The branch is read in the session root, before and after the call.
  expect(w.gitRuns.map(r => r.argv.join(' '))).toEqual([
    'git rev-parse --abbrev-ref HEAD',
    'git rev-parse --abbrev-ref HEAD',
  ])
  expect(w.gitRuns[0]?.cwd).toBe('/proj')
  expect(w.compacts).toHaveLength(1)
  expect(w.compacts[0]).toContain('switched from main to ticket-12')
  expect(w.writes[HANDOFF]).toContain('switched from main to ticket-12')
})

test('git switch counts too', async ($, on) => {
  const w = world(on, 150_000)
  w.branches = ['ticket-12', 'ticket-13']

  await $.tool.call({ tool: 'Bash', command: 'git fetch && git switch -c ticket-13' } as never)
  await $.turn.complete(turn('Branched.'))
  await after(w)

  expect(w.compacts[0]).toContain('switched from ticket-12 to ticket-13')
})

test('restoring a file with checkout is not a job switch', async ($, on) => {
  const w = world(on, 150_000)

  await $.tool.call({ tool: 'Bash', command: 'git checkout -- hooks/register.ts' } as never)
  await $.tool.call({ tool: 'Bash', command: 'git checkout main' } as never)
  await $.turn.complete(turn('Restored the file.'))
  await after(w)

  expect(w.compacts).toHaveLength(0)
})

test('a Bash call with no checkout or switch reads no branch', async ($, on) => {
  const w = world(on, 150_000)

  await $.tool.call({ tool: 'Bash', command: 'git status' } as never)
  expect(w.gitRuns).toHaveLength(0)
})

test("a subagent's checkout is not this session's job switch", async ($, on) => {
  const w = world(on, 150_000)
  w.branches = ['main', 'worker-branch']

  await $.tool.call({ tool: 'Bash', command: 'git checkout worker-branch', agentId: 'worker-1' } as never)
  await $.turn.complete(turn('Worker done.'))
  await after(w)

  expect(w.gitRuns).toHaveLength(0)
  expect(w.compacts).toHaveLength(0)
})

test('a branch switch mid-build is held until the ticket is closed', async ($, on) => {
  const w = world(on, 150_000)
  w.branches = ['main', 'feature']

  await $.tool.call({ tool: 'Skill', skill: 'hcf:plan-orchestrate', args: 'my-plan' } as never)
  await $.tool.call({ tool: 'Bash', command: 'git checkout feature' } as never)
  await $.turn.complete(turn('Batch 1 on feature.'))
  await after(w)

  expect(w.compacts).toHaveLength(0)
})

test('a branch switch below the floor does nothing, and does not fire later', async ($, on) => {
  const w = world(on, 50_000)
  w.branches = ['main', 'ticket-3']

  await $.tool.call({ tool: 'Bash', command: 'git checkout ticket-3' } as never)
  await $.turn.complete(turn('On ticket-3.'))
  await after(w)
  expect(w.compacts).toHaveLength(0)

  w.tokens = 150_000
  await $.turn.complete(turn('Working.'))
  await after(w)
  expect(w.compacts).toHaveLength(0)
})

test('/next-job compacts right after the command and writes the handoff', async ($, on) => {
  const w = world(on, 150_000)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: true })

  const out = await $.command.run({ command: 'next-job' })
  await after(w)

  expect(w.compacts).toHaveLength(1)
  expect(w.compacts[0]).toContain('job switch (/next-job)')
  expect(w.writes['/proj/.handoffs/.gitignore']).toBe('*\n')
  expect(w.writes[HANDOFF]).toContain('job switch (/next-job)')
  expect(w.writes[HANDOFF]).toContain('Done: shipped the mod. Next: ticket 6.')
  expect(out.text).toContain('.handoffs/handoff-abcdef12.md')
  // No prompt of its own: only the command's line shows.
  expect(w.submits).toHaveLength(0)
})

test('/next-job below the floor does nothing and says so', async ($, on) => {
  const w = world(on, 50_000)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: true })

  const out = await $.command.run({ command: 'next-job' })
  await after(w)

  expect(w.compacts).toHaveLength(0)
  expect(w.writes[HANDOFF]).toBeUndefined()
  expect(out.text).toContain('50k')
})

test('/next-job mid-build is held and says so', async ($, on) => {
  const w = world(on, 300_000)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: true })
  await $.tool.call({ tool: 'Skill', skill: 'hcf:plan-orchestrate' } as never)

  const out = await $.command.run({ command: 'next-job' })
  await after(w)

  expect(w.compacts).toHaveLength(0)
  expect(out.text).toContain('HCF plan build')
})

test('/next-job while a compaction is pending does not compact twice', async ($, on) => {
  const w = world(on, 300_000)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: true })

  await $.turn.complete(turn('Big context.'))
  await $.command.run({ command: 'next-job' })
  await after(w)

  expect(w.compacts).toHaveLength(1)
})

const MIN = 60 * 1000
const userTurn = (id: string) => ({ text: 'go on', turnId: id })

test('a main session idle 50 min compacts before the prompt cache expires', async ($, on) => {
  // host-tickets #26: 29 idle-past-1h misses re-wrote 6.7M tokens in a day.
  const w = world(on, 150_000)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))

  await $.turn.complete(turn('Here is the plan.'))
  await w.clock.advance(49 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(0)

  await w.clock.advance(1 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(1)
  expect(w.compacts[0]).toContain('idle 50 min')
  expect(w.writes[HANDOFF]).toContain('idle 50 min')
  expect(w.submits).toHaveLength(0)
})

test('a new main turn stops the idle timer and the next turn end restarts it', async ($, on) => {
  const w = world(on, 150_000)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))

  await $.turn.complete(turn('First.'))
  await w.clock.advance(40 * MIN)
  await $.turn.start(userTurn('t2'))
  await w.clock.advance(20 * MIN)
  await w.clock.settle()
  // A turn running past the mark is not idle.
  expect(w.compacts).toHaveLength(0)

  await $.turn.complete(turn('Second.'))
  await w.clock.advance(49 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(0)
  await w.clock.advance(1 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(1)
})

test("a subagent's turn does not touch the idle timer", async ($, on) => {
  const w = world(on, 150_000)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))

  await $.turn.complete(turn('Main done.'))
  await w.clock.advance(30 * MIN)
  await $.turn.start({ text: 'work', turnId: 'a1', agentId: 'agent-1' })
  await $.turn.complete({ ...turn('Sub done.'), agentId: 'agent-1' } as never)
  await w.clock.advance(20 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(1)
})

test('an idle session below the floor is left alone', async ($, on) => {
  const w = world(on, 60_000)

  await $.turn.complete(turn('Small.'))
  await w.clock.advance(120 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(0)
})

test('an idle session mid-build is held', async ($, on) => {
  const w = world(on, 150_000)

  await $.tool.call({ tool: 'Skill', skill: 'hcf:plan-orchestrate' } as never)
  await $.turn.complete(turn('Batch 1 done.'))
  await w.clock.advance(60 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(0)
})

test('idleMin 0 turns the idle trigger off', { options: { idleMin: 0 } }, async ($, on) => {
  const w = world(on, 150_000)
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/proj', surface: null, isInteractive: true })
  await $.turn.complete(turn('Done for now.'))
  await w.clock.advance(120 * MIN)
  await w.clock.settle()
  expect(w.compacts).toHaveLength(0)
})
