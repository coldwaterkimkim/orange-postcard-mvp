"""Shared, private PostgreSQL client and disposable restore cluster. Python 3.10+."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess as sp
import secrets
from contextlib import contextmanager
from urllib.parse import unquote, urlsplit


class Stop(Exception):
    """Only fixed, non-sensitive messages may be shown to the operator."""


def require(condition, message):
    if not condition:
        raise Stop(message)


def private(path, directory=False):
    path = Path(path)
    info = path.lstat()
    check = stat.S_ISDIR if directory else stat.S_ISREG
    require(check(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "Expected an owner-only regular file or directory.")
    return path


def digest_file(path):
    digest = hashlib.sha256()
    with private(path).open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def save_json(path, data):
    private(path.parent, directory=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
        json.dump(data, f, sort_keys=True, indent=2)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())
    return digest_file(path)


def child_env():
    # No inherited PG*, dotenv, Solapi, PostHog, service file or startup hooks.
    return {'PATH': os.environ['PATH'], 'LC_ALL': 'C', 'PGCONNECT_TIMEOUT': '10',
            'PGCLIENTENCODING': 'UTF8', 'PGOPTIONS': '-c timezone=UTC -c row_security=off '
            '-c lock_timeout=5s -c statement_timeout=300s -c idle_in_transaction_session_timeout=600s'}


def connection(purpose):
    require(purpose in ('BACKUP', 'CLEANUP'), "Unknown database role.")
    key = 'POSTCARD_' + purpose + '_DATABASE_URL'
    folder = private(Path.home() / '.config/codex-secrets', directory=True)
    values = []
    with private(folder / 'credentials.env').open() as source:
        for line in source:
            name, sep, value = line.strip().partition('=')
            if sep and name.strip() == key:
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                    value = value[1:-1]
                values.append(value)
    require(len(values) == 1, f"Configure exactly one literal {key}.")
    url = urlsplit(values.pop())
    require(url.scheme == 'postgresql' and url.username and url.password and
            re.fullmatch(r'[a-zA-Z0-9_.-]+', url.hostname or '') and
            re.fullmatch(r'/[a-zA-Z0-9_-]+', url.path) and not url.query and not url.fragment,
            "Use a plain PostgreSQL URL without parameters.")
    root_cert = 'system'
    if purpose == 'BACKUP' and url.hostname == 'aws-1-ap-northeast-2.pooler.supabase.com':
        root_cert = str(private(Path(__file__).resolve().parents[1] / 'supabase-prod-ca-2021.crt'))
    return dict(child_env(), PGHOST=url.hostname, PGPORT=str(url.port or 5432),
                PGUSER=unquote(url.username), PGPASSWORD=unquote(url.password), PGDATABASE=url.path[1:],
                PGSSLMODE='verify-full', PGSSLROOTCERT=root_cert, PGGSSENCMODE='disable')


def target(env):
    name = [env[k] for k in ('PGHOST', 'PGPORT', 'PGDATABASE')]
    # A shared session pooler can route role.project users to different tenants.
    if '.pooler.supabase.com' in env['PGHOST']:
        project = env['PGUSER'].partition('.')[2]
        require(project, "Missing pooler project reference.")
        name.append(project)
    return hashlib.sha256(json.dumps(name).encode()).hexdigest()


class Session:
    """Single psql backend. Leaving the context with an open transaction rolls it back."""
    def __init__(self, env):
        self.proc = sp.Popen(['psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1'], env=env,
                             stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL,
                             text=True, encoding='utf8')

    def __enter__(self):
        return self

    def query(self, sql):
        # Only static SQL and validated identifiers enter this channel. PostgreSQL
        # errors can contain whole customer records, so never forward stderr.
        self.proc.stdin.write(sql + '\n;\n\\echo __done__\n')
        self.proc.stdin.flush()
        lines = []
        for line in self.proc.stdout:
            if line == '__done__\n':
                return lines
            lines.append(line)
        raise Stop("PostgreSQL stopped. Check connection, privileges, schema or locks.")

    def one(self, sql):
        rows = self.query(sql)
        require(len(rows) == 1, "Expected one PostgreSQL result.")
        return json.loads(rows[0])

    def __exit__(self, kind, *_):
        try:
            self.proc.stdin.close()
        finally:
            self.proc.stdout.close()
            if self.proc.wait() and not kind:
                raise Stop("PostgreSQL session failed.")


def table_signature(db, table, where='true', row='to_jsonb(t)'):
    # Ordered fixed-width hashes keep distinct rows and duplicates, without
    # returning customer fields or depending on physical heap order.
    require(re.fullmatch(r'[a-z][a-z0-9_]*', table), "Unsupported table name.")
    return db.one(f"""
        select json_build_object('rows',count(*), 'sha256',
          encode(sha256(convert_to(coalesce(string_agg(d,'' order by d collate "C"),''),'UTF8')),'hex'))
        from (select encode(sha256(convert_to(({row})::text,'UTF8')),'hex') as d
              from postcard.{table} t where {where}) s""")


@contextmanager
def isolated_cluster(work):
    """Always create our own server, never take a destination DSN or start a worker."""
    base = private(work, directory=True).resolve()
    root = base / secrets.token_hex(3)
    root.mkdir(mode=0o700)
    ctl = ['pg_ctl', '-D', str(root), '-w']
    env = dict(child_env(), PGHOST=str(root), PGPORT='5432', PGDATABASE='postgres',
               PGUSER='drill_admin', PGSSLMODE='disable')
    opts = dict(env=env, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    try:
        require(len(os.fsencode(root)) + len('/.s.PGSQL.5432') < 104,
                "Use a shorter private work directory for the PostgreSQL socket.")
        sp.run(['initdb', '-D', str(root), '-U', env['PGUSER'], '-E', 'UTF8', '--locale=C',
                '--auth-local=trust', '--auth-host=reject'], check=True, **opts)
        with (root / 'postgresql.conf').open('a') as f:
            f.write("\nlisten_addresses = ''\nunix_socket_directories = '.'\n"
                    "unix_socket_permissions = 0700\nlog_min_error_statement = panic\n"
                    "log_statement = 'none'\nshared_preload_libraries = ''\n")
        sp.run(ctl + ['start'], check=True, **opts)
        with Session(env) as db:
            require(db.one("select to_json(inet_server_addr() is null and current_setting('listen_addresses')='')"),
                    "Expected a socket-only cluster.")
            db.query("create schema extensions; create extension pgcrypto with schema extensions")
        yield env
    finally:
        if (root / 'postmaster.pid').exists():
            sp.run(ctl + ['stop', '-m', 'fast'], check=True, **opts)
        shutil.rmtree(root)
