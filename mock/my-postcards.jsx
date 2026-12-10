import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { contactReady, displayPhone, NameField, PhoneField } from '../write/phone-field.jsx';
import { api, orderPath } from './client.js';
import { orderNumberLabel, recipientLabel } from './order-label.js';
import { customerStageLabels, fulfillmentState } from './fulfillment.js';
import { useVisibleRefresh } from './visible-refresh.js';

const scrollKey = 'postcard.lookup.scroll';
const digitCode = /^\d{6}$/;

function rememberPosition(event) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    try { sessionStorage.setItem(scrollKey, String(window.scrollY)); } catch { /* Browser history still works. */ }
}

function takePosition() {
    try {
        const value = sessionStorage.getItem(scrollKey);
        sessionStorage.removeItem(scrollKey);
        return value === null ? null : Number(value);
    } catch { return null; }
}

function VerifySender({ onVerified }) {
    const [contact, setContact] = useState({ senderName: '', senderPhone: '' });
    const [challenge, setChallenge] = useState('');
    const [code, setCode] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const input = useRef(null);
    const request = useRef(null);
    const codeReady = digitCode.test(code);
    const contactValid = contactReady('sender', contact.senderName, contact.senderPhone);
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
                const result = await api('lookup/start', { body: {
                    senderName: contact.senderName.trim(), senderPhone: contact.senderPhone,
                }, signal: current.signal });
                if (!current.signal.aborted) {
                    setCode('');
                    setChallenge(result.challengeId);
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

    return <form className="lookup-form" onSubmit={event => { event.preventDefault(); authenticate(Boolean(challenge)); }}>
        <p className="lookup-intro">{challenge
            ? displayPhone(contact.senderPhone) + '로 보낸 모의 문자의 인증번호 6자리를 입력해 주세요.'
            : '주문할 때 입력한 보내는 사람 이름과 휴대전화 번호로 확인할 수 있어요.'}</p>
        <fieldset disabled={busy} aria-label={challenge ? '인증번호 확인' : '보내는 사람 확인'}>
            {challenge ? <label className="lookup-code" htmlFor="lookup-code">인증번호
                <input ref={input} id="lookup-code" type="text" inputMode="numeric" autoComplete="one-time-code"
                    required maxLength={6} pattern="[0-9]{6}" placeholder="숫자 6자리" value={code}
                    onChange={event => { setCode(event.target.value.replace(/\D/g, '')); setError(''); }} />
            </label> : <>
                <NameField role="sender" id="lookup-name" value={contact.senderName} onChange={updateContact} />
                <PhoneField name="senderPhone" id="lookup-phone" value={contact.senderPhone} onChange={updateContact} />
            </>}
            {error && <p role="alert" className="error">{error}</p>}
            <button type="submit" className="postcard-cta action" disabled={busy || (challenge ? !codeReady : !contactValid)}>
                {busy ? '확인 중…' : challenge ? '인증하고 내 엽서 보기' : '인증번호 받기'}
            </button>
            {challenge && <div className="lookup-tools">
                <button type="button" className="text-button" onClick={() => authenticate(false)}>인증번호 다시 받기</button>
                <button type="button" className="text-button" onClick={editContact}>이름·번호 수정</button>
            </div>}
        </fieldset>
        {challenge && <p className="lookup-help">{localInbox
            ? <a className="text-link" href="/inbox/" target="_blank" rel="noreferrer">개발 메시지함 열기 (새 창)</a>
            : '서버를 실행한 Mac의 개발 메시지함에서 모의 문자를 확인해 주세요.'}</p>}
    </form>;
}

function OrderList({ orders, onEdit, loggingOut }) {
    if (!orders.length) return <div className="lookup-empty">
        <p>입력한 정보로 결제한 엽서를 찾지 못했어요.</p>
        <button type="button" className="text-button" onClick={onEdit} disabled={loggingOut}>조회 정보 다시 입력하기</button>
    </div>;
    return <ul className="lookup-orders" aria-label="보낸 엽서" role="list">
        {orders.map(order => {
            const url = new URL(orderPath('complete', order.ownerToken), location.origin);
            const stage = fulfillmentState(order);
            url.searchParams.set('from', 'my-postcards');
            return <li key={order.orderId}><a href={url.pathname + url.search + url.hash} onClick={rememberPosition}>
                <strong>{recipientLabel(order.receiverName)}</strong>
                <span className={stage === 'awaiting_address' ? 'lookup-status needs-address' : 'lookup-status'}>
                    <span className="lookup-state">{customerStageLabels[stage]}</span>
                    <span className="lookup-arrow" aria-hidden="true" />
                </span>
                <span className="lookup-date">{orderNumberLabel(order)}</span>
            </a></li>;
        })}
    </ul>;
}

export function MyPostcards() {
    const [screen, setScreen] = useState('checking');
    const [orders, setOrders] = useState([]);
    const [error, setError] = useState('');
    const [refreshing, setRefreshing] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const read = useRef(null);
    const logoutRequest = useRef(null);
    const title = useRef(null);
    const moveFocus = useRef(false);
    const returnPosition = useRef(null);

    const cancelRead = useCallback(() => read.current?.abort(), []);
    const refresh = useCallback(async (background = false) => {
        if (logoutRequest.current || (background === true && (document.hidden || (read.current && !read.current.signal.aborted)))) return;
        read.current?.abort();
        const current = new AbortController();
        read.current = current;
        if (background !== true) setRefreshing(true);
        try {
            const result = await api('lookup/orders', { signal: current.signal });
            if (current.signal.aborted) return;
            setOrders(result.orders);
            setError('');
            setScreen('orders');
        } catch (e) {
            if (current.signal.aborted) return;
            if (e.status === 401) {
                returnPosition.current = null;
                setOrders([]);
                setError('');
                setScreen('verify');
            } else {
                setError(e.message);
                setScreen(current => current === 'orders' ? current : 'error');
            }
        } finally {
            if (read.current === current) { read.current = null; setRefreshing(false); }
        }
    }, []);

    useEffect(() => {
        returnPosition.current = takePosition();
        if (!document.hidden) refresh();
        function resume(event) {
            if (!event.persisted) return;
            returnPosition.current = takePosition();
        }
        window.addEventListener('pageshow', resume);
        return () => {
            read.current?.abort();
            logoutRequest.current?.abort();
            window.removeEventListener('pageshow', resume);
        };
    }, [refresh]);

    useVisibleRefresh(refresh, cancelRead, screen === 'orders' ? 3000 : null, screen !== 'verify' && !loggingOut);

    useLayoutEffect(() => {
        if (moveFocus.current) {
            title.current?.focus({ preventScroll: true });
            moveFocus.current = false;
        }
        if (screen === 'orders') {
            const y = returnPosition.current;
            if (y !== null && Number.isFinite(y)) window.scrollTo(0, y);
            returnPosition.current = null;
        }
    }, [screen, orders]);

    async function logout() {
        if (logoutRequest.current) return;
        read.current?.abort();
        const current = new AbortController();
        logoutRequest.current = current;
        setLoggingOut(true);
        setError('');
        try {
            await api('lookup/logout', { body: {}, signal: current.signal, readResponse: false });
        } catch (e) {
            if (current.signal.aborted) return;
            if (e.status !== 401) { setError('로그아웃하지 못했어요. 다시 시도해 주세요.'); return; }
        } finally {
            logoutRequest.current = null;
            setLoggingOut(false);
        }
        if (current.signal.aborted) return;
        takePosition();
        setOrders([]);
        moveFocus.current = true;
        setScreen('verify');
        window.scrollTo(0, 0);
    }

    return <article className="lookup-page">
        <div className="lookup-nav"><a href="/">홈으로</a>
            {screen === 'orders' && <button type="button" onClick={logout} disabled={loggingOut}>로그아웃</button>}
        </div>
        <h1 ref={title} tabIndex={-1}>내 엽서 확인하기</h1>
        {screen === 'checking' && <p className="lookup-intro" role="status">주문을 확인하고 있어요…</p>}
        {screen === 'verify' && <VerifySender onVerified={() => { moveFocus.current = true; return refresh(); }} />}
        {screen === 'error' && <><p role="alert" className="error">{error}</p><button type="button" className="secondary" onClick={refresh} disabled={refreshing}>다시 확인하기</button></>}
        {screen === 'orders' && <>
            {error && <p role="alert" className="error">{error}</p>}
            <div className="lookup-summary"><p aria-live="polite">보낸 엽서 {orders.length}장</p>
                <button type="button" className="text-button" disabled={refreshing || loggingOut} onClick={refresh}>
                    {refreshing ? '확인 중…' : '새로고침'}
                </button>
            </div>
            <OrderList orders={orders} onEdit={logout} loggingOut={loggingOut} />
        </>}
    </article>;
}
