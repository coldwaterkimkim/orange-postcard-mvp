"""Forward transactional Supabase outbox events through the iMac SOLAPI journal."""
import argparse
import base64
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import sqlite3
import ssl
import sys
import time
from urllib.parse import urlsplit

from solapi_sender import MESSAGE_ID, RequestError, Sender, Solapi, credentials, mobile_number


def worker_token(seed):
    return hmac.new(seed.encode('ascii'), b'orangepostcard/supabase-sms-worker/v1',
                    hashlib.sha256).hexdigest()


class SupabaseQueue:
    def __init__(self, origin, api_key, token):
        url = urlsplit(origin)
        if (url.scheme != 'https' or url.path not in ('', '/') or url.query or url.fragment or
                not re.fullmatch(r'[a-z0-9]{20}\.supabase\.co', url.netloc)):
            raise ValueError('Expected a hosted Supabase project URL')
        self.host = url.netloc
        self.headers = {'Content-Type': 'application/json', 'apikey': api_key}
        if not re.fullmatch(r'sb_publishable_[A-Za-z0-9_-]+', api_key):
            # Older projects may use the JWT-format public anon key.
            parts = api_key.split('.')
            if len(parts) != 3 or not re.fullmatch(r'[A-Za-z0-9_.-]+', api_key):
                raise ValueError('Expected a publishable key')
            claims = json.loads(base64.urlsafe_b64decode(parts[1] + '===').decode('utf8'))
            if not isinstance(claims, dict) or claims.get('role') != 'anon':
                raise ValueError('Expected a publishable key')
            self.headers['Authorization'] = 'Bearer ' + api_key
        self.token = token
        self.context = ssl.create_default_context(cafile=os.environ.get('SSL_CERT_FILE'))
        self.connection = None

    def call(self, name, **parameters):
        if self.connection is None:
            self.connection = http.client.HTTPSConnection(self.host, timeout=15, context=self.context)
        try:
            payload = dict(parameters, p_token=self.token)
            self.connection.request('POST', '/rest/v1/rpc/postcard_sms_' + name,
                                    json.dumps(payload).encode('ascii'), self.headers)
            response = self.connection.getresponse()
            data = response.read(20001)
            if not (200 <= response.status < 300) or len(data) > 20000:
                raise ConnectionError('Outbox returned HTTP ' + str(response.status))
            return json.loads(data) if data else None
        except (OSError, http.client.HTTPException, ValueError):
            self.close()
            raise

    def close(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None


def process_one(queue, sender):
    job = queue.call('pull')
    if job is None:
        return False
    if not isinstance(job, dict) or not re.fullmatch(r'[0-9a-f]{64}', job.get('id', '')):
        raise ValueError('Invalid outbox event')
    ref = job.get('journalId', job['id'])
    if not isinstance(ref, str) or not re.fullmatch(r'[0-9a-f]{64}', ref):
        raise ValueError('Invalid journal reference')
    if job['action'] in ('prepare', 'retry') and job.get('journalId'):
        # Only the active lease can be authorized, exactly once, before the provider call.
        checked = queue.call('confirm', p_id=job['id'], p_lease=job['lease'])
        if not isinstance(checked, dict) or checked.get('send') is not True:
            return True
        try:
            result = sender.send({'id': ref, 'to': job['to'], 'text': job['text']}, tag=True)
        except RequestError as exc:
            result = {'state': 'unknown' if exc.status == 409 else 'failed'}
    elif job['action'] == 'recover':
        # An expired lease is never permission to send. Even a missing journal is ambiguous.
        try:
            result = sender.receipt(ref)
        except RequestError:
            result = {'state': 'unknown'}
    elif job['action'] == 'match' and MESSAGE_ID.fullmatch(job.get('messageId', '')):
        mid = job['messageId']
        try:
            report = sender.provider.delivery(mid, expected_dispatch=ref)
        except (OSError, http.client.HTTPException):
            report = {}
        state = {'delivered': 'delivered', 'failed': 'failed', 'pending': 'accepted'}.get(
            report.get('delivery'), 'unknown')
        result = {'state': state, 'messageId': mid if state != 'unknown' else None,
                  'statusCode': report.get('statusCode')}
    elif job['action'] == 'receipt' and MESSAGE_ID.fullmatch(job.get('messageId', '')):
        mid = job['messageId']
        try:
            report = sender.provider.delivery(mid)
        except (OSError, http.client.HTTPException):
            # Back off this receipt in the queue, not the whole worker. Keep the message id.
            report = {}
        delivery = report.get('delivery')
        result = {'state': delivery if delivery in ('delivered', 'failed') else 'accepted',
                  'messageId': mid, 'statusCode': report.get('statusCode')}
    else:
        raise ValueError('Invalid outbox action')
    code = result.get('statusCode') or result.get('reasonCode')
    acknowledged = queue.call('ack', p_id=job['id'], p_lease=job['lease'],
                              p_state=result['state'], p_message_id=result.get('messageId'),
                              p_status_code=code if isinstance(code, str) and re.fullmatch(r'\d{4}', code) else None)
    if not isinstance(acknowledged, dict) or not acknowledged.get('ok'):
        raise ConnectionError('Outbox lease expired')
    return True


def quota_count(value):
    if value is None or value != int(value) or not 0 <= value <= 2147483647:
        return None
    return int(value)


def report_account(queue, provider, env):
    balance = provider.account('/cash/v1/balance', 'balance')
    total = quota_count(provider.account('/quota/v1/me', 'quota'))
    # Only a separately verified contract can provide an actual remaining count.
    path = env.get('POSTCARD_SOLAPI_QUOTA_PATH', '').strip()
    field = env.get('POSTCARD_SOLAPI_QUOTA_REMAINING_FIELD', '').strip()
    remaining = None
    if path and field and field.split('.')[-1].lower() != 'quota':
        remaining = quota_count(provider.account(path, field))
    queue.call('account', p_balance=balance, p_remaining=remaining,
               p_quota_total=total, p_expect_remaining=bool(path or field))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Authenticate without claiming a message')
    args = parser.parse_args()
    base = Path.home() / 'Library/Application Support/OrangePostcard/solapi-sender'
    journal = Path(os.environ.get('POSTCARD_SOLAPI_STATE', str(base))) / 'journal.sqlite'
    private = credentials(Path.home() / '.config/codex-secrets/credentials.env')
    from_number = mobile_number(os.environ['POSTCARD_SMS_FROM'])
    queue = SupabaseQueue(os.environ['POSTCARD_SUPABASE_URL'],
                          os.environ['POSTCARD_SUPABASE_PUBLISHABLE_KEY'],
                          worker_token(private['POSTCARD_SOLAPI_RELAY_TOKEN']))
    try:
        if args.check:
            result = queue.call('pull', p_probe=True)
            if not isinstance(result, dict) or result.get('ok') is not True:
                raise ConnectionError('Outbox check failed')
            print('Outbox authenticated; sending ' + ('enabled.' if result.get('enabled') else 'disabled.'))
            return
        sender = Sender(journal, from_number, Solapi(private))
        delay = 0
        next_account = 0
        while True:
            if delay:
                time.sleep(delay)
            try:
                if time.monotonic() >= next_account:
                    next_account = time.monotonic() + 300
                    try:
                        report_account(queue, sender.provider, os.environ)
                    except (OSError, http.client.HTTPException, ValueError):
                        print('Account snapshot unavailable.', file=sys.stderr, flush=True)
                processed = process_one(queue, sender)
                # Drain a backlog immediately. Idle lookup latency stays below ten seconds.
                delay = 0 if processed else 10
            except (OSError, http.client.HTTPException, sqlite3.Error, ValueError, KeyError):
                # No response content, recipient, provider key or bearer link enters logs.
                if delay < 20:
                    print('Cloud SMS poll interrupted. Retrying.', file=sys.stderr, flush=True)
                delay = min(120, max(10, delay * 2))
    finally:
        queue.close()


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, KeyError, sqlite3.Error, http.client.HTTPException):
        sys.exit('Cloud SMS configuration or connectivity check failed.')
