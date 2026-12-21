#!/usr/bin/env python3
"""Integration tests for GET /api/bestof/near/{photo_id} — the "best photos
around" strip on a photo's page.

Builds its own little neighbourhood (the suite never sees the prod dump):
an anchor photo and ranked neighbours at known distances north of it, each
scored by its number of annotations, and checks that the strip
  - is ordered by score / (1 + km)², not by score alone
  - leaves out the anchor itself, zero-score photos, and anything beyond
    NEAR_RADIUS_M (10 km)
  - ships only the card renditions, and the annotation bodies
  - is empty, not an error, for an unknown photo

Asserts on global ranking state, hence clear_test_database() in setup_method
(see test_bestof_lastmod.py).
"""

import math
import pytest
import requests
import sys
import os

sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.append(os.path.join(os.path.dirname(__file__), '..'))

from utils.base_test import BasePhotoTest
from utils.test_utils import API_URL, clear_test_database, upload_test_image, wait_for_photo_processing
from utils.image_utils import create_test_image_full_gps

ANCHOR_LAT, ANCHOR_LON = 50.0755, 14.4378
# ~111 km per degree of latitude
KM = 1 / 111.0


class TestBestofNear(BasePhotoTest):

	def setup_method(self, method=None):
		super().setup_method(method)
		clear_test_database()
		# The clear takes the test users with it; this recreates them.
		self.__class__.auth_helper.clear_token_cache()
		self.test_token, _ = self.get_different_user_tokens()
		self.test_headers = self.get_auth_headers(self.test_token)

	async def _photo_at(self, filename: str, km_north: float, km_east: float = 0.0) -> str:
		image_data = create_test_image_full_gps(
			200, 150, (0, 128, 255), lat=ANCHOR_LAT + km_north * KM,
			lon=ANCHOR_LON + km_east * KM / math.cos(math.radians(ANCHOR_LAT)), bearing=90.0
		)
		photo_id = await upload_test_image(filename, image_data, "", self.test_token)
		wait_for_photo_processing(photo_id, self.test_token, timeout=30)
		return photo_id

	def _annotate(self, photo_id: str, label: str):
		response = requests.post(
			f"{API_URL}/annotations/photos/{photo_id}",
			json={"body": label, "target": {"selector": {"type": "RECTANGLE", "geometry": {"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4}}}},
			headers=self.test_headers,
		)
		assert response.status_code == 201, response.text

	def _near(self, photo_id: str, **params) -> list:
		response = requests.get(f"{API_URL}/bestof/near/{photo_id}", params=params)
		self.assert_success(response, "bestof near should be public")
		return response.json()["photos"]

	@pytest.mark.asyncio
	async def test_strip_is_weighted_by_distance_and_bounded(self):
		anchor = await self._photo_at("near_anchor.jpg", 0)
		self._annotate(anchor, "Anchor view")
		# score 1 at 0.5 km → 1 / 1.5² ≈ 0.44
		close = await self._photo_at("near_close.jpg", 0.5)
		self._annotate(close, "Close one")
		# score 3 at 3 km → 3 / 4² ≈ 0.19: more score, but farther — ranks second.
		# (Linear 1 + km would have put it first: 3 / 4 = 0.75 > 1 / 1.5.)
		far = await self._photo_at("near_far.jpg", 3)
		for label in ("Far A", "Far B", "Far C"):
			self._annotate(far, label)
		# score 5, but 20 km away: outside the radius
		distant = await self._photo_at("near_distant.jpg", 20)
		for label in ("D1", "D2", "D3", "D4", "D5"):
			self._annotate(distant, label)
		# next door, but zero score: not in the ranking at all
		unranked = await self._photo_at("near_unranked.jpg", 0.1)

		strip = self._near(anchor)
		ids = [p["id"] for p in strip]
		assert ids == [close, far], ids
		assert anchor not in ids and distant not in ids and unranked not in ids

		first = strip[0]
		assert first["uid"] == f"hillview-{close}"
		assert first["annotations"] == ["Close one"]
		assert first["score"] == 1
		assert 400 <= first["distance_m"] <= 600, first["distance_m"]
		# only the card renditions leave the server (the page serializes them)
		for p in strip:
			assert set(p["sizes"]) <= {"320_crop", "320"}, p["sizes"]

		# limit is honoured
		assert [p["id"] for p in self._near(anchor, limit=1)] == [close]

	@pytest.mark.asyncio
	async def test_radius_reaches_as_far_east_as_north(self):
		# The search is narrowed by a box in degrees before the exact radius
		# test, and a degree of longitude here is only ~71 km: 9.5 km east is
		# 0.133°, outside a box sized as if it were latitude (0.091°). Catches a
		# box that forgets the cos(latitude) and silently drops the sideways views.
		anchor = await self._photo_at("near_ew_anchor.jpg", 0)
		east = await self._photo_at("near_ew_east.jpg", 0, km_east=9.5)
		self._annotate(east, "East, inside")
		# ...and the box is only a box: its corner, 8 km south and 8 km west
		# (11.3 km away), is inside it and outside the radius
		corner = await self._photo_at("near_ew_corner.jpg", -8, km_east=-8)
		self._annotate(corner, "Corner, outside")

		strip = self._near(anchor)
		assert [p["id"] for p in strip] == [east], strip
		assert 9_300 <= strip[0]["distance_m"] <= 9_700, strip[0]["distance_m"]

	@pytest.mark.asyncio
	async def test_unknown_photo_gets_an_empty_strip(self):
		assert self._near("00000000-0000-0000-0000-000000000000") == []
