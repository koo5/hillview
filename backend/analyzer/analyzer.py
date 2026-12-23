#!/usr/bin/env python3
"""
Continuous photo analysis service.

Claims photos that lack a current analysis from PostgreSQL, runs the two LLM
passes (features, distances), and writes the distilled result back.

The work queue is photo_analysis_queue, and a row exists only while a photo is
NOT done under the running ANALYZER_VERSION: never analysed, leased, backing
off, or given up. The sync enqueues every completed photo whose document
carries a different analyzer_version (no key = 0); a complete run writes the
document and deletes the row. So a version bump re-queues everything on the
next sync, and "produced by which version" lives in one place only, the
document.

A row carries last_attempted_version (the ANALYZER_VERSION of the last claim
on it; NULL = queued, never claimed) and next_retry, which only means anything
under that version ('infinity' = given up). Eligible = the version differs, or
next_retry has passed.

A photo is claimed by stamping last_attempted_version and pushing next_retry
CLAIM_LEASE into the future in one short transaction; the LLM calls then run
with NO transaction open (common/database.py kills sessions idle in a
transaction for five minutes, and docs/db-session-cancellation.md says why);
the result lands in a second short transaction.

While it works on a photo the analyzer holds the flock on the photo's JSON
cache file. The kernel drops that lock if the process dies, so a second
analyzer that finds an expired lease can tell an abandoned photo (lock free:
claim it) from a slow one (lock held: extend the lease, move on). This assumes
every analyzer instance shares the datadir on a local filesystem.

What happened to a photo and why is recorded in immutable response files (every attempt,
including unparseable ones), not in the database — the queue only says which
version was tried last and when next.

Readers of the database get an overall assessment and nothing else:
photos.analysis is written only by a complete run, and carries schema_version
(for readers: the shape of the document) and analyzer_version (what produced
it); legacy documents have neither, which reads as 0 and 0. Partial or mixed
results never reach it. Assembling the history of disparate LLM sessions into
one result is this module's job, not the readers'.
"""

import argparse
import asyncio
import json
import os
import re
import sys
import traceback
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID

import httpx

from dotenv import load_dotenv

load_dotenv()

# Add backend to path for database imports
sys.path.insert(0, str(Path(__file__).parent.parent.parent / "backend"))

from sqlalchemy import select, func, or_, update, delete, Integer
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import load_only
from common.database import SessionLocal
from common.models import Photo, PhotoAnalysisQueue
from common.artifact_identity import selected_image, session_matches_image

from analyze_photo import (
	run_analysis,
	prepare_image_url,
	DEFAULT_MODEL,
	MAX_TOKENS,
	TEMPERATURE,
	build_schema,
	build_prompt_template,
	frame_height_35mm,
	generate_focal_length_context,
	panorama_height_35mm,
	response_format_for,
	validate_analysis,
)

from distill import (
	TRUSTED_MODELS,
	find_duplicate,
	count_failed_attempts,
	matching_request_rejections,
	distill_sessions,
	lock_path_for,
	acquire_file_lock,
	release_file_lock,
)

from response_store import load_photo_sessions, save_photo_response

# Environment variable to control image fetching
FETCH_IMAGES = os.environ.get("ANALYZER_FETCH_IMAGES", "false").lower() == "true"
CHECK_IMAGES = os.environ.get("ANALYZER_CHECK_IMAGES", "false").lower() == "true"

# Two numbers go into every document the database gets.
#
# SCHEMA_VERSION is for readers: bump it when a key is added, renamed, removed
# or changes meaning. During the re-run that follows, old and new shapes coexist
# in the table and a reader tells them apart per row.
#
# ANALYZER_VERSION is for the queue: bump it for anything that should make the
# analyzer revisit photos — prompt or schema changes, distiller fixes, a model
# upgrade (the model is a CLI argument, so a model change is a bump by
# convention). Every photo whose document carries another analyzer_version is
# re-queued on the next sync, and a queued row attempted under another version
# is eligible regardless of its next_retry — never-analysed photos first,
# newest first. A schema bump always comes with an analyzer bump; the reverse
# is not required. Readers never need this number.
SCHEMA_VERSION = 0
ANALYZER_VERSION = 0

# next_retry meaning "given up under this ANALYZER_VERSION". asyncpg encodes
# exactly this value as Postgres 'infinity'. It reads 'infinity' back as a NAIVE
# datetime.max, so never compare a next_retry read from the DB against this in
# Python; the eligibility check compares in SQL.
GIVEN_UP = datetime.max.replace(tzinfo=timezone.utc)

# How long a claim is honoured before another analyzer may take the photo over
# (if the JSON file lock is free by then; if not, the lease is extended instead).
CLAIM_LEASE = timedelta(minutes=float(os.environ.get("ANALYZER_CLAIM_LEASE_MINUTES", "30")))
RETRY_ERROR = timedelta(hours=1)          # an exception anywhere in the run (network, provider, DB)
RETRY_MISSING_IMAGE = timedelta(days=1)   # no image URL, or the image 404s
RETRY_JUNK_STEP = timedelta(days=1)       # × failed attempts, when the model returns unparseable output
MAX_JUNK_ATTEMPTS = 3                     # failed attempts (same model+prompt) before giving up: GIVEN_UP
MAX_PROVIDER_REJECTIONS = 3               # HTTP 400s trigger a photo-specific cooldown, never a provider-wide ban
PROVIDER_REJECTION_COOLDOWN = timedelta(days=1)
ERROR_SLEEP = 60                          # pause after an exception, so a dead provider does not burn through the backlog


@dataclass
class Outcome:
	"""What one run over one photo produced. kind: ok | junk | no_image | image_404 | error."""
	kind: str
	analysis: dict | None = None   # the complete document for photos.analysis; only ever set when kind == 'ok'
	junk_attempts: int = 0         # kind == 'junk': failed attempts for the failing pass, counted from the JSON file
	queried: bool = False
	quota_reset_at: datetime | None = None
	retry_at: datetime | None = None


