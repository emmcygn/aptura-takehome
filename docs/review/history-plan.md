# Git history rewrite plan

Do not run this until the final build and cleanup have merged into `main`, all open PRs are
closed or retargeted, and every contributor has been warned. The commands create a linear set of
snapshot commits: the tree at each selected round is preserved exactly, but intermediate commit
IDs and merge topology are intentionally discarded.

Run from the primary repository worktree where `main` is checked out, not from this cleanup
worktree.

```sh
git fetch --all --prune
git switch main
git pull --ff-only origin main
git status --short
test -z "$(git status --porcelain)"

OLD_MAIN=$(git rev-parse main)
FINAL_TREE=$(git rev-parse main^{tree})
git branch main-before-rewrite "$OLD_MAIN"

C1=$(printf '%s\n' 'foundation: workspace, domain, platform and assessment delivery' | git commit-tree 24831bb^{tree})
C2=$(printf '%s\n' 'round 0: complete expert journey, talent ranking and application redesign' | git commit-tree 2931d23^{tree} -p "$C1")
C3=$(printf '%s\n' 'round 1: AWS sign-in, realistic seed, quiz builder and expert record' | git commit-tree 1dda3bc^{tree} -p "$C2")
C4=$(printf '%s\n' 'round 2: projects, stuck board, intake, outbound and operational modules' | git commit-tree d96a1a4^{tree} -p "$C3")
C5=$(printf '%s\n' 'round 3: review workflows, brand, sequences, keys and scale fixes' | git commit-tree 122eb4d^{tree} -p "$C4")
C6=$(printf '%s\n' 'round 4: availability, provider sandboxes, re-engagement and scale seed' | git commit-tree 5de49aa^{tree} -p "$C5")
C7=$(printf '%s\n' 'round 5: paging, navigation, guided setup and compliance controls' | git commit-tree 5964808^{tree} -p "$C6")
C8=$(printf '%s\n' 'final: focused expert onboarding, ops pipeline and handover cleanup' | git commit-tree "$FINAL_TREE" -p "$C7")

git branch main-rewritten "$C8"
git diff --exit-code main-before-rewrite main-rewritten
git log --oneline --reverse main-rewritten

git switch main-rewritten
pnpm install --frozen-lockfile
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm infra:synth

git branch -f main "$C8"
git switch main
git diff --exit-code main-before-rewrite main

git push origin main-before-rewrite
git push --force-with-lease=main:"$OLD_MAIN" origin main:main
```

If the final merge intentionally changes one of the selected historical snapshots, that is fine:
only `FINAL_TREE` must equal the final pre-rewrite `main`. If any fixed commit above is missing,
stop; do not substitute a similarly named branch without checking its tree.

## Risks and coordination

- **Open PRs and branches:** every branch based on old `main` will show unrelated history and
  must be rebased or recreated. Close/merge them first.
- **Worktrees:** this repository currently has many attached worktrees. A worktree with `main`
  checked out prevents rewriting that branch elsewhere. Run in the primary `main` worktree and
  ensure all others are clean; do not delete them as part of the rewrite.
- **CI and deploys:** required checks may not run normally on a forced update. Run the complete
  suite on `main-rewritten` before the push, then trigger CI/deployment explicitly afterward.
- **Commit links:** PRs, deployment notes and docs that cite old hashes will remain historical but
  will not be ancestors of new `main`.
- **Rollback:** `main-before-rewrite` is pushed before the force-push. To restore, use the same
  lease discipline and point `main` back to that branch after team approval.
- **Concurrent changes:** the `--force-with-lease=main:$OLD_MAIN` push refuses if origin moved.
  Fetch, investigate and rebuild the snapshots; never bypass the lease.
