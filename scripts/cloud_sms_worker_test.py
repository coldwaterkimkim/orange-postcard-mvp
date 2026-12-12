"""Isolated queue, credential and sender-journal regression tests."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, call

from cloud_sms_worker import SupabaseQueue, process_one, worker_token, report_account
from solapi_sender import Sender


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.provider = Mock()
        self.sender = Sender(Path(self.directory.name) / 'journal.sqlite', '01000000000', self.provider)
        self.mid = 'M123456789'
        self.provider.delivery.return_value = {'delivery': 'pending', 'statusCode': '2000'}
        self.provider.send.return_value = {'state': 'accepted', 'messageId': self.mid}
        self.job = {'action': 'prepare', 'id': 'a' * 64, 'journalId': 'a' * 64, 'lease': 'sample', 'text': '테스트', 'to': '01011112222'}
        self.queue = Mock()

    def test_lost_cloud_ack_resumes_without_duplicate_provider_send(self):
        self.queue.call.side_effect = [self.job, {'send': True}, TimeoutError(), dict(self.job, action='recover', lease='again'), {'ok': True}]
        with self.assertRaises(TimeoutError):
            process_one(self.queue, self.sender)
        self.assertTrue(process_one(self.queue, self.sender))
        self.provider.send.assert_called_once_with(from_number='01000000000', to='01011112222', text='테스트', kind='SMS', dispatch=self.job['id'])

    def test_multiple_recipients_are_routed_once_and_cannot_be_swapped_on_retry(self):
        second = dict(self.job, id='b' * 64, journalId='b' * 64, text='두 번째', to='+82 10-3333-4444')
        jobs = [self.job, second, dict(second, to='01033334444'), dict(self.job, to=second['to'])]
        for job, expected in zip(jobs, ['accepted', 'accepted', 'accepted', 'unknown']):
            self.queue.call.side_effect = [job, {'send': True}, {'ok': True}]
            self.assertTrue(process_one(self.queue, self.sender))
            self.assertEqual(self.queue.call.call_args[1]['p_state'], expected)
        self.assertEqual(self.provider.send.call_args_list, [
            call(from_number='01000000000', to='01011112222', text='테스트', kind='SMS', dispatch=self.job['id']),
            call(from_number='01000000000', to='01033334444', text='두 번째', kind='SMS', dispatch=second['id']),
        ])

    def test_uncertain_provider_result_never_resent(self):
        self.provider.send.side_effect = TimeoutError()
        self.queue.call.side_effect = [self.job, {'send': True}, TimeoutError(), dict(self.job, action='recover'), {'ok': True}]
        with self.assertRaises(TimeoutError):
            process_one(self.queue, self.sender)
        process_one(self.queue, self.sender)
        self.assertEqual(self.provider.send.call_count, 1)
        self.assertEqual(self.queue.call.call_args[1]['p_state'], 'unknown')

    def test_dispatch_recovery_rechecks_and_journal_loss(self):
        job = dict(self.job, journalId=self.job['id'])
        recovery = dict(job, action='recover')
        self.provider.delivery.return_value = {'delivery': 'pending', 'statusCode': '2000'}
        self.queue.call.side_effect = [job, {'send': False}, recovery, {'ok': True}]
        process_one(self.queue, self.sender)
        process_one(self.queue, self.sender)
        self.provider.send.assert_not_called()
        self.assertEqual(self.queue.call.call_args[1]['p_state'], 'unknown')
        self.queue.call.side_effect = [job, {'send': True}, TimeoutError(), recovery, {'ok': True}]
        with self.assertRaises(TimeoutError):
            process_one(self.queue, self.sender)
        process_one(self.queue, Sender(self.sender.journal, '01000000000', self.provider))
        self.provider.send.assert_called_once()
        self.assertEqual(self.queue.call.call_args[1]['p_state'], 'accepted')
        self.assertEqual(self.provider.send.call_args[1]['dispatch'], job['id'])
        retry = dict(job, journalId='d' * 64, action='retry')
        self.queue.call.side_effect = [retry, {'send': True}, {'ok': True}] * 2
        process_one(self.queue, self.sender)
        process_one(self.queue, self.sender)
        self.assertEqual(self.provider.send.call_count, 2)

    def test_unconfirmed_jobs_never_send(self):
        for job in [dict(self.job, action='send'), dict(self.job, journalId=None)]:
            self.queue.call.side_effect = [job]
            with self.assertRaises(ValueError):
                process_one(self.queue, self.sender)
        self.queue.call.side_effect = [self.job, TimeoutError()]
        with self.assertRaises(TimeoutError):
            process_one(self.queue, self.sender)
        self.provider.send.assert_not_called()

    def test_account_and_uncertain_lookup_are_read_only(self):
        from solapi_sender import Solapi
        api = Solapi({'SOLAPI_API_KEY': 'fake', 'SOLAPI_API_SECRET': 'fake'})
        api.api = Mock(side_effect=[(200, {'balance': 900.1}), (200, {'quota': 100, 'remaining': 42})])
        report_account(self.queue, api, {})
        self.assertEqual(api.api.call_args_list, [call('GET', '/cash/v1/balance'), call('GET', '/quota/v1/me')])
        self.queue.call.assert_called_with('account', p_balance=900.1, p_remaining=None,
                                           p_quota_total=100, p_expect_remaining=False)
        api.api = Mock(side_effect=[TimeoutError(), (200, {'quota': 100}), (200, {'daily': {'remaining': 20}})])
        report_account(self.queue, api, {'POSTCARD_SOLAPI_QUOTA_PATH': '/verified/quota',
                                         'POSTCARD_SOLAPI_QUOTA_REMAINING_FIELD': 'daily.remaining'})
        api.api.assert_called_with('GET', '/verified/quota')
        self.queue.call.assert_called_with('account', p_balance=None, p_remaining=20,
                                           p_quota_total=100, p_expect_remaining=True)
        api.api = Mock(side_effect=[TimeoutError(), (200, {'quota': -1})])
        report_account(self.queue, api, {'POSTCARD_SOLAPI_QUOTA_PATH': '/quota/v1/me',
                                         'POSTCARD_SOLAPI_QUOTA_REMAINING_FIELD': 'quota'})
        self.queue.call.assert_called_with('account', p_balance=None, p_remaining=None,
                                           p_quota_total=None, p_expect_remaining=True)
        self.sender.provider = api
        job = dict(self.job, action='match', journalId=self.job['id'], messageId=self.mid)
        for dispatch, state in [('other', 'unknown'), (job['id'], 'delivered')]:
            row = {'statusCode': '4000', 'customFields': {'dispatch': dispatch}}
            api.api = Mock(return_value=(200, {'messageList': {self.mid: row}}))
            self.queue.call.side_effect = [job, {'ok': True}]
            process_one(self.queue, self.sender)
            self.assertEqual(api.api.call_args[0][0], 'GET')
            self.assertEqual(self.queue.call.call_args[1]['p_state'], state)

    def test_receipt_is_read_only(self):
        self.provider.delivery.return_value = {'delivery': 'delivered', 'statusCode': '4000'}
        self.queue.call.side_effect = [dict(self.job, action='receipt', messageId=self.mid), {'ok': True}]
        process_one(self.queue, self.sender)
        self.provider.send.assert_not_called()
        self.assertEqual(self.queue.call.call_args[1]['p_status_code'], '4000')

    def test_receipt_timeout_never_turns_into_a_failed_send(self):
        self.provider.delivery.side_effect = TimeoutError()
        self.queue.call.side_effect = [dict(self.job, action='receipt', messageId=self.mid), {'ok': True}]
        process_one(self.queue, self.sender)
        self.provider.send.assert_not_called()
        self.assertEqual(self.queue.call.call_args[1]['p_state'], 'accepted')
        self.assertEqual(self.queue.call.call_args[1]['p_message_id'], self.mid)

    def test_queue_empty_and_invalid_phone(self):
        self.queue.call.side_effect = [None]
        self.assertFalse(process_one(self.queue, self.sender))
        for invalid in [None, 1011112222, '01011112222,01033334444', '0212345678', '+01123456789']:
            self.queue.call.side_effect = [dict(self.job, to=invalid), {'send': True}, {'ok': True}]
            self.assertTrue(process_one(self.queue, self.sender))
            self.assertEqual(self.queue.call.call_args[1]['p_state'], 'failed')
        self.provider.send.assert_not_called()

    def test_rejects_private_key_and_arbitrary_host(self):
        self.assertRegex(worker_token('seed'), r'^[a-f0-9]{64}$')
        with self.assertRaises(ValueError):
            SupabaseQueue('https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_private', 'token')
        with self.assertRaises(ValueError):
            SupabaseQueue('https://example.org', 'sb_publishable_test', 'token')


if __name__ == '__main__':
    unittest.main()
