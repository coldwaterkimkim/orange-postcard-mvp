"""Run the existing daily backup and optionally report only its timestamps to the admin dashboard."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import ssl
import stat
import subprocess
import sys
import time

TOKEN = 'POSTCARD_BACKUP_HEALTH_TOKEN'
RPC = '/rest/v1/rpc/postcard_backup_health'
STATUS = 'backup-status.json'


def private_file(path):
    folder = path.parent.lstat()
    if not stat.S_ISDIR(folder.st_mode) or folder.st_uid != os.getuid() or stat.S_IMODE(folder.st_mode) != 0o700:
        raise ValueError('Private folder required.')
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'r', encoding='utf-8') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError('Private file required.')
        yield from source


def field(name, pattern):
    # One literal dotenv field, never the database, worker or application credentials.
    found = None
    for line in private_file(Path.home() / '.config/codex-secrets/credentials.env'):
        key, sep, value = line.strip().partition('=')
        if sep and key.strip() == name:
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                value = value[1:-1]
            if found is not None or not re.fullmatch(pattern, value):
                raise ValueError('Invalid backup health configuration.')
            found = value
    if not found:
        raise ValueError('Backup reporting is not configured.')
    return found


def token():
    return field(TOKEN, r'[0-9a-f]{64}')


def post(times):
    if (set(times) not in ({'backup_attempted_ms'}, {'backup_attempted_ms', 'backup_completed_ms'},
                           {'backup_attempted_ms', 'backup_failed_ms'}) or
            any(type(value) is not int or not 10**12 <= value < 10**13 for value in times.values())):
        return False
    url = os.environ.get('POSTCARD_SUPABASE_URL') or field('POSTCARD_SUPABASE_URL', r'https://[a-z0-9]{20}\.supabase\.co/?')
    key = os.environ.get('POSTCARD_SUPABASE_PUBLISHABLE_KEY') or field(
        'POSTCARD_SUPABASE_PUBLISHABLE_KEY', r'sb_publishable_[A-Za-z0-9_-]+')
    match = re.fullmatch(r'https://([a-z0-9]{20}\.supabase\.co)/?', url)
    if not match or not re.fullmatch(r'sb_publishable_[A-Za-z0-9_-]+', key):
        raise ValueError('Hosted project and publishable key required.')
    body = json.dumps({'p_token': token(), 'p_times': times}).encode('ascii')
    client = http.client.HTTPSConnection(match[1], timeout=8, context=ssl.create_default_context())
    try:
        client.request('POST', RPC, body, {'Content-Type': 'application/json', 'apikey': key})
        response = client.getresponse()
        if response.status != 200:
            return False
        reply = response.read(257)
        return len(reply) <= 256 and json.loads(reply).get('ok') is True
    finally:
        client.close()


def report(times):
    # Reporting must not suppress the backup or leak a remote error body into launchd logs.
    try:
        return post(times)
    except (OSError, ValueError, KeyError, AttributeError, http.client.HTTPException):
        return False


def identity(path):
    try:
        info = path.lstat()
        return info.st_ino, info.st_mtime_ns
    except OSError:
        return None


def completed(path, previous, start, end):
    # daily atomically publishes a new file. A prior success is not the current job's result.
    try:
        if identity(path) == previous or path.lstat().st_size > 16384:
            return None
        data = json.loads(''.join(private_file(path)))
        if not isinstance(data, dict) or data.get('state') != 'complete' or data.get('ok') is not True:
            return None
        if not all(type(data.get(k)) is int for k in ('attemptedAt', 'lastSuccessAt', 'backup_completed_ms')):
            return None
        if (start <= data['attemptedAt'] <= data['lastSuccessAt'] <= end and
                data['backup_completed_ms'] == data['lastSuccessAt'] * 1000):
            return data['backup_completed_ms']
    except (OSError, ValueError, RecursionError):
        pass
    return None


def daily(folder, recipient, notify):
    enabled = os.environ.get('POSTCARD_BACKUP_HEALTH_ENABLED') == '1'
    path = folder / STATUS
    start = int(time.time())
    times = {'backup_attempted_ms': start * 1000}
    if enabled:
        report(times.copy())  # a crash after this point leaves an unconfirmed attempt
        previous = identity(path)
    cmd = [sys.executable, '-B', str(Path(__file__).with_name('postcard_backup.py')), 'daily',
           '--folder', str(folder), '--recipient', str(recipient)]
    if notify:
        cmd.append('--notify')
    # Only the original backup process reads its DB credential. Never pass a reporting token to it.
    child_env = {key: os.environ[key] for key in ('PATH', 'HOME') if key in os.environ}
    try:
        code = subprocess.run(cmd, env=child_env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, check=False).returncode
    except OSError:
        code = 1
    if not enabled:
        return 1 if code else 0
    end = int(time.time())
    if code > 0:
        times['backup_failed_ms'] = end * 1000
    elif code == 0:
        stamp = completed(path, previous, start, end)
        if stamp is not None:
            times['backup_completed_ms'] = stamp
    # A signal, missing file or inconsistent completion must not refresh the success time.
    confirmed = report(times) or report(times)
    if code:
        return 1
    return 0 if confirmed and 'backup_completed_ms' in times else 2


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['daily'])
    parser.add_argument('--folder', required=True, type=Path)
    parser.add_argument('--recipient', required=True, type=Path)
    parser.add_argument('--notify', action='store_true')
    args = parser.parse_args()
    code = daily(args.folder, args.recipient, args.notify)
    if code:
        print('Daily backup failed or was interrupted.' if code == 1 else
              'Backup completion or status reporting is unconfirmed.', file=sys.stderr)
    return code


if __name__ == '__main__':
    sys.exit(main())
