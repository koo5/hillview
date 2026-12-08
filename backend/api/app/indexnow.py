"""IndexNow: tell Bing / Yandex / Seznam & co. which top pages changed, once a day.

Scope is deliberately small: the first INDEXNOW_TOP_N photos of the /bestof
ranking (the pages worth recrawling quickly — mostly annotation edits, which
bump content_updated_at, see migration 034), plus /bestof itself when its
page-1 fingerprint moved (refresh_bestof_lastmod in bestof_routes.py). A photo
page counts as changed when GREATEST(uploaded_at, content_updated_at) — the
same value the sitemap gives as its <lastmod> — is newer than the last
successful submission. The very first run submits the whole set.

Google does not take part in IndexNow; the sitemap remains its channel.

Runs inside the api process as a background task, but the SCHEDULE lives in
site_state (key 'indexnow'), not in a timer: the loop only wakes every
TICK_SECONDS and asks the database whether a run is due. So restarts (deploys,
--reload) neither skip nor repeat a day, and should the api ever run several
workers, the claim — one conditional upsert — lets exactly one of them in.

	value = {"attempted_at": <claim time>, "succeeded_at": <watermark>}

A run is due when succeeded_at is older than the interval AND attempted_at is
older than RETRY_SECONDS (so a failing endpoint is retried hourly, not every
tick). The watermark written on success is the claim time, taken before the
ranking is read, so an edit landing mid-run is picked up by the next one.

Disabled unless INDEXNOW_KEY is set — dev and test stacks never ping. The key
must also be served at https://<site>/<key>.txt; the frontend does that from
the same variable (src/routes/[indexnowKey].txt/+server.ts).
"""
import asyncio
import json
import logging
import os
import urllib.error
import urllib.request
from datetime import datetime
from typing import Optional
from urllib.parse import urlparse

from sqlalchemy import func, text
from sqlalchemy.future import select

from common.database import SessionLocal
from common.models import Photo
from bestof_routes import ranking_terms, ranked, refresh_bestof_lastmod

log = logging.getLogger(__name__)

INDEXNOW_KEY = os.getenv("INDEXNOW_KEY", "").strip()
INDEXNOW_SITE = os.getenv("INDEXNOW_SITE", "https://hillview.cz").rstrip("/")
INDEXNOW_ENDPOINT = os.getenv("INDEXNOW_ENDPOINT", "https://api.indexnow.org/indexnow")
INDEXNOW_TOP_N = int(os.getenv("INDEXNOW_TOP_N", "100"))
INTERVAL_SECONDS = float(os.getenv("INDEXNOW_INTERVAL_HOURS", "24")) * 3600

TICK_SECONDS = 900
RETRY_SECONDS = 3600
STARTUP_DELAY_SECONDS = 60
HTTP_TIMEOUT_SECONDS = 30

STATE_KEY = "indexnow"

# Atomic claim. RETURNING yields a row only when this caller won: the fresh
# INSERT on the very first run, or the UPDATE whose WHERE found the run due.
# A lost race / not-yet-due run returns nothing.
_CLAIM_SQL = text("""
	INSERT INTO site_state (key, value)
	VALUES (:key, jsonb_build_object('attempted_at', now()))
	ON CONFLICT (key) DO UPDATE
		SET value = site_state.value || jsonb_build_object('attempted_at', now()),
			updated_at = now()
		WHERE coalesce((site_state.value->>'attempted_at')::timestamptz, '-infinity')
				< now() - make_interval(secs => :retry)
			AND coalesce((site_state.value->>'succeeded_at')::timestamptz, '-infinity')
				< now() - make_interval(secs => :interval)
	RETURNING (value->>'succeeded_at')::timestamptz AS since, now() AS claimed_at
""")

_SUCCESS_SQL = text("""
	UPDATE site_state
	SET value = value || jsonb_build_object('succeeded_at', CAST(:claimed_at AS timestamptz)),
		updated_at = now()
	WHERE key = :key
""")


def enabled() -> bool:
	return bool(INDEXNOW_KEY)


