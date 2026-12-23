"""The distance table of the second prompt must fit the picture's own shape: level, upright or a stitched panorama."""
import re
import types

import pytest

from analyze_photo import frame_height_35mm, generate_focal_length_context
from analyzer import build_prompt_for_mode, get_focal_length, get_frame_height, panorama_positions

FRAME = {"FocalLength": "200.0 mm"}


def photo(width, height, **data):
	return types.SimpleNamespace(width=width, height=height, exif_data={"data": data})


def panorama(width, height, model="Canon EOS 5DS", stacks=24):
	"""As the pics pipeline uploads them: no FocalLength35efl, one stack of frames for each position."""
	return photo(width, height, Model=model, FocalLength=200, pano_frames=[[FRAME]] * stacks)


def full_height_distance(p):
	"""How far away the table puts a 30 m building that fills the picture's height."""
	text = generate_focal_length_context(get_focal_length(p), get_frame_height(p))
	return int(re.search(r"takes 100% of frame height, it means it is (\d+)m away", text).group(1))


def test_level_photo_keeps_its_table():
	assert full_height_distance(photo(8726, 5840, FocalLength35efl=200)) == 250   # 30 m * 200 / 24


def test_upright_photo_is_36_mm_high():
	assert full_height_distance(photo(5840, 8726, FocalLength35efl=200)) == 167   # it said 250


def test_panorama_is_measured_by_its_frames_scale():
	p = panorama(72453, 8291)   # bf9097a9, from Rumburak
	assert (get_focal_length(p), panorama_positions(p)) == (200, 24)
	assert full_height_distance(p) == 175   # 8291 px of 8688 px to 36 mm
	assert "stitched from 24 such photos" in generate_focal_length_context(200, get_frame_height(p), positions=24)


@pytest.mark.parametrize("p", [
	panorama(72453, 8291, model="Some other body"),
	photo(None, None, FocalLength35efl=200),
	photo(66897, 5133, FocalLength35efl=200),   # a panorama without its frames' records
])
def test_no_table_when_the_height_cannot_be_known(p):
	assert get_frame_height(p) is None
	prompt = build_prompt_for_mode(True, False, 200, True, True, frame_height_mm=None)
	assert "200mm focal length" in prompt and "of frame height" not in prompt


def test_other_shapes_share_the_films_diagonal():
	assert frame_height_35mm(4000, 3000) == pytest.approx(25.96, abs=.01)
	assert frame_height_35mm(3000, 3000) == pytest.approx(30.59, abs=.01)


def test_fused_stack_is_one_photo():
	p = photo(8251, 5411, FocalLength35efl=206.98, stack_frames=[FRAME] * 3)
	assert (panorama_positions(p), get_frame_height(p), get_focal_length(p)) == (1, 24.0, 206.98)


@pytest.mark.parametrize("value, expected", [("50 mm", 50), ("50.0", 50), (50, 50), (None, None)])
def test_focal_length_forms(value, expected):
	assert get_focal_length(photo(3, 2, FocalLength35efl=value)) == expected
