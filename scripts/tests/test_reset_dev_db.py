"""reset_dev_db finds the database and the services that use it in the resolved
compose config, rather than in a list of its own that would drift from the stack.
These pin the shapes that config and `compose ps` actually come in."""
import importlib.util
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('reset_dev_db', SCRIPTS / 'reset_dev_db.py')
reset_dev_db = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reset_dev_db)

# The resolved config gives `environment` as a list for some services and a
# mapping for others (observed on the dev stack, 2026-12-09).
CONFIG = {'services': {
	'postgres': {'environment': {'POSTGRES_DB': 'hillview', 'POSTGRES_USER': 'hillview'}},
	'api': {'environment': ['DATABASE_URL=postgresql+asyncpg://hillview:pw@localhost:5432/hillview', 'DEV_MODE']},
	'panoramax': {'environment': ['DATABASE_URL=postgresql+asyncpg://panoramax_ro:@localhost:5432/hillview']},
	'places': {'environment': {'DATABASE_URL': 'postgresql+asyncpg://hillview:pw@postgres:5432/hillview'}},
	'umami': {'environment': ['DATABASE_URL=postgresql://hillview:pw@localhost/umami']},
	'worker': {'environment': ['PICS_URL=https://hv.example/pics/']},
	'umami-init': {},
}}


def test_the_database_is_postgres_db():
	assert reset_dev_db.database_name(CONFIG) == 'hillview'


def test_users_of_the_database_whatever_role_or_env_shape():
	assert reset_dev_db.database_users(CONFIG, 'hillview') == ['api', 'panoramax', 'places']


def test_another_database_in_the_cluster_is_not_a_user():
	assert 'umami' not in reset_dev_db.database_users(CONFIG, 'hillview')


def test_running_services_from_either_ps_format():
	lines = '{"Service":"api","State":"running"}\n{"Service":"places","State":"exited"}\n'
	array = '[{"Service":"api","State":"running"},{"Service":"postgres","State":"running"}]'
	assert reset_dev_db.running_services(lines) == {'api'}
	assert reset_dev_db.running_services(array) == {'api', 'postgres'}
	assert reset_dev_db.running_services('') == set()