async def collect_changed_paths(since: Optional[datetime]) -> list[str]:
	"""Site paths of the top-N ranked public photos (and /bestof) changed after `since`.

	`since` None (never succeeded) means everything in scope.
	"""
	async with SessionLocal() as db:
		# Re-fingerprints page 1 (and commits that) so the answer is current
		# even if no crawler has fetched the sitemap since the last change.
		bestof_lastmod = await refresh_bestof_lastmod(db)

		thumbs_up_sub, annotation_sub, score_raw = ranking_terms()
		page_lastmod = func.greatest(Photo.uploaded_at, Photo.content_updated_at)
		rows = (await db.execute(
			ranked(select(Photo.id, page_lastmod), thumbs_up_sub, annotation_sub, score_raw)
			# A private photo's page 404s for a crawler — nothing to announce.
			.where(Photo.is_public == True)
			.limit(INDEXNOW_TOP_N)
		)).all()

	def changed(ts) -> bool:
		return since is None or (ts is not None and ts > since)

	paths = [f"/photo/hillview-{pid}" for pid, ts in rows if changed(ts)]
	if changed(bestof_lastmod):
		paths.insert(0, "/bestof")
	return paths


def _post(urls: list[str]) -> int:
	"""Blocking IndexNow submission; returns the HTTP status (raises on transport errors)."""
	body = json.dumps({
		"host": urlparse(INDEXNOW_SITE).netloc,
		"key": INDEXNOW_KEY,
		"urlList": urls,
	}).encode()
	req = urllib.request.Request(
		INDEXNOW_ENDPOINT,
		data=body,
		headers={"Content-Type": "application/json; charset=utf-8"},
		method="POST",
	)
	try:
		with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
			return resp.status
	except urllib.error.HTTPError as e:
		return e.code


async def run_if_due() -> Optional[int]:
	"""One scheduler tick. Returns the number of URLs submitted, or None if not due / failed."""
	async with SessionLocal() as db:
		row = (await db.execute(
			_CLAIM_SQL, {"key": STATE_KEY, "retry": RETRY_SECONDS, "interval": INTERVAL_SECONDS}
		)).first()
		await db.commit()
	if row is None:
		return None
	since, claimed_at = row

	paths = await collect_changed_paths(since)
	if paths:
		urls = [f"{INDEXNOW_SITE}{p}" for p in paths]
		# No DB session is open across this network call (see get_db in common/database.py).
		status = await asyncio.to_thread(_post, urls)
		# 200 OK, 202 Accepted (key validation pending). Anything else — 400 bad
		# request, 403 key not served/valid, 422 URL/host mismatch, 429 too many —
		# leaves the watermark alone, so the next attempt resubmits the same set.
		if status not in (200, 202):
			log.error(f"IndexNow: submission of {len(urls)} URLs rejected with HTTP {status}; retrying in ~{RETRY_SECONDS // 60} min")
			return None
		log.info(f"IndexNow: submitted {len(urls)} URLs (HTTP {status}) changed since {since}")
	else:
		log.info(f"IndexNow: nothing in the top {INDEXNOW_TOP_N} changed since {since}")

	async with SessionLocal() as db:
		await db.execute(_SUCCESS_SQL, {"key": STATE_KEY, "claimed_at": claimed_at})
		await db.commit()
	return len(paths)


_task: Optional[asyncio.Task] = None


async def start_indexnow():
	global _task
	if not enabled():
		log.info("IndexNow: disabled (INDEXNOW_KEY unset)")
		return
	if _task is not None:
		return

	async def loop():
		await asyncio.sleep(STARTUP_DELAY_SECONDS)
		while True:
			try:
				await run_if_due()
			except asyncio.CancelledError:
				raise
			except Exception:
				# The claim already stamped attempted_at, so this waits RETRY_SECONDS.
				log.exception("IndexNow: run failed")
			await asyncio.sleep(TICK_SECONDS)

	_task = asyncio.create_task(loop())
	log.info(f"IndexNow: scheduler started (site {INDEXNOW_SITE}, top {INDEXNOW_TOP_N}, every {INTERVAL_SECONDS / 3600:g} h)")


async def stop_indexnow():
	global _task
	if _task:
		_task.cancel()
		try:
			await _task
		except asyncio.CancelledError:
			pass
		_task = None
