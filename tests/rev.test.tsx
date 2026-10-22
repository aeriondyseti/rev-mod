import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { countFindings, parseDispute, parseVerdict } from '../hooks/prompts'
import { isAuthored, mayCommit } from '../hooks/shell'

const REPO = '/work/app'
const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)
const FAILING = 'VERDICT: FAIL\n\n## Findings\n\n1. **[high]** `src/a.ts:3`: divides by zero when `n` is 0. Guard it.'

const USAGE = {
  input_tokens: 10,
  output_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

type Entry = { sha: string; entry: string; subject: string }

type Beneath = {
  head: string
  reply: string
  asked: string[]
  submitted: string[]
  contexts: (readonly string[] | undefined)[]
  gitCalls: string[][]
  reflog: Entry[]
  // While set, a submitted prompt waits, as one does for a busy session.
  isBusy: boolean
  release: () => void
  // While set, a submitted prompt is dropped with this reason.
  dropWith: string | undefined
}

// Everything beneath the mod: a repository at REPO whose HEAD reflog grows as
// shell calls commit, switch branches or pull; a model that answers `reply`;
// and a session that takes whatever the mod submits.
const engine = (on: On): Beneath => {
  const held: Beneath = {
    head: OLD,
    reply: FAILING,
    asked: [],
    submitted: [],
    contexts: [],
    gitCalls: [],
    reflog: [{ sha: OLD, entry: 'commit (initial): Initial helpers', subject: 'Initial helpers' }],
    isBusy: false,
    release: () => undefined,
    dropWith: undefined,
  }
  let waiting: (() => void)[] = []
  held.release = () => {
    held.isBusy = false
    waiting.forEach(resolve => resolve())
    waiting = []
  }
  const move = (sha: string, entry: string, subject: string) => {
    held.head = sha
    held.reflog.push({ sha, entry, subject })
  }

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'rev' } }))
  on('agent.register', () => ({ value: { agent: 'rev:reviewer' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.cwd', () => ({ value: REPO }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(3)
    held.gitCalls.push(args)
    const count = /^-n(\d+)$/.exec(args.find(arg => arg.startsWith('-n')) ?? '')
    const stdout =
      args[0] === 'rev-parse' && args[1] === '--show-toplevel'
        ? `${REPO}\n`
        : args[0] === 'rev-list'
          ? `${held.reflog.length}\n`
          : args[0] === 'log' && args[1] === '-g'
            ? held.reflog
                .slice(-Number(count?.[1] ?? 1))
                .reverse()
                .map(one => `${one.sha}\x1f${one.entry}\x1f${one.subject}`)
                .join('\n')
            : args[0] === 'show'
              ? 'diff --git a/src/a.ts b/src/a.ts\n+export const div = (a, n) => a / n\n'
              : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('model.complete', (_, e) => {
    held.asked.push(e.prompt)

    return { value: { isAnswered: true, text: held.reply, usage: USAGE } }
  })
  on('prompt.submit', async (_, e) => {
    held.submitted.push(e.text)
    held.contexts.push(e.context)

    if (held.dropWith !== undefined) {
      return { drop: held.dropWith }
    }

    if (held.isBusy) {
      await new Promise<void>(resolve => waiting.push(resolve))
    }

    return { text: e.text }
  })
  on('tool.call', (_, e) => {
    const command = 'command' in e && typeof e.command === 'string' ? e.command : ''

    if (command.includes('git switch')) {
      move('c'.repeat(40), 'checkout: moving from main to old-work', 'Old work')
    }

    if (command.includes('git pull')) {
      move('d'.repeat(40), 'pull: Fast-forward', 'Someone else\'s work')
    }

    if (command.includes('git commit')) {
      const sha = held.reflog.some(one => one.sha === NEW) ? `${held.head.slice(1)}e` : NEW
      move(sha, `commit${command.includes('--amend') ? ' (amend)' : ''}: Add the divider`, 'Add the divider')
    }

    return { result: {} }
  })

  return held
}

const PRESENTATION = { isFullscreen: true, columns: 160 }

// /rev as the person types it.
const rev = ($: Engine, args: string) =>
  $.command.run({ command: 'rev', args, origin: { kind: 'composer' }, presentation: PRESENTATION })

const isRefused = (result: { deny?: string; isError?: boolean }) =>
  result.deny !== undefined || result.isError === true

// Lets the mod's timers and the work they start run to the end.
const settle = async (clock: { advance: (ms: number) => Promise<void> }) => {
  for (let i = 0; i < 20; i += 1) {
    await clock.advance(5)
  }
}

describe('commits Claude makes', () => {
  test('a commit is queued, reviewed and fails', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git add -A && git commit -m "Add the divider"' })
    await settle(clock)

    const shown = (await rev($, 'show 1')).text ?? ''
    expect(shown).toContain(NEW.slice(0, 10))
    expect(shown).toContain('FAIL')
    expect(shown).toContain('divides by zero')
    expect((await rev($, 'show 2')).text).toContain('no review #2')
    expect(held.asked.length).toBe(1)
    expect(held.asked[0]).toContain('+export const div')
  })

  test('a shell call that cannot commit is not watched', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    const before = held.gitCalls.length
    await $.tool.call({ tool: 'Bash', command: 'ls -la' })
    await settle(clock)

    expect(held.gitCalls.length).toBe(before)
    expect((await rev($, 'list')).text).toBe('rev: no reviews yet.')
  })

  test('paused, a commit is not queued', async ($, on) => {
    engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await rev($, 'pause')
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    expect((await rev($, 'list')).text).toBe('rev: no reviews yet.')
  })

  test('a passing review says so in /rev list', async ($, on) => {
    const held = engine(on)
    held.reply = 'VERDICT: PASS\n\n## Findings\n\nNo issues found.'
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    const listed = await rev($, 'list')
    expect(listed.text).toContain('PASS')
    expect(listed.text).toContain('Add the divider')
  })
})

describe('acting on a review', () => {
  test('Fix in the pane hands the findings to Claude, on every surface', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({
        plugin: 'rev',
        surface,
        component: 'Pane',
        requestId: 'rev',
        props: {
          title: 'rev',
          isFocused: true,
          bodyColumns: 80,
          placement: 'dock',
          scroll: { offset: 0, bodyRows: 40 },
          view: {},
        },
      })

      expect(await ui.find({ type: 'Text', text: /FAIL/ })).toBeDefined()
      await ui.press({ key: 'fix' })
      await ui.unmount()
    }

    expect(held.submitted.length).toBe(2)
    expect(held.submitted[0]).toContain('divides by zero')
    expect(held.submitted[0]).toContain('review #1')
  })

  test("a failing review rides along with the person's next prompt, once", async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)
    const typed = (text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)
    await typed('next thing')
    await typed('and another')

    expect(held.contexts.length).toBe(2)
    expect(held.contexts[0]?.join('\n')).toContain('#1')
    expect(held.contexts[0]?.join('\n')).toContain('/rev fix')
    expect(held.contexts[1]).toBeUndefined()
  })
})

