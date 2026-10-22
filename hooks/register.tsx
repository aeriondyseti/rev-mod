import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelEffort, Register } from 'claude-code'

import type { RevRefine, RevReview, RevReviewer } from '../types'
import {
  AGENT_SYSTEM,
  MODEL_SYSTEM,
  agentCommitPrompt,
  commitPrompt,
  countFindings,
  disputePrompt,
  fixPrompt,
  parseVerdict,
  reminderText,
} from './prompts'
import { isReadOnlyGit, mayCommit } from './shell'

type $ = EngineInterface

const PANE = 'rev'
const REVIEWER = 'rev:reviewer'
const KEPT = 300

const reviews = atom({ plugin: 'rev', key: 'reviews' } as const, [] as RevReview[])
const selected = atom({ plugin: 'rev', key: 'selected' } as const, null as number | null)
const repoRoot = atom({ plugin: 'rev', key: 'repo' } as const, null as string | null)
const isPaused = atom({ plugin: 'rev', key: 'isPaused' } as const, false)
const showClosed = atom({ plugin: 'rev', key: 'showClosed' } as const, false)
const refining = atom({ plugin: 'rev', key: 'refine' } as const, null as RevRefine | null)
const reviewerAgents = atom({ plugin: 'rev', key: 'reviewerAgents' } as const, [] as string[])
const disputing = atom({ plugin: 'rev', key: 'disputing' } as const, null as number | null)

type Options = {
  reviewer: RevReviewer
  model: string
  effort: ModelEffort
  guidelines: string
  refineMax: number
  remind: boolean
  autoOpen: boolean
  maxDiffChars: number
}

const EFFORTS: readonly ModelEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

const readOptions = (raw: Record<string, unknown>): Options => ({
  reviewer: raw.reviewer === 'agent' ? 'agent' : 'model',
  model: typeof raw.model === 'string' && raw.model.trim() !== '' ? raw.model.trim() : 'sonnet',
  effort: EFFORTS.find(one => one === raw.effort) ?? 'medium',
  guidelines: typeof raw.guidelines === 'string' ? raw.guidelines : '',
  refineMax: typeof raw.refineMax === 'number' && raw.refineMax >= 1 ? Math.floor(raw.refineMax) : 3,
  remind: raw.remind !== false,
  autoOpen: raw.autoOpen !== false,
  maxDiffChars:
    (typeof raw.maxDiffKb === 'number' && raw.maxDiffKb > 0 ? raw.maxDiffKb : 200) * 1000,
})

// The options as /config last set them; register reads them at each load.
let options: Options = readOptions({})

// A reviewer subagent's final answer, by its agent id. A reload drops these;
// session.start then queues the reviews that were running again.
const answers = new Map<string, (text: string) => void>()
let isDraining = false

// Git

const git = async ($: $, repo: string, args: string[]) => {
  const ran = await $.process.run(['git', '-C', repo, ...args], { timeoutMs: 60_000 })

  return ran.exitCode === 0 ? ran.stdout : undefined
}

const findRepo = async ($: $) => {
  const cwd = await $.session.cwd()
  const ran = await $.process.run(['git', '-C', cwd, 'rev-parse', '--show-toplevel'])
  const root = ran.exitCode === 0 ? ran.stdout.trim() : ''

  return root === '' ? null : root
}

const headOf = async ($: $, repo: string) => (await git($, repo, ['rev-parse', 'HEAD']))?.trim()

const guidelinesFor = async ($: $, repo: string) => {
  const parts = [options.guidelines.trim()]

  for (const name of ['.claude/review-guidelines.md', 'REVIEW_GUIDELINES.md']) {
    try {
      parts.push((await $.fs.read(`${repo}/${name}`)).trim())
    } catch {
      // No such file: nothing to add.
    }
  }

  return parts.filter(part => part !== '').join('\n\n')
}

