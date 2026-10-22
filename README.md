# rev

Continuous code review of the commits Claude makes, built into Claude Code as a
mod. It is a native take on the core of [roborev](https://github.com/roborev-dev/roborev):
every commit Claude makes is reviewed in the background, the results live in a
pane beside the chat, and the failing ones can be handed straight back to Claude
to fix.

## What it does

- **Reviews each commit Claude makes.** When a Bash or PowerShell call by Claude
  (or one of its subagents) runs `git commit`, `cherry-pick`, `revert` or `am`
  in the session's repository, rev reads the HEAD reflog entries the call added
  and queues the commits they authored (up to five per call), amends included.
  Branch switches, pulls, merges, rebases and resets in the same call are not
  Claude's commits and are skipped, and so are commits you make yourself between
  Claude's shell calls.
- **Two reviewers, chosen in `/config`.**
  - `model` (default): one model call per commit with the commit message, file
    stats, diff and your guidelines. Quiet and cheap; it sees only the diff.
  - `agent`: a subagent (`rev:reviewer`) given the same commit, diff and
    guidelines, which then reads the code around the change (callers, types,
    tests) with Read, Grep and Glob before reporting. Those are the only tools it
    has, so it is read-only by construction and never asks for permission. It
    catches what a diff alone hides (a new function relying on a helper that
    mutates its input, say), at the cost of a few more seconds and tokens.
- **A review pane** (the roborev TUI): the queue with PASS / FAIL / queued /
  reviewing, and the selected review's findings rendered as markdown.
- **Status line and toasts**: `rev: reviewing · 2 failing · refine 1/3`, and a
  toast as each review finishes.
- **Fix**: sends the findings to Claude as a prompt; the fix commit is reviewed
  in turn.
- **Refine**: fix → review the fix → fix again, until a round passes (the whole
  chain is then closed), the round limit is hit, a fix turn makes no commit or
  is interrupted, or you stop it (`/rev stop`, or Stop in the pane).
- **Dispute** (roborev's rebuttal): tell the reviewer why a finding is wrong; it
  re-assesses against the code and, if nothing high or medium still stands,
  flips the review to PASS. The thread is kept on the review.
- **Close / Reopen / Rerun**, and **Pause / Resume** for auto-review.
- **Reminders**: a failed review nobody has addressed rides along, once, with
  your next prompt (typed in the terminal, the desktop app, the IDE or on
  mobile), so Claude knows about it (roborev's agent hook).

Reviews persist across sessions, per repository (the last 300 of each).

## Using it

`/rev` opens the pane. With the pane focused (click it, or `ctrl+x tab`):

| Key | Action |
| --- | --- |
| `f` | Fix: hand the findings to Claude |
| `r` | Refine: fix and re-review until it passes |
| `d` | Dispute…: puts `/rev dispute <id> ` in the prompt for your reason |
| `u` | Rerun the review |
| `c` | Close / Reopen |
| `s` | Stop the refine run |
| `p` | Pause / Resume auto-review |
| `h` | Show / hide closed reviews |

Rows are buttons: select one to show its findings.

Commands (the `<id>` is optional where it says so: the selected review, else the
newest failing one):

```
/rev                         open the pane
/rev list                    the last 15 reviews as text
/rev show [id]               a review's findings as text (and in the pane)
/rev fix [id]                send the findings to Claude
/rev refine [id]             fix and re-review until it passes
/rev stop                    stop the refine run
/rev dispute <id> <reason>   ask the reviewer to re-assess
/rev close|reopen|rerun [id]
/rev pause | /rev resume
```

## Settings (`/config`)

| Setting | Default | |
| --- | --- | --- |
| Reviewer | `model` | `model` or `agent` |
| Reviewer model | `sonnet` | an alias or a full model id |
| Reviewer effort | `medium` | `low` … `max` |
| Review guidelines | empty | applied to every repository |
| Refine rounds | `3` | |
| Remind Claude of failed reviews | on | |
| Open the pane on new reviews | on | |
| Largest diff (KB) | `200` | diffs past this are cut before the reviewer reads them |

Per-repository guidelines go in `.claude/review-guidelines.md` or
`REVIEW_GUIDELINES.md` at the repository root; they are added after the global
ones.

## Known limits

- Only the session's own repository is watched: a commit Claude makes in
  another repository (`git -C elsewhere commit`, a nested repo, a subagent's
  isolated worktree) is not reviewed.
- A commit you make yourself *while* one of Claude's committing shell calls
  runs lands in the same reflog window and is reviewed as Claude's.
- A shell call Claude runs in the background is checked when the turn ends;
  a commit it makes after that is missed.
- Two sessions in the same repository each keep their own list and the last
  one to save wins.

## Not carried over from roborev

The daemon, the post-commit git hook (rev watches Claude's own shell calls
instead), `compact`, `analyze`, history search and export, PostgreSQL sync, CI
panels, the kata/beads integrations and the browser UI.

## Development

```
claude plugin validate .
claude plugin test .
claude --plugin-dir .        # a session with the mod loaded
```

`hooks/register.tsx` is the hooks module, `hooks/prompts.ts` the reviewer's
prompts and parsing, `hooks/shell.ts` what a shell command does to the
repository, `types/index.d.ts` the state contract, and `tests/` the tests run by
`claude plugin test`.

## License

MIT
