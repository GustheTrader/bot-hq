#!/usr/bin/env python3
"""
Nightly copies to Cloudflare R2, run on the bots' computer (Zo) as a process service.

Two jobs, once a day:
  backup  Every Postgres database of the self-hosted Supabase (pg_dump, compressed), its roles, Bot HQ's own SQLite
          database, the Lost Assets CRM (where there is one), and Supabase Storage's files, to the backups bucket.
          The CRM holds people's details: it goes to the private backups bucket only, never to the lake.
          Files are synced; a file deleted on the computer is moved aside (storage/deleted/<date>/) rather than lost.
          How long copies are kept is the bucket's lifecycle rules (daily copies a week, weekly copies five weeks,
          moved-aside files a month), not this script.
  lake    Bot HQ's tables as Apache Iceberg tables in the lake bucket's R2 Data Catalog, refreshed in full, so Superset
          (through DuckDB) and any Iceberg engine can query them. Iceberg keeps each refresh as a snapshot.

Supabase Storage stays where it is (the app files and their permissions); this only adds the off-computer copy.

  python3 scripts/r2-nightly.py             run forever: each job once a day at R2_NIGHTLY_HOUR (UTC, default 9)
  python3 scripts/r2-nightly.py --once      both jobs now, then exit
  python3 scripts/r2-nightly.py --once backup | lake

Settings: a root-only env file (R2_ENV_FILE, default /root/.r2/bothq.env) with R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
R2_SECRET_ACCESS_KEY and R2_CATALOG_TOKEN (an R2 API token with R2 and Data Catalog write on the two buckets), and
optionally R2_BACKUP_BUCKET (bothq-backups), R2_LAKE_BUCKET (bothq-lake). Key values are never printed.
Other settings (environment): PG_BIN (a pg_dump that matches the server's Postgres), PG_HOST, PG_USER,
BOTHQ_DB, LOSTASSETS_CRM_DB, SUPABASE_STORAGE_DIR, R2_WORK_DIR. Each run's result is in R2_WORK_DIR/last.json.
"""
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import time

ENV_FILE = os.environ.get('R2_ENV_FILE', '/root/.r2/bothq.env')
PG_BIN = os.environ.get('PG_BIN', '/opt/supabase/rootfs/db/nix/store/d43fya852vmrp5hws2lrw47ccq1ngakz-postgresql-17.6/bin')
PG_HOST = os.environ.get('PG_HOST', '127.0.0.1')
PG_USER = os.environ.get('PG_USER', 'postgres')
BOTHQ_DB = os.environ.get('BOTHQ_DB', '/home/workspace/Projects/bot-hq/data/grokbot.db')
CRM_DB = os.path.abspath(os.environ.get('LOSTASSETS_CRM_DB') or '/var/lib/lostassets/crm/crm.sqlite')
STORAGE_DIR = os.environ.get('SUPABASE_STORAGE_DIR', '/opt/supabase/data/storage')
WORK = os.environ.get('R2_WORK_DIR', '/var/tmp/r2-nightly')
HOUR = int(os.environ.get('R2_NIGHTLY_HOUR', '9'))

# Bot HQ tables in the lake, each with the columns left out (large, or settings rather than data).
LAKE_TABLES = {
    'bots': ['instructions', 'avatar_image', 'brief'],
    'board_cards': [],
    'board_moves': [],
    'tasks': [],
    'revopt_tasks': ['payload'],
    'routines': ['prompt', 'trigger_config'],
    'approvals': [],
    'projects': ['instructions'],
    'spaces': [],
}
# A column whose name says it holds a secret never leaves the computer, whatever the list above says.
SECRET_COLUMN = ('token', 'secret', 'password', 'passwd', 'api_key', 'apikey', 'credential', 'hash', 'cookie')


def log(msg):
    print(f'{dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")} {msg}', flush=True)


def settings():
    """The env file's values. It must be private: a file others can read means keys others can read."""
    st = os.stat(ENV_FILE)
    if st.st_mode & 0o077:
        raise SystemExit(f'{ENV_FILE} can be read by others; run: chmod 600 {ENV_FILE}')
    out = {}
    for line in open(ENV_FILE, encoding='utf-8'):
        line = line.strip()
        if line and not line.startswith('#') and '=' in line:
            k, v = line.split('=', 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    missing = [k for k in ('R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_CATALOG_TOKEN') if not out.get(k)]
    if missing:
        raise SystemExit(f'{ENV_FILE} is missing {", ".join(missing)}')
    out.setdefault('R2_BACKUP_BUCKET', 'bothq-backups')
    out.setdefault('R2_LAKE_BUCKET', 'bothq-lake')
    return out


def run(cmd, env=None, timeout=3600):
    r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f'{os.path.basename(cmd[0])} failed: {(r.stderr or r.stdout).strip()[-800:]}')
    return r.stdout


