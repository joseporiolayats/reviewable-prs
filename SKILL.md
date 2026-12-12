---
name: reviewable-prs
description: >
  Use for small PRs, incremental PRs, one package per PR, reviewable diffs,
  split this PR, smaller diffs, slice the work, one sitting, monorepo PR,
  draft PRs, a common base instead of a stack, or /reviewable-prs. Also use
  before work that would touch more than one package or grow past a single
  review. Do not use for a code review, a commit message, or an intentional
  stack. Cut the change into pull requests a human can review in one sitting:
  one workspace package, one concern, every branch from the same base, and
  the smallest diff that makes that change true. Stack only when a later
  slice cannot pass its own checks without an unmerged parent. Split
  hand-written logic past about 400 lines.
when_to_use: >
  Trigger on: split this into reviewable pull requests; one package per PR;
  one concern per PR; cut every branch from the base; this diff is too big
  to review; ship this in slices; keep the change minimal; incremental
  implementation; open a draft PR per step; do not stack these branches.
license: MIT
---

# Reviewable PRs

A reviewer should be able to say what the pull request does in one sentence, and the pull request should do that whole thing and nothing beside it.

The judgment is yours (what is one concern, what is the sentence). The bookkeeping is `scripts/rp.mjs` (Node 18+, git 2.38+, no install): workspace graph, ownership, size, per-slice state, conflicts, PR bodies. Run `node <skill-dir>/scripts/rp.mjs help`. Use it when it runs; if it cannot run, follow the same rules by hand.

## Slice

A slice is one pull request. It is the right size when all of these hold:

