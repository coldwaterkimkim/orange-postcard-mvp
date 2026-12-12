"""Stream a private-schema PostgreSQL snapshot to age, or rehearse recovery offline."""
import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess as sp
import sys
import time

from postcard_cleanup import TABLES, cleanup
from postcard_pg import (Session, Stop, child_env, connection, digest_file, isolated_cluster, private,
                         require, save_json, table_signature, target)

DAY = 86400
STATUS = 'backup-status.json'
REQUIRED = set(TABLES) | {'settings', 'lookup_challenges', 'lookup_sessions', 'lookup_verify_limits',
                          'postcard_number_cutoff', 'admin_sessions', 'admin_login_limit',
                          'guest_inquiry_submissions'}


def inventory(db):
    tables = db.one("""select json_agg(tablename order by tablename)
                      from pg_tables where schemaname='postcard'""")
    require(tables and REQUIRED <= set(tables), "Incomplete postcard schema.")
    return {t: table_signature(db, t) for t in tables}


def validate_key(path, identity=False):
    # Restrict age input to one native X25519 key. No plugins, SSH or prompts.
    keys = [line.strip() for line in private(path).read_text().splitlines()
            if line.strip() and not line.strip().startswith('#')]
    pattern = r'AGE-SECRET-KEY-1[A-Z0-9]+' if identity else r'age1[a-z0-9]+'
    require(len(keys) == 1 and re.fullmatch(pattern, keys[0]), "Expected one native age key.")


def stream_dump(env, recipient, file):
    validate_key(recipient)
    with Session(env) as db:
        db.query('begin isolation level repeatable read read only')
        require(db.one("""select to_json(not rolsuper and not rolcreaterole
                    and not has_schema_privilege('postcard','create')
                    and not exists (select from pg_class where relnamespace='postcard'::regnamespace
                      and relkind in ('r','p') and has_table_privilege(oid,'insert,update,delete,truncate,trigger'))
                    and not exists (select from pg_proc where pronamespace='public'::regnamespace
                      and proname like 'postcard_sms_%' and has_function_privilege(oid,'execute')))
                  from pg_roles where rolname=current_user"""),
                "Use a separate read-only backup role without SMS execution rights.")
        snapshot = db.one('select to_json(pg_export_snapshot())')
        header = {'version': 1, 'target': target(env), 'backupAt': int(time.time()),
                  'tables': inventory(db)}
        # One encrypted stream. Only the encrypted temporary file reaches disk.
        with sp.Popen(['age', '-e', '-R', str(recipient.resolve())], env=child_env(),
                      stdin=sp.PIPE, stdout=file, stderr=sp.DEVNULL) as age:
            age.stdin.write(json.dumps(header, separators=(',', ':')).encode() + b'\n')
            age.stdin.flush()
            sp.run(['pg_dump', '-w', '-Fc', '--schema=postcard', '--strict-names', '--no-privileges',
                    '--no-publications', '--no-subscriptions', '--no-tablespaces', '--snapshot', snapshot],
                   stdin=sp.DEVNULL, stdout=age.stdin, stderr=sp.DEVNULL, env=env, check=True)
            age.stdin.close()
            require(age.wait() == 0, "Encryption failed.")
        return header


def rotate(folder, prefix, now):
    expired = now - 14 * DAY
    removed = 0
    for path in folder.iterdir():
        match = re.fullmatch(re.escape(prefix) + r'(\d{8}T\d{6}Z)-[0-9a-f]{12}\.pg\.age', path.name)
        if not match or path.is_symlink() or not path.is_file():
            continue
        stamp = datetime.strptime(match[1], '%Y%m%dT%H%M%SZ').replace(tzinfo=timezone.utc)
        if stamp.timestamp() >= expired or path.stat().st_mtime >= expired:
            continue
        with private(path).open('rb') as f:
            require(f.read(22) == b'age-encryption.org/v1\n', "Unrecognized archive. Retained.")
        path.unlink()
        removed += 1
    return removed