const commitContext = async ($: $, review: RevReview, guidelines: string) => {
  const header = await git($, review.repo, ['show', '-s', '--format=commit %H%nAuthor: %an <%ae>%nDate: %ad%n%n%B', review.sha])
  const stat = await git($, review.repo, ['show', '--stat', '--format=', review.sha])
  const diff = await git($, review.repo, ['show', '--format=', '--patch', '--no-color', '--find-renames', review.sha])

  if (header === undefined || diff === undefined) {
    throw new Error(`git could not show ${review.sha.slice(0, 10)} in ${review.repo}`)
  }

  const isCut = diff.length > options.maxDiffChars
  const shown = isCut
    ? `${diff.slice(0, options.maxDiffChars)}\n\n[diff cut at ${options.maxDiffChars} characters of ${diff.length}; review what is shown]`
    : diff

  return commitPrompt(header, stat ?? '', shown, guidelines)
}

// State, persisted

const refreshStatus = async ($: $) => {
  const list = await read($, reviews)
  const repo = await read($, repoRoot)
  const mine = list.filter(one => repo === null || one.repo === repo)
  const running = mine.filter(one => one.status === 'running').length
  const queued = mine.filter(one => one.status === 'queued').length
  const failing = mine.filter(one => one.status === 'done' && one.verdict !== 'pass' && !one.isClosed).length
  const refine = await read($, refining)
  const parts = [
    (await read($, isPaused)) ? 'paused' : '',
    running > 0 ? 'reviewing' : '',
    queued > 0 ? `${queued} queued` : '',
    failing > 0 ? `${failing} failing` : '',
    refine === null ? '' : `refine ${refine.round}/${refine.max}`,
  ].filter(part => part !== '')

  $.ui.status(parts.length === 0 ? undefined : `rev: ${parts.join(' · ')}`)
}

const editAll = async ($: $, change: (list: RevReview[]) => RevReview[]) => {
  const list = await update($, reviews, change)
  await $.store.set('reviews', list.slice(-KEPT))
  await refreshStatus($)

  return list
}

const editOne = async ($: $, id: number, change: (review: RevReview) => RevReview) =>
  (await editAll($, list => list.map(one => (one.id === id ? change(one) : one)))).find(
    one => one.id === id,
  )

const setRefine = async ($: $, refine: RevRefine | null) => {
  await update($, refining, () => refine)
  await refreshStatus($)
}

// The reviewer

const askModel = async ($: $, system: string, prompt: string) => {
  const reply = await $.model.complete({
    model: options.model,
    system,
    prompt,
    maxTokens: 16_000,
    effort: options.effort,
    timeoutMs: 10 * 60_000,
  })

  if (!reply.isAnswered) {
    throw new Error(
      reply.reason === 'api-error'
        ? `the API answered ${reply.status ?? 'nothing'} (${reply.error})`
        : `no answer (${reply.reason})`,
    )
  }

  return reply.text
}

const askAgent = async ($: $, repo: string, prompt: string, description: string) => {
  const started = await $.agent.spawn({ subagentType: REVIEWER, prompt, description, cwd: repo })

  if (started.agentId === undefined) {
    throw new Error(started.deny ?? 'the reviewer agent did not start')
  }

  const agentId = started.agentId
  await update($, reviewerAgents, ids => [...ids, agentId].slice(-50))

  return new Promise<string>((resolve, reject) => {
    answers.set(agentId, resolve)
    $.clock.after(20 * 60_000, () => {
      if (answers.delete(agentId)) {
        reject(new Error('the reviewer agent gave no answer in 20 minutes'))
      }
    })
  })
}