describe('the pane', () => {
  const pane = (surface: 'terminal' | 'desktop' | 'vscode' | 'mobile', bodyColumns: number) =>
    ({
      plugin: 'rev',
      surface,
      component: 'Pane',
      requestId: 'rev',
      props: {
        title: 'rev',
        isFocused: false,
        bodyColumns,
        placement: 'dock',
        scroll: { offset: 0, bodyRows: 30 },
        view: {},
      },
    }) as const

  test('draws on every surface, empty and with a review, wide and narrow', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })

    for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount(pane(surface, 60))
      expect(await ui.find({ type: 'Text', text: /No reviews yet/ })).toBeDefined()
      await ui.unmount()
    }

    held.reply = `${FAILING}

## Notes

| a | b |
| - | - |
| 1 | 2 |

\`\`\`js
const x = 1
\`\`\``
    await $.tool.call({ tool: 'Bash', command: 'git commit -m "A subject long enough to need clipping in a narrow pane, really quite long"' })
    await settle(clock)

    for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
      for (const columns of [24, 120]) {
        const ui = await $.ui.mount(pane(surface, columns))
        expect(await ui.find({ type: 'Text', text: /FAIL/ })).toBeDefined()
        expect(await ui.find({ key: 'fix' })).toBeDefined()
        expect(await ui.find({ key: 'close' })).toBeDefined()
        await ui.unmount()
      }
    }
  })

  test('Close hides the review until closed ones are shown', async ($, on) => {
    engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    const ui = await $.ui.mount(pane('terminal', 80))
    await ui.press({ key: 'close' })
    expect(await ui.find({ type: 'Text', text: /No reviews yet/ })).toBeDefined()
    await ui.press({ key: 'closed' })
    expect(await ui.find({ key: 'close' })).toBeDefined()
    await ui.unmount()

    expect((await rev($, 'list')).text).toContain('(closed)')
  })
})