# The keys readers get. Everything else distill produces (description, objects,
# the raw object dicts, image_url, focal length) stays in the sessions file.
DB_ANALYSIS_KEYS = ["closest_object_distance", "farthest_object_distance", "time_of_day", "location_type",
					"scenic_score", "visibility_distance",
					"tallest_building", "features"]


def db_document(distilled: dict) -> dict:
	"""
	The overall assessment written to photos.analysis: the reader-facing keys,
	stamped with the shape they are in (schema_version) and what produced them
	(analyzer_version). Only a complete run produces one — readers never see
	partial results.
	"""
	# Remove metadata fields not needed in DB
	doc = {k: v for k, v in distilled.items() if k in DB_ANALYSIS_KEYS}
	#print(f"    Distilled: {list(db_analysis.keys())}")
	doc["schema_version"] = SCHEMA_VERSION
	doc["analyzer_version"] = ANALYZER_VERSION
	return doc


def next_retry_for(outcome: Outcome, now: datetime) -> datetime | None:
	"""
	The retry policy: when the analyzer may next look at a photo, under the
	current ANALYZER_VERSION, after this outcome. None for a complete run —
	there is no retry, its queue row goes away.
	"""
	if outcome.kind == 'ok':
		return None
	if outcome.kind == 'junk':
		if outcome.junk_attempts >= MAX_JUNK_ATTEMPTS:
			return GIVEN_UP
		return now + RETRY_JUNK_STEP * max(outcome.junk_attempts, 1)
	if outcome.kind in ('no_image', 'image_404'):
		return now + RETRY_MISSING_IMAGE
	if outcome.kind == 'provider_rejected':
		return outcome.retry_at
	if outcome.kind == 'model_unavailable':
		return now + RETRY_ERROR
	if outcome.kind == 'error':
		if outcome.quota_reset_at is not None:
			return outcome.quota_reset_at
		return now + RETRY_ERROR
	raise ValueError(f"unknown outcome kind {outcome.kind!r}")


def json_path_for(datadir: Path, photo: Photo) -> Path:
	return datadir / f"{photo.file_md5}.json"


def get_image_url(photo: Photo) -> str | None:
	"""Extract image URL from photo sizes (prefer 640_llm, then 640, then 1024, then full)."""
	if not photo.sizes:
		return None
	#print(json.dumps(photo.sizes, indent=2))
	#print(f"    Available 640_llm: {'640_llm' in photo.sizes}, photo.sizes keys: {list(photo.sizes.keys())}, 640_llm: {photo.sizes.get('640_llm')}")
	for size in ["640_llm", "640", "1024", "full"]:
		#print(f"    Checking size: {size}, available: {size in photo.sizes}")
		if size in photo.sizes:
			#print(f"    Using size: {size}, URL: {photo.sizes[size].get('url')}")
			return photo.sizes[size].get("url")
	return None


class ImageAccessError(RuntimeError):
	"""Expected image preflight failure, reported without an internal HTTP traceback."""


def check_image(image_url: str) -> bool:
	# Verify URL is accessible with HEAD request
	try:
		response = httpx.head(image_url, timeout=30.0)
		response.raise_for_status()
	except httpx.HTTPStatusError as e:
		if e.response.status_code == 404:
			print(f"    ✗ Image not found (404)")
			return None
		raise ImageAccessError(
			f"Image URL preflight failed: HEAD {image_url} returned HTTP {e.response.status_code}. "
			"No model request was sent. Existing analysis is preserved; the photo will be retried."
		) from e
	except httpx.RequestError as e:
		if isinstance(e, httpx.ConnectTimeout):
			reason = "connection timed out after 30s"
		elif isinstance(e, httpx.TimeoutException):
			reason = f"request timed out after 30s ({type(e).__name__})"
		else:
			reason = f"{type(e).__name__}: {e}"
		raise ImageAccessError(
			f"Image URL preflight failed: HEAD {image_url}: {reason}. "
			"No model request was sent. Check photo-host access from inside the analyzer container "
			"(DNS, routing, proxy/firewall); a successful host-shell download does not verify container access. "
			"Existing analysis is preserved; the photo will be retried."
		) from e
	return True


# Full-frame bodies whose panoramas we stitch: pixels along the 36 mm side of one frame.
FULL_FRAME_LONG_SIDE_PX = {"Canon EOS 5DS": 8688}


def panorama_positions(photo: Photo) -> int:
	"""How many camera positions a picture was stitched from; 1 for a single photo or a fused stack."""
	frames = ((photo.exif_data or {}).get('data') or {}).get('pano_frames')
	return sum(bool(stack) for stack in frames) or 1 if isinstance(frames, list) else 1


def get_frame_height(photo: Photo) -> float | None:
	"""The picture's height on the 35 mm film that get_focal_length refers to; None when it cannot be known."""
	if panorama_positions(photo) == 1:
		return frame_height_35mm(photo.width, photo.height)
	long_side = FULL_FRAME_LONG_SIDE_PX.get(photo.exif_data['data'].get('Model'))
	return panorama_height_35mm(photo.height, long_side) if long_side else None


def get_focal_length(photo: Photo) -> float | None:
	"""The focal length on 35 mm film: exiftool's FocalLength35efl, or a panorama's own FocalLength when its body is full-frame.

	A stitched panorama has no FocalLength35efl: exiftool never saw a sensor size
	for it. Only its frames' lens setting is carried over.
	"""
	if not photo.exif_data:
		return None
	data = photo.exif_data.get('data', {})
	if panorama_positions(photo) > 1 and data.get('FocalLength35efl') is None and data.get('Model') in FULL_FRAME_LONG_SIDE_PX:
		return _millimetres(data.get('FocalLength'))
	return _millimetres(data.get('FocalLength35efl'))


