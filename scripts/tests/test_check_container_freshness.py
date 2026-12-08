"""check_container_freshness watches every source the frontend image is built from, the hillview_common submodule
included: on 2026-11-19 a submodule bump alone read as "up to date", and the suite would have tested the previous
shared code baked into the old image."""
import importlib.util
import os
import sys
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))  # it imports host_profiles from beside it
spec = importlib.util.spec_from_file_location('check_container_freshness', SCRIPTS / 'check_container_freshness.py')
freshness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(freshness)


def test_every_submodule_path_the_dockerfile_copies_is_watched():
	copied = freshness.dockerfile_submodule_sources()
	assert copied, 'frontend/Dockerfile copies no hillview_common path: the derivation no longer reads it'
	assert set(copied) <= set(freshness.FRONTEND_TARGET['sources'])
	assert {'hillview_common/world', 'hillview_common/terrain', 'hillview_common/zoomview'} <= set(copied)


def test_copy_lines_are_read_with_flags_and_never_from_another_stage(tmp_path):
	dockerfile = tmp_path / 'Dockerfile'
	dockerfile.write_text('FROM x AS builder\n'
	                      'COPY frontend/ ./\n'
	                      'COPY hillview_common/world /hillview_common/world\n'
	                      'COPY --chown=a:b hillview_common/terrain/ /hillview_common/terrain\n'
	                      'COPY --from=builder /app/build ./build\n'
	                      '# COPY hillview_common/old /hillview_common/old\n')
	assert freshness.dockerfile_submodule_sources(str(dockerfile)) == ['hillview_common/world', 'hillview_common/terrain']


def test_a_submodule_file_newer_than_the_image_is_stale(tmp_path, monkeypatch):
	shared = tmp_path / 'hillview_common/world'
	shared.mkdir(parents=True)
	(shared / 'old.ts').write_text('')
	(shared / 'bumped.ts').write_text('')
	os.utime(shared / 'old.ts', (1000, 1000))
	os.utime(shared / 'bumped.ts', (3000, 3000))
	monkeypatch.setattr(freshness, 'REPO', str(tmp_path))
	assert freshness.newer_files(['hillview_common/world'], built_at=2000) == ['hillview_common/world/bumped.ts']
