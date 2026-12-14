"""Offline tests. No existing credentials, PostgreSQL connection, backup or notification."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import postcard_backup_health as health
import postcard_pg

START = 1800000000
ATTEMPT = {'backup_attempted_ms': START * 1000}
SUCCESS = dict(ATTEMPT, backup_completed_ms=(START + 7) * 1000)
FAILURE = dict(ATTEMPT, backup_failed_ms=(START + 9) * 1000)
STATUS = {'state': 'complete', 'ok': True, 'attemptedAt': START + 1, 'lastSuccessAt': START + 7,
          'backup_completed_ms': SUCCESS['backup_completed_ms'], 'archive': 'private-test',
          'archiveSha256': 'private-test', 'tables': 35, 'pruned': 3}
HOST = 'x' * 20 + '.supabase.co'


class HealthTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        work = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.path = self.root / health.STATUS
        self.key = self.root / '.config/codex-secrets/credentials.env'
        self.key.parent.mkdir(parents=True, mode=0o700)
        self.key.write_text('POSTCARD_BACKUP_DATABASE_URL=not-used\n' + health.TOKEN + '="' + 'b' * 64 + '"\n')
        self.key.chmod(0o600)
        env = {'HOME': str(self.root), 'PATH': '/usr/bin', 'POSTCARD_BACKUP_HEALTH_ENABLED': '1',
               'POSTCARD_SUPABASE_URL': 'https://' + HOST, 'POSTCARD_SUPABASE_PUBLISHABLE_KEY': 'sb_publishable_mock',
               'POSTCARD_SMS_FROM': 'not-used', 'PGPASSWORD': 'not-used'}
        stack.enter_context(patch.dict(os.environ, env, clear=True))
        self.client = stack.enter_context(patch.object(health.http.client, 'HTTPSConnection'))
        self.response = self.client.return_value.getresponse.return_value
        self.response.status = 200
        self.response.read.return_value = b'{"ok":true}'
        self.child = stack.enter_context(patch.object(health.subprocess, 'run'))
        stack.enter_context(patch.object(health.ssl, 'create_default_context', return_value=object()))
        stack.enter_context(patch.object(health.time, 'time', side_effect=[START, START + 9]))

    def test_scheduled_run_uses_only_literal_project_fields(self):
        with self.key.open('a') as f:
            for key in ('POSTCARD_SUPABASE_URL', 'POSTCARD_SUPABASE_PUBLISHABLE_KEY'):
                f.write(f'{key}="{os.environ.pop(key)}"\n')
        self.assertTrue(health.post({'backup_attempted_ms': START * 1000}))
        self.client.assert_called_once()
        self.assertNotIn('not-used', repr(self.client.return_value.request.call_args))

    def test_pooler_backup_uses_private_ca_and_verifies_hostname(self):
        host = 'aws-1-ap-northeast-2.pooler.supabase.com'
        url = f'postgresql://reader.project:fixture@{host}:5432/postgres'
        self.key.write_text('POSTCARD_BACKUP_DATABASE_URL=' + url + '\nPOSTCARD_CLEANUP_DATABASE_URL=' + url)
        cert = self.root / 'supabase-prod-ca-2021.crt'
        with patch.object(postcard_pg, '__file__', str(self.root / 'scripts' / 'postcard_pg.py')):
            with self.assertRaises(FileNotFoundError):
                postcard_pg.connection('BACKUP')
            cert.touch(mode=0o600)
            env = postcard_pg.connection('BACKUP')
            self.assertEqual(env['PGSSLROOTCERT'], str(cert.resolve()))
            self.assertEqual(env['PGSSLMODE'], 'verify-full')
            self.assertEqual(postcard_pg.connection('CLEANUP')['PGSSLROOTCERT'], 'system')

    def publish(self, record):
        path = self.root / 'status.tmp'
        path.write_text(json.dumps(record))
        path.chmod(0o600)
        path.replace(self.path)

    def run_daily(self, record=None, code=0):
        def simulate(*args, **kwargs):
            if record is not None:
                self.publish(record)
            return Mock(returncode=code)
        self.child.side_effect = simulate
        return health.daily(self.root, self.root / 'recipient.txt', True)

    def reports(self):
        payloads = []
        for call in self.client.return_value.request.call_args_list:
            method, path, body, headers = call.args
            self.assertEqual((method, path), ('POST', '/rest/v1/rpc/postcard_backup_health'))
            self.assertEqual(headers, {'Content-Type': 'application/json', 'apikey': 'sb_publishable_mock'})
            data = json.loads(body)
            self.assertEqual(set(data), {'p_token', 'p_times'})
            self.assertEqual(data['p_token'], 'b' * 64)
            payloads.append(data['p_times'])
        return payloads

    def test_send_only_timestamps_and_keep_processes_separate(self):
        self.assertEqual(self.run_daily(STATUS), 0)
        self.assertEqual(self.reports(), [ATTEMPT, SUCCESS])
        self.assertEqual(self.client.call_args.args, (HOST,))
        cmd = self.child.call_args.args[0]
        self.assertEqual(Path(cmd[2]).name, 'postcard_backup.py')
        self.assertEqual(cmd[3:], ['daily', '--folder', str(self.root), '--recipient', str(self.root / 'recipient.txt'), '--notify'])
        self.assertEqual(set(self.child.call_args.kwargs['env']), {'PATH', 'HOME'})
        self.assertEqual(self.client.return_value.close.call_count, 2)

    def test_failed_exit_preserves_previous_success_and_notifies_failure(self):
        self.assertEqual(self.run_daily({'ok': False, 'state': 'failed', 'attemptedAt': START + 1,
                                        'lastSuccessAt': START - 86400}, code=1), 1)
        self.assertEqual(self.reports(), [ATTEMPT, FAILURE])

    def test_interrupted_is_unconfirmed(self):
        self.assertEqual(self.run_daily({'ok': False, 'state': 'running', 'attemptedAt': START + 1}, code=-15), 1)
        self.assertEqual(self.reports(), [ATTEMPT, ATTEMPT])

    def test_prior_or_untrusted_status_cannot_confirm(self):
        self.publish(STATUS)
        self.assertEqual(self.run_daily(), 2)
        self.assertEqual(self.reports(), [ATTEMPT, ATTEMPT])
        for values in [{'attemptedAt': START - 1}, {'ok': 1}, {'state': 'failed'}, {'lastSuccessAt': True},
                       {'backup_completed_ms': 100}, {'backup_completed_ms': float(SUCCESS['backup_completed_ms'])}]:
            self.publish(dict(STATUS, **values))
            self.assertIsNone(health.completed(self.path, None, START, START + 9))
        self.publish(STATUS)
        self.path.chmod(0o644)
        self.assertIsNone(health.completed(self.path, None, START, START + 9))
        self.path.unlink()
        self.path.symlink_to(self.key)
        self.assertIsNone(health.completed(self.path, None, START, START + 9))

    def test_unreachable_or_redirected_rpc_never_stops_daily(self):
        self.response.status = 302
        self.assertEqual(self.run_daily(STATUS), 2)
        self.child.assert_called_once()
        self.assertEqual(self.reports(), [ATTEMPT, SUCCESS, SUCCESS])

    def test_transport_error_recovers_with_final_confirmation(self):
        self.client.return_value.getresponse.side_effect = [OSError('private-test'), self.response]
        self.assertEqual(self.run_daily(STATUS), 0)
        self.assertEqual(self.reports(), [ATTEMPT, SUCCESS])

    def test_archive_fields_and_invalid_timestamps_are_blocked_before_transport(self):
        for invalid in [STATUS, dict(SUCCESS, archive='private-test'), dict(SUCCESS, **{'backup_failed_ms': 1}),
                        {'backup_attempted_ms': True}, {'backup_attempted_ms': START}]:
            self.assertFalse(health.report(invalid))
        self.client.assert_not_called()

    def test_default_off_runs_daily_without_reading_any_secret(self):
        del os.environ['POSTCARD_BACKUP_HEALTH_ENABLED']
        with patch.object(health, 'token', side_effect=AssertionError):
            self.assertEqual(self.run_daily(), 0)
        self.child.assert_called_once()
        self.client.assert_not_called()

    def test_missing_literal_token_unsafe_config_and_secret_key_never_connect(self):
        for value in ['', health.TOKEN + '=$(not-a-command)', (health.TOKEN + '=' + 'a' * 64 + '\n') * 2]:
            self.key.write_text(value)
            self.assertFalse(health.report(ATTEMPT))
        self.key.write_text(health.TOKEN + '=' + 'a' * 64)
        self.key.chmod(0o644)
        self.assertFalse(health.report(ATTEMPT))
        self.key.chmod(0o600)
        with patch.dict(os.environ, POSTCARD_SUPABASE_URL='https://' + HOST + '/other'):
            self.assertFalse(health.report(ATTEMPT))
        with patch.dict(os.environ, POSTCARD_SUPABASE_PUBLISHABLE_KEY='sb_secret_invalid'):
            self.assertFalse(health.report(ATTEMPT))
        self.client.assert_not_called()


if __name__ == '__main__':
    unittest.main()