def _millimetres(value) -> float | None:
	"""200, 200.0, "200 mm" -> 200.0"""
	if isinstance(value, str):
		match = re.search(r'([\d.]+)', value)
		return float(match.group(1)) if match else None
	return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def build_prompt_for_mode(distances: bool, features: bool, focal_length_35mm: float | None,
						  focal_length_hints: bool, distance_table: bool,
						  frame_height_mm: float | None = None, positions: int = 1) -> str:
	"""Build the full prompt text for duplicate checking."""

	response_schema = build_schema(distances=distances, features=features)
	prompt_template = build_prompt_template(distances=distances, features=features)

	focal_length_note = ""
	if focal_length_35mm and focal_length_35mm > 50 and (focal_length_hints or distance_table):
		context = generate_focal_length_context(focal_length_35mm, frame_height_mm, include_hints=focal_length_hints,
												include_table=distance_table, positions=positions)
		if context:
			focal_length_note = f"\n{context}"

	return prompt_template.format(
		schema=json.dumps(response_schema, indent=2),
		focal_length_note=focal_length_note
	)


def model_has_complete_answer(sessions, model):
	"""Coverage is model-specific, independent of today's prompt spelling."""
	merged = {}
	for session in sorted(sessions, key=lambda s: s.get('metadata', {}).get('timestamp', ''), reverse=True):
		if session.get('kind', 'llm_session') != 'llm_session' or session.get('metadata', {}).get('model') != model:
			continue
		if session.get('result', {}).get('parse_error', True):
			continue
		for key, value in session.get('analysis', {}).items():
			merged.setdefault(key, value)
	return not validate_analysis(merged, build_schema(distances=True, features=True))


def rejection_backoff(sessions, model, prompt, response_format, *, queried=False):
	failed = matching_request_rejections(sessions, model, prompt, TEMPERATURE, MAX_TOKENS, response_format)
	if len(failed) < MAX_PROVIDER_REJECTIONS:return None
	timestamps = []
	for session in failed:
		try:
			stamp = datetime.fromisoformat(session['metadata']['timestamp'])
			if stamp.tzinfo is None:stamp = stamp.replace(tzinfo=timezone.utc)
			timestamps.append(stamp)
		except (ValueError, KeyError, TypeError):pass
	if not timestamps:return None
	deadline = max(timestamps) + PROVIDER_REJECTION_COOLDOWN
	if deadline <= datetime.now(timezone.utc):return None
	print(f"    Provider rejected this image/model/prompt with HTTP 400 {len(failed)} times; "
	      f"photo-specific cooldown until {deadline.isoformat()}. Other photos continue.")
	return Outcome('provider_rejected', queried=queried, retry_at=deadline)


