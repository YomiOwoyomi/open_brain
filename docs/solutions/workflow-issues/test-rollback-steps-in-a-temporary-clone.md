---
title: Test written rollback steps in a temporary clone
date: 2026-12-28
category: workflow-issues
module: release and rollback
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - A plan or a README gives rollback steps for one part of a change
  - Two parts of a change edit the same file, also when the file is a document
  - A part of a change has more than one commit
tags: [rollback, git-revert, merge-conflict, release-plan, rehearsal]
---

# Test written rollback steps in a temporary clone

## Context

One branch had two features. Each feature had a code part and a document part. Each commit message started with the ID of its part, so that each part could be reverted alone.

The rollback steps in the plan looked correct, but they were wrong two times:

- The first steps did not work with one branch and one pull request. A review found this before the build.
- The corrected steps said that the document part of the first feature could be reverted alone. That was not true. The document part of the second feature had changed the same lines, so the revert gave a merge conflict in `README.md` and `CHANGELOG.md`.

Several reviews read the second error and did not find it. A test in a temporary clone found it in a few seconds.

## Guidance

Do the rollback in a temporary clone before the merge. Do it again after each new commit on the branch.

1. Clone the repository to a temporary folder.
2. Revert the parts in the written order. In each part, revert the newest commit first.
3. If all parts are reverted, compare the result with the base commit. There must be no difference.
4. If only some parts are reverted, run the type check and the related tests on the result.
5. Delete the clone.

If a step gives a conflict, correct the written steps. Do not only correct the conflict.

## Why This Matters

A person uses rollback steps when something is already wrong. A merge conflict at that time costs the most.

Separate commits do not make two parts independent. Two parts are independent only if they do not change the same or adjacent lines. Documents break this rule easily, because each feature adds text to the same lists and tables.

## When to Apply

- Before the merge of a branch that has rollback steps for its parts.
- Not necessary if the only rollback is the revert of the full merge commit.

## Examples

This script reverts the parts in the given order, and shows each conflict. Run it in Bash, in the repository, with all work committed. The first value is the base commit. The other values are the IDs at the start of the commit messages.

```bash
rehearse() {
  local base work part commit
  base=$(git rev-parse "$1") || return 1
  shift
  work=$(mktemp -d)
  git clone -q . "$work" || return 1
  (
    cd "$work" || exit 1
    git config user.name rehearsal
    git config user.email rehearsal@example.com
    for part in "$@"; do
      # git log gives the newest commit first.
      for commit in $(git log --format=%h --grep="^$part:" "$base..origin/HEAD"); do
        git revert --no-edit "$commit" >/dev/null 2>&1 || { echo "$part $commit: conflict"; git revert --abort; }
      done
    done
    git diff --quiet "$base" && echo "same as the base commit" || echo "different from the base commit"
  )
  rm -rf "$work"
}

rehearse main L2 L1 N2 N1   # all parts: the result must be "same as the base commit"
rehearse main N2            # one part alone: shows if it has a conflict
```

The script does not run the tests. For a rollback of some parts only, run them in the clone before you delete it.

## Related

- "Roll back to an earlier version" in the [README](../../../README.md)
