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
  parseDispute,
  parseVerdict,
  reminderText,
} from './prompts'
import { isAuthored, mayCommit } from './shell'

type $ = EngineInterface

const PANE = 'rev'
const REVIEWER = 'rev:reviewer'
const KEPT = 300

// The session's state holds the reviews of the session's own repository; each
// repository's list is stored apart, under its root.
const reviews = atom({ plugin: 'rev', key: 'reviews' } as const, [] as RevReview[])
const selected = atom({ plugin: 'rev', key: 'selected' } as const, null as number | null)
const repoRoot = atom({ plugin: 'rev', key: 'repo' } as const, null as string | null)
const isPaused = atom({ plugin: 'rev', key: 'isPaused' } as const, false)
const showClosed = atom({ plugin: 'rev', key: 'showClosed' } as const, false)
const refining = atom({ plugin: 'rev', key: 'refine' } as const, null as RevRefine | null)
const disputing = atom({ plugin: 'rev', key: 'disputing' } as const, null as number | null)

// The refine run moves only by compare-and-set on its version, so two callers
// that see the same phase (two reviews of a round finishing together) cannot
// both advance it.
const REFINE = { plugin: 'rev', key: 'refine' } as const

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

// How a reviewer subagent's run ended, by its agent id: `waiting` holds the
// reviews that wait on one, `early` the runs that ended before anyone waited.
// A reload drops both; session.start then queues the running reviews again.
type Answer = { text: string; reason: string }
const waiting = new Map<string, { resolve: (text: string) => void; reject: (error: Error) => void }>()
const early = new Map<string, Answer>()
let isDraining = false

// A shell call run in the background ends after its tool call returns: the
// commits it makes are collected when the turn ends.
let pending: { repo: string; since: number | undefined } | undefined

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

// How many entries HEAD's reflog holds; undefined where git cannot say (no
// commit yet, a lock, no reflog).
const reflogLength = async ($: $, repo: string) => {
  const out = await git($, repo, ['rev-list', '--walk-reflogs', '--count', 'HEAD'])
  const count = out === undefined ? Number.NaN : Number(out.trim())

  return Number.isInteger(count) ? count : undefined
}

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

const storeKey = (repo: string) => `reviews:${repo}`

// What is stored is held to a size, so the store's 4 MiB holds every list.
const forStore = (review: RevReview): RevReview => ({
  ...review,
  findings: review.findings !== undefined && review.findings.length > 20_000 ? `${review.findings.slice(0, 20_000)}\n\n[cut]` : review.findings,
  comments: review.comments.map(one => (one.text.length > 5_000 ? { ...one, text: `${one.text.slice(0, 5_000)} [cut]` } : one)),
})

