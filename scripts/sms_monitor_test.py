import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from sms_monitor import check, main, EVENTS, MESSAGES, ROUTES, ADMIN


def sample(*faults, **counts):
    return {'faults': list(faults), 'counts': {**dict.fromkeys(EVENTS, 0), **counts}}


class MonitorTests(unittest.TestCase):
    def test_disabled_by_default(self):
        with patch('sms_monitor.SupabaseQueue') as queue, patch('sms_monitor.email_alert') as email:
            main({})
            queue.assert_not_called()
            email.assert_not_called()

    def test_failed_probe_and_malformed_data_cannot_clear_ongoing_incidents(self):
        queue, notify = Mock(), Mock()
        queue.call.side_effect = [sample('worker'), TimeoutError(), sample('private-data'),
                                  sample(paid='private-data'), sample('worker', 'otp'), sample('otp'), sample()]
        state = ''
        for _ in range(7):
            state = check(queue, notify, state)
        queue.call.assert_called_with('monitor')
        bodies = [args[0][0] for args in notify.call_args_list]
        self.assertEqual(len(bodies), 5)
        self.assertNotIn('private-data', str(bodies))
        self.assertNotIn('복구', bodies[1])
        self.assertIn('[복구] 운영 현황 조회 실패', bodies[2])
        self.assertNotIn('아이맥', bodies[2])
        self.assertIn('[복구] 아이맥', bodies[3])
        self.assertIn('[복구] 인증번호', bodies[4])

    def test_no_six_hour_reminder_and_every_code_recovers_once(self):
        queue, notify = Mock(), Mock()
        queue.call.return_value = sample('worker')
        state = check(queue, notify, 'worker|1')
        notify.assert_not_called()
        self.assertEqual(state, check(queue, notify, state))
        notify.assert_not_called()
        for code in MESSAGES.keys() - {'unreachable'}:
            queue.call.return_value = sample(code)
            notify.reset_mock()
            state = check(queue, notify, '')
            state = check(queue, notify, state)
            queue.call.return_value = sample()
            state = check(queue, notify, state)
            check(queue, notify, state)
            self.assertEqual(notify.call_count, 2, code)
            self.assertIn('복구', notify.call_args.args[0])

    def test_only_increment_is_mailed_and_no_remote_details_escape(self):
        queue, notify = Mock(), Mock()
        for kind in EVENTS:
            notify.reset_mock()
            queue.call.return_value = {**sample(**{kind: 3}), 'private': 'private-data'}
            state = check(queue, notify, '')
            check(queue, notify, state)
            notify.assert_called_once()
            self.assertIn('3건', notify.call_args.args[0])
            self.assertTrue(notify.call_args.args[0].endswith(ADMIN + ROUTES[kind]))
            self.assertNotIn('private-data', notify.call_args.args[0] + state)
        queue.call.return_value = sample(inquiry=4, paid=1)
        check(queue, notify, state)
        self.assertIn('새 문의 1건', notify.call_args.args[0])
        self.assertTrue(notify.call_args.args[0].endswith('#operations'))

    def test_host_lock_and_failed_smtp_retry(self):
        with tempfile.TemporaryDirectory() as folder, patch('sms_monitor.SupabaseQueue') as queue, \
                patch('sms_monitor.smtplib.SMTP_SSL') as smtp:
            state = Path(folder) / 'state'
            env = dict(POSTCARD_MONITOR_ENABLED='1', POSTCARD_MONITOR_TOKEN='a'*64,
                       POSTCARD_SUPABASE_URL='fake', POSTCARD_SUPABASE_PUBLISHABLE_KEY='fake',
                       POSTCARD_MONITOR_STATE=str(state), POSTCARD_MONITOR_FROM='from@example.invalid',
                       POSTCARD_MONITOR_TO='to@example.invalid', POSTCARD_MONITOR_SMTP_HOST='fake',
                       POSTCARD_MONITOR_SMTP_USER='fake', POSTCARD_MONITOR_SMTP_PASSWORD='fake')
            queue.return_value.call.return_value = sample('balance', paid=2)
            send = smtp.return_value.__enter__.return_value.send_message
            send.side_effect = TimeoutError()
            with self.assertRaises(TimeoutError):
                main(env)
            self.assertFalse(state.exists())
            send.side_effect = lambda _: main(env)
            main(env)
            main(env)
            self.assertEqual(send.call_count, 2)
            self.assertEqual(queue.call_count, 3)
            self.assertEqual(state.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(state.read_text()), sample('balance', paid=2))
            self.assertIn('결제 승인 2건', send.call_args.args[0].get_content())


if __name__ == '__main__':
    unittest.main()
