import unittest
from unittest.mock import Mock, patch

from sms_monitor import check, main


class MonitorTests(unittest.TestCase):
    def test_disabled_by_default(self):
        with patch('sms_monitor.SupabaseQueue') as queue, patch('sms_monitor.email_alert') as email:
            main({})
            queue.assert_not_called()
            email.assert_not_called()

    def test_failed_probe_and_malformed_data_are_not_emitted(self):
        queue, notify = Mock(), Mock()
        queue.call.side_effect = [TimeoutError(), ['private-data'], ['worker', 'otp'], ['otp', 'worker'], [], []]
        state = ''
        for t in range(6):
            state = check(queue, notify, state, 1000+t)
        self.assertEqual(notify.call_count, 3)
        self.assertNotIn('private-data', str(notify.call_args_list))
        self.assertIn('아이맥', notify.call_args_list[1][0][0])
        self.assertIn('해제', notify.call_args_list[2][0][0])

    def test_six_hour_reminder(self):
        queue, notify = Mock(), Mock()
        queue.call.return_value = ['worker']
        self.assertEqual(check(queue, notify, 'worker|1', 21601), 'worker|21601')
        notify.assert_called_once()


if __name__ == '__main__':
    unittest.main()