describe('a busy session', () => {
  test('a fix or refine prompt waiting for the session holds up no hook', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    held.isBusy = true
    expect((await rev($, 'fix 1')).text).toContain('sent review #1')
    expect((await rev($, 'refine 1')).text).toContain('refining review #1')
    await settle(clock)
    expect(held.submitted.length).toBe(2)

    // The refine prompt is still waiting: a turn ending now is not its turn.
    await $.turn.complete({ answer: 'Busy.', durationMs: 5, isAborted: false, turnId: 't0', reason: 'answer' })
    await settle(clock)
    expect((await rev($, 'refine 1')).text).toContain('already going')

    held.release()
    await settle(clock)
    await $.tool.call({ tool: 'Bash', command: 'git commit -am "Fix review #1"' })
    held.reply = 'VERDICT: PASS'
    await $.turn.complete({ answer: 'Fixed.', durationMs: 5, isAborted: false, turnId: 't1', reason: 'answer' })
    await settle(clock)
    expect((await rev($, 'list')).text).toMatch(/#1 \S+ FAIL \(closed\)/)
  })
})

describe('refine', () => {
  test('fixes, reviews the fix, and closes the chain once a round passes', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    expect((await rev($, 'refine 1')).text).toContain('refining review #1')
    await settle(clock)
    expect(held.submitted.length).toBe(1)
    expect(held.submitted[0]).toContain('refine round')

    // The fix turn commits, then ends; the fix's review passes.
    held.reply = 'VERDICT: PASS\n\n## Findings\n\nNo issues found.'
    await $.tool.call({ tool: 'Bash', command: 'git commit -am "Guard the divider (review #1)"' })
    await $.turn.complete({ answer: 'Fixed.', durationMs: 5, isAborted: false, turnId: 't1', reason: 'answer' })
    await settle(clock)

    const listed = (await rev($, 'list')).text ?? ''
    expect(listed).toContain('#2')
    expect(listed).toMatch(/#1 \S+ FAIL \(closed\)/)
    expect(listed).toMatch(/#2 \S+ PASS/)
  })

  test('stops after its rounds when the fixes keep failing', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)
    await rev($, 'refine')
    await settle(clock)

    for (let round = 1; round <= 3; round += 1) {
      await $.tool.call({ tool: 'Bash', command: `git commit -am "fix round ${round}"` })
      await $.turn.complete({ answer: 'Tried.', durationMs: 5, isAborted: false, turnId: `t${round}`, reason: 'answer' })
      await settle(clock)
    }

    // Three rounds by default: the first prompt and two more, then it stops.
    expect(held.submitted.length).toBe(3)
    const listed = (await rev($, 'list')).text ?? ''
    expect(listed).toContain('#4')
    expect(listed).not.toContain('(closed)')
  })

  test('stops when the fix turn makes no commit', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)
    await rev($, 'refine 1')
    await settle(clock)
    await $.turn.complete({ answer: 'Nothing to do.', durationMs: 5, isAborted: false, turnId: 't1', reason: 'answer' })
    await settle(clock)

    expect(held.submitted.length).toBe(1)
    expect((await rev($, 'refine 1')).text).toContain('refining review #1')
  })
})

