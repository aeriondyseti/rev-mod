import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { countFindings, parseVerdict } from '../hooks/prompts'
import { isReadOnlyGit, mayCommit } from '../hooks/shell'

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

type Beneath = {
  head: string
  reply: string
  asked: string[]
  submitted: string[]
  contexts: (readonly string[] | undefined)[]
  gitCalls: string[][]
}

// Everything beneath the mod: a repository at REPO whose HEAD moves when a
// shell call commits, a model that answers `reply`, and a session that takes
// whatever the mod submits.
const engine = (on: On): Beneath => {
  const held: Beneath = { head: OLD, reply: FAILING, asked: [], submitted: [], contexts: [], gitCalls: [] }

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'rev' } }))
  on('agent.register', () => ({ value: { agent: 'rev:reviewer' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.cwd', () => ({ value: REPO }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(3)
    held.gitCalls.push(args)
    const stdout =
      args[0] === 'rev-parse' && args[1] === '--show-toplevel'
        ? `${REPO}\n`
        : args[0] === 'rev-parse'
          ? `${held.head}\n`
          : args[0] === 'log'
            ? `${held.head}\x1fAdd the divider\n`
            : args[0] === 'show'
              ? 'diff --git a/src/a.ts b/src/a.ts\n+export const div = (a, n) => a / n\n'
              : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('model.complete', (_, e) => {
    held.asked.push(e.prompt)

    return { value: { isAnswered: true, text: held.reply, usage: USAGE } }
  })
  on('prompt.submit', (_, e) => {
    held.submitted.push(e.text)
    held.contexts.push(e.context)

    return { text: e.text }
  })
  on('tool.call', (_, e) => {
    if ('command' in e && typeof e.command === 'string' && e.command.includes('git commit')) {
      held.head = held.head === OLD ? NEW : `${held.head.slice(1)}c`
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
    expect(spawned[0]?.prompt).toContain(NEW)
    expect(held.asked.length).toBe(0)
  })
})

describe('pure parts', () => {
  test('commands that may commit', () => {
    expect(mayCommit('git commit -m "x"')).toBe(true)
    expect(mayCommit('cd app && git add . && git commit -am wip')).toBe(true)
    expect(mayCommit('git cherry-pick abc')).toBe(true)
    expect(mayCommit('git status')).toBe(false)
    expect(mayCommit('git rebase -i main')).toBe(false)
    expect(mayCommit('echo commit')).toBe(false)
  })

  test('read-only git for the reviewer', () => {
    expect(isReadOnlyGit('git show HEAD')).toBe(true)
    expect(isReadOnlyGit('git -C /x --no-pager log --oneline -5')).toBe(true)
    expect(isReadOnlyGit('git diff HEAD~1 | head -50')).toBe(true)
    expect(isReadOnlyGit('git show HEAD > out.txt')).toBe(false)
    expect(isReadOnlyGit('git show HEAD; rm -rf .')).toBe(false)
    expect(isReadOnlyGit('git commit -m x')).toBe(false)
    expect(isReadOnlyGit('git checkout main')).toBe(false)
    expect(isReadOnlyGit('git log | xargs rm')).toBe(false)
    expect(isReadOnlyGit('cat secrets.txt')).toBe(false)
    expect(isReadOnlyGit('git show $(rm -rf .)')).toBe(false)
  })

  test('verdicts', () => {
    expect(parseVerdict('VERDICT: PASS\n\nNo issues found.').verdict).toBe('pass')
    expect(parseVerdict('**VERDICT: FAIL**\n\n## Findings').verdict).toBe('fail')
    expect(parseVerdict('Looks fine to me.').verdict).toBe('unclear')
    expect(parseVerdict('VERDICT: FAIL\n\n## Findings\n1. x').findings).toBe('## Findings\n1. x')
    expect(countFindings('1. a\n2. b\n   3. c')).toBe(3)
  })
})