const runReview = async ($: $, job: RevReview) => {
  const short = job.sha.slice(0, 7)
  await editOne($, job.id, one => ({ ...one, status: 'running', reviewer: options.reviewer, error: undefined }))

  let done: RevReview | undefined
  try {
    const guidelines = await guidelinesFor($, job.repo)
    const text =
      options.reviewer === 'agent'
        ? await askAgent($, job.repo, agentCommitPrompt(job.sha, job.subject, guidelines), `rev review ${short}`)
        : await askModel($, MODEL_SYSTEM, await commitContext($, job, guidelines))
    const { verdict, findings } = parseVerdict(text)
    const finishedAt = await $.clock.now()
    done = await editOne($, job.id, one => ({ ...one, status: 'done', verdict, findings, finishedAt }))
  } catch (error) {
    const finishedAt = await $.clock.now()
    done = await editOne($, job.id, one => ({
      ...one,
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
      finishedAt,
    }))
  }

  if (done !== undefined) {
    await announce($, done)
    await advanceRefine($)
  }
}

const announce = async ($: $, review: RevReview) => {
  const head = `rev #${review.id} ${review.sha.slice(0, 7)}`

  if (review.status === 'error') {
    $.ui.toast(`${head}: review failed to run: ${review.error ?? 'unknown error'}`)
  } else if (review.verdict === 'pass') {
    $.ui.toast(`${head}: PASS`)
  } else {
    const count = countFindings(review.findings)
    $.ui.toast(`${head}: ${review.verdict === 'fail' ? 'FAIL' : 'no clear verdict'}, ${count} finding${count === 1 ? '' : 's'} (/rev to see)`)
  }
}

const drain = async ($: $) => {
  if (isDraining) {
    return
  }

  isDraining = true
  try {
    for (;;) {
      const job = (await read($, reviews)).find(one => one.status === 'queued')

      if (job === undefined) {
        break
      }

      await runReview($, job)
    }
  } finally {
    isDraining = false
  }
}

// Work started from a hook goes on in a timer of its own, past the hook.
const kick = ($: $) => {
  $.clock.after(1, () => {
    settleQuietly($, drain($), 'the review queue stopped')
  })
}

// Work nobody awaits: what it cannot finish (the session ended under it) is
// logged where that is still possible, never left as an unhandled rejection.
const settleQuietly = ($: $, work: Promise<unknown>, what: string) => {
  work.catch((error: unknown) =>
    Promise.resolve()
      .then(() => $.ui.log(`rev: ${what}: ${error instanceof Error ? error.message : String(error)}`))
      .catch(() => undefined),
  )
}

const enqueue = async ($: $, repo: string, commits: { sha: string; subject: string }[]) => {
  const now = await $.clock.now()
  const refine = await read($, refining)
  const round =
    refine !== null && refine.phase === 'fixing'
      ? { refineOf: refine.rootId, refineRound: refine.round }
      : {}

  await editAll($, list => {
    let id = list.reduce((top, one) => Math.max(top, one.id), 0)
    const added: RevReview[] = commits
      .filter(commit => !list.some(one => one.repo === repo && one.sha === commit.sha))
      .map(commit => ({
        id: (id += 1),
        repo,
        sha: commit.sha,
        subject: commit.subject,
        status: 'queued',
        comments: [],
        isClosed: false,
        isReminded: false,
        queuedAt: now,
        ...round,
      }))

    return [...list, ...added]
  })

  if (options.autoOpen) {
    settleQuietly($, $.ui.open({ id: PANE, title: 'rev' }), 'the pane did not open')
  }

  kick($)
}

// After a shell command that may have committed: queue what is new on HEAD.
const collect = async ($: $, repo: string, before: string | undefined) => {
  const after = await headOf($, repo)

  if (after === undefined || after === before) {
    return
  }

  const range = before === undefined ? [after] : [`${before}..${after}`]
  const log = await git($, repo, ['log', '--no-merges', '--max-count=5', '--format=%H%x1f%s', ...range])
  const commits = (log ?? '')
    .split('\n')
    .filter(line => line.includes('\x1f'))
    .map(line => {
      const [sha = '', subject = ''] = line.split('\x1f')

      return { sha: sha.trim(), subject: subject.trim() }
    })
    .reverse()

  if (commits.length > 0) {
    await enqueue($, repo, commits)
  }
}

// Refine: fix, review the fix, fix again, until a round passes