def rclone_env(s):
    """rclone's R2 remote from environment variables only: no config file holding the keys."""
    env = dict(os.environ)
    env.update({
        'RCLONE_CONFIG_R2_TYPE': 's3',
        'RCLONE_CONFIG_R2_PROVIDER': 'Cloudflare',
        'RCLONE_CONFIG_R2_ACCESS_KEY_ID': s['R2_ACCESS_KEY_ID'],
        'RCLONE_CONFIG_R2_SECRET_ACCESS_KEY': s['R2_SECRET_ACCESS_KEY'],
        'RCLONE_CONFIG_R2_ENDPOINT': f'https://{s["R2_ACCOUNT_ID"]}.r2.cloudflarestorage.com',
        # A token limited to its buckets may not list or create buckets.
        'RCLONE_CONFIG_R2_NO_CHECK_BUCKET': 'true',
    })
    return env


def copy_crm(work):
    """The Lost Assets CRM as one complete, checked file. Returns what went wrong, or None.

    A problem here is returned, not raised, so it can't stop the Supabase and Bot HQ copies from leaving the computer.
    """
    if not os.path.isdir(os.path.dirname(CRM_DB)):
        return None  # no CRM on this computer
    copy = os.path.join(work, 'lostassets-crm.db')
    try:
        if not os.path.exists(CRM_DB):  # sqlite3 would make an empty one and call it a backup
            raise RuntimeError(f'{CRM_DB} is missing')
        run(['sqlite3', '-cmd', '.timeout 10000', CRM_DB, f".backup '{copy}'"], timeout=600)
        found = run(['sqlite3', copy, 'pragma integrity_check'], timeout=600).strip()
        if found != 'ok':
            raise RuntimeError(f'the copy is damaged: {found[:200]}')
        # An emptied file is a valid, empty database, so also look for the CRM's own table.
        if run(['sqlite3', copy, "select count(*) from sqlite_master where type = 'table' and name = 'leads'"]).strip() != '1':
            raise RuntimeError(f'{CRM_DB} has no leads table')
        return None
    except Exception as e:
        for f in (copy, copy + '-wal', copy + '-shm', copy + '-journal'):
            if os.path.exists(f):
                os.remove(f)  # never upload any part of a copy that failed its check
        return f'Lost Assets CRM not backed up: {e}'


def backup(s, today):
    work = os.path.join(WORK, 'db', today)
    shutil.rmtree(os.path.join(WORK, 'db'), ignore_errors=True)
    os.makedirs(work, mode=0o700)
    pg_env = dict(os.environ)
    dbs = run([f'{PG_BIN}/psql', '-h', PG_HOST, '-U', PG_USER, '-d', 'postgres', '-tAc',
               'select datname from pg_database where not datistemplate and datallowconn order by 1'], pg_env).split()
    for db in dbs:
        run([f'{PG_BIN}/pg_dump', '-h', PG_HOST, '-U', PG_USER, '-Fc', '-Z', 'zstd:6', '-f', os.path.join(work, f'{db}.dump'), db], pg_env)
    run([f'{PG_BIN}/pg_dumpall', '-h', PG_HOST, '-U', PG_USER, '--globals-only', '-f', os.path.join(work, 'globals.sql')], pg_env)
    # SQLite's own online backup: a consistent copy while Bot HQ keeps writing.
    if os.path.exists(BOTHQ_DB):
        run(['sqlite3', BOTHQ_DB, f".backup '{os.path.join(work, 'bothq.db')}'"])
    crm_error = copy_crm(work)
    sqlite = sorted(f for f in os.listdir(work) if f.endswith('.db'))
    size = sum(os.path.getsize(os.path.join(work, f)) for f in os.listdir(work))

    env, b = rclone_env(s), s['R2_BACKUP_BUCKET']
    run(['rclone', 'copy', work, f'r2:{b}/supabase/db/daily/{today}', '--s3-no-check-bucket'], env)
    if dt.date.fromisoformat(today).weekday() == 6:  # Sunday: also a weekly copy, kept longer
        run(['rclone', 'copy', f'r2:{b}/supabase/db/daily/{today}', f'r2:{b}/supabase/db/weekly/{today}'], env)
    files = 0
    if os.path.isdir(STORAGE_DIR):
        run(['rclone', 'sync', STORAGE_DIR, f'r2:{b}/supabase/storage/current',
             '--backup-dir', f'r2:{b}/supabase/storage/deleted/{today}', '--fast-list', '--transfers', '8'], env, timeout=7200)
        files = sum(len(f) for _, _, f in os.walk(STORAGE_DIR))
    shutil.rmtree(os.path.join(WORK, 'db'), ignore_errors=True)
    if crm_error:  # everything else is safely uploaded by now; say the run was not complete
        raise RuntimeError(crm_error)
    return {'databases': dbs, 'sqlite': sqlite, 'dump_bytes': size, 'storage_files': files}


