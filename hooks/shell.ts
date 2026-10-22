// What a shell command does to the repository, read from its text.

// A command that may make commits. `rebase` and `pull` are left out on
// purpose: they replay or bring in commits rather than author new ones.
const COMMITS = /\bgit\b[^\n]*?\b(commit|cherry-pick|revert|am)\b/

export const mayCommit = (command: string) => COMMITS.test(command)

// A HEAD reflog entry that authored a commit, by its message: `commit: ...`,
// `commit (amend): ...`, `commit (initial): ...`, `cherry-pick: ...`,
// `revert: ...`, `am: ...`. Merges, checkouts, resets, pulls and rebases are not.
const AUTHORED = /^(commit( \((amend|initial)\))?|cherry-pick|revert|am):/

export const isAuthored = (reflogSubject: string) => AUTHORED.test(reflogSubject)