async def process_photo(
	photo: Photo,
	datadir: Path,
	model: str,
	verbose: bool,
	skip_model_covered: bool = False,
) -> Outcome:
	"""
	Process a single photo: features + distances analysis.

	The caller holds the flock on the photo's JSON file (see claim_next), so the
	legacy history and immutable responses are read under that lock here.
	"""
	print(f"  Photo: {photo.id} ({photo.original_filename})")
	print(f"    https://hillview.cz/photo/hillview-{photo.id}")
	print(f"    Created at: {getattr(photo, 'record_created_ts', None) or 'unknown'}; "
	      f"captured at: {getattr(photo, 'captured_at', None) or 'unknown'}; "
	      f"uploaded at: {getattr(photo, 'uploaded_at', None) or 'unknown'}")
	print(f"    MD5: {photo.file_md5}; user: {getattr(photo, 'owner_id', None) or 'unknown'}")

	# Get image URL
	image_url = get_image_url(photo)
	if not image_url:
		print(f"    ✗ No image URL available")
		return Outcome('no_image')

	if verbose:
		print(f"    Image URL: {image_url}")

	# Prepare image (fetch if needed)
	try:
		final_image_url, image_hash = prepare_image_url(image_url, FETCH_IMAGES)
		if image_hash and selected_image(photo).get('sha256') and image_hash != selected_image(photo)['sha256']:
			raise ImageAccessError("Downloaded image differs from its database checksum; no model request was sent. The photo will be retried.")
	except httpx.HTTPStatusError as e:
		if e.response.status_code == 404:
			print(f"    ✗ Image not found (404)")
			return Outcome('image_404')
		raise

	# Get focal length from EXIF
	focal_length_35mm = get_focal_length(photo)
	if verbose and focal_length_35mm:
		print(f"    Focal length: {focal_length_35mm}mm")

	# Load existing sessions for this photo
	json_path = json_path_for(datadir, photo)
	print(f"    Legacy sessions: {json_path} ({'exists' if json_path.is_file() else 'not found'})")
	response_directory = datadir / 'responses' / photo.file_md5
	print(f"    Immutable responses: {response_directory}/*.json ({sum(1 for _ in response_directory.glob('*.json'))} files)")
	sessions = load_photo_sessions(datadir, photo)
	current_sessions = [s for s in sessions if session_matches_image(s, photo)]
	if skip_model_covered and model_has_complete_answer(current_sessions, model):
		print(f"    Already has complete {model} answers; skipping")
		return Outcome('cached')

	if verbose:
		print(f"    Existing sessions: {len(sessions)}")

	# Phase 1: Features analysis
	features_prompt = build_prompt_for_mode(
		distances=False, features=True,
		focal_length_35mm=None, focal_length_hints=False, distance_table=False
	)
	features_format = response_format_for(model, distances=False, features=True)

	features_dup = find_duplicate(
		current_sessions, model, features_prompt, TEMPERATURE, MAX_TOKENS, verbose=verbose,
		response_format=features_format,
	)

	image_checked = False
	features_ok = True

	if features_dup:
		print(f"    Features: cached")
	else:
		backoff = rejection_backoff(current_sessions, model, features_prompt, features_format)
		if backoff:return backoff
		failures = count_failed_attempts(current_sessions, model, features_prompt, TEMPERATURE, MAX_TOKENS, response_format=features_format)
		if failures >= MAX_JUNK_ATTEMPTS:
			print(f"    Features: stopped after {failures} invalid answers for this image/model/prompt; no new request")
			return Outcome('junk', junk_attempts=failures)
		if CHECK_IMAGES and not FETCH_IMAGES and not image_checked and not check_image(image_url):
			return Outcome('image_404')
		image_checked = True

		print(f"    Features: analyzing...")
		features_session = run_analysis(
			model=model,
			image_url=image_url,
			final_image_url=final_image_url,
			image_hash=image_hash,
			prompt_text=features_prompt,
			verbose=verbose,
			response_format=features_format,
		)
		save_photo_response(datadir, photo, features_session)
		current_sessions.append(features_session)
		if features_session.get("result", {}).get("error"):
			return rejection_backoff(current_sessions, model, features_prompt, features_format, queried=True) or request_error_outcome(features_session)

		if features_session.get("result", {}).get("parse_error"):
			print(f"    Features: ✗ parse error")
			features_ok = False
		else:
			print(f"    Features: ✓")

	# Phase 2: Distances analysis
	distances_prompt = build_prompt_for_mode(
		distances=True, features=False,
		focal_length_35mm=focal_length_35mm,
		focal_length_hints=True,
		distance_table=True,
		frame_height_mm=get_frame_height(photo),
		positions=panorama_positions(photo),
	)
	distances_format = response_format_for(model, distances=True, features=False)

	distances_dup = find_duplicate(
		current_sessions, model, distances_prompt, TEMPERATURE, MAX_TOKENS, verbose=verbose,
		response_format=distances_format,
	)

	distances_ok = True

	if distances_dup:
		print(f"    Distances: cached")
	else:
		backoff = rejection_backoff(current_sessions, model, distances_prompt, distances_format, queried=not features_dup)
		if backoff:return backoff
		failures = count_failed_attempts(current_sessions, model, distances_prompt, TEMPERATURE, MAX_TOKENS, response_format=distances_format)
		if failures >= MAX_JUNK_ATTEMPTS:
			print(f"    Distances: stopped after {failures} invalid answers for this image/model/prompt; no new request")
			return Outcome('junk', junk_attempts=failures, queried=not features_dup)
		if CHECK_IMAGES and not FETCH_IMAGES and not image_checked and not check_image(image_url):
			return Outcome('image_404')
		image_checked = True

		print(f"    Distances: analyzing...")
		distances_session = run_analysis(
			model=model,
			image_url=image_url,
			final_image_url=final_image_url,
			image_hash=image_hash,
			prompt_text=distances_prompt,
			verbose=verbose,
			response_format=distances_format,
		)
		save_photo_response(datadir, photo, distances_session)
		current_sessions.append(distances_session)

		if distances_session.get("result", {}).get("parse_error"):
			print(f"    Distances: ✗ parse error")
			distances_ok = False
		else:
			print(f"    Distances: ✓")

	if not distances_dup and distances_session.get("result", {}).get("error"):
		return rejection_backoff(current_sessions, model, distances_prompt, distances_format, queried=True) or request_error_outcome(distances_session)

	if not (features_ok and distances_ok):
		# A pass came back unparseable this run. Nothing reaches the database —
		# readers get complete assessments only. The sessions file holds every
		# such attempt for this model+prompt; that count drives the backoff.
		junk_attempts = max(
			count_failed_attempts(current_sessions, model, prompt, TEMPERATURE, MAX_TOKENS,
				response_format=format_)
			for ok, prompt, format_ in ((features_ok, features_prompt, features_format), (distances_ok, distances_prompt, distances_format))
			if not ok
		)
		print(f"    Junk: failed attempt #{junk_attempts} for this model+prompt"
			  + (" — giving up" if junk_attempts >= MAX_JUNK_ATTEMPTS else ""))
		return Outcome('junk', junk_attempts=junk_attempts, queried=True)

	queried = not (features_dup and distances_dup)
	if model not in TRUSTED_MODELS:
		return Outcome('collected', queried=queried)

	# Distill results
	distilled = distill_sessions(current_sessions)
	if not distilled:
		# both passes have a successful session, so this cannot happen; treat it as a bug, not a backoff
		raise RuntimeError(f"distill_sessions produced nothing for {photo.id} although both passes succeeded")

	distilled['focal_length_35mm'] = focal_length_35mm

	if verbose:
		print(f"    Distilled analysis:")
		for k, v in distilled.items():
			print(f"      {k}: {v}")

	document = db_document(distilled)
	if selected_image(photo).get('sha256'):
		document['image_content_sha256'] = selected_image(photo)['sha256']
	return Outcome('ok', analysis=document, queried=queried)


# ---------------------------------------------------------------------------
# Work queue
# ---------------------------------------------------------------------------

def document_analyzer_version():
	"""SQL: the analyzer_version a photo's document carries; legacy documents without the key count as 0."""
	return func.coalesce(Photo.analysis['analyzer_version'].astext.cast(Integer), 0)


def eligible_conditions() -> list:
	"""
	Queued photos the analyzer may look at now: never claimed under this
	ANALYZER_VERSION (unconditional), or claimed and the lease/backoff has
	lapsed. Shared by the claim and the remaining count.
	"""
	return [
		Photo.processing_status == 'completed',
		Photo.deleted == False,
		PhotoAnalysisQueue.batch_id.is_(None),  # pending batches retain ownership across quota resets/version changes
		Photo.file_md5.isnot(None),  # the sessions cache and its lock are keyed by md5
		or_(PhotoAnalysisQueue.last_attempted_version.is_distinct_from(ANALYZER_VERSION),
			PhotoAnalysisQueue.next_retry <= func.now()),
	]


def _joined(stmt):
	return stmt.join(PhotoAnalysisQueue, PhotoAnalysisQueue.photo_id == Photo.id)


