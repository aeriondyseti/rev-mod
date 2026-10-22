export type RevStatus = 'queued' | 'running' | 'done' | 'error'
export type RevVerdict = 'pass' | 'fail' | 'unclear'
export type RevReviewer = 'model' | 'agent'

export type RevComment = { at: number; by: 'you' | 'reviewer'; text: string }

export type RevReview = {
  id: number
  repo: string
  sha: string
  subject: string
  status: RevStatus
  verdict?: RevVerdict
  findings?: string
  error?: string
  reviewer?: RevReviewer
  comments: RevComment[]
  isClosed: boolean
  isReminded: boolean
  queuedAt: number
  finishedAt?: number
  // The refine run (its root review) and round this review's commit came out of.
  refineOf?: number
  refineRound?: number
}

// submitting: the fix prompt waits for the session to go idle; fixing: the
// fix turn runs, and commits it makes join the round; reviewing: the turn
// ended and the round's reviews decide what comes next.
export type RevRefinePhase = 'submitting' | 'fixing' | 'reviewing'

export type RevRefine = {
  rootId: number
  round: number
  max: number
  phase: RevRefinePhase
}

declare module 'claude-code' {
  interface PluginState {
    rev: {
      reviews: RevReview[]
      selected: number | null
      repo: string | null
      isPaused: boolean
      showClosed: boolean
      refine: RevRefine | null
      reviewerAgents: string[]
      disputing: number | null
    }
  }
}
