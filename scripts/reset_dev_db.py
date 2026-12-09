#!/usr/bin/env python3
"""Drop the dev database and rebuild it, empty, from the migrations.

    ./scripts/reset_dev_db.py          show what is in it, ask, reset
    ./scripts/reset_dev_db.py --yes    reset without asking

For getting back to an empty database, e.g. after loading a prod dump and before
running the tests. The clear-database debug endpoint deletes row by row, cascade
by cascade, which takes minutes on a full database. This drops the database
instead and lets the api's prestart (`alembic upgrade heads`) rebuild it. There
is no list of tables to keep in step with the schema, and whatever schema a dump
or another branch left behind goes with it.

What it does, in order:
- drops and recreates POSTGRES_DB inside the postgres service. Only that
  database: the cluster on the postgres volume also holds umami, which deleting
  the volume would take too. `--force` cuts every open connection to the
  database, so don't run it while a test suite is using it;
- restarts the api (starts it, if it was down), whose prestart migrates the
  empty database, and waits until it answers;
- restarts every other running service whose DATABASE_URL names this database,
  so none keeps state from the dropped one. They come from the resolved compose
  config, not from a list kept here.

What survives and what doesn't:
- roles are cluster-wide and survive. Migrations 033/040 re-grant panoramax_ro
  because the role exists; backend/scripts/provision_panoramax_role.sh re-applies
  the grants if Panoramax reads fail;
- migration 001 creates postgis. The tiger geocoder, topology and fuzzystrmatch
  extensions the image's initdb also installed do not come back; nothing uses
  them;
- no users: the test suites create theirs (recreate-test-users);
- files under the upload and pics directories are not touched; the next
  clear-database sweeps them.
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# compose.sh pins the env files and the dev overlay, so this acts on the stack the
# dev box actually runs, and fails where that dev config does not exist.
COMPOSE = [os.path.join(REPO, "compose.sh")]

# The published api port, the same in every host profile (see set_host.py).
API_HEALTH_URL = "http://localhost:8055/api/debug"
# prestart migrates before uvicorn starts, so the first answer means migrated.
API_START_TIMEOUT_S = 300


def compose(*args, capture=False, check=True):
	return subprocess.run(COMPOSE + list(args), check=check, text=True, capture_output=capture)


def service_env(service):
	"""A service's environment as a dict. The resolved config gives a list of
	KEY=VALUE strings for some services and a mapping for others."""
	env = service.get("environment") or {}
	if isinstance(env, list):
		env = dict(item.split("=", 1) if "=" in item else (item, None) for item in env)
	return env


def database_name(config):
	return service_env(config["services"]["postgres"])["POSTGRES_DB"]


def database_users(config, db):
	"""Every service whose DATABASE_URL names `db`, whichever role it connects as."""
	return sorted(
		name for name, service in config["services"].items()
		if (url := service_env(service).get("DATABASE_URL")) and urlsplit(url).path.lstrip("/") == db
	)


def running_services(ps_json):
	"""The services `compose ps --format json` reports as running. Older compose
	prints one JSON object per line, newer prints one array."""
	text = ps_json.strip()
	if not text:
		return set()
	rows = json.loads(text) if text.startswith("[") else [json.loads(line) for line in text.splitlines() if line.strip()]
	return {row["Service"] for row in rows if row.get("State") == "running"}


def psql(sql):
	"""One statement in the dev database, as POSTGRES_USER. Its output, or None if
	it failed (no such table, say)."""
	# The SQL travels as $0, so it needs no quoting inside the sh -c script.
	result = compose(
		"exec", "-T", "postgres", "sh", "-c",
		'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "$0"', sql,
		capture=True, check=False,
	)
	return result.stdout.strip() if result.returncode == 0 else None


def migration_head():
	return psql("SELECT string_agg(version_num, ', ') FROM alembic_version")


def describe():
	photos, users = psql("SELECT count(*) FROM photos"), psql("SELECT count(*) FROM users")
	if photos is None or users is None:
		return "no photos/users tables"
	return f"{photos} photos, {users} users, migration {migration_head()}"


def wait_for_api(timeout_s):
	deadline = time.monotonic() + timeout_s
	while time.monotonic() < deadline:
		try:
			with urllib.request.urlopen(API_HEALTH_URL, timeout=5) as response:
				if response.status == 200:
					return True
		except (urllib.error.URLError, OSError):
			pass
		time.sleep(2)
	return False


def main():
	parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
	parser.add_argument("--yes", action="store_true", help="do not ask before dropping the database")
	args = parser.parse_args()

	config = json.loads(compose("config", "--format", "json", capture=True).stdout)
	db = database_name(config)
	running = running_services(compose("ps", "--format", "json", capture=True).stdout)
	if "postgres" not in running:
		sys.exit("postgres is not running: ./compose.sh up -d postgres")
	others = [name for name in database_users(config, db) if name != "api" and name in running]

	print(f"database {db!r}: {describe()}")
	if not args.yes and input(f"Drop {db!r} and rebuild it empty? [y/N] ").strip().lower() not in ("y", "yes"):
		sys.exit("left as it is")

	compose("exec", "-T", "postgres", "sh", "-c",
		'dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"')
	print(f"dropped and recreated {db!r}")

	if "api" in running:
		compose("restart", "api")
	else:
		compose("up", "-d", "--no-deps", "api")
	print("waiting for the api to migrate the empty database ...")
	if not wait_for_api(API_START_TIMEOUT_S):
		sys.exit(f"the api did not answer within {API_START_TIMEOUT_S}s: ./compose.sh logs --tail 50 api")
	print(f"migrated to {migration_head()}")

	if others:
		compose("restart", *others)
		print(f"restarted {', '.join(others)}, which use the same database")
	print("done: an empty database. The test suites create their users themselves.")


if __name__ == "__main__":
	main()