async def sync_queue(db) -> int:
	"""
	Enqueue every completed, undeleted photo that is not done under the running
	ANALYZER_VERSION — no document, or a document stamped with another version —
	and has no row yet. FOR UPDATE cannot lock the nullable side of an outer
	join, so a photo must have its row before it can be claimed. Idempotent;
	returns how many rows were added.
	"""
	missing = (
		select(Photo.id)
		.where(Photo.processing_status == 'completed')
		.where(Photo.deleted == False)
		.where(Photo.file_md5.isnot(None))
		.where(or_(Photo.analysis.is_(None), func.jsonb_typeof(Photo.analysis) == 'null', document_analyzer_version().is_distinct_from(ANALYZER_VERSION)))
		.where(~select(PhotoAnalysisQueue.photo_id).where(PhotoAnalysisQueue.photo_id == Photo.id).exists())
	)
	stmt = pg_insert(PhotoAnalysisQueue).from_select(["photo_id"], missing).on_conflict_do_nothing()
	result = await db.execute(stmt)
	await db.commit()
	return result.rowcount


async def count_remaining(db) -> int:
	stmt = _joined(select(func.count()).select_from(Photo)).where(*eligible_conditions())
	return (await db.execute(stmt)).scalar_one()


async def claim_next(datadir: Path, dry_run: bool, deferred: dict[str, datetime]):
	"""
	Claim the next eligible photo: newest first, photos without any analysis
	before photos with a stale one.

	Returns (photo, lock_file) with the photo's JSON file lock HELD — the caller
	must release_file_lock() it after recording the outcome — or None when
	nothing is eligible.

	One short transaction: lock the queue row (SKIP LOCKED keeps concurrent
	analyzers apart), try the file lock, stamp last_attempted_version and push
	next_retry out by CLAIM_LEASE, commit. If the file lock is held by someone
	else, their lease merely lapsed while they are still working: extend it and
	look for another photo.

	`deferred` (photo id -> until) is this process's own skip list: photos it
	must not re-pick for a while even though the queue says they are eligible.
	Used for a locked photo whose row still carries another ANALYZER_VERSION (a
	mismatch is unconditionally eligible, so the extended lease alone would not
	keep it off the top of the queue), and in dry_run, which writes no lease.
	"""
	while True:
		now = datetime.now(timezone.utc)
		for photo_id, until in list(deferred.items()):
			if until <= now:
				del deferred[photo_id]

		async with SessionLocal() as db:
			stmt = (
				_joined(select(Photo, PhotoAnalysisQueue))
				.where(*eligible_conditions())
				.order_by(Photo.analysis.is_(None).desc(), Photo.uploaded_at.desc())
				.limit(1)
				.with_for_update(of=PhotoAnalysisQueue, skip_locked=True)
			)
			if deferred:
				stmt = stmt.where(Photo.id.notin_(list(deferred)))
			row = (await db.execute(stmt)).first()
			if row is None:
				return None
			photo, queued = row

			lock_file = acquire_file_lock(lock_path_for(json_path_for(datadir, photo)), blocking=False)
			if lock_file is None:
				queued.next_retry = now + CLAIM_LEASE
				await db.commit()
				deferred[photo.id] = now + CLAIM_LEASE
				print(f"[{datetime.now().strftime('%H:%M:%S')}] {photo.id}: lease lapsed but its JSON file is locked, "
					  f"another analyzer is still on it — lease extended by {CLAIM_LEASE}")
				continue

			try:
				if dry_run:
					deferred[photo.id] = GIVEN_UP  # i.e. never, for this process
				else:
					queued.provider = "openrouter"
					queued.last_attempted_version = ANALYZER_VERSION
					queued.next_retry = now + CLAIM_LEASE
					await db.commit()
			except BaseException:
				release_file_lock(lock_file)
				raise
			return photo, lock_file


def request_error_outcome(session: dict) -> Outcome:
	reset = session.get("result", {}).get("quota_reset_at")
	if session.get('result', {}).get('failure_kind') == 'model_unavailable':
		return Outcome('model_unavailable', queried=True)
	if not reset and session.get('result', {}).get('http_status') == 400:
		return Outcome('provider_rejected', queried=True, retry_at=datetime.now(timezone.utc) + RETRY_ERROR)
	return Outcome('error', queried=True,
		quota_reset_at=datetime.fromisoformat(reset) if reset else None)


async def claim_refresh(datadir: Path, cursor, prefer: str, deferred: dict, photo_ids: list[str] | None = None):
	"""Visit completed photos in stable order, with the same JSON lock as the queue.

	Only selection uses the DB here; publication is still controlled by trust.
	Keyset pagination avoids repeatedly scanning cached photos or a huge NOT IN.
	"""
	while True:
		async with SessionLocal() as db:
			# Collection needs image/provenance fields only. Avoid fetching unrelated
			# new application columns when evaluating against a fresh prod dump.
			stmt = select(Photo).options(load_only(Photo.id, Photo.original_filename, Photo.file_md5,
				Photo.sizes, Photo.exif_data, Photo.analysis, Photo.owner_id, Photo.captured_at,
				Photo.uploaded_at, Photo.record_created_ts)).where(Photo.processing_status == 'completed',
				Photo.deleted == False, Photo.file_md5.isnot(None)).where(~select(PhotoAnalysisQueue.photo_id).where(
				PhotoAnalysisQueue.photo_id == Photo.id, PhotoAnalysisQueue.batch_id.isnot(None)).exists())
			if photo_ids:
				stmt = stmt.where(Photo.id.in_(photo_ids))
			rank = (Photo.analysis.isnot(None) if prefer == "missing" else Photo.analysis.is_(None)).cast(Integer)
			stmt = stmt.order_by(rank, Photo.id)
			if cursor is not None:
				previous_rank, previous_id = cursor
				stmt = stmt.where(or_(rank > int(previous_rank),
					(rank == int(previous_rank)) & (Photo.id > previous_id)))
			photo = (await db.execute(stmt.limit(1))).scalars().first()
		if photo is None:
			return None
		cursor = (photo.analysis is not None if prefer == "missing" else photo.analysis is None, photo.id)
		if deferred.get(photo.id, datetime.min.replace(tzinfo=timezone.utc)) > datetime.now(timezone.utc):
			continue
		lock_file = acquire_file_lock(lock_path_for(json_path_for(datadir, photo)), blocking=False)
		if lock_file is not None:
			return photo, lock_file