const persist = async ($: $, list: RevReview[]) => {
  const repo = await read($, repoRoot)

  if (repo === null) {
    return
  }

  try {
    await $.store.set(storeKey(repo), list.slice(-KEPT).map(forStore))
  } catch (error) {
    $.ui.log(`rev: the reviews were not saved: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// The session found its repository (at start, or at its first commit): its
// stored reviews become the session's.
const adoptRepo = async ($: $, repo: string) => {
  await update($, repoRoot, () => repo)
  const stored = await $.store.get(storeKey(repo))
  // Before 0.1.0 kept every repository in one list: take this one's part of it.
  const legacy = stored === undefined ? await $.store.get('reviews') : undefined
  const list = Array.isArray(stored) ? stored : Array.isArray(legacy) ? legacy : []
  await update($, reviews, () => (list as RevReview[]).filter(one => one.repo === repo))
}

const refreshStatus = async ($: $) => {
  const list = await read($, reviews)
  const running = list.filter(one => one.status === 'running').length
  const queued = list.filter(one => one.status === 'queued').length
  const failing = list.filter(isFailing).length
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
  await persist($, list)
  await refreshStatus($)

  return list
}

const editOne = async ($: $, id: number, change: (review: RevReview) => RevReview) =>
  (await editAll($, list => list.map(one => (one.id === id ? change(one) : one)))).find(
    one => one.id === id,
  )

const isFailing = (review: RevReview) =>
  review.status === 'done' && review.verdict !== 'pass' && !review.isClosed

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

// A run that was cut short (interrupted, refused, an API error) or said
// nothing is no review.
const settleAnswer = (answer: Answer, resolve: (text: string) => void, reject: (error: Error) => void) => {
  if (answer.reason !== 'answer') {
    reject(new Error(`the reviewer agent stopped (${answer.reason})`))
  } else if (answer.text.trim() === '') {
    reject(new Error('the reviewer agent gave an empty answer'))
  } else {
    resolve(answer.text)
  }
}

const askAgent = async ($: $, repo: string, prompt: string, description: string) => {
  const started = await $.agent.spawn({ subagentType: REVIEWER, prompt, description, cwd: repo })

  if (started.agentId === undefined) {
    throw new Error(started.deny ?? 'the reviewer agent did not start')
  }

  const agentId = started.agentId

  return new Promise<string>((resolve, reject) => {
    const ended = early.get(agentId)

    if (ended !== undefined) {
      early.delete(agentId)
      settleAnswer(ended, resolve, reject)

      return
    }

    waiting.set(agentId, { resolve, reject })
    $.clock.after(20 * 60_000, () => {
      if (waiting.delete(agentId)) {
        reject(new Error('the reviewer agent gave no answer in 20 minutes'))
      }
    })
  })
}

const runReview = async ($: $, job: RevReview) => {
  const short = job.sha.slice(0, 7)

  let done: RevReview | undefined
  try {
    await editOne($, job.id, one => ({ ...one, status: 'running', reviewer: options.reviewer, error: undefined }))
    const context = await commitContext($, job, await guidelinesFor($, job.repo))
    const text =
      options.reviewer === 'agent'
        ? await askAgent($, job.repo, agentCommitPrompt(context), `rev review ${short}`)
        : await askModel($, MODEL_SYSTEM, context)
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
    announce($, done)
    await advanceRefine($)
  }
}

const announce = ($: $, review: RevReview) => {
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
      .filter(commit => !list.some(one => one.sha === commit.sha))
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

// After a shell call that may have committed: queue the commits its new HEAD
// reflog entries authored. A checkout, pull, merge or reset moves HEAD too, and
// brings in no commit of Claude's; the reflog says which entry is which.
const collect = async ($: $, repo: string, since: number | undefined) => {
  const length = await reflogLength($, repo)

  if (length === undefined) {
    return
  }

  // With no count from before, only a young repository's first commits are
  // taken: past that, the entries could be anyone's history.
  const fresh = since === undefined ? (length <= 5 ? length : 0) : length - since

  if (fresh <= 0) {
    return
  }

  const log = await git($, repo, ['log', '-g', `-n${Math.min(fresh, 20)}`, '--format=%H%x1f%gs%x1f%s', 'HEAD'])
  const seen = new Set<string>()
  const commits = (log ?? '')
    .split('\n')
    .map(line => line.split('\x1f').map(part => part.trim()))
    .filter(([sha = '', entry = '']) => sha !== '' && isAuthored(entry))
    .map(([sha = '', , subject = '']) => ({ sha, subject }))
    .filter(commit => !seen.has(commit.sha) && seen.add(commit.sha) !== undefined)
    .reverse()
    .slice(-5)

  if (commits.length > 0) {
    await enqueue($, repo, commits)
  }
}

// Refine: fix, review the fix, fix again, until a round passes

// Moves the run from one state to the next only if it still stands where the
// caller saw it.
const moveRefine = async ($: $, from: (refine: RevRefine) => boolean, to: RevRefine | null) => {
  const held = await $.state.get(REFINE)

  if (held.value === undefined || held.value === null || !from(held.value)) {
    return false
  }

  const { isSet } = await $.state.set(REFINE, to, { ifVersion: held.version })
  if (isSet) {
    await refreshStatus($)
  }

  return isSet
}

// Hands the round's fix prompt to the session. Never awaited by a hook: the
// prompt waits for the session to go idle, which a hook holds up.
const submitRound = async ($: $, review: RevReview, refine: RevRefine) => {
  const isThisRound = (now: RevRefine) => now.rootId === refine.rootId && now.round === refine.round && now.phase === 'submitting'
  await editOne($, review.id, one => ({ ...one, isReminded: true }))
  const sent = await $.prompt.submit({ text: fixPrompt(review, true) })

  if (sent.drop !== undefined) {
    if (await moveRefine($, isThisRound, null)) {
      $.ui.toast(`rev refine #${refine.rootId} stopped: the fix prompt was not taken (${sent.drop})`)
    }

    return
  }

  await moveRefine($, isThisRound, { ...refine, phase: 'fixing' })
}

