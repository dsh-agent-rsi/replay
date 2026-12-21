# Changelog

All notable changes to `@dsh-agent-rsi/replay` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-21

### Added
- Chinese JSON v1 protocol documentation (`PROTOCOL.zh-CN.md`), bundled in the npm package.
- Automated GitHub Actions CI (`ci.yml`) and tag-driven release workflow (`release.yml`) with Ubuntu + Windows DSH verification, `CHANGELOG.md`-driven GitHub Release notes, tarball checksums, and npm OIDC Trusted Publishing with provenance.

### Changed
- Updated `README.md` and `README.zh-CN.md` installation instructions to prefer `npm install -g @dsh-agent-rsi/replay` and `dsh plugin --profile headless add @dsh-agent-rsi/replay`.
- Fixed navigation links between `PROTOCOL.md`, `PROTOCOL.zh-CN.md`, `README.md`, and `README.zh-CN.md` so language links switch cleanly between matching documents.

### Fixed
- Normalized `bin` paths in `package.json` (`cli.mjs`) to eliminate npm publish manifest auto-correction warnings.

## [0.1.0] - 2026-12-21

### Added
- Pure-Node cross-platform CLI (`dsh-replay` and `dsh-rsi-replay`) supporting Linux, macOS, and Windows with no PowerShell requirement.
- First-class `record` command to run `dsh headless` with checkpoint capture and return session ID, store path, final text, and captured checkpoints as JSON v1.
- Automatic default snapshot store (`$DSH_HOME/replay-stores/<repo-hash>`) and branch output directories (`$DSH_HOME/replay-branches/`), allowing `inspect`, `replay`, `fork`, `run`, and `compare` from outside the source repository without mandatory `--store` or `--out` flags.
- Event and turn inspection (`inspect`, `replay`), isolated Git checkout branching (`fork`), and bounded branch execution (`run --max-steps`).
- Controlled variant injection on `run`: prompt steering/append (`--inject`), prompt replacement (`--prompt`), agent-scoped system prompt sections (`--system`), mid-session model and reasoning-effort overrides (`--provider`, `--model`, `--reasoning-effort`), and extra Cordis patch overlays (`--patch`).
- Multi-arm controlled A/B comparison (`compare`) supporting both 2-arm CLI shortcuts (`baseline` vs variant) and 2–10 arm JSON specs (`--variants`), with per-arm `workspaceDiff`, metric/usage deltas, and cross-worktree `crossDiff`.
- Git bare-repository snapshots capturing tracked paths and non-ignored untracked files (`scope: "worktree-non-ignored"`), respecting `.gitignore` while rejecting submodules, symlinks, and unresolved merges.
- Pure-Node unit and real-DSH end-to-end integration test suite (`npm run test:all`) covering standalone npm installation and `dsh plugin add` installation.
