import type { RevComment, RevReview } from '../types'

const FORMAT = `Answer in exactly this format:

VERDICT: PASS
or
VERDICT: FAIL

on the first line, alone. FAIL when there is at least one high or medium
finding; PASS otherwise (low findings alone still PASS). Then:

## Findings

A numbered list, most severe first. Each item:
1. **[high|medium|low]** \`path/to/file.ext:line\`: what is wrong, why it
   matters (the concrete input or state that breaks), and the fix.

Write "No issues found." under the heading when there are none. Add a short
"## Notes" section only for something the author should know that is not a
defect. No preamble, no praise, no summary of the change.`

const FOCUS = `Look for, in this order: correctness bugs (wrong logic, off-by-one,
null or undefined, unhandled errors, broken edge cases), security (injection,
secrets, unsafe input handling, auth), data loss or corruption, concurrency and
resource leaks, regressions in behaviour other code relies on, and risky logic
left untested. Report a style or naming point only when the guidelines ask for
it. Every finding must be specific and actionable; do not pad the list, and do
not report what you cannot point to in the change.`

export const MODEL_SYSTEM = `You are a meticulous senior engineer reviewing one git commit for defects.
You are given the commit message, its file stats and its diff; you cannot run
anything, so reason from the diff and say so where context outside it decides.

${FOCUS}

${FORMAT}`

export const AGENT_SYSTEM = `You are a meticulous senior engineer reviewing git commits for defects.
You work read-only: inspect the change with \`git show\`, \`git diff\`,
\`git log\` and \`git blame\`, and read the surrounding code with Read, Grep and
Glob to confirm a suspicion before reporting it. You never edit files, never
commit, and never run anything but read-only git commands.

${FOCUS}

When you are asked to re-assess a disputed finding instead, follow the format
that request gives. Otherwise:

${FORMAT}`

export const commitPrompt = (
  header: string,
  stat: string,
  diff: string,
  guidelines: string,
) =>
  `${guidelinesBlock(guidelines)}<commit>
${header.trim()}
</commit>

<stat>
${stat.trim()}
</stat>

<diff>
${diff}
</diff>

Review this commit.`

export const agentCommitPrompt = (
  sha: string,
  subject: string,
  guidelines: string,
) =>
  `${guidelinesBlock(guidelines)}Review commit ${sha} ("${subject}") in this repository.
Start with \`git show --stat ${sha}\` and \`git show ${sha}\`, then read
whatever surrounding code you need to confirm each finding.`

export const disputePrompt = (review: RevReview, context: string) =>
  `${context}

<review id="${review.id}" verdict="${review.verdict ?? 'unclear'}">
${review.findings ?? ''}
</review>

${threadBlock(review.comments)}
The author disputes the review above (their latest comment). Re-assess the
disputed finding against the code, honestly: withdraw it if the author is
right, uphold it if not, and explain briefly in either case.

Answer in this format:

ASSESSMENT: WITHDRAWN | UPHELD | PARTIAL

on the first line, then your explanation. If, after this, no high or medium
finding of the review still stands, end with a line \`VERDICT: PASS\`.`

export const fixPrompt = (review: RevReview, isRefine: boolean) =>
  `rev reviewed commit ${review.sha.slice(0, 10)} ("${review.subject}") and it failed (review #${review.id}).

${review.findings ?? ''}
${review.comments.length > 0 ? `\n${threadBlock(review.comments)}` : ''}
Address these findings: fix the real issues, and for any finding that is a false
positive, skip it and say why. Run the relevant tests. Then commit the fix as a
new commit (do not amend), with a message that mentions review #${review.id}.${
    isRefine
      ? '\n\nThis is a rev refine round: the fix commit is reviewed again, and the loop goes on until the review passes.'
      : ''
  }`

export const reminderText = (reviews: RevReview[]) =>
  `rev (background code review) has ${reviews.length} failed review${
    reviews.length === 1 ? '' : 's'
  } of commits you made that nobody has addressed yet:
${reviews
  .map(
    review =>
      `- #${review.id} ${review.sha.slice(0, 10)} "${review.subject}": ${countFindings(review.findings)} finding(s)`,
  )
  .join('\n')}
Mention this to the user where it bears on their request. They can run /rev fix <id> to have you address one, or /rev to see the findings.`

export const parseVerdict = (text: string) => {
  const match = /^\s*\**VERDICT:?\**\s*(PASS|FAIL)\b/im.exec(text)
  const verdict = match?.[1] ? (match[1].toLowerCase() as 'pass' | 'fail') : 'unclear'
  const findings = text.replace(/^\s*\**VERDICT:?\**\s*(PASS|FAIL)\b.*$/im, '').trim()

  return { verdict, findings } as const
}

export const countFindings = (findings: string | undefined) =>
  findings === undefined ? 0 : (findings.match(/^\s*\d+\.\s/gm) ?? []).length

const guidelinesBlock = (guidelines: string) =>
  guidelines.trim() === ''
    ? ''
    : `<guidelines>
${guidelines.trim()}
</guidelines>

`

const threadBlock = (comments: RevComment[]) =>
  comments.length === 0
    ? ''
    : `<discussion>
${comments.map(one => `${one.by === 'you' ? 'Author' : 'Reviewer'}: ${one.text}`).join('\n\n')}
</discussion>
`
