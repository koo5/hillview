#!/usr/bin/env python3
"""
The share-card ('og') variant: 1.91:1 for every photo — including the
portraits that get no *_crop — never upscaled, and encoded under the byte
budget WhatsApp's link previews need. Runs create_optimized_sizes
in-process on the dev path, like test_external_pyramid_guard.
"""

import asyncio
import os
import sys

import cv2
import numpy as np
import pytest

sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))

import photo_processor
from photo_processor import (AnonymizationOverride, PhotoProcessor, OG_CARD_TARGET_BYTES,
                             og_card_dimensions, _save_webp_to_budget)

SKIP = AnonymizationOverride(rectangles=[])


@pytest.fixture
def proc(tmp_path, monkeypatch):
	uploads = tmp_path / 'uploads'
	uploads.mkdir()
	monkeypatch.setenv('WORKER_PICS_URL', 'http://pics.test/w')
	return PhotoProcessor(upload_dir=str(uploads))


def _noise(width, height, seed=0):
	# incompressible: no quality step gets it under any sane budget
	return np.random.default_rng(seed).integers(0, 256, (height, width, 3), dtype=np.uint8)


def _foliage(width, height, seed=0):
	# busy but photo-like (lightly smoothed noise): at 1200x630 about 390 KB at q90, 290 KB at q82
	return cv2.GaussianBlur(_noise(width, height, seed), (0, 0), 0.8)


def test_dimensions():
	assert og_card_dimensions(3000, 4000) == (1200, 630)     # portrait: cropped, not skipped
	assert og_card_dimensions(12000, 400) == (761, 400)      # short strip: scaled to fit, not upscaled
	assert og_card_dimensions(640, 480) == (640, 336)
	assert og_card_dimensions(400, 100) is None              # under WhatsApp's 300 px minimum
	assert og_card_dimensions(0, 0) is None


def test_budget_steps_quality_down(tmp_path):
	path = str(tmp_path / 'card.webp')
	rgb = _foliage(1200, 630)
	_save_webp_to_budget(rgb, path, 4, 10**9, qualities=photo_processor.OG_CARD_QUALITIES[:1])
	assert os.path.getsize(path) > OG_CARD_TARGET_BYTES  # the first quality alone would not do
	q = _save_webp_to_budget(rgb, path, 4, OG_CARD_TARGET_BYTES)
	assert q < photo_processor.OG_CARD_QUALITIES[0]
	assert os.path.getsize(path) <= OG_CARD_TARGET_BYTES


def test_budget_unreachable_keeps_the_last_quality(tmp_path):
	path = str(tmp_path / 'card.webp')
	q = _save_webp_to_budget(_noise(1200, 630), path, 4, 1000)
	assert q == photo_processor.OG_CARD_QUALITIES[-1]
	assert os.path.exists(path)


def test_portrait_gets_a_card_under_budget(proc, tmp_path):
	source = tmp_path / 'src.jpg'  # the worker takes only JPEG without HILLVIEW_AUX
	assert cv2.imwrite(str(source), _foliage(1500, 2000), [cv2.IMWRITE_JPEG_QUALITY, 95])
	result = asyncio.run(proc.create_optimized_sizes(
		str(source), '42/p1', 1500, 2000, photo_id='p1',
		anonymization_override=SKIP, fast=True, keep_pics_in_worker=True))
	sizes = result.sizes
	assert '1200_crop' not in sizes  # the crop variants skip portraits; og does not
	card = sizes['og']
	assert (card['width'], card['height']) == (1200, 630)
	assert card['bytes'] <= OG_CARD_TARGET_BYTES
	assert card['path'].startswith('opt/og/42/')
