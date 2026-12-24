# Implemented Feature Review

Use this workflow whenever the user asks Flutter Rules to review an implemented feature. A review produces evidence and report artifacts.

## Review boundary

- Treat the review as read-only except for `.flutter-rules/reviews/` artifacts and the temporary worktree described under "Gather evidence".
- Do not fix findings, add dependencies, reorganize code, or edit project configuration during the review. Fixes between the rounds of a loop follow "Repeated review and fix loops" below.
- Check whether `.flutter-rules/reviews/` is ignored. If it is not, disclose that the artifacts are untracked and ask before editing `.gitignore`.

## Determine the scope

Use the first reliable source below:

1. A user-supplied commit range, comparison branch, or file list.
2. On a feature branch, everything since the merge-base with the detected default branch: committed work together with staged, unstaged, and relevant untracked feature work.
3. On the default branch, the staged, unstaged, and relevant untracked feature work.

If the baseline or feature boundary is still ambiguous, ask the user before reviewing. Record the baseline, target, included files, and limitations in the report.

Inspect directly changed files and only the affected dependency, public API, routing, DI, persistence, localization, state-management, UI, and test surfaces. Do not turn a feature review into an audit or retrofit of untouched legacy code.

## Gather evidence

- Read the implementation and acceptance criteria before judging it.
- Read only Flutter Rules references relevant to the changed and affected surfaces.
- Run appropriate project validation when available, including `flutter analyze` and focused tests. Record every check as `passed`, `failed`, `blocked`, or `not-run`; never imply an unexecuted check passed.
- When the reviewed range changes Dart tests, run the policy validator from `references/testing.md` and record it as a validation. Exit code 2 means that nothing was validated, so record it as `not-run`, not `passed`. The validator reads the files in the checkout where it runs, so match it to the target:
  - Current worktree: use `--base <baseline>`.
  - Explicit file list: pass each test with `--file <path>`.
  - Earlier commit or a branch that is not checked out: create a temporary detached `git worktree` at the target, outside the project, run the validator there with `--base <baseline>`, then remove that worktree. If you cannot create one, record the check as `not-run`.
- Separate confirmed findings, findings that need verification, passed checks, and unverified areas. Mark findings that predate the feature with `provenance: affected-pre-existing` when the current change materially exposes or affects them.
- A confirmed finding requires exact project-relative file and line evidence. When its impact depends on a specific entry path or runtime flow, also require acceptance criteria, product evidence, or reproducible runtime evidence. Mark an incomplete concern `needs-verification` instead of asserting it as a defect.
- A finding that depends on an unsupported or unverified entry path, such as a technically addressable route that is not a product-supported deep link (see `references/navigation.md`), is `needs-verification`, not `confirmed`.
- Redact tokens, credentials, personal data, and secret values from excerpts. A path and line range are sufficient when a safe excerpt cannot be included.
- Report only actionable issues introduced by or materially exposed by the reviewed feature. Do not report personal style preferences as defects.

## Classification

Keep these dimensions independent:

| Dimension | Values | Meaning |
| --- | --- | --- |
| Severity | `critical`, `high`, `medium`, `low` | Impact if the issue occurs |
| Risk tier | `R1`, `R2`, `R3`, `R4` | Release urgency, from blocker to optional follow-up |
| Confidence | `high`, `medium`, `low` | Strength of the available evidence |
| Effort | `XS`, `S`, `M`, `L`, `XL` | Relative remediation scope, not a time estimate |

Size effort by scope: `XS` is one small local edit, `S` is one function or file, `M` is several files in one module, `L` crosses modules, and `XL` is an architecture-level refactor.

Use `critical` only for outcomes such as exploitable security compromise, unrecoverable data loss, authentication bypass, or application-wide failure. Architecture, style, and documentation issues are not critical unless their demonstrated impact warrants it.

Do not assign `medium` or `high` severity to hypothetical navigation behavior without acceptance criteria, product evidence, or reproducible runtime evidence.

## Remediation guidance

- Choose the least behavior-changing remediation by default when options differ in navigation history or animation; navigation API choice follows `references/navigation.md`.
- Before recommending a material navigation-history or animation change, explain the trade-off and require explicit user direction.

## Repeated review and fix loops

- Run a review, fix and review-again loop only when the user asks for it. That request authorizes remediation between rounds.
- Before the first round, propose a round limit and a list of accepted limitations (each with a reason), save them to `.flutter-rules/reviews/<YYYYMMDDTHHMMSSZ>-<feature-slug>-loop.md`, and get the user's approval.
- When the request already says when to stop, such as "loop until clean", record that in the loop file instead of asking for a round limit. Ask before the first round only if you propose accepted limitations. Stop and ask when a finding returns after it was fixed.
- Give that loop file to every reviewer. Add to it only with the user's approval.
- Use a fresh reviewer each round: a subagent or new session that has not seen earlier rounds and receives only the review scope and the loop file. If the host cannot start one, say so before the first round and record it as a review limitation.
- Treat each round as a full review with its own report directory. Render intermediate rounds with `--no-open` and open only the final report.
- Between rounds, fix only `confirmed` findings, following the workflow in `SKILL.md`. Leave `needs-verification` findings for the user.
- Stop when a round reports no confirmed findings or the round limit, if there is one, is reached.
- In the final report, add each accepted limitation to `metadata.limitations` with the prefix `Accepted limitation (unfixed):`, record the round number there, and list what the last round did not cover in `unverifiedAreas`.

## Report data

Read `schemas/review-report.schema.json` and create a conforming JSON document. Set `metadata.rulesVersion` to `metadata.version` from this skill's `SKILL.md` frontmatter, and `metadata.generatedAt` to the current UTC time ending in `Z`. Each finding must include:

- A stable ID, concise title, status, provenance, severity, risk tier, confidence, and effort.
- Affected modules and project-relative files.
- The relevant implementation changes and user or production impact.
- Exact evidence, including safe excerpts where useful.
- The Flutter Rule, requirement, correctness, security, or testing basis.
- Concrete remediation and verification guidance.

The renderer computes counts and ordering; do not add duplicate summary totals.

## Generate and present artifacts

1. Create a collision-safe directory named `.flutter-rules/reviews/<YYYYMMDDTHHMMSSZ>-<feature-slug>/` in the reviewed project. Use UTC and add a numeric suffix if the path already exists.
2. Save the source data as `review.json`.
3. Resolve `<skill-root>` to this skill's installed directory and run:

   ```text
   node "<skill-root>/scripts/render-review-report.mjs" <review.json> --output <review.html>
   ```

   The renderer opens the report by default. Use `--no-open` only for headless environments, intermediate loop rounds, or when the user asks not to open it.
4. Treat a browser-launch failure as non-fatal and give the user the absolute HTML path.
5. Report both artifact paths, summarize the highest-risk findings, disclose limitations and untracked artifact status, and wait for the user's decisions. Do not begin remediation automatically outside an approved loop.