// Starts a refine run on a failing review; false when one is already going.
const startRefine = async ($: $, review: RevReview) => {
  const held = await $.state.get(REFINE)

  if (held.value !== undefined && held.value !== null) {
    return false
  }

  const refine: RevRefine = { rootId: review.id, round: 1, max: options.refineMax, phase: 'submitting' }
  const { isSet } = await $.state.set(REFINE, refine, { ifVersion: held.version })

  if (isSet) {
    await refreshStatus($)
    settleQuietly($, submitRound($, review, refine), 'refine could not start')
  }

  return isSet
}

const stopRefine = async ($: $) => {
  const refine = await read($, refining)

  return refine !== null && (await moveRefine($, now => now.rootId === refine.rootId, null))
    ? refine
    : undefined
}

const advanceRefine = async ($: $) => {
  const held = await $.state.get(REFINE)
  const refine = held.value

  if (refine === undefined || refine === null || refine.phase !== 'reviewing') {
    return
  }

  const list = await read($, reviews)
  const round = list.filter(one => one.refineOf === refine.rootId && one.refineRound === refine.round)

  if (round.some(one => one.status === 'queued' || one.status === 'running')) {
    return
  }

  const broken = round.find(one => one.status === 'error')
  const failing = round.filter(one => one.verdict !== 'pass').at(-1)
  const next: RevRefine | null =
    round.length > 0 && broken === undefined && failing !== undefined && refine.round < refine.max
      ? { ...refine, round: refine.round + 1, phase: 'submitting' }
      : null
  const { isSet } = await $.state.set(REFINE, next, { ifVersion: held.version })

  if (!isSet) {
    return
  }

  await refreshStatus($)

  if (round.length === 0) {
    $.ui.toast(`rev refine #${refine.rootId} stopped: round ${refine.round} made no commit`)
  } else if (broken !== undefined) {
    $.ui.toast(`rev refine #${refine.rootId} stopped: review #${broken.id} failed to run`)
  } else if (failing === undefined) {
    const chain = new Set([refine.rootId, ...list.filter(one => one.refineOf === refine.rootId).map(one => one.id)])
    await editAll($, all => all.map(one => (chain.has(one.id) && one.verdict !== 'pass' ? { ...one, isClosed: true } : one)))
    $.ui.toast(`rev refine #${refine.rootId} passed after ${refine.round} round${refine.round === 1 ? '' : 's'}`)
  } else if (next === null) {
    $.ui.toast(`rev refine #${refine.rootId} stopped after ${refine.max} rounds; #${failing.id} still fails`)
  } else {
    settleQuietly($, submitRound($, failing, next), 'the next refine round could not start')
  }
}

// Acting on a review