const startRound = async ($: $, review: RevReview, rootId: number, round: number) => {
  await setRefine($, { rootId, round, max: options.refineMax, phase: 'submitting' })
  await editOne($, review.id, one => ({ ...one, isReminded: true }))
  await $.prompt.submit({ text: fixPrompt(review, true) })
  await update($, refining, refine =>
    refine !== null && refine.rootId === rootId && refine.phase === 'submitting'
      ? { ...refine, phase: 'fixing' as const }
      : refine,
  )
}

const advanceRefine = async ($: $) => {
  const refine = await read($, refining)

  if (refine === null || refine.phase !== 'reviewing') {
    return
  }

  const list = await read($, reviews)
  const round = list.filter(one => one.refineOf === refine.rootId && one.refineRound === refine.round)

  if (round.length === 0) {
    await setRefine($, null)
    $.ui.toast(`rev refine #${refine.rootId} stopped: round ${refine.round} made no commit`)

    return
  }

  if (round.some(one => one.status === 'queued' || one.status === 'running')) {
    return
  }

  const broken = round.find(one => one.status === 'error')
  const failing = round.filter(one => one.verdict !== 'pass').at(-1)

  if (broken !== undefined) {
    await setRefine($, null)
    $.ui.toast(`rev refine #${refine.rootId} stopped: review #${broken.id} failed to run`)
  } else if (failing === undefined) {
    const chain = new Set([refine.rootId, ...list.filter(one => one.refineOf === refine.rootId).map(one => one.id)])
    await editAll($, all => all.map(one => (chain.has(one.id) && one.verdict !== 'pass' ? { ...one, isClosed: true } : one)))
    await setRefine($, null)
    $.ui.toast(`rev refine #${refine.rootId} passed after ${refine.round} round${refine.round === 1 ? '' : 's'}`)
  } else if (refine.round >= refine.max) {
    await setRefine($, null)
    $.ui.toast(`rev refine #${refine.rootId} stopped after ${refine.max} rounds; #${failing.id} still fails`)
  } else {
    await startRound($, failing, refine.rootId, refine.round + 1)
  }
}

// Acting on a review

const fix = async ($: $, review: RevReview) => {
  await editOne($, review.id, one => ({ ...one, isReminded: true }))
  await $.prompt.submit({ text: fixPrompt(review, false) })
}

