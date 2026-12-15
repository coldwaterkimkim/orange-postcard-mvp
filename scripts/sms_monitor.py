"""Optional standalone SMTP runner for the same read-only RPC as ops-monitor.gs."""
from email.message import EmailMessage
import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import smtplib
import ssl
import sys
import tempfile

from cloud_sms_worker import SupabaseQueue


ADMIN = 'https://orangepostcard.vercel.app/admin/'
MESSAGES = {
    'worker': '아이맥 문자 발송기 응답 없음 (3분)',
    'otp': '인증번호 발송 대기 (30초)',
    'regular': '일반 문자 발송 대기 (5분)',
    'balance': '솔라피 잔액 부족 (1,000원 또는 대기 비용 미만)',
    'account': '솔라피 잔액 또는 한도 조회 지연',
    'quota': '오늘 발송 한도 부족',
    'budget': '오늘 예상 문자 비용 한도 도달',
    'failure': '문자 전달 실패',
    'unknown': '문자 발송 결과 미확정',
    'analytics': '분석 이벤트 전송 지연 (30분)',
    'backup_failed': '백업 실패',
    'backup_stale': '최근 26시간 내 백업 완료 기록 없음',
    'production': '주소 등록 후 제작 지연 (48시간)',
    'ship_late': '제작 후 우편 발송 지연 (24시간)',
    'payment_review': '결제 결과 미확인 (15분)',
    'postal_missing': '준등기 접수 정보 미확인 (24시간)',
    'postal_late': '우편함 도착 미확인 (5영업일)',
    'postal_problem': '반송 등 배송 문제 확인 필요',
    'postal_outage': '우체국 배송 조회 지연',
    'unreachable': '운영 현황 조회 실패',
}
EVENTS = {'paid': '결제 승인', 'address': '주소 등록', 'cancelled': '결제 취소', 'inquiry': '새 문의'}
ROUTES = {
    'paid': '#operations/today', 'address': '#operations/produce', 'cancelled': '', 'inquiry': '#inquiries',
    'production': '#operations/produce', 'ship_late': '#operations/ship_late',
    'payment_review': '#operations/payment_review',
}


def snapshot(data, *, local=False):
    if not isinstance(data, dict) or not isinstance(data.get('faults'), list) or not isinstance(data.get('counts'), dict):
        raise ValueError('Invalid monitor snapshot')
    if any(not isinstance(k, str) or k not in MESSAGES or (not local and k == 'unreachable') for k in data['faults']):
        raise ValueError('Invalid monitor codes')
    counts = {k: data['counts'].get(k) for k in EVENTS}
    if any(type(n) is not int or not 0 <= n < 2**53 for n in counts.values()):
        raise ValueError('Invalid monitor counters')
    return set(data['faults']), counts


def previous_state(previous):
    if previous.startswith('{'):
        return snapshot(json.loads(previous), local=True)
    # Retain active incidents when upgrading the original "code,code|time" file.
    codes, _, when = previous.partition('|')
    if previous and not when.isdigit():
        raise ValueError('Invalid monitor state')
    return snapshot({'faults': codes.split(',') if codes else [], 'counts': dict.fromkeys(EVENTS, 0)}, local=True)


def check(queue, notify, previous):
    prior, before = previous_state(previous)
    try:
        active, counts = snapshot(queue.call('monitor'))
    except (OSError, ValueError, http.client.HTTPException):
        # A failed probe says nothing about the other ongoing incidents.
        active, counts = prior | {'unreachable'}, before
    changes = {k: ('[발생] ' if k in active else '[복구] ') + label
               for k, label in MESSAGES.items() if (k in active) != (k in prior)}
    for k, label in EVENTS.items():
        delta = counts[k] - before[k]
        if delta > 0:
            changes[k] = f'[신규] {label} {delta}건'
    if changes:
        route = ROUTES.get(next(iter(changes)), '#operations') if len(changes) == 1 else '#operations'
        notify('\n'.join(changes.values()) + '\n\n관리자에서 확인하기\n' + ADMIN + route)
    return json.dumps({'faults': sorted(active), 'counts': counts}, separators=(',', ':'))


def email_alert(body, env):
    message = EmailMessage()
    message['Subject'] = '[오렌지포스트카드] 운영 알림'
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
    token = env['POSTCARD_MONITOR_TOKEN']
    if not re.fullmatch('[0-9a-f]{64}', token):
        raise ValueError('Monitor token required')
    state = Path(env['POSTCARD_MONITOR_STATE'])
    # Lock a separate inode: atomic replacement of the state must not release the lock.
    fd = os.open(str(state) + '.lock', os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        previous = state.read_text(encoding='ascii') if state.exists() else ''
        queue = SupabaseQueue(env['POSTCARD_SUPABASE_URL'], env['POSTCARD_SUPABASE_PUBLISHABLE_KEY'], token)
        try:
            messages = []
            result = check(queue, messages.append, previous)
            if result == previous:
                return
            with tempfile.NamedTemporaryFile(dir=state.parent, mode='w', encoding='ascii', delete=False) as pending:
                try:
                    pending.write(result)
                    pending.flush()
                    os.fsync(pending.fileno())
                    if messages:
                        email_alert(messages[0], env)
                    os.replace(pending.name, state)
                finally:
                    Path(pending.name).unlink(missing_ok=True)
        finally:
            queue.close()


if __name__ == '__main__':
    try:
        main(os.environ)
    except (OSError, ValueError, KeyError, http.client.HTTPException, smtplib.SMTPException):
        sys.exit('SMS monitor failed. Check monitor configuration and connectivity.')