def lake(s, today):
    import duckdb

    con = duckdb.connect()
    for ext in ('sqlite', 'iceberg', 'httpfs'):
        con.execute(f'INSTALL {ext}; LOAD {ext};')
    con.execute("CREATE SECRET r2cat (TYPE ICEBERG, TOKEN ?)", [s['R2_CATALOG_TOKEN']])
    endpoint = f'https://catalog.cloudflarestorage.com/{s["R2_ACCOUNT_ID"]}/{s["R2_LAKE_BUCKET"]}'
    warehouse = f'{s["R2_ACCOUNT_ID"]}_{s["R2_LAKE_BUCKET"]}'
    con.execute(f"ATTACH '{warehouse}' AS lake (TYPE ICEBERG, ENDPOINT '{endpoint}', SECRET r2cat)")
    con.execute(f"ATTACH '{BOTHQ_DB}' AS src (TYPE SQLITE, READ_ONLY)")
    con.execute('CREATE SCHEMA IF NOT EXISTS lake.bothq')
    have = {r[0] for r in con.execute("SELECT table_name FROM duckdb_tables() WHERE database_name='lake' AND schema_name='bothq'").fetchall()}
    rows = {}
    for table, skip in LAKE_TABLES.items():
        cols = [r[0] for r in con.execute(f"SELECT name FROM pragma_table_info('src.{table}')").fetchall()]
        if not cols:
            continue  # not in this Bot HQ's database (yet)
        keep = [c for c in cols if c not in skip and not any(w in c.lower() for w in SECRET_COLUMN)]
        quoted = ', '.join('"%s"' % c for c in keep)
        select = f'SELECT {quoted} FROM src.{table}'
        target = f'lake.bothq.{table}'
        if table in have:
            now = [r[0] for r in con.execute(f"SELECT column_name FROM duckdb_columns() WHERE database_name='lake' AND schema_name='bothq' AND table_name='{table}' ORDER BY column_index").fetchall()]
            if now != keep:  # Bot HQ's table changed shape: start that table afresh
                con.execute(f'DROP TABLE {target}')
                have.discard(table)
        if table in have:
            con.execute('BEGIN')
            con.execute(f'DELETE FROM {target}')
            con.execute(f'INSERT INTO {target} {select}')
            con.execute('COMMIT')
        else:
            con.execute(f'CREATE TABLE {target} AS {select}')
        rows[table] = con.execute(f'SELECT count(*) FROM {target}').fetchone()[0]
    con.close()
    return {'tables': rows}


def save(result):
    os.makedirs(WORK, mode=0o700, exist_ok=True)
    last = os.path.join(WORK, 'last.json')
    try:
        all_ = json.load(open(last))
    except Exception:
        all_ = {}
    all_.update(result)
    json.dump(all_, open(last, 'w'), indent=2)


def job(name, s):
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    t = time.time()
    try:
        out = (backup if name == 'backup' else lake)(s, today)
        log(f'{name} done in {time.time() - t:.0f}s: {json.dumps(out)}')
        save({name: {'ok': True, 'date': today, 'at': time.time(), **out}})
        return True
    except Exception as e:  # one job's failure is reported and the other still runs
        log(f'{name} FAILED: {str(e)[-800:]}')
        save({name: {'ok': False, 'date': today, 'at': time.time(), 'error': str(e)[-800:]}})
        return False


def main():
    args = sys.argv[1:]
    s = settings()
    if '--once' in args:
        which = [a for a in args if a in ('backup', 'lake')] or ['backup', 'lake']
        sys.exit(0 if all([job(n, s) for n in which]) else 1)
    log(f'waiting for {HOUR:02d}:00 UTC each day')
    while True:
        now = dt.datetime.now(dt.timezone.utc)
        nxt = now.replace(hour=HOUR, minute=0, second=0, microsecond=0)
        if nxt <= now:
            nxt += dt.timedelta(days=1)
        time.sleep((nxt - now).total_seconds())
        s = settings()  # keys rotated in the file are read without a restart
        for n in ('backup', 'lake'):
            job(n, s)


if __name__ == '__main__':
    main()
