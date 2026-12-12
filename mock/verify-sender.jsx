import { track } from './analytics.mjs';
import React, { useEffect, useRef, useState } from 'react';
import { contactReady, displayPhone, NameField, PhoneField } from '../write/phone-field.jsx';
import { api } from './client.js';

const digitCode = /^\d{6}$/;

export function VerifySender({
    onVerified,
    purpose,
    fixedContact,
    initialContact,
    intro = '주문할 때 입력한 보내는 사람 이름과 휴대전화 번호로 확인할 수 있어요.',
    verifyLabel = '인증하고 내 엽서 보기',
}) {
    const [typedContact, setContact] = useState(() => initialContact ?? { senderName: '', senderPhone: '' });
    const contact = fixedContact ?? typedContact;
    const [challenge, setChallenge] = useState('');
    const [delayed, setDelayed] = useState(false);
    const [code, setCode] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const input = useRef(null);
    const request = useRef(null);
    const codeReady = digitCode.test(code);
    const contactValid = contactReady('sender', contact.senderName, contact.senderPhone);
    const preview = window.__POSTCARD_PREVIEW__ === true;
    const localInbox = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

    useEffect(() => () => request.current?.abort(), []);
    useEffect(() => { if (challenge) input.current?.focus(); }, [challenge]);

    function updateContact(name, value) {
        setContact(current => ({ ...current, [name]: value }));
        setError('');
    }

    function editContact() {
        setChallenge('');
        setCode('');
        setError('');
        requestAnimationFrame(() => document.getElementById('lookup-name')?.focus());
    }

    async function authenticate(verify) {
        if (request.current || !contactValid || (verify && !codeReady)) return;
        const current = new AbortController();
        request.current = current;
        setBusy(true);
        setError('');
        try {
            if (verify) {
                await api('lookup/verify', { body: { challengeId: challenge, code }, signal: current.signal, readResponse: false });
                if (!current.signal.aborted) await onVerified();
            } else {
                // No order-checkout OTP events. Only explicit lookup/inquiry flows participate.
                if (purpose) track(challenge ? 'verification_resent' : 'verification_started', { purpose });
                const result = await api('lookup/start', { body: {
                    senderName: contact.senderName.trim(), senderPhone: contact.senderPhone, purpose,
                }, signal: current.signal });
                if (!current.signal.aborted) {
                    setCode('');
                    setChallenge(result.challengeId);
                    setDelayed(result.smsDelayed === true);
                }
            }
        } catch (e) {
            if (current.signal.aborted) return;
            if (e.status === 429) setError('요청이 많아요. 잠시 후 다시 시도해 주세요.');
            else if (verify && [400, 401, 403, 404, 410].includes(e.status)) {
                setError('인증번호를 확인해 주세요. 번호가 만료됐다면 다시 받아 주세요.');
                requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
            } else setError(e.message);
        } finally {
            if (!current.signal.aborted) setBusy(false);
            request.current = null;
        }
    }

    return <form autoComplete="off" className="lookup-form" onSubmit={event => { event.preventDefault(); authenticate(Boolean(challenge)); }}>
        <p className="lookup-intro">{challenge
            ? displayPhone(contact.senderPhone) + (preview
                ? '의 문자 메시지에서 인증번호 6자리를 확인해 입력해 주세요.'
                : '로 보낸 모의 문자의 인증번호 6자리를 입력해 주세요.')
            : intro}</p>
        {challenge && delayed && <p role="status" className="lookup-help">인증번호 발송이 지연되고 있어요. 3분 안에 도착하지 않으면 잠시 후 새 인증번호를 받아 주세요.</p>}
        <fieldset disabled={busy} aria-label={challenge ? '인증번호 확인' : '보내는 사람 확인'}>
            {challenge ? <label className="lookup-code" htmlFor="lookup-code">인증번호
                <input ref={input} id="lookup-code" type="text" inputMode="numeric" autoComplete="one-time-code"
                    required maxLength={6} pattern="[0-9]{6}" placeholder="숫자 6자리" value={code}
                    onChange={event => { setCode(event.target.value.replace(/\D/g, '')); setError(''); }} />
            </label> : fixedContact ? <p>{contact.senderName} · {displayPhone(contact.senderPhone)}</p> : <>
                <NameField role="sender" id="lookup-name" value={contact.senderName} onChange={updateContact} />
                <PhoneField autoComplete="off" name="senderPhone" id="lookup-phone" value={contact.senderPhone} onChange={updateContact} />
            </>}
            {error && <p role="alert" className="error">{error}</p>}
            <button type="submit" className="postcard-cta action" disabled={busy || (challenge ? !codeReady : !contactValid)}>
                {busy ? '확인 중…' : challenge ? verifyLabel : '인증번호 받기'}
            </button>
            {challenge && <div className="lookup-tools">
                <button type="button" className="text-button" onClick={() => authenticate(false)}>인증번호 다시 받기</button>
                {!fixedContact && <button type="button" className="text-button" onClick={editContact}>이름·번호 수정</button>}
            </div>}
        </fieldset>
        {(typeof __POSTCARD_INCLUDE_INBOX__ === 'undefined' || __POSTCARD_INCLUDE_INBOX__) &&
            challenge && !preview && <p className="lookup-help">{localInbox
            ? <a className="text-link" href="/inbox/" target="_blank" rel="noreferrer">개발 메시지함 열기 (새 창)</a>
            : '서버를 실행한 Mac의 개발 메시지함에서 모의 문자를 확인해 주세요.'}</p>}
    </form>;
}