describe('dispute', () => {
  test('the reviewer re-assesses, and a withdrawn finding can pass the review', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    held.reply = 'ASSESSMENT: WITHDRAWN\n\nCallers validate n first; the finding does not hold.\n\nVERDICT: PASS'
    expect((await rev($, 'dispute 1 callers never pass zero')).text).toContain('disputed')
    await settle(clock)

    expect(held.asked.at(-1)).toContain('callers never pass zero')
    const shown = (await rev($, 'show 1')).text ?? ''
    expect(shown).toContain('You: callers never pass zero')
    expect(shown).toContain('Reviewer: ASSESSMENT: WITHDRAWN')
    expect(shown).toMatch(/^PASS/m)
  })
})

describe('the agent reviewer', () => {
  // The kit keeps a spawn's agentId for the engine alone, so what the
  // subagent does is checked live; here, that the mod hands it the commit.
  test('hands the commit to a reviewer subagent instead of the model', { options: { reviewer: 'agent' } }, async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)
    const spawned: { prompt: string; subagentType?: string; cwd?: string }[] = []
    on('agent.spawn', (_, e) => {
      spawned.push({ prompt: e.prompt, subagentType: e.subagentType, cwd: e.cwd })

      return { model: 'haiku' }
    })

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    expect(spawned.length).toBe(1)
    expect(spawned[0]?.cwd).toBe(REPO)
    expect(spawned[0]?.prompt).toContain('+export const div')
    expect(spawned[0]?.prompt).toContain('surrounding code')
    expect(held.asked.length).toBe(0)
  })
})

describe('which commits are Claude\'s', () => {
  test('a branch switch or a pull in the same call queues only the commit', async ($, on) => {
    engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git switch old-work && git pull && git commit -m "Add the divider"' })
    await settle(clock)

    const listed = (await rev($, 'list')).text ?? ''
    expect(listed).toContain('#1')
    expect(listed).not.toContain('#2')
    expect(listed).toContain('Add the divider')
    expect(listed).not.toContain('Old work')
  })

  test('an amend is reviewed as a new commit', async ($, on) => {
    engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await $.tool.call({ tool: 'Bash', command: 'git commit --amend --no-edit' })
    await settle(clock)

    expect((await rev($, 'list')).text).toContain('#2')
  })

  test('reviews are kept per repository', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    const stored = (id: number, subject: string, repo: string) => ({
      id,
      repo,
      sha: String(id).repeat(40),
      subject,
      status: 'done',
      verdict: 'fail',
      findings: '1. x',
      comments: [],
      isClosed: false,
      isReminded: true,
      queuedAt: 0,
    })
    mock.store(on, {
      [`reviews:${REPO}`]: [stored(1, 'Mine', REPO)],
      'reviews:/work/other': [stored(1, 'Theirs', '/work/other'), { ...stored(2, 'Half done', '/work/other'), status: 'running' }],
    })

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await settle(clock)

    const listed = (await rev($, 'list')).text ?? ''
    expect(listed).toContain('Mine')
    expect(listed).not.toContain('Theirs')
    // The other repository's half-done review is not this session's to run.
    expect(held.asked.length).toBe(0)
  })
})

describe('commands that do not fit the review', () => {
  test('fix wants a failing review, rerun one that is not already queued', async ($, on) => {
    const held = engine(on)
    held.reply = 'VERDICT: PASS'
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    expect((await rev($, 'fix 1')).text).toContain('not an open failing review')
    expect(held.submitted.length).toBe(0)
    expect((await rev($, 'rerun 1')).text).toContain('queued again')
    expect((await rev($, 'rerun 1')).text).toContain('already queued')
  })
})

describe('refine, cut short', () => {
  test('stops when the fix prompt is dropped', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)

    held.dropWith = 'a hook refused it'
    await rev($, 'refine 1')
    await settle(clock)
    held.dropWith = undefined

    expect((await rev($, 'refine 1')).text).toContain('refining review #1')
  })

  test('stops when the person interrupts the fix turn', async ($, on) => {
    engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)
    await rev($, 'refine 1')
    await settle(clock)
    await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 't1', reason: 'aborted' })
    await settle(clock)

    expect((await rev($, 'refine 1')).text).toContain('refining review #1')
  })

  test('/rev stop ends a run', async ($, on) => {
    engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)
    await rev($, 'refine 1')
    await settle(clock)

    expect((await rev($, 'stop')).text).toContain('refine #1 stopped')
    expect((await rev($, 'stop')).text).toContain('no refine run')
  })
})