- It lives in **one package**. A package is one workspace member (the project manifest the workspace includes: `pyproject.toml`, `package.json`, `Cargo.toml`, `go.mod`, or the repo's equivalent). If the repo is not a workspace, the repo is the one package, and you still slice by concern. `rp packages` lists the members and their dependency edges. It reads npm and pnpm workspaces, Cargo workspace members (path dependencies, including one written across several lines), `go.work` modules or two or more `go.mod` files, and a uv workspace's `members`. A repository with a single root `go.mod` or `pyproject.toml` and no workspace members is still one package.
- It does **one concern**. A concern is one behavior change, or one behavior-preserving refactor that a later behavior needs. Tests and docs travel with the behavior they exist for. A refactor and a feature are two slices.
- A human can review it in one sitting. The budget is **400 logic lines**: added plus deleted lines in files that are not tests, docs, lockfiles, generated files or snapshots. Tests and docs are reported next to it and do not count toward the cap, but a slice whose tests dwarf its logic (over about 3 times) is probably two concerns. Split past the budget, past a second package, or past a second concern, whichever comes first. Do not split a change that already meets the rules above. `rp done` measures this; do not eyeball it.
- Every changed line is required for that sentence. No drive-by format, rename, comment sweep, or "while I'm here."

Allowed beside the package: tests and docs that exist only for this slice, a lockfile or generated artifact the slice requires, and a one-line root registration the package cannot be used without (workspace member list, plugin registry). List each root file in the slice's `allowRoot` and say so in the body. A second package's behavior is never allowed. A non-generated file has exactly one owning slice. If two slices need to edit the same file, that file is a slice of its own, or one slice owns it and the other waits.

## Base, not a stack

Resolve the base in this order: the branch the user named, else the pull request target they named, else the repository's default branch.

Cut **every** slice branch from that base. Slices from the same base are independent, so they can be built at the same time (see "Parallel slices"). `rp start <id>` does this in its own git worktree:

```bash
git fetch origin
git worktree add -b <branch> <dir> origin/<base>
```

Finish the slice. Do not start the next slice on that branch. Cut the next branch from `origin/<base>` again.

**Stack only** when the approved plan marks `dependsOn` **and** the later slice cannot build or pass its own checks without the earlier unmerged diff. Write the failing check in `dependsBecause`. `rp check` warns when the package graph shows no edge between the two packages, which usually means the stack is not needed. Then branch from the parent and open the pull request against the parent's branch. Prefer the other shape: land the earlier pull request, run `rp sync`, and cut the next branch from the updated base.

Do not stack to keep working while review is pending, to order independent work, or because the slices are about the same feature.

If a shared package must change before a consumer can, the shared package is its own slice from the same base. A consumer that imports the new API fails its checks on the base, so it is the one legitimate stack (`dependsOn` the shared slice), or it waits for the shared slice to merge. Once that parent is merged, `rp start` cuts the child from the updated base rather than from the merged branch. Consumers that do not need the new API are independent slices.

## Before editing

If the work is already on a branch, read the diff and split that. Do not edit further until the plan is approved. Leave the original branch untouched. Run `rp init-plan --source <branch>` to get a draft grouped by package in dependency order, with the root files and generated files that still need an owner. Apply each slice onto its new branch with a path checkout (`git checkout <source> -- <paths>`) or, for a file that holds two concerns, `git restore -p --source <source> -- <file>`. Never rewrite the original branch.

Write the plan as data in `<git-common-dir>/reviewable-prs/plan.json` (outside the working tree, so no slice commits it and every worktree sees it). `references/plan.example.json` shows the shape. One block per slice, in the order a reviewer should read them:

```text
Slice N: <one sentence a reviewer could repeat>
  Package:    <workspace member, or "repo">
  Concern:    <behavior | refactor | docs>
  Paths:      <owned paths>
  Out:        <what you will not touch>
  Verify:     <the narrowest command that proves the sentence, see below>
  Base:       <branch>
  Depends-on: none | Slice M, because <the check that cannot pass>
```

Order: shared package first, then a refactor this behavior needs, then the behavior with its tests, then a separate docs or polish concern.

Then run `rp check` (add `--source <branch>` when splitting). It fails on a missing sentence or verify command, a package that is not a workspace member, paths outside the package, a file owned by two slices, a source file owned by none, a dependency cycle, or a read order that puts a consumer before the package it uses. Paste its output in the plan.

If one slice is enough, the plan is one block. Say that you are not splitting.

Stop. Wait for approval. Approval lets you create local branches and commits. Push and open pull requests only when the user asks, or when the approval explicitly says to publish.

### Choosing `Verify`

- Use the package's own test command, plus the build or typecheck of **everything that consumes the package**. A slice that changes a shared package can break a consumer that its own tests never import. In pnpm and Turborepo, `--filter ...<package>` selects the package and its dependents.
- In an Nx or Turborepo repo prefer the affected commands (`nx affected -t test`, `turbo run test --affected`) over a hand-written path. They compare against the base and need full git history.
- Run it on the slice branch alone, which is what `rp done` does. Never verify on a branch that also contains sibling slices.

## Implement one slice

1. `rp start <id>` creates the branch and worktree from the base and prints the slice contract (sentence, owned paths, out, verify). Follow the repo's branch and commit conventions when it has them.
2. State the smallest complete change that makes the slice's sentence true. Prefer the obvious local edit. Do not add an abstraction for one caller. Do not build for a later slice inside this one.
3. Edit only the owned paths.
4. Commit on this branch only.
5. `rp done <id> --out-of-scope "<thing you noticed but did not fix>"` checks that the tree is clean, every changed file is owned, the logic lines fit the budget, runs the verify command, and records the result as the handoff. It exits non-zero and marks the slice `blocked` with the reasons. Fix the reasons and run it again. A later `rp done` that omits `--out-of-scope` keeps the notes already recorded. Re-read the diff against the base and revert any hunk that does not serve the sentence before you run it. A pure rename is not charged as a full delete plus a full add.

Then take the next approved slice. Do not implement ahead of the slice you are on.

## Parallel slices

Slices cut from one base do not depend on each other, so a coordinator can run them at once. Only do this when the harness can run subagents and the plan has two or more slices with no `dependsOn`.

Coordinator:

1. `rp check` passes. `rp ready` lists the slices that can start.
2. Start one worker per ready slice. Give each worker only: the slice id, a distinct `--owner` name (or `RP_OWNER`) for that worker, the path of `rp.mjs`, and the rule "edit only your owned paths, never touch the plan or another slice's state or claim". Each worker runs `rp start <id> --owner <name>`, which takes an exclusive claim, implements, then `rp done <id> --owner <name>` in its own worktree. A second worker that starts the same slice gets a non-zero exit and does not get a second worktree. Renew a long edit with `rp heartbeat <id> --owner <name>` (the claim expires after 15 minutes without one).
3. Workers write only `state/<id>.json` and `claims/<id>.json` for their slice, so there are no write races. They never push.
4. When every worker has returned, run `rp status`, `rp conflicts` and, for a split, `rp verify-lossless --source <branch>`. A real conflict means two slices own one file: fix the plan, not the code.
5. A `blocked` slice goes back to its worker once. A second block goes to the user with `rp status --json` and `rp handoff <id>`.
6. If a worker exits without `rp done`, run `rp recover --owner <name>`. That releases its claim. A slice with commits becomes `abandoned`; a slice with none returns to `planned`, and `rp ready` lists it again. `rp handoff <id>` prints the contract, the worktree, the problems, the review comments, and the next command. `rp recover` with no `--owner` releases only expired claims. `rp recover --ttl 0` releases every claim, and only when you know no worker is still editing.

Limit workers to what the machine and the repo's tests can carry (3 or 4 is usual). If the harness has no subagents, run the same loop yourself, one slice at a time, using `rp start` and `rp done` so the state is still recorded. The claim still matters: a later agent in the same clone must not start a slice you are editing.

## Shared files

- **Lockfiles and generated files**: never merge them by hand. Each slice commits the regenerated file its manifest change requires. `rp conflicts` reports lockfile-only conflicts as `REGENERATE`: after the first slice lands, regenerate in the next one (`pnpm install --lockfile-only`, `cargo update -w`, and so on) and amend.
- **Root configs and registries**: one slice owns each such file (`allowRoot`). Two slices that both need it means the second one waits for the first to merge.
- **Upstream moved**: slices are cut from the base, so catching up is a rebase onto the new base, not a stack restack. `rp sync` prints which published slices are behind. `rp rebase <id>` rebases that worktree onto the base, or onto its unmerged parent. A conflict stops in the worktree and marks the slice `blocked`. If every conflicted file is a lockfile it prints `REGENERATE`: rebuild the lockfile, `git rebase --continue`, then `rp done <id>`. Do not merge a lockfile by hand.
- **Review feedback**: `rp feedback` reads each published slice's review decision and line comments. `CHANGES_REQUESTED`, or any line comment, marks a published or verified slice `changes-requested`. A comment on a file the slice does not own is printed `OUTSIDE`. `rp handoff <id>` is the prompt for the worker that picks it up: `rp start <id> --owner <name>`, edit only that slice, `rp done <id>`, and `rp publish <id> --execute` only when the user asks to update the pull request. Do not touch a sibling to match. Without GitHub, `rp feedback --fixture <file>` applies the same rules to `{"slices":{"s1":{"decision":"CHANGES_REQUESTED","comments":[{"path":"...","body":"..."}]}}}`.

## Pull request

Publishing is a separate step the user must ask for. `rp publish` is a dry run that prints the exact `git push` and `gh pr create` or `gh pr edit` commands. `rp publish --execute` runs them. Parents are pushed before children. A slice that already has a pull request is updated; a second one is not opened. Each new pull request is a **draft** against the base (against the parent branch only when the slice stacks). After `--execute`, every still-open slice's body is rewritten so the sibling table has the new links and states. `rp refresh` prints those edits; `rp refresh --execute` writes them when a later `rp sync` changed the state. `rp reviewers <id>` prints the CODEOWNERS for the slice's files, last matching rule per file. `publish` passes those owners to `--reviewer` unless you passed `--reviewer` yourself or `--no-reviewers`.

Title: the slice's sentence, in the repo's title convention.

`rp pr-body <id>` writes the body:

- The sentence, the package, and "Slice i of n".
- A review guide: logic, test and docs line counts, the files to read first, and the generated files to skip.
- The verify command, its exit code and the commit it ran on.
- Left out on purpose (the list from `rp done`).
- A table of the sibling slices with their PR links and state, so a reviewer can see the whole change and review in any order.
- `Depends on #<n>` only when this slice stacks.
- A short reviewer checklist.

Labels: `reviewable-slice`, `pkg:<name>`, and a `size/*` bucket. Do not mark the draft ready unless the user asks.

To enforce the same rules on every PR, copy `workflows/reviewable-prs-guard.yml` to `.github/workflows/` and `scripts/rp.mjs` to `.github/reviewable-prs/rp.mjs`. It fails a PR that touches more than one package or goes over the hard limit, labels it, writes a summary, and posts one sticky comment (it updates the comment in place) so the budget warning is on the pull request. The `rp:override` label bypasses the failure for a mechanical change. The same check runs on `merge_group` when the repository uses GitHub's merge queue.

## After merges

`rp sync` fetches, marks merged and closed slices, records the review decision, runs `rp feedback`, prints `rp order`, and lists slices that are behind the base. It does not rebase and it does not edit pull requests. `rp order` is the merge order: parents first, then the plan's order. A row marked `REGENERATE` must rebuild its lockfile after the slice ahead of it lands. For a slice that is behind, run `rp rebase <id>`, then `rp done <id>`. A parent that has merged is no longer a stack base: `rp start` cuts the child from the updated base. Then `rp refresh` so the sibling tables show who merged.

If the repository uses a merge queue (GitHub's merge queue, Mergify, or Aviator MergeQueue), queue slices in the order `rp order` prints. The queue retests each slice against the base plus whatever is ahead of it. It will not regenerate a lockfile. This skill does not enqueue, merge, or approve.

## Hand back

Run `rp status` and `rp handoff`. For each slice, report the branch, the base, whether it stacks, the verify result, the logic/test line counts, the PR link if published, the review decision, and the out-of-scope list. Point at a diff that fails a rule above instead of opening it. Remove finished worktrees with `git worktree remove <dir>` when the user is done.
