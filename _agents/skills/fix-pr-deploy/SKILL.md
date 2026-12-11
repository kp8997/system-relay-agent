---
name: fix-pr-deploy
description: >-
  End-to-end fix, verify, PR, squash-merge, and deploy workflow in an isolated worktree.
  Use when the user asks to fix a bug or implement a change, verify with screenshots or video,
  open a PR, wait for CI, merge, and monitor production deployment.
---

# Fix, Verify, PR, Merge, and Deploy

Follow this sequence whenever asked to fix a bug and ship it through CI and production deploy.

## 1. Branch from latest `origin/master` in an isolated worktree

Do **not** modify, switch branches, stash, or reset in the repository root (other sessions may share it).

```bash
git fetch origin master
git worktree add .worktrees/<short-name> -b <branch-name> origin/master
cd .worktrees/<short-name>
pnpm install --frozen-lockfile
```

Perform all edits, checks, builds, and git commits inside `.worktrees/<short-name>`.

## 2. Implement fix and run local checks

1. Make the minimal fix and add unit/integration tests covering the regression.
2. Run inside the worktree:
   ```bash
   pnpm typecheck
   pnpm lint
   pnpm test
   pnpm build
   ```
3. Commit cleanly on `<branch-name>` and record `git rev-parse HEAD`.

## 3. Visual verification (Playwright + `relay-ctl verify publish`)

For UI changes or when screenshot/video verification is requested:

1. Boot `pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort` inside the worktree (tear down in `finally`).
2. Capture Playwright screenshots and/or 720p `.webm` video into `/workspace/outputs/.verify/`, inspect captured screenshots with `read_file`, and write `/workspace/outputs/.verify/manifest.json` with `commitSha` set to the worktree `HEAD`.
3. Publish before merging:
   - Screenshots only: `relay-ctl verify publish`
   - With video: `relay-ctl verify publish --video`

## 4. Open PR and wait synchronously for CI

1. Push `<branch-name>` and create a PR against `master` via `gh pr create --base master --head <branch-name>` (including the Google Drive verification link when published).
2. Watch CI synchronously inside the active turn:
   ```bash
   gh pr checks <pr-number> --watch --interval 15
   ```
   (Never use background sleep timers or `schedule` to poll CI across turns.)

## 5. Squash-merge and clean up without touching root HEAD

Do **not** pass `--delete-branch` to `gh pr merge` (it attempts a local checkout in the shared root). Instead:

```bash
gh pr merge <pr-number> --squash
git push origin --delete <branch-name> || true
gh pr view <pr-number> --json mergeCommit,url,state
git worktree remove --force .worktrees/<short-name>
git branch -D <branch-name>
```

## 6. Watch production deploy synchronously

1. Locate the `deploy.yml` run for the merge commit SHA on `master`:
   ```bash
   gh run list --workflow=deploy.yml --branch master --limit 5 --json databaseId,headSha,status,conclusion,url
   ```
2. Watch it in the foreground until completion:
   ```bash
   gh run watch <run-id> --exit-status
   ```
3. Confirm `status === "completed"` and `conclusion === "success"` via `gh run view <run-id> --json status,conclusion,url`.
