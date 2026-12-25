"""Catalog clients read these fields unguarded; see configuration() in main."""
import httpx
import pytest

import main


@pytest.mark.asyncio
async def test_configuration_has_the_reference_server_shapes():
	async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='http://internal:8058') as client:
		response = await client.get('/api/configuration')
	assert response.status_code == 200
	config = response.json()
	for field in ('name', 'description', 'geo_coverage'):
		text = config[field]
		assert set(text['langs']) == {'en', 'cs', 'fr'}, field
		assert all(text['langs'].values()), field
		assert text['label'] == text['langs']['en'], field
	assert config['name']['label'] == main.settings.instance_name()
	assert config['auth'] == {'enabled': False, 'registration_is_open': False}
	assert config['license']['id'] and config['license']['url']
	assert config['logo'] and config['color']
