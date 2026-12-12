"""Journal SOLAPI sends and serve the owner-only tailnet diagnostic endpoint."""
import argparse
import hashlib
import hmac
import http.client
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3
import ssl
import stat
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlencode


ID = re.compile(r'[a-zA-Z0-9_-]{1,128}\Z')
MESSAGE_ID = re.compile(r'M[a-zA-Z0-9_-]{8,95}\Z')
TAILNET = ipaddress.IPv4Network('100.64.0.0/10')
CREDENTIAL_NAMES = {'SOLAPI_API_KEY', 'SOLAPI_API_SECRET', 'POSTCARD_SOLAPI_RELAY_TOKEN'}


class RequestError(Exception):
    def __init__(self, status, reason):
        self.status = status
        self.reason = reason


def require_private(path, directory=False):
    info = path.lstat()
    expected = 0o700 if directory else 0o600
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != expected:
        raise ValueError('Private path has incorrect owner, type or permissions')


def credentials(path):
    require_private(path.parent, directory=True)
    require_private(path)
    result = {}
    with path.open(encoding='utf-8') as src:
        for line in src:
            name, sep, value = line.strip().partition('=')
            name = name.strip()
            if name.startswith('export '):
                name = name[7:].strip()
            if not sep or name not in CREDENTIAL_NAMES:
                continue
            value = value.strip()
            if len(value) >= 2 and value[0] in ('"', "'") and value[-1] == value[0]:
                value = value[1:-1]
            if name in result or not re.fullmatch(r'[A-Za-z0-9_+/=.:-]{12,256}', value):
                raise ValueError('Invalid or duplicate SOLAPI credential')
            result[name] = value
    if result.keys() != CREDENTIAL_NAMES or len(result['POSTCARD_SOLAPI_RELAY_TOKEN']) < 32:
        raise ValueError('Missing or incomplete SOLAPI credentials')
    return result


def private_address(value):
    address = ipaddress.IPv4Address(value)
    if address not in TAILNET and not address.is_loopback:
        raise ValueError('A tailnet or loopback IPv4 address is required')
    return str(address)


def mobile_number(value):
    if not isinstance(value, str):
        raise ValueError('Expected a Korean mobile number')
    value = value.replace('-', '').replace(' ', '')
    if value.startswith('+82'):
        value = '0' + value[3:]
    if not re.fullmatch(r'010[0-9]{8}', value):
        raise ValueError('Expected a Korean mobile number')
    return value


def request_type(text):
    if not isinstance(text, str) or not text.strip() or len(text) > 2000:
        raise RequestError(422, 'invalidText')
    try:
        size = len(text.encode('euc_kr'))
    except UnicodeEncodeError:
        raise RequestError(422, 'unsupportedText')
    if size > 2000:
        raise RequestError(422, 'textTooLong')
    return 'SMS' if size <= 90 else 'LMS'


def provider_result(row):
    if not isinstance(row, dict):
        return {'state': 'unknown'}
    code = str(row.get('statusCode', ''))
    mid = row.get('messageId')
    if not re.fullmatch(r'[1-4][0-9]{3}', code):
        return {'state': 'unknown'}
    result = {'state': 'unknown', 'reasonCode': code}
    if isinstance(mid, str) and MESSAGE_ID.fullmatch(mid):
        result['messageId'] = mid
    if code in ('2000', '3000', '4000'):
        result = {'state': 'accepted', 'messageId': mid} if 'messageId' in result else {'state': 'unknown'}
    return result


