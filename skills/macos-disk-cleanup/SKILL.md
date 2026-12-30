---
name: macos-disk-cleanup
description: Diagnose and safely reclaim macOS disk space using measured APFS free space, cache and project-artifact inventory, Git worktree checks, and optional Mole. Use when the user asks why their Mac is full, to clean junk, or to remove stale development worktrees.
compatibility: macOS with APFS; git for worktree cleanup; optional colima, docker, mole
metadata:
  author: pi-stuff contributors
  source: https://github.com/geminixiang/pi-stuff/tree/main/skills/macos-disk-cleanup
---

# macOS disk cleanup

Work in stages: **measure → inventory → propose exact targets → obtain deletion scope → execute → verify**. Inspecting is not permission to delete. Never infer that an app, project, personal file, worktree, container, volume, or VM is expendable solely from age or size. Prefer reversible or reproducible artifacts; explicitly disclose irreversibility of `rm` and `git worktree remove`.

## Measure and diagnose (read-only)

- Run `df -h /System/Volumes/Data` and `diskutil info /` (Container Free Space). On APFS, `df /` is the sealed system volume and its `Used` is **not** the data-volume usage; `df`'s available space is shared. Record units: `df -h` prints GiB, `diskutil` displays decimal GB. Do not equate them or promise a fixed reclaim amount.
- Check `tmutil listlocalsnapshots /` and `diskutil apfs listSnapshots /System/Volumes/Data`; do not blame snapshots without evidence.
- Size broad categories with `du -x -d 1 -h "$HOME"` (may be slow or blocked by privacy permissions); if slow, target `~/Github`, `~/Library`, `~/.cache`, `~/.colima`, `~/.local`, `~/Downloads`. `du -sh` counts occupied space, whereas `ls -lh` for sparse VM files may show apparent size. Use `du` for reclaim estimates.
- Drill down, e.g. `du -x -d 1 -h "$HOME/Library" "$HOME/Github"`, then relevant subdirectories. Use read-only `colima list`, `docker system df` for containers. Docker's internal reclaimable total is **not** guaranteed to translate to equivalent host space in a sparse VM disk.
- List large personal files before asking about deletion. Never silently remove browser profiles, downloads, simulator devices, app support, Git repositories, or Rust toolchains.

## Cache and dependency cleanup

- Distinguish `~/.cache`, `~/Library/Caches`, and project artifacts. `~/Library/Application Support` is **not** a generic cache; it can hold user data and VM images.
- Preview sizes and scope first. If the user authorizes broad cache deletion, avoid touching cache directory roots themselves; remove their contents only. Some macOS-protected or third-party-owned caches cannot be removed without extra permission: report residual bytes, **do not escalate privileges or change ownership automatically**. Close apps first when feasible: they may recreate files or malfunction transiently. Package caches (uv, Hugging Face, Go, etc.) may need redownload; ask before removing offline-critical models.
- For `~/Github` dependencies, only when explicitly authorized: find directories named `node_modules` and `.venv` with `find "$HOME/Github" -xdev -type d \( -name node_modules -o -name .venv \) -prune -print` to preview counts/paths. Recheck each target is a real directory under the requested root, not a symlink or mount; remove only named directories, **not project roots or `.git`**. Prefer `-print0` plus null-delimited processing for filenames with whitespace. Be aware `find -prune` skips nested matches; rescan afterward, and avoid deleting targets in running build processes. The next build/install may require network access.
- Do not run `mole` or `mo purge` without authorization and a preview. If Mole is installed, `mo clean --dry-run` can complement the inventory; follow the installed CLI's actual help and whitelist. Its cleanup can include browser Service Workers, package caches and app logs (possibly offline data), not just harmless temp files. `mole` reports tracked deletion and free-space delta separately; these may differ because of APFS accounting, processes writing concurrently, snapshots, sparse files or pending deletion. Don't attribute their difference to a specific cause without evidence. Review its skipped/timed-out scans; don't claim comprehensive cleanup.

## Git worktrees: 14 days is not proof of inactivity

- For a request to delete worktrees older than N days, clarify whether “old” means **creation age** or **last used**. Filesystem birth time (`stat -f %B`) measures directory creation, not last activity; mtimes and Git commit dates also aren't reliable usage timestamps. If the user accepts creation age, use it as an eligibility filter and describe it honestly. Exclude the main worktree, current working directory and ancestor, active agent/worktree sessions, running processes, locked worktrees, and anything with tracked, staged, ignored-but-important, or untracked data. A clean `git status` alone is insufficient to prove no valuable ignored files or unpushed commits.
- Inventory candidates by reading `.git` **files** in plausible worktree locations (`~/Github`, and user-specified locations), inspect their `gitdir` pointers, `git -C "$p" rev-parse --show-toplevel`, `git -C "$p" worktree list --porcelain`, `git -C "$p" status --porcelain --untracked-files=all`, `git -C "$p" status --ignored --short`, `git -C "$p" branch -vv`, and `git -C "$p" worktree list --porcelain` for `locked`/`prunable`. Keep nested independent repositories and worktrees with broken/unregistered metadata for manual review.
- Present candidate paths, sizes, age definition, dirty/ignored status, locks, and whether commits are safely retained/upstream before deleting. Use `git -C <main-repo> worktree remove -- <exact-path>` (without `--force`) on only validated candidates; don't `rm -rf` registered worktrees, run `git worktree prune` indiscriminately, or delete branches unless separately requested. Preserve dirty/untracked/ignored/locked/active/uncertain candidates. Recheck before each removal and verify paths afterward.

## Colima/Docker, apps, and VM disks

- `~/.colima/_lima/_disks/colima/datadisk` may be sparse, in use, and contain active Docker/k3s data. **Never delete it directly.** Inspect running services and ask before pruning images/containers/volumes. Never prune Docker volumes by default. Cleanup within the VM may not immediately reclaim macOS disk space.
- App Support VMs, browser profiles, CoreSimulator devices, and Git LFS contents are not caches; require separate explicit approval.

## Verify and report

- Record `df -h /System/Volumes/Data` before and after, optionally `diskutil info /`; rescan selected targets. Report what succeeded, what was protected/skipped, and the *measured* free-space delta, without claiming causation for concurrent disk changes. Do not hide permission errors. Never promise sustained free space when containers/builds are running.