// Not awaited by a hook either, for the reason submitRound gives.
const fix = async ($: $, review: RevReview) => {
  await editOne($, review.id, one => ({ ...one, isReminded: true }))
  const sent = await $.prompt.submit({ text: fixPrompt(review, false) })

  if (sent.drop !== undefined) {
    $.ui.toast(`rev #${review.id}: the fix prompt was not taken (${sent.drop})`)
  }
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
    const context = await commitContext($, withComment, await guidelinesFor($, review.repo))
    const answer =
      options.reviewer === 'agent'
        ? await askAgent($, review.repo, disputePrompt(withComment, context), `rev dispute #${review.id}`)
        : await askModel($, MODEL_SYSTEM, disputePrompt(withComment, context))
    const { isPassing, reply } = parseDispute(answer)
    const now = await $.clock.now()
    // A rerun meanwhile replaced the findings disputed: the answer is kept as a
    // comment, and the verdict is the rerun's.
    const isSameReview = (one: RevReview) => one.status === 'done' && one.findings === withComment.findings
    const after = await editOne($, review.id, one => ({
      ...one,
      comments: [...one.comments, { at: now, by: 'reviewer', text: reply }],
      verdict: isPassing && isSameReview(one) ? 'pass' : one.verdict,
    }))
    $.ui.toast(`rev #${review.id}: the reviewer answered${after?.verdict === 'pass' && isPassing ? '; the review now passes' : ''}`)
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

// The review an id names, else the one selected, else the newest failing.
const target = async ($: $, id: number | undefined) => {
  const list = await read($, reviews)

  if (id !== undefined) {
    return list.find(one => one.id === id)
  }

  const chosen = await read($, selected)

  return list.find(one => one.id === chosen) ?? list.filter(isFailing).at(-1)
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const register: Register = (on, rawOptions) => {
  options = readOptions(rawOptions as Record<string, unknown>)

  // The session

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'rev',
      description: 'Code review of the commits Claude makes: open the pane, or fix, refine, dispute, close, rerun, pause',
      argumentHint: '[list] [show|fix|refine|close|reopen|rerun <id>] [dispute <id> <text>] [stop|pause|resume]',
    })

    try {
      await $.agent.register({
        name: 'reviewer',
        description: 'rev\'s read-only code reviewer. Spawned by the rev mod only.',
        prompt: AGENT_SYSTEM,
        // Read-only by construction: the engine raises this agent's calls under
        // the mod's own origin, so no hook of the mod could gate a shell.
        tools: ['Read', 'Grep', 'Glob'],
        model: options.model,
        effort: options.effort,
        maxTurns: 40,
      })
    } catch (error) {
      $.ui.log(`rev: the reviewer agent type was not registered: ${errorText(error)}`)
    }

    const repo = await findRepo($)
    const held = await $.state.get({ plugin: 'rev', key: 'reviews' })

    // A reload keeps the session's state; a new session, or a repository the
    // state is not of, starts from what is stored.
    if (held.version === 0 || (await read($, repoRoot)) !== repo) {
      if (repo === null) {
        await update($, repoRoot, () => null)
        await update($, reviews, () => [])
      } else {
        await adoptRepo($, repo)
      }

      const paused = await $.store.get('isPaused')
      await update($, isPaused, () => paused === true)
    }

    // State an earlier version of this mod left holds other repositories' too.
    await update($, reviews, list => list.filter(one => one.repo === repo))

    // What a reload cut off: a dispute's answer, a fix prompt not yet taken,
    // a review halfway through.
    await update($, disputing, () => null)
    if (await moveRefine($, now => now.phase === 'submitting', null)) {
      $.ui.log('rev: a refine run waiting to send its fix prompt was stopped by a reload.')
    }

    await editAll($, list => list.map(one => (one.status === 'running' ? { ...one, status: 'queued' } : one)))
    kick($)

    return next(e)
  })

  // Claude's commits: a shell call that may commit is watched across its run,
  // and the commits it authored are queued for review. The reviewer subagent's
  // own calls never reach this hook: the engine raises them under this mod's
  // origin.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const command = 'command' in e && typeof e.command === 'string' ? e.command : undefined

    if ((tool !== 'Bash' && tool !== 'PowerShell') || command === undefined || !mayCommit(command) || (await read($, isPaused))) {
      return next(e)
    }

    const repo = (await read($, repoRoot)) ?? (await findRepo($))
    const since = repo === null ? undefined : await reflogLength($, repo)
    const ran = await next(e)
    const found = repo ?? (await findRepo($))

    if (found === null) {
      return ran
    }

    if ((await read($, repoRoot)) === null) {
      await adoptRepo($, found)
    }

    if ('run_in_background' in e && e.run_in_background === true) {
      pending = pending ?? { repo: found, since }
    } else {
      await collect($, found, since)
    }

    return ran
  }).catch(($, e, next) => next(e))

  // The model never sees the reviewer type; only this mod spawns it.
  on('agent.offer', { agent: REVIEWER }, () => ({ isOffered: false }))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      const answer: Answer = { text: e.answer, reason: e.isAborted ? 'aborted' : e.reason }
      const waiter = waiting.get(e.agentId)

      if (waiter !== undefined) {
        waiting.delete(e.agentId)
        settleAnswer(answer, waiter.resolve, waiter.reject)
      } else {
        early.set(e.agentId, answer)
        for (const old of early.keys()) {
          if (early.size <= 20) {
            break
          }
          early.delete(old)
        }
      }

      return next(e)
    }

    if (pending !== undefined) {
      const { repo, since } = pending
      pending = undefined
      await collect($, repo, since)
    }

    // The fix turn ended: its commits make up the round, unless the person
    // interrupted it. What comes next may submit a prompt, so it runs past
    // this hook.
    const refine = await read($, refining)
    if (refine !== null && refine.phase === 'fixing') {
      const isFixTurn = (now: RevRefine) => now.rootId === refine.rootId && now.round === refine.round && now.phase === 'fixing'

      if (e.isAborted) {
        if (await moveRefine($, isFixTurn, null)) {
          $.ui.toast(`rev refine #${refine.rootId} stopped: its fix turn was interrupted`)
        }
      } else if (await moveRefine($, isFixTurn, { ...refine, phase: 'reviewing' })) {
        $.clock.after(1, () => {
          settleQuietly($, advanceRefine($), 'refine stopped')
        })
      }
    }

    return next(e)
  })

  // Failed reviews nobody addressed ride along with the person's next prompt,
  // whatever surface they type it on.
  on('prompt.submit', async ($, e, next) => {
    const kind = e.origin.kind
    const isPerson = kind === 'composer' || kind === 'sdk' || kind === 'bridge'

    if (!options.remind || !isPerson || e.command !== undefined) {
      return next(e)
    }

    const refine = await read($, refining)
    const due = (await read($, reviews)).filter(
      one => isFailing(one) && !one.isReminded && (refine === null || one.refineOf !== refine.rootId),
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

    if (verb === 'stop' || (verb === 'refine' && words === 'stop')) {
      const stopped = await stopRefine($)

      return { text: stopped === undefined ? 'rev: no refine run is going.' : `rev: refine #${stopped.rootId} stopped.` }
    }

    if (verb === 'list') {
      const mine = (await read($, reviews)).slice(-15).reverse()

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

    const isBusy = review.status === 'queued' || review.status === 'running'

    switch (verb) {
      case 'show':
        await update($, selected, () => review.id)
        settleQuietly($, $.ui.open({ id: PANE, title: 'rev', focus: true }), 'the pane did not open')

        return { text: describe(review) }
      case 'fix':
        if (!isFailing(review)) {
          return { text: `rev: review #${review.id} is not an open failing review.` }
        }

        settleQuietly($, fix($, review), 'the findings could not be sent')

        return { text: `rev: sent review #${review.id}'s findings to Claude.` }
      case 'refine':
        if (!isFailing(review)) {
          return { text: `rev: review #${review.id} is not an open failing review.` }
        }

        if (!(await startRefine($, review))) {
          return { text: 'rev: a refine run is already going (/rev stop ends it).' }
        }

        return { text: `rev: refining review #${review.id}, up to ${options.refineMax} rounds.` }
      case 'close':
      case 'reopen':
        await setClosed($, review, verb === 'close')

        return { text: `rev: review #${review.id} ${verb === 'close' ? 'closed' : 'reopened'}.` }
      case 'rerun':
        if (isBusy) {
          return { text: `rev: review #${review.id} is already ${review.status}.` }
        }

        await rerun($, review)

        return { text: `rev: review #${review.id} queued again.` }
      case 'dispute':
        if (words === '') {
          return { text: 'rev: say what you dispute: /rev dispute <id> <why the finding is wrong>' }
        }

        if (review.status !== 'done') {
          return { text: `rev: review #${review.id} has no findings to dispute.` }
        }

        if ((await read($, disputing)) !== null) {
          return { text: 'rev: the reviewer is still answering another dispute.' }
        }

        $.clock.after(1, () => {
          settleQuietly($, dispute($, review, words), 'the dispute stopped')
        })

        return { text: `rev: review #${review.id} disputed; the reviewer is re-assessing.` }
      default:
        return { text: `rev: unknown action "${verb}". Try /rev, or /rev list|show|fix|refine|stop|close|reopen|rerun|dispute|pause|resume.` }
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
      .filter(one => closedShown || !one.isClosed)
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

    const refineLine = refine !== null && (
      <Box flexDirection="row" gap={1}>
        <Text color="warning">
          Refining #{refine.rootId}: round {refine.round} of {refine.max} ({refine.phase})
        </Text>
        <Button key="stop" hotkey="s" label="Stop" onPress={() => stopRefine($)} />
      </Box>
    )

    if (current === undefined) {
      return (
        <Box flexDirection="column">
          {header}
          {refineLine}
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
    const canFix = isFailing(current)
    const canDispute = current.status === 'done' && !current.isClosed && busy === null

    return (
      <Box flexDirection="column">
        {header}
        {refineLine}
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
          {canFix && <Button key="fix" hotkey="f" variant="primary" label="Fix" onPress={() => settleQuietly($, fix($, current), 'the findings could not be sent')} />}
          {canFix && refine === null && (
            <Button key="refine" hotkey="r" label="Refine" onPress={() => settleQuietly($, startRefine($, current), 'refine could not start')} />
          )}
          {canDispute && (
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