async def record_outcome(photo: Photo, outcome: Outcome, dry_run: bool) -> None:
	"""
	Second short transaction. A complete run writes the document (if it changed
	— the version stamps make a re-run under a new ANALYZER_VERSION count as a
	change) and deletes the queue row. Anything else leaves the document alone
	and sets next_retry on the row; last_attempted_version was stamped at claim.
	"""
	if outcome.kind == 'ok':
		write_analysis = outcome.analysis != photo.analysis
		if dry_run:
			print(f"    Database: skipped (dry run) — would {'write the document and ' if write_analysis else ''}dequeue")
			return
		async with SessionLocal() as db:
			current = await db.get(Photo, photo.id, with_for_update=True)
			if current is None or current.file_md5 != photo.file_md5 or current.sizes != photo.sizes or current.analysis != photo.analysis:
				print("    Database: photo changed during analysis; preserving current photo and recorded answers")
				return
			if write_analysis:
				await db.execute(update(Photo).where(Photo.id == photo.id).values(analysis=outcome.analysis))
			await db.execute(delete(PhotoAnalysisQueue).where(PhotoAnalysisQueue.photo_id == photo.id))
			await db.commit()
		print(f"    Database: {'document updated' if write_analysis else 'document unchanged'}, dequeued")
		return

	next_retry = next_retry_for(outcome, datetime.now(timezone.utc))
	next_retry_text = "given up" if next_retry == GIVEN_UP else next_retry.isoformat()
	if dry_run:
		print(f"    Database: skipped (dry run) — would set next_retry={next_retry_text}")
		return
	async with SessionLocal() as db:
		await db.execute(
			update(PhotoAnalysisQueue).where(PhotoAnalysisQueue.photo_id == photo.id).values(next_retry=next_retry)
		)
		await db.commit()
	print(f"    Database: document unchanged, next_retry={next_retry_text}")


def disk_sources_revision(datadir):
	"""Cheap change signal for batch answers; no per-photo DB or JSON reads."""
	root = datadir / 'aaa'
	paths = list((root / 'golden/labels').glob('*.jsonl'))
	paths += list((root / 'distiller/acquisition').glob('*/accepted'))
	return tuple(sorted((str(path), path.stat().st_mtime_ns) for path in paths))


async def analysis_counts(photo_ids=None):
	"""One aggregate snapshot, outside the per-photo processing loop."""
	async with SessionLocal() as db:
		missing = or_(Photo.analysis.is_(None), func.jsonb_typeof(Photo.analysis) == 'null')
		stmt = select(func.count(Photo.id), func.count(Photo.id).filter(missing),
			func.count(Photo.id).filter(missing & Photo.file_md5.isnot(None))).where(
			Photo.processing_status == 'completed', Photo.deleted == False)
		if photo_ids:
			stmt = stmt.where(Photo.id.in_(photo_ids))
		return tuple((await db.execute(stmt)).one())


async def startup_backfill(datadir, dry_run=False, photo_ids=None):
	"""Restore trusted disk answers before measuring the acquisition backlog."""
	from types import SimpleNamespace
	from redistill import run
	total, initial_gaps, eligible = await analysis_counts(photo_ids)
	print(f"Before disk backfill. Completed active photos: {total}; with analyses: {total - initial_gaps}; "
		f"missing analyses: {initial_gaps}; rows to check against disk: {eligible}; "
		f"missing upload hash: {initial_gaps - eligible}", flush=True)
	print("Backfilling missing database analyses from trusted answers on disk...", flush=True)
	status = await run(SimpleNamespace(datadir=datadir, aaa_dir=None, aaa_closest="subject",
		aaa_only=False, verify_images=False, limit=None, photo_ids=photo_ids,
		dry_run=dry_run, missing_only=True))
	if status:
		print("Disk backfill encountered unavailable or invalid answers; see its audit.", flush=True)
	total, gaps, _ = await analysis_counts(photo_ids)
	print(f"Disk backfill complete. Completed active photos: {total}; missing analyses: {gaps}; "
		f"with analyses: {total - gaps}" + (" (dry run; database unchanged)" if dry_run else ""), flush=True)
	return total, gaps


