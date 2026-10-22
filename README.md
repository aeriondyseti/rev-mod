# rev

Continuous code review of the commits Claude makes, built into Claude Code as a
mod. It is a native take on the core of [roborev](https://github.com/roborev-dev/roborev):
every commit Claude makes is reviewed in the background, the results live in a
pane beside the chat, and the failing ones can be handed straight back to Claude
to fix.

## What it does

- **Reviews each commit Claude makes.** When a Bash or PowerShell call by Claude
  (or one of its subagents) runs `git commit`, `merge`, `cherry-pick`, `revert`,
  `am` or `pull`, rev compares HEAD before and after and queues every new
  non-merge commit (up to five per call). Commits you make yourself are left alone.
- **Two reviewers, chosen in `/config`.**
  - `model` (default): one model call per commit with the commit message, file
    stats, diff and your guidelines. Quiet and cheap; it sees only the diff.
  - `agent`: a read-only subagent (`rev:reviewer`) that inspects the commit with
    `git show`/`log`/`blame` and reads the surrounding code with Read, Grep and
    Glob. It is held read-only by a hook: any other tool or shell command is
    refused, whatever its model tries.
- **A review pane** (the roborev TUI): the queue with PASS / FAIL / queued /
  reviewing, and the selected review's findings rendered as markdown.
- **Status line and toasts**: `rev: reviewing · 2 failing · refine 1/3`, and a
  toast as each review finishes.
- **Fix**: sends the findings to Claude as a prompt; the fix commit is reviewed
  in turn.
- **Refine**: fix → review the fix → fix again, until a round passes (the whole
  chain is then closed) or the round limit is hit, or a fix turn makes no commit.
- **Dispute** (roborev's rebuttal): tell the reviewer why a finding is wrong; it
  re-assesses against the code and, if nothing high or medium still stands,
  flips the review to PASS. The thread is kept on the review.
- **Close / Reopen / Rerun**, and **Pause / Resume** for auto-review.
- **Reminders**: a failed review nobody has addressed rides along, once, with
  your next prompt, so Claude knows about it (roborev's agent hook).

Reviews persist across sessions (per repository, the last 300).

## Using it

`/rev` opens the pane. With the pane focused (click it, or `ctrl+x tab`):

| Key | Action |
| --- | --- |
| `f` | Fix: hand the findings to Claude |
| `r` | Refine: fix and re-review until it passes |
| `d` | Dispute…: puts `/rev dispute <id> ` in the prompt for your reason |
| `u` | Rerun the review |
| `c` | Close / Reopen |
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
| Largest diff (KB) | `200` | diffs past this are cut for the model reviewer |

Per-repository guidelines go in `.claude/review-guidelines.md` or
`REVIEW_GUIDELINES.md` at the repository root; they are added after the global
ones.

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
