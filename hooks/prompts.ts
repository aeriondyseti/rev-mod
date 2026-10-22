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
You are given the commit message, its file stats and its diff. Your working
directory is the repository: read the code around the change with Read, Grep
and Glob (callers, callees, the types and tests it touches) to confirm a
suspicion before reporting it, and to find what the diff alone hides. You
cannot run commands or edit files, and you do not need to.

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

export const agentCommitPrompt = (context: string) =>
  `${context}
Read whatever surrounding code you need to confirm each finding. The files on
disk are the working tree as it is now, which may have moved past this commit.`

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

// A verdict line however a model dresses it: `VERDICT: FAIL`, `**VERDICT**: PASS`,
// `VERDICT: **PASS**`, `## Verdict - FAIL`, with anything after the word.
const VERDICT_LINE = /^[ \t]*(?:#+[ \t]*)?[*_]*VERDICT[*_]*[ \t]*[:\-–—]?[ \t]*[*_]*(PASS|FAIL)\b.*$/im

// The same, standing alone on its line: what flips a disputed review to PASS,
// so "VERDICT: PASS is not warranted" does not.
const PASS_LINE = /^[ \t]*(?:#+[ \t]*)?[*_]*VERDICT[*_]*[ \t]*[:\-–—]?[ \t]*[*_]*PASS[*_.]*[ \t]*$/im

export const parseVerdict = (text: string) => {
  const match = VERDICT_LINE.exec(text)
  const verdict = match?.[1] ? (match[1].toUpperCase() === 'PASS' ? 'pass' : 'fail') : 'unclear'
  const findings = text.replace(VERDICT_LINE, '').trim()

  return { verdict, findings } as const
}

// The reviewer's answer to a dispute: its text, and whether it now passes.
export const parseDispute = (text: string) => ({
  isPassing: PASS_LINE.test(text),
  reply: text.replace(PASS_LINE, '').trim(),
})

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
