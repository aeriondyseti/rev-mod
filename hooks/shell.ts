// What a shell command does to the repository, read from its text.

// A command that may leave new commits behind HEAD. `rebase` is left out on
// purpose: it rewrites commits that were already reviewed.
const COMMITS = /\bgit\b[^\n]*?\b(commit|merge|cherry-pick|revert|am|pull)\b/

export const mayCommit = (command: string) => COMMITS.test(command)
