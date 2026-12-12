"""Opt-in cloud host monitor. Uses a read-only fault-code token and independent SMTP."""
from email.message import EmailMessage
import http.client
import os
from pathlib import Path
import re
import smtplib
import ssl
import sys
import time

from cloud_sms_worker import SupabaseQueue


MESSAGES = {
    'worker': '아이맥 문자 발송기 응답이 60초 이상 없습니다.',
    'otp': '인증번호가 30초 이상 대기 중입니다.',
    'account': '최근 잔액 또는 발송 한도를 확인할 수 없습니다.',
    'balance': '잔액이 부족할 수 있습니다.',
    'quota': '오늘 남은 발송 한도가 적습니다.',
    'budget': '오늘의 예상 발송 비용이 한도에 도달했습니다.',
    'failure': '전달 실패 또는 미확정 문자가 있습니다.',
    'unreachable': '운영 현황 서버에 연결할 수 없습니다.',
}


def faults(queue):
    try:
        values = queue.call('alerts')
    except (OSError, ValueError, http.client.HTTPException):
        return ['unreachable']
    if not isinstance(values, list) or any(not isinstance(v, str) or v not in MESSAGES for v in values):
        return ['unreachable']
    return sorted(set(values))


def check(queue, notify, previous, now):
    codes = faults(queue)
    signature = ','.join(codes)
    prior, _, when = previous.partition('|')
    if signature == prior and (not codes or (when.isdigit() and now - int(when) < 21600)):
        return previous
    # Never include the remote response, customer data, balances or secrets.
    notify('\n'.join(MESSAGES[code] for code in codes) or '문자 발송 경보가 해제되었습니다.')
    return signature + '|' + str(now)


def email_alert(body, env):
    message = EmailMessage()
    message['Subject'] = '[오렌지포스트카드] 문자 운영 현황'
    message['From'] = env['POSTCARD_MONITOR_FROM']
    message['To'] = env['POSTCARD_MONITOR_TO']
    message.set_content(body)
    with smtplib.SMTP_SSL(env['POSTCARD_MONITOR_SMTP_HOST'], 465, timeout=12,
                          context=ssl.create_default_context()) as smtp:
        smtp.login(env['POSTCARD_MONITOR_SMTP_USER'], env['POSTCARD_MONITOR_SMTP_PASSWORD'])
        smtp.send_message(message)


def main(env):
    if env.get('POSTCARD_MONITOR_ENABLED') != '1':
        print('SMS monitor disabled.')
        return
    os.umask(0o077)
    token = env['POSTCARD_MONITOR_TOKEN']
    if not re.fullmatch('[0-9a-f]{64}', token):
        raise ValueError('Monitor token required')
    queue = SupabaseQueue(env['POSTCARD_SUPABASE_URL'], env['POSTCARD_SUPABASE_PUBLISHABLE_KEY'], token)
    state = Path(env['POSTCARD_MONITOR_STATE'])
    try:
        previous = state.read_text(encoding='ascii') if state.exists() else ''
        result = check(queue, lambda body: email_alert(body, env), previous, int(time.time()))
        if result != previous:
            pending = state.with_suffix('.pending')
            pending.write_text(result, encoding='ascii')
            pending.replace(state)
    finally:
        queue.close()


if __name__ == '__main__':
    try:
        main(os.environ)
    except (OSError, ValueError, KeyError, http.client.HTTPException, smtplib.SMTPException):
        sys.exit('SMS monitor failed. Check monitor configuration and connectivity.')
