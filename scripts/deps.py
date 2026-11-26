#!/usr/bin/env python3
"""Dependency audit + cooloff-aware refresh for every lockfile in the repo.

The commands, the policy (14-day cooloff, minimal fixes) and how each toolchain is aged are
in depslib (scripts/depslib/README.md), shared with other repos. This file says what this
repo has: the backend uv project (exclude-newer in backend/pyproject.toml), the frontend
(bun, minimumReleaseAge in frontend/bunfig.toml) with its Tauri crate, and osv-scanner.toml,
the dated accept-list of known findings.

Usage: `scripts/deps.py --help` lists the commands with examples, generated from them.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "depslib"))
from depslib import Cooloff, script  # noqa: E402
from depslib import bun, cargo, osv, uvproject  # noqa: E402

if __name__ == "__main__":
	script(__file__, __doc__, [
		# besides backend/uv.lock, frontend/bun.lock and frontend/src-tauri/Cargo.lock (from their
		# commands): lockfiles no command here maintains. Missing ones are skipped.
		osv.Audit(config="osv-scanner.toml", extra=[
			"backend/analyzer/uv.lock",
			"enrich/api/uv.lock",
			"enrich/terrain/requirements.txt",
			"frontend/tests-appium/bun.lock",
			"frontend/tests-playwright/bun.lock",
			"enrich/web/bun.lock",
		]),
		osv.Images(output_dir_alias=True),
		Cooloff(),
		uvproject.UvProject("backend"),
		bun.BunUpdate("frontend", example_dep="@sentry/sveltekit"),
		cargo.CargoPrecise("frontend/src-tauri", user_agent="hillview scripts/deps.py"),
	])