const dispute = async ($: $, review: RevReview, text: string) => {
  const at = await $.clock.now()
  const withComment = await editOne($, review.id, one => ({
    ...one,
    comments: [...one.comments, { at, by: 'you', text }],
  }))

  if (withComment === undefined) {
    return
  }

  await update($, disputing, () => review.id)
  try {
    const answer =
      options.reviewer === 'agent'
        ? await askAgent(
            $,
            review.repo,
            disputePrompt(withComment, `The review below is of commit ${review.sha} in this repository; inspect it with git show.`),
            `rev dispute #${review.id}`,
          )
        : await askModel(
            $,
            MODEL_SYSTEM,
            disputePrompt(withComment, await commitContext($, withComment, await guidelinesFor($, review.repo))),
          )
    const isNowPassing = /^\s*\**VERDICT:?\**\s*PASS\b/im.test(answer)
    const reply = answer.replace(/^\s*\**VERDICT:?\**\s*PASS\b.*$/im, '').trim()
    const now = await $.clock.now()
    await editOne($, review.id, one => ({
      ...one,
      comments: [...one.comments, { at: now, by: 'reviewer', text: reply }],
      verdict: isNowPassing ? 'pass' : one.verdict,
    }))
    $.ui.toast(`rev #${review.id}: the reviewer answered${isNowPassing ? '; the review now passes' : ''}`)
  } catch (error) {
    $.ui.toast(`rev #${review.id}: the reviewer could not answer: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await update($, disputing, () => null)
  }
}

const rerun = async ($: $, review: RevReview) => {
  await editOne($, review.id, one => ({
    ...one,
    status: 'queued',
    verdict: undefined,
    findings: undefined,
    error: undefined,
    isClosed: false,
    isReminded: false,
  }))
  kick($)
}

const setClosed = async ($: $, review: RevReview, isClosed: boolean) => {
  await editOne($, review.id, one => ({ ...one, isClosed }))
}

const setPaused = async ($: $, paused: boolean) => {
  await update($, isPaused, () => paused)
  await $.store.set('isPaused', paused)
  await refreshStatus($)
}

const isFailing = (review: RevReview) =>
  review.status === 'done' && review.verdict !== 'pass' && !review.isClosed

// The review an id names, else the one selected, else the newest failing.
const target = async ($: $, id: number | undefined) => {
  const list = await read($, reviews)

  if (id !== undefined) {
    return list.find(one => one.id === id)
  }

  const chosen = await read($, selected)
  const repo = await read($, repoRoot)

  return (
    list.find(one => one.id === chosen) ??
    list.filter(one => (repo === null || one.repo === repo) && isFailing(one)).at(-1)
  )
}

export const register: Register = (on, rawOptions) => {
  options = readOptions(rawOptions as Record<string, unknown>)

  // The session

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'rev',
      description: 'Code review of the commits Claude makes: open the pane, or fix, refine, dispute, close, rerun, pause',
      argumentHint: '[list] [fix|refine|close|reopen|rerun|show <id>] [dispute <id> <text>] [pause|resume]',
    })

    try {
      await $.agent.register({
        name: 'reviewer',
        description: 'rev\'s read-only code reviewer. Spawned by the rev mod only.',
        prompt: AGENT_SYSTEM,
        tools: ['Read', 'Grep', 'Glob', 'Bash', 'PowerShell'],
        model: options.model,
        effort: options.effort,
        maxTurns: 40,
      })
    } catch (error) {
      $.ui.log(`rev: the reviewer agent type was not registered: ${error instanceof Error ? error.message : String(error)}`)
    }

    const held = await $.state.get({ plugin: 'rev', key: 'reviews' })
    if (held.version === 0) {
      const stored = await $.store.get('reviews')
      await update($, reviews, () => (Array.isArray(stored) ? (stored as RevReview[]) : []))
      const paused = await $.store.get('isPaused')
      await update($, isPaused, () => paused === true)
    }

    const repo = await findRepo($)
    await update($, repoRoot, () => repo)

    // A review left running belonged to the code before a reload or restart.
    await editAll($, list => list.map(one => (one.status === 'running' ? { ...one, status: 'queued' } : one)))
    kick($)

    return next(e)
  })

  // One hook on every tool call: the reviewer subagent is held read-only,
  // whatever its model tries; any other shell call that may commit is watched
  // across its run, and what it added to HEAD is queued for review.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const command = 'command' in e && typeof e.command === 'string' ? e.command : undefined
    const isShell = tool === 'Bash' || tool === 'PowerShell'

    if (e.agentId !== undefined && (await read($, reviewerAgents)).includes(e.agentId)) {
      const isAllowed =
        tool === 'Read' || tool === 'Grep' || tool === 'Glob' ||
        (isShell && command !== undefined && isReadOnlyGit(command.trim()))

      return isAllowed
        ? next(e)
        : { deny: "rev's reviewer is read-only: Read, Grep, Glob and read-only git commands only." }
    }

    if (!isShell || command === undefined || !mayCommit(command)) {
      return next(e)
    }

    const repo = (await read($, repoRoot)) ?? (await findRepo($))
    const before = repo === null ? undefined : await headOf($, repo)
    const ran = await next(e)

    if (await read($, isPaused)) {
      return ran
    }

    const found = repo ?? (await findRepo($))
    if (found !== null) {
      if (repo === null) {
        await update($, repoRoot, () => found)
      }

      await collect($, found, before)
    }

    return ran
  }).catch(($, e, next) =>
    next.called || e.agentId === undefined ? next(e) : { deny: 'rev: the reviewer guard failed.' },
  )

  // Its read-only calls need nobody's approval: it runs in the background.
  on('tool.check', async ($, e, next) => {
    if (e.agentId === undefined || !(await read($, reviewerAgents)).includes(e.agentId)) {
      return next(e)
    }

    const input = (e.input ?? {}) as { command?: unknown }
    const command = typeof input.command === 'string' ? input.command.trim() : ''
    const isAllowed =
      e.tool === 'Read' || e.tool === 'Grep' || e.tool === 'Glob' ||
      ((e.tool === 'Bash' || e.tool === 'PowerShell') && isReadOnlyGit(command))

    return isAllowed
      ? { decision: 'allow', reason: 'rev reviewer: read-only' }
      : { decision: 'deny', reason: 'rev\'s reviewer is read-only.' }
  }).catch(($, e, next) => next(e))

  // The model never sees the reviewer type; only this mod spawns it.
  on('agent.offer', { agent: REVIEWER }, () => ({ isOffered: false }))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      const resolve = answers.get(e.agentId)
      if (resolve !== undefined) {
        answers.delete(e.agentId)
        resolve(e.answer)
      }

      return next(e)
    }

    const refine = await read($, refining)
    if (refine !== null && refine.phase === 'fixing') {
      await setRefine($, { ...refine, phase: 'reviewing' })
      await advanceRefine($)
    }

    return next(e)
  })

  // Failed reviews nobody addressed ride along with the person's next prompt.
  on('prompt.submit', async ($, e, next) => {
    if (!options.remind || e.origin.kind !== 'composer' || e.command !== undefined) {
      return next(e)
    }

    const repo = await read($, repoRoot)
    const refine = await read($, refining)
    const due = (await read($, reviews)).filter(
      one =>
        (repo === null || one.repo === repo) &&
        isFailing(one) &&
        !one.isReminded &&
        (refine === null || one.refineOf !== refine.rootId),
    )

    if (due.length === 0) {
      return next(e)
    }

    const ids = new Set(due.map(one => one.id))
    await editAll($, list => list.map(one => (ids.has(one.id) ? { ...one, isReminded: true } : one)))

    return next({ ...e, context: [...(e.context ?? []), reminderText(due)] })
  }).catch(($, e, next) => next(e))

  // /rev

  on('command.run', { command: 'rev' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/).filter(word => word !== '')
    const id = /^#?\d+$/.test(rest[0] ?? '') ? Number((rest[0] ?? '').replace('#', '')) : undefined
    const words = (id === undefined ? rest : rest.slice(1)).join(' ')

    if (verb === '') {
      await $.ui.open({ id: PANE, title: 'rev', focus: true })

      return { text: 'rev pane opened.' }
    }

    if (verb === 'pause' || verb === 'resume') {
      await setPaused($, verb === 'pause')

      return { text: verb === 'pause' ? 'rev paused: new commits are not reviewed.' : 'rev resumed: new commits are reviewed.' }
    }

    if (verb === 'list') {
      const repo = await read($, repoRoot)
      const mine = (await read($, reviews)).filter(one => repo === null || one.repo === repo).slice(-15).reverse()

      return {
        text:
          mine.length === 0
            ? 'rev: no reviews yet.'
            : mine
                .map(one => `#${one.id} ${one.sha.slice(0, 7)} ${label(one)}${one.isClosed ? ' (closed)' : ''} ${one.subject}`)
                .join('\n'),
      }
    }

    const review = await target($, id)
    if (review === undefined) {
      return { text: id === undefined ? 'rev: no review is selected or failing.' : `rev: there is no review #${id}.` }
    }

    switch (verb) {
      case 'show':
        await update($, selected, () => review.id)
        settleQuietly($, $.ui.open({ id: PANE, title: 'rev', focus: true }), 'the pane did not open')

        return { text: describe(review) }
      case 'fix':
        if (review.status !== 'done') {
          return { text: `rev: review #${review.id} has no findings yet.` }
        }

        await fix($, review)

        return { text: `rev: sent review #${review.id}'s findings to Claude.` }
      case 'refine':
        if (!isFailing(review)) {
          return { text: `rev: review #${review.id} is not an open failing review.` }
        }

        if ((await read($, refining)) !== null) {
          return { text: 'rev: a refine run is already going.' }
        }

        settleQuietly($, startRound($, review, review.id, 1), 'refine could not start')

        return { text: `rev: refining review #${review.id}, up to ${options.refineMax} rounds.` }
      case 'close':
      case 'reopen':
        await setClosed($, review, verb === 'close')

        return { text: `rev: review #${review.id} ${verb === 'close' ? 'closed' : 'reopened'}.` }
      case 'rerun':
        await rerun($, review)

        return { text: `rev: review #${review.id} queued again.` }
      case 'dispute':
        if (words === '') {
          return { text: 'rev: say what you dispute: /rev dispute <id> <why the finding is wrong>' }
        }

        if (review.status !== 'done') {
          return { text: `rev: review #${review.id} has no findings to dispute.` }
        }

        $.clock.after(1, () => {
          settleQuietly($, dispute($, review, words), 'the dispute stopped')
        })

        return { text: `rev: review #${review.id} disputed; the reviewer is re-assessing.` }
      default:
        return { text: `rev: unknown action "${verb}". Try /rev, or /rev list|show|fix|refine|close|reopen|rerun|dispute|pause|resume.` }
    }
  })

  // The pane

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    const list = await read($, reviews)
    const repo = await read($, repoRoot)
    const paused = await read($, isPaused)
    const closedShown = await read($, showClosed)
    const refine = await read($, refining)
    const chosen = await read($, selected)
    const busy = await read($, disputing)
    const now = await $.clock.now()
    const width = Math.max(30, e.props.bodyColumns)

    const shown = list
      .filter(one => (repo === null || one.repo === repo) && (closedShown || !one.isClosed))
      .slice(-30)
      .reverse()
    const current = shown.find(one => one.id === chosen) ?? shown[0]

    const header = (
      <Box flexDirection="row" gap={1}>
        <Text bold>{repo === null ? 'rev' : `rev · ${repo.split(/[\\/]/).at(-1)}`}</Text>
        <Text dimColor>{paused ? 'paused' : 'watching Claude\'s commits'}</Text>
        <Button key="pause" hotkey="p" label={paused ? 'Resume' : 'Pause'} onPress={() => setPaused($, !paused)} />
        <Button key="closed" hotkey="h" label={closedShown ? 'Hide closed' : 'Show closed'} onPress={() => update($, showClosed, shows => !shows)} />
      </Box>
    )

    if (current === undefined) {
      return (
        <Box flexDirection="column">
          {header}
          <Text dimColor>No reviews yet. Each commit Claude makes is reviewed here.</Text>
        </Box>
      )
    }

    const rows = shown.map(one => {
      const mark = one.id === current.id ? '›' : ' '
      const tail = ago(now, one.finishedAt ?? one.queuedAt)
      const room = Math.max(8, width - 30 - tail.length)

      return (
        <Button key={`r${one.id}`} plain onPress={() => update($, selected, () => one.id)}>
          {mark} #{one.id} {one.sha.slice(0, 7)} <Text color={tone(one)}>{label(one)}</Text>{' '}
          <Text dimColor={one.isClosed}>{clip(one.subject, room)}</Text> <Text dimColor>{tail}</Text>
        </Button>
      )
    })

    const count = countFindings(current.findings)
    const canAct = current.status === 'done' && !current.isClosed
    const canFix = canAct && current.verdict !== 'pass'

    return (
      <Box flexDirection="column">
        {header}
        {refine !== null && (
          <Text color="warning">
            Refining #{refine.rootId}: round {refine.round} of {refine.max} ({refine.phase})
          </Text>
        )}
        <Box flexDirection="column" marginTop={1}>
          {rows}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Text bold>
            #{current.id} {current.sha.slice(0, 10)} {current.subject}
          </Text>
          <Text dimColor>
            <Text color={tone(current)}>{label(current)}</Text>
            {current.reviewer === undefined ? '' : ` · ${current.reviewer} reviewer`}
            {current.status === 'done' ? ` · ${count} finding${count === 1 ? '' : 's'}` : ''}
            {current.isClosed ? ' · closed' : ''}
          </Text>
          {current.status === 'error' && <Text color="error">{current.error ?? 'The review failed to run.'}</Text>}
          {current.status === 'queued' && <Text dimColor>Waiting for the reviewer.</Text>}
          {current.status === 'running' && <Text dimColor>The reviewer is reading the change…</Text>}
          {current.findings !== undefined && current.findings !== '' && <Markdown key="findings" text={current.findings} />}
          {current.comments.map(comment => (
            <Box flexDirection="column" marginTop={1}>
              <Text bold color={comment.by === 'you' ? 'suggestion' : 'claude'}>
                {comment.by === 'you' ? 'You' : 'Reviewer'}
              </Text>
              <Text>{comment.text}</Text>
            </Box>
          ))}
          {busy === current.id && <Text dimColor>The reviewer is re-assessing your dispute…</Text>}
        </Box>
        <Box flexDirection="row" gap={1} marginTop={1} flexWrap="wrap">
          {canFix && <Button key="fix" hotkey="f" variant="primary" label="Fix" onPress={() => fix($, current)} />}
          {canFix && refine === null && (
            <Button key="refine" hotkey="r" label="Refine" onPress={() => settleQuietly($, startRound($, current, current.id, 1), 'refine could not start')} />
          )}
          {canAct && busy === null && (
            <Button
              key="dispute"
              hotkey="d"
              label="Dispute…"
              onPress={() => $.prompt.fill({ text: `/rev dispute ${current.id} `, mode: 'replace' })}
            />
          )}
          {current.status !== 'queued' && current.status !== 'running' && (
            <Button key="rerun" hotkey="u" label="Rerun" onPress={() => rerun($, current)} />
          )}
          <Button
            key="close"
            hotkey="c"
            label={current.isClosed ? 'Reopen' : 'Close'}
            onPress={() => setClosed($, current, !current.isClosed)}
          />
        </Box>
      </Box>
    )
  })
}

