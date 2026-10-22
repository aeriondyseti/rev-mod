// What a shell command does to the repository, read from its text.

// A command that may leave new commits behind HEAD. `rebase` is left out on
// purpose: it rewrites commits that were already reviewed.
const COMMITS = /\bgit\b[^\n]*?\b(commit|merge|cherry-pick|revert|am|pull)\b/

export const mayCommit = (command: string) => COMMITS.test(command)

const READ_ONLY_GIT =
  /^git(\s+-C\s+\S+|\s+--no-pager|\s+-c\s+\S+)*\s+(show|diff|log|blame|grep|ls-files|ls-tree|rev-parse|rev-list|status|cat-file|merge-base|describe|shortlog|name-rev)\b/
const READ_ONLY_FILTER = /^(head|tail|wc|sort|uniq|cut|grep)\b/

// Whether the reviewer subagent may run this command: read-only git, piped at
// most through text filters, and nothing that redirects, chains or substitutes.
export const isReadOnlyGit = (command: string) => {
  if (/[;&><`$\n]|\|\|/.test(command)) {
    return false
  }

  const [first, ...rest] = command.split('|').map(part => part.trim())

  return READ_ONLY_GIT.test(first ?? '') && rest.every(part => READ_ONLY_FILTER.test(part))
}