def backup(env, folder, recipient):
    now = int(time.time())
    prefix = 'postcard-v1-' + target(env)[:16] + '-'
    stamp = datetime.fromtimestamp(now, timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    archive = folder / (prefix + stamp + '-' + secrets.token_hex(6) + '.pg.age')
    partial = archive.with_suffix('.partial')
    try:
        with os.fdopen(os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f:
            header = stream_dump(env, recipient, f)
            f.flush()
            os.fsync(f.fileno())
        checksum = digest_file(partial)
        os.link(partial, archive)  # publish without overwriting a previous backup
    finally:
        partial.unlink(missing_ok=True)
    pruned = rotate(folder, prefix, now)
    return {'archive': archive.name, 'archiveSha256': checksum, 'backupAt': header['backupAt'],
            'pruned': pruned, 'tables': len(header['tables'])}


def daily(folder, recipient, get_env):
    private(folder, directory=True)
    # Lock the private folder itself. An interrupted or failed attempt is visible
    # independently of the previous success and never discloses connection errors.
    fd = os.open(folder, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        status = folder / STATUS
        previous = json.loads(private(status).read_text()) if status.exists() else {}
        report = {'ok': False, 'state': 'running', 'attemptedAt': int(time.time()),
                  'lastSuccessAt': previous.get('lastSuccessAt')}

        def publish():
            temp = folder / ('.status-' + secrets.token_hex(6))
            save_json(temp, report)
            temp.replace(status)

        publish()
        try:
            result = backup(get_env(), folder, recipient)
            report.update(result, ok=True, state='complete', lastSuccessAt=int(time.time()))
            report['backup_completed_ms'] = report['lastSuccessAt'] * 1000
        except Exception:
            report['state'] = 'failed'
            raise
        finally:
            publish()
        return report
    finally:
        os.close(fd)


def restore(env, archive, identity):
    # Restore schema and rows as an unprivileged role. There is no public RPC
    # schema, cron, application process, inherited API key, or TCP listener.
    with Session(env) as db:
        db.query("""create role drill_restore login nosuperuser nocreatedb nocreaterole;
                    grant create on database postgres to drill_restore;
                    grant usage on schema extensions to drill_restore""")
    local = dict(env, PGUSER='drill_restore')
    with sp.Popen(['age', '-d', '-i', str(identity.resolve()), str(archive.resolve())],
                  stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.DEVNULL, env=child_env(), bufsize=0) as age:
        # Unbuffered to leave the PGDMP prefix in the same pipe for pg_restore.
        header = json.loads(age.stdout.readline(1048576))
        require(header['version'] == 1, "Unsupported backup version.")
        sp.run(['pg_restore', '-w', '--exit-on-error', '--single-transaction', '--no-owner',
                '--no-privileges', '--no-publications', '--no-subscriptions', '--no-tablespaces',
                '-d', 'postgres'], stdin=age.stdout, stdout=sp.DEVNULL, stderr=sp.DEVNULL, env=local, check=True)
        require(not age.stdout.read(1) and age.wait() == 0, "Archive verification failed.")
    with Session(local) as db:
        require(inventory(db) == header['tables'], "Restored table counts or row digests differ.")
        db.query("""update postcard.settings set value='0'
                    where key in ('sms_enabled','posthog_enabled','analytics_enabled','mock_checkout_enabled','payapp_checkout_enabled');
                    delete from postcard.settings where key in
                         ('worker_sha256','bridge_sha256','analytics_worker_sha256','analytics_environment')""")
        require(db.one("""select to_json(not exists (select from postcard.settings where
             key in ('sms_enabled','posthog_enabled','analytics_enabled','mock_checkout_enabled','payapp_checkout_enabled') and value<>'0')
             and not exists (select from postcard.settings where key in ('analytics_environment','analytics_worker_sha256'))
             and not exists (select from pg_extension where extname not in ('plpgsql','pgcrypto')))"""),
             "Isolation check failed.")
    return header, local


def drill(work, archive, identity, receipt, manifest_path=None):
    validate_key(identity, identity=True)
    checksum = digest_file(archive)
    with isolated_cluster(work) as env:
        header, local = restore(env, archive, identity)
        report = {'target': header['target'], 'archiveSha256': checksum, 'backupAt': header['backupAt'],
                  'restored': {t: v['rows'] for t, v in header['tables'].items()}}
        if manifest_path:
            raw = private(manifest_path).read_bytes()
            report['manifestSha256'] = hashlib.sha256(raw).hexdigest()
            manifest = json.loads(raw)
            require(manifest['version'] == 1 and manifest['target'] == header['target'] and
                    manifest['createdAt'] <= header['backupAt'], "Backup predates review or target differs.")
            report.update(cleanup(local, manifest))
        require(digest_file(archive) == checksum, "Archive changed during recovery.")
    report.update(verified=True, completedAt=int(time.time()))
    save_json(receipt, report)
    return report


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='mode', required=True)
    run = commands.add_parser('daily')
    run.add_argument('--folder', type=Path, required=True)
    run.add_argument('--recipient', type=Path, required=True)
    run.add_argument('--notify', action='store_true', help='Show a local macOS alert on failure')
    verify = commands.add_parser('drill')
    for flag in ('work', 'archive', 'identity', 'receipt'):
        verify.add_argument('--' + flag, type=Path, required=True)
    verify.add_argument('--manifest', type=Path)
    args = parser.parse_args()
    try:
        if args.mode == 'daily':
            print(json.dumps(daily(args.folder, args.recipient, lambda: connection('BACKUP'))))
        else:
            print(json.dumps(drill(args.work, args.archive, args.identity, args.receipt, args.manifest)))
    except Exception as exc:
        if getattr(args, 'notify', False):
            sp.run(['/usr/bin/osascript', '-e', 'display notification "암호화 백업을 확인하세요." '
                    'with title "오렌지포스트카드 백업 실패"'], env=child_env(), stderr=sp.DEVNULL)
        sys.exit(str(exc) if isinstance(exc, Stop) else "Backup or recovery failed. Check local status and inputs.")


if __name__ == '__main__':
    main()