const describe = (review: RevReview) =>
  [
    `#${review.id} ${review.sha.slice(0, 10)} ${review.subject}`,
    `${label(review)}${review.reviewer === undefined ? '' : ` · ${review.reviewer} reviewer`}${review.isClosed ? ' · closed' : ''}`,
    review.error ?? '',
    review.findings ?? '',
    ...review.comments.map(one => `${one.by === 'you' ? 'You' : 'Reviewer'}: ${one.text}`),
  ]
    .filter(part => part !== '')
    .join('\n\n')

const label = (review: RevReview) => {
  switch (review.status) {
    case 'queued':
      return 'queued'
    case 'running':
      return 'reviewing'
    case 'error':
      return 'error'
    case 'done':
      return review.verdict === 'pass' ? 'PASS' : review.verdict === 'fail' ? 'FAIL' : 'UNCLEAR'
  }
}

const tone = (review: RevReview) =>
  review.status === 'error'
    ? 'error'
    : review.status !== 'done'
      ? 'subtle'
      : review.verdict === 'pass'
        ? 'success'
        : review.verdict === 'fail'
          ? 'error'
          : 'warning'

const clip = (text: string, room: number) => (text.length <= room ? text : `${text.slice(0, room - 1)}…`)

const ago = (now: number, at: number) => {
  const seconds = Math.max(0, Math.round((now - at) / 1000))

  return seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.round(seconds / 60)}m`
      : seconds < 86_400
        ? `${Math.round(seconds / 3600)}h`
        : `${Math.round(seconds / 86_400)}d`
}