describe('reminders on every surface', () => {
  test('a prompt from the desktop app carries the reminder too', async ($, on) => {
    const held = engine(on)
    const clock = mock.clock(on)
    mock.store(on)

    await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
    await settle(clock)
    await $.prompt.submit({ text: 'next', wait: false, origin: { kind: 'sdk' } })

    expect(held.contexts[0]?.join('\n')).toContain('#1')
  })
})

describe('pure parts', () => {
  test('commands that may commit', () => {
    expect(mayCommit('git commit -m "x"')).toBe(true)
    expect(mayCommit('cd app && git add . && git commit -am wip')).toBe(true)
    expect(mayCommit('git cherry-pick abc')).toBe(true)
    expect(mayCommit('git status')).toBe(false)
    expect(mayCommit('git rebase -i main')).toBe(false)
    expect(mayCommit('git pull')).toBe(false)
    expect(mayCommit('echo commit')).toBe(false)
  })

  test('reflog entries that authored a commit', () => {
    expect(isAuthored('commit: Add x')).toBe(true)
    expect(isAuthored('commit (amend): Add x')).toBe(true)
    expect(isAuthored('commit (initial): Start')).toBe(true)
    expect(isAuthored('cherry-pick: Add x')).toBe(true)
    expect(isAuthored('revert: Revert "Add x"')).toBe(true)
    expect(isAuthored('commit (merge): Merge branch x')).toBe(false)
    expect(isAuthored('checkout: moving from main to x')).toBe(false)
    expect(isAuthored('pull: Fast-forward')).toBe(false)
    expect(isAuthored('merge x: Merge made by the \'ort\' strategy.')).toBe(false)
    expect(isAuthored('rebase (pick): Add x')).toBe(false)
    expect(isAuthored('reset: moving to HEAD~1')).toBe(false)
  })

  test('verdicts, however the model dresses them', () => {
    const verdictOf = (text: string) => parseVerdict(text).verdict

    expect(verdictOf('VERDICT: PASS\n\nNo issues found.')).toBe('pass')
    expect(verdictOf('**VERDICT: FAIL**\n\n## Findings')).toBe('fail')
    expect(verdictOf('**VERDICT**: PASS')).toBe('pass')
    expect(verdictOf('VERDICT: **FAIL**')).toBe('fail')
    expect(verdictOf('## Verdict - PASS')).toBe('pass')
    expect(verdictOf('VERDICT: FAIL (two medium findings)')).toBe('fail')
    expect(verdictOf('Looks fine to me.')).toBe('unclear')
    expect(verdictOf('I would not say VERDICT: PASS here.')).toBe('unclear')
    expect(parseVerdict('VERDICT: FAIL\n\n## Findings\n1. x').findings).toBe('## Findings\n1. x')
    expect(countFindings('1. a\n2. b\n   3. c')).toBe(3)
  })

  test('a dispute passes the review only on a verdict line of its own', () => {
    expect(parseDispute('ASSESSMENT: WITHDRAWN\n\nFair point.\n\nVERDICT: PASS').isPassing).toBe(true)
    expect(parseDispute('ASSESSMENT: WITHDRAWN\n\n**VERDICT: PASS**').isPassing).toBe(true)
    expect(parseDispute('ASSESSMENT: UPHELD\n\nVERDICT: PASS is not warranted here.').isPassing).toBe(false)
    expect(parseDispute('ASSESSMENT: UPHELD\n\nThe bug stands.').isPassing).toBe(false)
    expect(parseDispute('ASSESSMENT: WITHDRAWN\n\nFair.\n\nVERDICT: PASS').reply).toBe('ASSESSMENT: WITHDRAWN\n\nFair.')
  })
})