class Solapi:
    def __init__(self, values):
        self.key = values['SOLAPI_API_KEY']
        self.secret = values['SOLAPI_API_SECRET'].encode('ascii')

    def api(self, method, path, body=None):
        date = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        salt = secrets.token_hex(16)
        signature = hmac.new(self.secret, (date + salt).encode('ascii'), hashlib.sha256).hexdigest()
        headers = {
            'Authorization': 'HMAC-SHA256 apiKey={}, date={}, salt={}, signature={}'.format(
                self.key, date, salt, signature),
            'Content-Type': 'application/json; charset=utf-8',
        }
        # HTTPSConnection connects directly to this host and does not follow redirects.
        conn = http.client.HTTPSConnection('api.solapi.com', timeout=12,
            context=ssl.create_default_context(cafile=os.environ.get('SSL_CERT_FILE')))
        try:
            conn.request(method, path, json.dumps(body).encode('utf-8') if body else None, headers)
            response = conn.getresponse()
            raw = response.read(131073)
            payload = {}
            if len(raw) <= 131072:
                try:
                    value = json.loads(raw)
                    if isinstance(value, dict):
                        payload = value
                except (ValueError, UnicodeError):
                    pass
            return response.status, payload
        finally:
            conn.close()

    def account(self, path, field):
        # Account contracts vary. A missing/invalid field is never treated as zero or infinity.
        if not re.fullmatch(r'/[a-zA-Z0-9/_-]+', path) or not re.fullmatch(r'[a-zA-Z0-9_.]+', field):
            return None
        try:
            status, value = self.api('GET', path)
            for part in field.split('.'):
                value = value.get(part) if isinstance(value, dict) else None
            if (status == 200 and type(value) in (int, float) and 0 <= value <= 1e10
                    and math.isfinite(value)):
                return value
        except (OSError, http.client.HTTPException):
            pass
        return None

    def send(self, *, from_number, to, text, kind, dispatch=None):
        message = {'to': to, 'from': from_number, 'text': text, 'type': kind}
        if dispatch:
            message['customFields'] = {'dispatch': dispatch}
        status, body = self.api('POST', '/messages/v4/send-many/detail', {
            'messages': [message],
            'showMessageList': True,
        })
        failures = body.get('failedMessageList')
        if isinstance(failures, list) and len(failures) == 1:
            result = provider_result(failures[0])
            if 200 <= status < 500 and status != 408 and not body.get('messageList') and 'reasonCode' in result:
                return dict(result, state='failed')
            return {'state': 'unknown'}
        if 400 <= status < 500 and status != 408:
            return {'state': 'failed', 'reasonCode': 'http' + str(status)}
        messages = body.get('messageList')
        if 200 <= status < 300 and isinstance(messages, list) and len(messages) == 1:
            return provider_result(messages[0])
        return {'state': 'unknown'}

    def delivery(self, mid, expected_dispatch=None):
        query = urlencode({'messageId': mid, 'limit': 1})
        status, body = self.api('GET', '/messages/v4/list?' + query)
        rows = body.get('messageList')
        if status != 200 or not isinstance(rows, dict) or mid not in rows or not isinstance(rows[mid], dict):
            return {'delivery': 'unknown'}
        if expected_dispatch:
            metadata = rows[mid].get('customFields')
            if not isinstance(metadata, dict) or metadata.get('dispatch') != expected_dispatch:
                return {'delivery': 'unknown'}
        code = str(rows[mid].get('statusCode', ''))
        if not re.fullmatch(r'[1-4][0-9]{3}', code):
            return {'delivery': 'unknown'}
        delivery = 'delivered' if code == '4000' else 'failed' if code.startswith('4') else 'pending'
        return {'delivery': delivery, 'statusCode': code}


