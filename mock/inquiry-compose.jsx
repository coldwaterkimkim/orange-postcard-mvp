import { track } from './analytics.mjs';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './client.js';
import { uniqueId } from './draft.js';
import { inquiryOrderLabel } from './inquiry-order.js';
import { VerifySender } from './verify-sender.jsx';
import { useVisibleRefresh } from './visible-refresh.js';
import { NameField, PhoneField, contactReady } from '../write/phone-field.jsx';

export function InquiryCompose({ candidate, onCreated, onSessionChange }) {
    const [body, setBody] = useState('');
    const [contact, setContact] = useState({ senderName: '', senderPhone: '' });
    const [orderId, setOrderId] = useState(candidate || '');
    const [orders, setOrders] = useState(null);
    const [checking, setChecking] = useState(true);
    const [ordersError, setOrdersError] = useState('');
    const [verify, setVerify] = useState(false);
    const [sending, setSending] = useState(false);
    const [retry, setRetry] = useState(null);
    const [rejectedId, setRejectedId] = useState(null);
    const [error, setError] = useState('');
    const [hint, setHint] = useState('');
    const requestId = useRef(null);
    const started = useRef(false);
    const checkedSession = useRef(false);
    const read = useRef(null);
    const write = useRef(null);
    const verifyHeading = useRef(null);
    const sessionChanged = useRef(onSessionChange);
    sessionChanged.current = onSessionChange;
    const cancelRead = useCallback(() => {
        read.current?.abort();
        read.current = null;
    }, []);

    const loadOrders = useCallback(async (background = false) => {
        if (background === true && (document.hidden || read.current || write.current)) return;
        cancelRead();
        const current = new AbortController();
        read.current = current;
        try {
            const result = await api('lookup/inquiry-orders', { signal: current.signal });
            if (current.signal.aborted) return;
            if (!checkedSession.current) track('verified_session_reused', { purpose: 'link_order' });
            checkedSession.current = true;
            setOrders(result.orders);
            setOrdersError('');
            sessionChanged.current(true);
            return result.orders;
        } catch (e) {
            if (current.signal.aborted) return;
            setOrders(null);
            if (e.status === 401) {
                sessionChanged.current(false);
                setOrdersError('');
                return null;
            }
            setOrdersError('관련 엽서를 확인하지 못했어요. 다시 확인해 주세요.');
        } finally {
            if (read.current === current) { read.current = null; setChecking(false); }
        }
    }, [cancelRead]);

    useEffect(() => {
        if (!document.hidden) loadOrders();
        return () => { cancelRead(); write.current?.abort(); };
    }, [loadOrders, cancelRead]);
    const suspend = useCallback(() => {
        cancelRead();
        setOrders(null);
        setChecking(true);
    }, [cancelRead]);
    useVisibleRefresh(loadOrders, suspend, null, !verify);
    useEffect(() => { if (verify) verifyHeading.current?.focus(); }, [verify]);

    const missing = Boolean(orderId && orders && (rejectedId === orderId || !orders.some(order => order.orderId === orderId)));
    const locked = Boolean(retry) || sending;
    const guest = !orders && !checking && !ordersError;
    const canSubmit = !checking && !ordersError && !missing && !sending && body.trim() &&
        (retry || orders || contactReady('sender', contact.senderName, contact.senderPhone));

    function changeContact(key, value) {
        setContact(current => ({ ...current, [key]: value }));
        setError('');
    }

    async function register() {
        if (write.current || !body.trim()) return;
        cancelRead();
        const current = new AbortController();
        write.current = current;
        requestId.current ??= uniqueId();
        const submission = retry ?? { path: guest ? 'inquiries' : 'lookup/inquiries', payload: {
            requestId: requestId.current, body: body.trim(),
            ...(guest ? { senderName: contact.senderName.trim(), senderPhone: contact.senderPhone } : { orderId: orderId || null }),
        } };
        const { path, payload } = submission;
        setSending(true);
        setError('');
        setHint('');
        try {
            const result = await api(path, { body: payload, signal: current.signal });
            if (current.signal.aborted) return;
            if (!result.id) throw new Error('Missing inquiry id');
            onCreated(result.id, path === 'inquiries' ? { senderName: payload.senderName, senderPhone: payload.senderPhone } : null);
        } catch (e) {
            if (current.signal.aborted) return;
            if (e.status === 401 && path === 'lookup/inquiries') {
                setOrders(null);
                sessionChanged.current(false);
                setVerify(true);
                setError('인증이 만료됐어요. 작성한 내용은 그대로 보관 중이에요.');
            } else if (payload.orderId && [403, 404].includes(e.status)) {
                setRejectedId(payload.orderId);
                setRetry(null);
                await loadOrders();
            } else if ([400, 413, 429].includes(e.status)) {
                if (e.status !== 429) track('validation_failed', { field: 'inquiry', error_code: 'invalid' });
                setError(e.status === 429 ? '잠시 후 다시 등록해 주세요.' :
                    e.status === 413 ? '문의 내용을 줄인 뒤 다시 등록해 주세요.' : '입력한 내용을 확인한 뒤 다시 등록해 주세요.');
                setRetry(null);
            } else {
                // The server may already have created the inquiry. Replay the identical request.
                setRetry(submission);
                setError(e.status === 409 ? '문의를 등록한 기록이 있어요. 내 문의 목록을 확인해 주세요.'
                    : '등록 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.');
            }
        } finally {
            if (!current.signal.aborted) setSending(false);
            if (write.current === current) write.current = null;
        }
    }

    function afterVerification() {
        checkedSession.current = true;
        setChecking(true);
        setVerify(false);
        setError('');
        if (!document.hidden) loadOrders();
    }

    function submit(event) {
        event.preventDefault();
        if (canSubmit) register();
    }

    if (verify) return <section className="inquiry-verify" aria-labelledby="inquiry-verify-heading">
        <h2 id="inquiry-verify-heading" ref={verifyHeading} tabIndex={-1}>본인 확인</h2>
        <VerifySender purpose="link_order" initialContact={contact} intro="주문할 때 입력한 이름과 휴대전화 번호로 인증해 주세요."
            verifyLabel="인증하고 계속하기" onVerified={afterVerification} />
        {error && <p className="error" role="alert">{error}</p>}
        <button type="button" className="text-button" onClick={() => { cancelRead(); setVerify(false); loadOrders(); }}>
            작성한 문의로 돌아가기
        </button>
    </section>;

    return <form className="inquiry-form" onSubmit={submit}>
        {guest && <fieldset className="inquiry-identity" disabled={locked}>
            <NameField role="sender" id="inquiry-name" label="이름" value={contact.senderName} onChange={changeContact} />
            <PhoneField name="senderPhone" id="inquiry-phone" value={contact.senderPhone} onChange={changeContact} />
        </fieldset>}
        <label className="inquiry-field" htmlFor="inquiry-body">문의 내용
            <textarea id="inquiry-body" name="body" rows={6} required readOnly={locked}
                placeholder="궁금한 내용을 적어 주세요." value={body} onChange={e => {
                    if (!started.current && e.target.value.trim()) {
                        started.current = true;
                        track('inquiry_started', { linked_order: Boolean(orders && orderId && !missing) });
                    }
                    setBody(e.target.value); setError('');
                }} />
        </label>
        {missing ? <div className="inquiry-field">
            <p className="error" role="alert">이 엽서는 인증한 이름과 휴대전화 번호로 확인할 수 없어요. 연결을 해제하면 문의를 등록할 수 있어요.</p>
            <button className="secondary" type="button" onClick={() => {
                setOrderId(''); setRejectedId(null); setError(''); setRetry(null); setHint('관련 엽서 연결을 해제했어요.');
            }}>관련 엽서 연결 해제</button>
        </div> : orders ? <div className="inquiry-field">
            <label htmlFor="inquiry-order">관련 엽서 (선택)</label>
            <select id="inquiry-order" name="orderId" value={orderId}
                disabled={locked || !orders?.length} onChange={e => { setOrderId(e.target.value); setError(''); setHint(''); }}>
                <option value="">연결하지 않음</option>
                {orders?.map(order => <option key={order.orderId} value={order.orderId}>{inquiryOrderLabel(order)}</option>)}
            </select>
        </div> : guest && <div className="inquiry-field">
            <button type="button" className="text-button" disabled={locked} onClick={() => {
                cancelRead(); setError(''); setVerify(true);
            }}>{orderId ? '인증하고 이 엽서 연결하기' : '관련 엽서 연결하기 (선택)'}</button>
            {orderId && <p className="inquiry-hint">바로 등록하면 엽서 연결 없이 접수돼요.</p>}
        </div>}
        {hint && <p className="inquiry-hint" role="status">{hint}</p>}
        {ordersError && <div><p className="error" role="alert">{ordersError}</p>
            <button type="button" className="text-button" onClick={() => loadOrders()}>관련 엽서 다시 확인하기</button></div>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="inquiry-actions">
            <button type="submit" className="postcard-cta action" disabled={!canSubmit}>
                {sending ? '등록 중…' : retry ? '등록 다시 시도' : '문의 등록하기'}
            </button>
        </div>
    </form>;
}