async def main_loop(
	datadir: Path,
	model: str,
	verbose: bool,
	once: bool,
	sleep_interval: int,
	dry_run: bool = False,
	prefer: str = "missing",
	interval: float = 60,
	photo_ids: list[str] | None = None,
	collect_only: bool = False,
	skip_model_covered: bool = False,
):
	"""Main processing loop."""
	datadir.mkdir(parents=True, exist_ok=True)

	print(f"Analyzer started")
	print(f"  Model: {model}")
	print(f"  Response format: {response_format_for(model, distances=False, features=True)['type']}")
	print(f"  Schema version: {SCHEMA_VERSION}")
	print(f"  Analyzer version: {ANALYZER_VERSION}")
	print(f"  Datadir: {datadir}")
	print(f"  Dry run: {dry_run}")
	print(f"  Fetch images: {FETCH_IMAGES}")
	print(f"  Check image URLs locally: {CHECK_IMAGES}")
	print(f"  Claim lease: {CLAIM_LEASE}")
	print(f"  API key file: {os.environ.get('OPENROUTER_API_KEY_FILE', 'NOT SET')}")
	print()

	if not collect_only:
		disk_revision = disk_sources_revision(datadir)
		await startup_backfill(datadir, dry_run, photo_ids)
		if model not in TRUSTED_MODELS:
			print(f"Primary acquisition paused: {model} is untrusted. Configure a trusted query model; "
				"experiments belong in the collect-only analyzer.", flush=True)
			while not once:
				await asyncio.sleep(sleep_interval)
				revision = disk_sources_revision(datadir)
				if revision != disk_revision:
					print("New disk answers detected; backfilling trusted results.", flush=True)
					await startup_backfill(datadir, dry_run, photo_ids)
					disk_revision = revision
			return

	deferred: dict[str, datetime] = {}  # this process's own skip list, see claim_next
	processed = 0
	cursor = None
	scheduler = None
	acquisition_resume_at = None
	model_unavailable = False
	if not collect_only:
		from batch_scheduler import Scheduler, quota_reset
		scheduler = Scheduler(datadir, SessionLocal, photo_ids=photo_ids)
		acquisition_resume_at = await quota_reset(SessionLocal)
	refresh = collect_only or prefer == "update" or model not in TRUSTED_MODELS or bool(photo_ids)

	if not refresh:
		async with SessionLocal() as db:
			added = await sync_queue(db)
			remaining = await count_remaining(db)
		print(f"[{datetime.now().strftime('%H:%M:%S')}] Queued: {added} new. Photos to analyze: {remaining}")
	print(f"  Preference: {prefer}; trusted models: {TRUSTED_MODELS}")

	while True:
		# Batch completion identifies exact response files through Postgres;
		# only startup/reconciliation scans imported disk histories.
		if scheduler is not None and not dry_run:
			try:
				await scheduler.tick(
					allow_submit=model_unavailable or (acquisition_resume_at is not None and acquisition_resume_at > datetime.now(timezone.utc)),
					openrouter_unavailable=model_unavailable)
			except Exception as error:
				print(f"Claude scheduler error (Dots scheduling continues): {error}", flush=True)
				traceback.print_exc()
		if model_unavailable:
			await asyncio.sleep(sleep_interval)
			continue
		if acquisition_resume_at is not None:
			delay = (acquisition_resume_at - datetime.now(timezone.utc)).total_seconds()
			if delay > 0:
				if once:
					print("OpenRouter quota paused; pending Claude batches checked.", flush=True)
					return
				await asyncio.sleep(min(sleep_interval, delay))
				continue
			acquisition_resume_at = None
		# # Count remaining unanalyzed photos
		# count_result = await db.execute(
		# 	select(func.count(Photo.id))
		# 	.where(Photo.processing_status == 'completed')
		# 	.where(Photo.deleted == False)
		# 	.where(Photo.analysis.is_(None))
		# )
		# remaining = count_result.scalar()
		# print(f"[{datetime.now().strftime('%H:%M:%S')}] Remaining photos to analyze: {remaining}")

		try:
			if refresh:
				claimed = await claim_refresh(datadir, cursor, prefer, deferred, photo_ids)
			else:
				claimed = await claim_next(datadir, dry_run, deferred)
		except Exception as e:
			print(f"    Error claiming a photo: {e}")
			traceback.print_exc()
			print(f"sleeping {ERROR_SLEEP}s before continuing...")
			await asyncio.sleep(ERROR_SLEEP)
			continue

		if claimed is None:
			if not refresh:
				async with SessionLocal() as db:
					added = await sync_queue(db)
				if added:
					continue  # photos finished processing (or went stale) since the last sync; try them now

			if once:
				print("No photos to analyze.")
				break

			print(f"[{datetime.now().strftime('%H:%M:%S')}] No photos to analyze, sleeping {sleep_interval}s...")
			await asyncio.sleep(sleep_interval)
			cursor = None
			continue

		photo, lock_file = claimed
		previous_cursor = cursor
		if refresh:
			cursor = (photo.analysis is not None if prefer == "missing" else photo.analysis is None, photo.id)

		print(f"[{datetime.now().strftime('%H:%M:%S')}] Processing photo...")
		try:
			try:
				if not collect_only:
					from redistill import disk_document
					document, _, _ = disk_document(photo, datadir)
				else:
					document = None
				outcome = Outcome('ok', analysis=document) if document is not None else await process_photo(photo, datadir, model, verbose, skip_model_covered=skip_model_covered)
			except ImageAccessError as e:
				print(f"    Photo {photo.id}: {e}", flush=True)
				outcome = Outcome('error')
			except Exception as e:
				print(f"    Error: {e}")
				traceback.print_exc()
				outcome = Outcome('error')

			try:
				if not collect_only and model in TRUSTED_MODELS:
					await record_outcome(photo, outcome, dry_run)
				else:
					print("    Recorded answers; collect-only service does not publish" if collect_only
					      else "    Recorded answers; query model is not trusted for distillation")
				if refresh and outcome.kind not in ('ok', 'collected', 'cached'):
					deferred[photo.id] = next_retry_for(outcome, datetime.now(timezone.utc))
			except Exception as e:
				print(f"    Error recording outcome: {e}")
				traceback.print_exc()
				outcome = Outcome('error')  # the lease stays; the photo comes back when it lapses
		finally:
			release_file_lock(lock_file)

		processed += 1
		print(f"{processed} photos processed in this session.")
		print()

		if outcome.kind == 'model_unavailable':
			print(f"OpenRouter model {model} is unavailable. New OpenRouter acquisition paused; "
			      "configure an evaluated replacement and restart. Historical answers remain usable; "
			      "Claude fallback may submit new batches if configured with remaining budget; "
			      "pending batches continue to be collected.", flush=True)
			if once:return
			model_unavailable = True
		elif outcome.quota_reset_at is not None:
			delay = max(60, (outcome.quota_reset_at - datetime.now(timezone.utc)).total_seconds())
			print(f"Daily free quota exhausted; waiting until {outcome.quota_reset_at.isoformat()} before retrying.", flush=True)
			if not collect_only and not dry_run:
				from batch_scheduler import save_quota_reset
				await save_quota_reset(SessionLocal, outcome.quota_reset_at)
				# Let Claude take the photo which discovered the daily quota, too.
				if scheduler is not None and scheduler.transport is not None and scheduler.budget > scheduler.prior:
					async with SessionLocal() as db:
						await db.execute(update(PhotoAnalysisQueue).where(PhotoAnalysisQueue.photo_id == photo.id,
							PhotoAnalysisQueue.batch_id.is_(None)).values(next_retry=func.now(), provider=None))
						await db.commit()
			if once or collect_only:
				await asyncio.sleep(delay)
			else:
				# Keep publishing local batch answers while OpenRouter is paused.
				acquisition_resume_at = outcome.quota_reset_at
			cursor = previous_cursor  # retry the same photo after the global quota reset
		elif outcome.kind == 'error':
			print(f"sleeping {ERROR_SLEEP}s before continuing...")
			await asyncio.sleep(ERROR_SLEEP)
		elif outcome.queried or not refresh:
			await asyncio.sleep(interval if refresh else 1)

		if processed % 20 == 0 and not refresh:
			async with SessionLocal() as db:
				if processed % 100 == 0:
					await sync_queue(db)
				remaining = await count_remaining(db)
			print(f"[{datetime.now().strftime('%H:%M:%S')}] Remaining photos to analyze: {remaining}")