class Sender:
    def __init__(self, journal, from_number, provider, *, only_recipient=None):
        self.journal = journal
        self.from_number = mobile_number(from_number)
        self.only_recipient = mobile_number(only_recipient) if only_recipient is not None else None
        self.provider = provider
        journal.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        require_private(journal.parent, directory=True)
        fd = os.open(str(journal), os.O_CREAT | os.O_NOFOLLOW | os.O_RDWR, 0o600)
        os.close(fd)
        require_private(journal)
        with self.connection() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS messages (
                          id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL)''')

    @contextmanager
    def connection(self):
        db = sqlite3.connect(str(self.journal), timeout=5)
        try:
            with db:
                yield db
        finally:
            db.close()

    def send(self, data, *, tag=False):
        if not isinstance(data, dict) or set(data) != {'id', 'to', 'text'}:
            raise RequestError(400, 'invalidRequest')
        ref, text = data['id'], data['text']
        if not isinstance(ref, str) or not ID.fullmatch(ref):
            raise RequestError(400, 'invalidId')
        try:
            recipient = mobile_number(data['to'])
        except ValueError:
            raise RequestError(422, 'invalidRecipient') from None
        if self.only_recipient is not None and recipient != self.only_recipient:
            raise RequestError(403, 'recipientRestricted')
        kind = request_type(text)
        digest = hashlib.sha256((recipient + '\n' + text).encode('utf-8')).hexdigest()
        unknown = {'state': 'unknown'}
        # Reserve durably before leaving the process. A lost response or a crash cannot
        # cause another paid send when a client repeats the request.
        with self.connection() as db:
            inserted = db.execute('INSERT OR IGNORE INTO messages VALUES (?,?,?)',
                                  (ref, digest, json.dumps(unknown))).rowcount
            if not inserted:
                old_digest, old_result = db.execute('SELECT digest,result FROM messages WHERE id=?', (ref,)).fetchone()
                if not hmac.compare_digest(digest, old_digest):
                    raise RequestError(409, 'idConflict')
                return json.loads(old_result)
        try:
            result = self.provider.send(from_number=self.from_number, to=recipient, text=text, kind=kind,
                                        **({'dispatch': ref} if tag else {}))
        except (OSError, http.client.HTTPException):
            return unknown
        with self.connection() as db:
            db.execute('UPDATE messages SET result=? WHERE id=?', (json.dumps(result), ref))
        return result

    def receipt(self, ref):
        if not ID.fullmatch(ref):
            raise RequestError(400, 'invalidId')
        with self.connection() as db:
            row = db.execute('SELECT result FROM messages WHERE id=?', (ref,)).fetchone()
        if not row:
            raise RequestError(404, 'notFound')
        result = json.loads(row[0])
        if result.get('messageId') and result['state'] == 'accepted':
            try:
                result.update(self.provider.delivery(result['messageId']))
            except (OSError, http.client.HTTPException):
                result['delivery'] = 'unknown'
        return result


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, *args):
        pass

    def reply(self, status, result):
        body = json.dumps(result).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def dispatch(self):
        bearer = self.headers.get('Authorization', '').encode('latin-1')
        if not hmac.compare_digest(bearer, self.server.authorization):
            raise RequestError(401, 'unauthorized')
        if self.command == 'GET' and self.path == '/health':
            return {'ok': True}
        if self.command == 'GET' and self.path.startswith('/status/'):
            return self.server.sender.receipt(self.path[len('/status/'):])
        if self.command != 'POST' or self.path != '/send':
            raise RequestError(404, 'notFound')
        size = self.headers.get('Content-Length', '')
        if not re.fullmatch(r'[0-9]{1,5}', size) or not 0 < int(size) <= 16384:
            raise RequestError(400, 'invalidLength')
        if self.headers.get_content_type() != 'application/json':
            raise RequestError(415, 'invalidContentType')
        try:
            data = json.loads(self.rfile.read(int(size)).decode('utf-8'))
        except (ValueError, UnicodeError, RecursionError):
            raise RequestError(400, 'invalidJson')
        return self.server.sender.send(data)

    def handle_api(self):
        try:
            self.reply(200, self.dispatch())
        except RequestError as error:
            self.reply(error.status, {'state': 'failed', 'reasonCode': error.reason})
        except (sqlite3.Error, OSError):
            self.reply(503, {'state': 'unknown'})

    do_POST = handle_api
    do_GET = handle_api


class Server(ThreadingHTTPServer):
    def verify_request(self, request, client_address):
        return client_address[0] == self.permitted_source

    def handle_error(self, request, client_address):
        print('Request did not complete.', file=sys.stderr, flush=True)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--receipt', metavar='ID')
    args = parser.parse_args()
    values = credentials(Path.home() / '.config/codex-secrets/credentials.env')
    base = Path.home() / 'Library/Application Support/OrangePostcard/solapi-sender'
    journal = Path(os.environ.get('POSTCARD_SOLAPI_STATE', str(base))) / 'journal.sqlite'
    diagnostic_number = mobile_number(os.environ['POSTCARD_SMS_TEST_TO'])
    sender = Sender(journal, os.environ.get('POSTCARD_SMS_FROM', diagnostic_number), Solapi(values),
                    only_recipient=diagnostic_number)
    if args.receipt:
        print(json.dumps(sender.receipt(args.receipt)))
        return
    bind = private_address(os.environ['POSTCARD_SOLAPI_BIND'])
    source = private_address(os.environ['POSTCARD_SOLAPI_SOURCE'])
    port = int(os.environ.get('POSTCARD_SOLAPI_PORT', '18126'))
    with Server((bind, port), Handler) as server:
        server.permitted_source = source
        server.authorization = ('Bearer ' + values['POSTCARD_SOLAPI_RELAY_TOKEN']).encode('ascii')
        server.sender = sender
        server.serve_forever()


if __name__ == '__main__':
    try:
        main()
    except RequestError as exc:
        sys.exit(exc.reason)
    except (ValueError, KeyError, OSError, sqlite3.Error):
        sys.exit('Unable to initialize the private sender. Check network, configuration and file permissions.')
