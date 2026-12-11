import concurrent.futures
import http.client
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock

from solapi_sender import Handler, RequestError, Sender, Server, Solapi, private_address, request_type


class SenderTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = Path(self.dir.name) / 'journal.sqlite'
        self.phone = '01000000000'
        self.event = {'id': 'event1', 'text': '문자 수신 테스트', 'to': self.phone}
        self.mid = 'M4V2024010000000000'
        self.result = {'state': 'accepted', 'messageId': self.mid}
        self.provider = Mock()
        self.provider.send.return_value = self.result
        self.sender = Sender(self.path, self.phone, self.provider, only_recipient=self.phone)

    def test_concurrent_requests_restart_conflict(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda _: self.sender.send(self.event), range(12)))
        self.assertIn(self.result, results)
        restarted = Sender(self.path, self.phone, self.provider, only_recipient=self.phone)
        self.assertEqual(restarted.send(self.event), self.result)
        self.provider.send.assert_called_once_with(from_number=self.phone, to=self.phone,
                                                   text=self.event['text'], kind='SMS')
        with self.assertRaises(RequestError) as exc:
            restarted.send(dict(self.event, text='다른 문구'))
        self.assertEqual(exc.exception.status, 409)

    def test_uncertain_send_is_never_retried(self):
        self.provider.send.side_effect = TimeoutError()
        self.assertEqual(self.sender.send(self.event), {'state': 'unknown'})
        self.sender.send(self.event)
        self.assertEqual(self.provider.send.call_count, 1)

    def test_private_destination_and_lengths(self):
        for invalid in ['0.0.0.0', '10.0.0.2', '1.1.1.1', '100.128.0.1']:
            with self.assertRaises(ValueError):
                private_address(invalid)
        with self.assertRaises(RequestError):
            self.sender.send(dict(self.event, to='01099999999'))
        self.provider.send.assert_not_called()
        self.assertEqual(request_type('가' * 45), 'SMS')
        self.assertEqual(request_type('가' * 46), 'LMS')

    def test_sanitized_response_and_receipt(self):
        provider = Solapi({'SOLAPI_API_KEY': 'fake', 'SOLAPI_API_SECRET': 'fake'})
        success = {'messageId': self.mid, 'statusCode': '2000', 'text': 'PRIVATE'}
        provider.api = Mock(return_value=(200, {'messageList': [success], 'failedMessageList': []}))
        sender = Sender(self.path, self.phone, provider)
        event = dict(self.event, to='01012345678')
        self.assertEqual(sender.send(event), self.result)
        method, path, body = provider.api.call_args[0]
        self.assertTrue(body['showMessageList'])
        self.assertEqual(body['messages'], [{'from': self.phone, 'to': event['to'],
                                             'type': 'SMS', 'text': event['text']}])
        provider.api.return_value = (200, {'messageList': {self.mid: dict(success, statusCode='4000')}})
        self.assertEqual(sender.receipt('event1'), dict(self.result, delivery='delivered', statusCode='4000'))
        provider.api.assert_called_with('GET', '/messages/v4/list?messageId=' + self.mid + '&limit=1')
        failure = dict(success, statusCode='3031')
        provider.api.return_value = (200, {'failedMessageList': [failure]})
        self.assertEqual(sender.send(dict(event, id='event2')),
                         {'state': 'failed', 'messageId': self.mid, 'reasonCode': '3031'})

    def test_private_http_entry(self):
        server = Server(('127.0.0.1', 0), Handler)
        server.permitted_source = '127.0.0.1'
        server.authorization = b'Bearer fixture'
        server.sender = self.sender
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def call(method, path, auth, data=None):
            conn = http.client.HTTPConnection(*server.server_address, timeout=2)
            try:
                conn.request(method, path, json.dumps(data) if data else None, {
                    'Authorization': auth, 'Content-Type': 'application/json'})
                resp = conn.getresponse()
                return resp.status, json.loads(resp.read())
            finally:
                conn.close()

        self.assertEqual(call('GET', '/health', 'Bearer bad')[0], 401)
        self.assertEqual(call('GET', '/health', 'Bearer fixture'), (200, {'ok': True}))
        self.assertEqual(call('POST', '/send', 'Bearer fixture', self.event), (200, self.result))
        self.assertEqual(call('POST', '/send', 'Bearer fixture', self.event), (200, self.result))
        self.assertEqual(call('POST', '/send', 'Bearer fixture', dict(self.event, id='other', to='01012345678')),
                         (403, {'state': 'failed', 'reasonCode': 'recipientRestricted'}))
        self.assertEqual(self.provider.send.call_count, 1)
        server.permitted_source = '100.64.0.2'
        with self.assertRaises((http.client.RemoteDisconnected, ConnectionResetError)):
            call('GET', '/health', 'Bearer fixture')


if __name__ == '__main__':
    unittest.main()