def main():
	parser = argparse.ArgumentParser(description="Continuous photo analysis service")
	parser.add_argument(
		"--datadir",
		type=Path,
		default=Path(os.environ.get("ANALYZER_DATA_DIR", Path(__file__).parent / "data")),
		help="Directory to store analysis JSON files (default: $ANALYZER_DATA_DIR or ./data)"
	)
	parser.add_argument(
		"--model",
		default=DEFAULT_MODEL,
		help=f"Model to use (default: {DEFAULT_MODEL})"
	)
	parser.add_argument(
		"-v", "--verbose",
		action="store_true",
		help="Verbose output"
	)
	parser.add_argument(
		"--once",
		action="store_true",
		help="Process available photos and exit (don't loop)"
	)
	parser.add_argument(
		"--dry-run",
		action="store_true",
		help="Run analysis and save JSON files but don't update the database"
	)
	parser.add_argument(
		"--sleep",
		type=int,
		default=30,
		help="Sleep interval in seconds when no photos (default: 30)"
	)
	parser.add_argument("--interval", type=float, default=60,
		help="Seconds between photos requiring calls when revisiting existing data")
	parser.add_argument("--prefer", choices=("missing", "update"), default="missing",
		help="Prioritize photos without assessments, or revisit all photos for the query model")
	parser.add_argument("--photo-ids", nargs="+", type=lambda value: str(UUID(value)),
		help="Restrict collection to these exact photo UUIDs")
	parser.add_argument("--photo-ids-file", type=Path, help="Whitespace-separated photo UUIDs")
	parser.add_argument("--skip-model-covered", action="store_true",
		help="Skip photos with complete saved answers from the query model, even under older prompts")

	parser.add_argument("--claude-attach-batch", nargs=2, metavar=("LOCAL_ID", "PROVIDER_ID"), help="Reconcile an uncertain Claude submission after its results are available")
	parser.add_argument("--collect-only", action="store_true", help="Collect experimental answers without backfilling or writing the database")
	parser.add_argument("--distill-only", action="store_true", help="Finite pass from trusted saved answers; never query an LLM")
	parser.add_argument("--aaa-dir", type=Path, help="Explicitly trust labels from this aaa checkout (distill-only)")
	parser.add_argument("--aaa-closest", choices=("subject", "object"), default="subject", help="aaa field mapped to the existing consequential-object distance")
	parser.add_argument("--verify-images", action="store_true", help="Fetch exact LLM-image bytes and backfill hashes (otherwise reuse cached hashes)")
	parser.add_argument("--aaa-only", action="store_true", help="Publish only aaa answers in a distill-only pass")
	parser.add_argument("--limit", type=int, help="Maximum photos visited in a distill-only pass")

	args = parser.parse_args()
	if args.skip_model_covered and not args.collect_only:
		parser.error("--skip-model-covered requires --collect-only")
	if args.photo_ids_file:
		try:
			args.photo_ids = (args.photo_ids or []) + [str(UUID(value)) for value in args.photo_ids_file.read_text().split()]
		except (OSError, ValueError) as error:
			parser.error(str(error))
	if args.interval < 0 or args.sleep <= 0:
		parser.error("--interval must be nonnegative and --sleep positive")

	if args.limit is not None and args.limit <= 0:
		parser.error("--limit must be positive")
	if args.claude_attach_batch:
		from batch_scheduler import Scheduler
		scheduler = Scheduler(args.datadir, SessionLocal)
		if scheduler.transport is None:
			parser.error("Claude credentials and prompt files are needed for reconciliation")
		asyncio.run(scheduler.attach(*args.claude_attach_batch))
		return
	if args.distill_only:
		from redistill import run
		sys.exit(asyncio.run(run(args)))
	if args.aaa_dir or args.aaa_only or args.verify_images or args.limit is not None:
		parser.error("--aaa-dir, --aaa-only, --verify-images and --limit require --distill-only")

	# Verify API key file is configured
	if not os.environ.get("OPENROUTER_API_KEY_FILE"):
		print("Error: OPENROUTER_API_KEY_FILE environment variable not set.")
		sys.exit(1)

	scheduler_lock = None
	if not args.collect_only:
		scheduler_lock = acquire_file_lock(args.datadir / 'meta/analyzer-primary.lock', blocking=False)
		if scheduler_lock is None:
			parser.error("A primary analyzer is already running for this data directory")
	try:
		asyncio.run(main_loop(
			datadir=args.datadir,
			model=args.model,
			verbose=args.verbose,
			once=args.once,
			sleep_interval=args.sleep,
			dry_run=args.dry_run,
			prefer=args.prefer,
			interval=args.interval,
			photo_ids=args.photo_ids,
			collect_only=args.collect_only,
			skip_model_covered=args.skip_model_covered,
		))
	finally:
		if scheduler_lock is not None:
			release_file_lock(scheduler_lock)


if __name__ == "__main__":
	main()
