import { track, whenVisible } from './analytics.mjs';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { VerifySender } from './verify-sender.jsx';
import { useOrderSession } from './order-session.js';
import { api } from './client.js';
import { detailPath, validReference } from './order-access.js';
import { orderNumberLabel, recipientLabel } from './order-label.mjs';
import { customerStageLabels, fulfillmentFinished, fulfillmentState, legacyShipment } from './fulfillment.js';
import { useRefreshPace, useVisibleRefresh } from './visible-refresh.js';

const scrollKey = 'postcard.lookup.scroll';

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

function OrderList({ orders, onEdit, loggingOut }) {
    if (!orders.length) return <div className="lookup-empty">
        <p>입력한 정보로 결제한 엽서를 찾지 못했어요.</p>
        <button type="button" className="text-button" onClick={onEdit} disabled={loggingOut}>조회 정보 다시 입력하기</button>
    </div>;
    return <ul className="lookup-orders" aria-label="보낸 엽서" role="list">
        {orders.map(order => {
            const stage = fulfillmentState(order);
            return <li key={order.orderId}><a href={detailPath(order.orderId)} onClick={rememberPosition}>
                <strong>{recipientLabel(order.receiverName)}</strong>
                <span className={stage === 'awaiting_address' ? 'lookup-status needs-address' : 'lookup-status'}>
                    <span className="lookup-state">{order.onHold ? '처리 보류' : legacyShipment(order) ? '발송 완료' : customerStageLabels[stage]}</span>
                    <span className="lookup-arrow" aria-hidden="true" />
                </span>
                <span className="lookup-date">{orderNumberLabel(order)}</span>
            </a></li>;
        })}
    </ul>;
}

export function MyPostcards({ token }) {
    const reference = token.startsWith('r=') ? token.slice(2) : null;
    const [screen, setScreen] = useState('checking');
    const [orders, setOrders] = useState([]);
    const [delay, observe] = useRefreshPace();
    const [error, setError] = useState('');
    const [refreshing, setRefreshing] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const read = useRef(null);
    const logoutRequest = useRef(null);
    const title = useRef(null);
    const moveFocus = useRef(false);
    const returnPosition = useRef(null);
    const verifiedHere = useRef(false);
    useEffect(() => {
        if (screen !== 'orders') return;
        return whenVisible(() => {
            if (!verifiedHere.current) track('verified_session_reused', { purpose: 'lookup' });
            const count = orders.length;
            track('order_list_viewed', { count_bucket: count === 0 ? '0' : count === 1 ? '1' :
                count <= 5 ? '2-5' : count <= 10 ? '6-10' : '11+' });
        });
    }, [screen]);

    const cancelRead = useCallback(() => read.current?.abort(), []);
    const end = useCallback(() => {
        cancelRead();
        returnPosition.current = null;
        observe(null);
        setOrders([]);
        setError('');
        setScreen('verify');
    }, [cancelRead, observe]);
    const { arm, reset } = useOrderSession(end, true);
    const refresh = useCallback(async (background = false) => {
        if (logoutRequest.current || (background === true && (document.hidden || (read.current && !read.current.signal.aborted)))) return;
        read.current?.abort();
        const current = new AbortController();
        read.current = current;
        if (background !== true) setRefreshing(true);
        try {
            if (reference !== null) {
                if (!validReference(reference)) {
                    setScreen('unavailable');
                    return;
                }
                const order = await api('lookup/order', { token: reference, signal: current.signal });
                if (!current.signal.aborted) location.replace(detailPath(order.orderId, true));
                return;
            }
            const result = await api('lookup/orders', { signal: current.signal, onLifetime: arm });
            if (current.signal.aborted) return;
            if (observe(result.orders) || background !== true) setOrders(result.orders);
            setError('');
            setScreen('orders');
        } catch (e) {
            if (current.signal.aborted) return;
            if (e.status === 401 || (!reference && e.status === 403)) {
                reset(); end();
            } else if (reference && [403, 404].includes(e.status)) {
                setOrders([]);
                setScreen('unavailable');
            } else {
                setError(e.message);
                setScreen(current => current === 'orders' ? current : 'error');
            }
        } finally {
            if (read.current === current) { read.current = null; setRefreshing(false); }
        }
    }, [reference, observe, arm, reset, end]);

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

    const hasActiveOrders = orders.some(order => !fulfillmentFinished(order));
    useVisibleRefresh(refresh, cancelRead, screen === 'orders' && hasActiveOrders ? delay : null, !['verify', 'unavailable'].includes(screen) && !loggingOut);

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
        moveFocus.current = true;
        reset(); end();
        window.scrollTo(0, 0);
    }

    return <article className="lookup-page">
        <div className="lookup-nav"><a href="/">홈으로</a>
            {screen === 'orders' && <button type="button" onClick={logout} disabled={loggingOut}>로그아웃</button>}
        </div>
        <h1 ref={title} tabIndex={-1}>내 엽서 확인하기</h1>
        {screen === 'checking' && <p className="lookup-intro" role="status">주문을 확인하고 있어요…</p>}
        {screen === 'unavailable' && <>
            <p role="alert" className="error">인증한 정보로 이 엽서를 찾지 못했어요. 링크와 보내는 분 정보를 확인해 주세요.</p>
            <a className="text-link" href="/my-postcards/">내 엽서 목록 보기</a>
            <button type="button" className="text-button" onClick={logout} disabled={loggingOut}>다른 정보로 인증하기</button>
            {error && <p role="alert" className="error">{error}</p>}
        </>}
        {screen === 'verify' && <VerifySender purpose="lookup" onVerified={() => { verifiedHere.current = true; moveFocus.current = true; return refresh(); }} />}
        {screen === 'error' && <><p role="alert" className="error">{error}</p><button type="button" className="secondary" onClick={refresh} disabled={refreshing}>다시 확인하기</button></>}
        {screen === 'orders' && <>
            {error && <p role="alert" className="error">{error}</p>}
            <div className="lookup-summary"><p aria-live="polite">보낸 엽서 {orders.length}장</p>
                <button type="button" className="text-button" disabled={refreshing || loggingOut} onClick={refresh}>
                    {refreshing ? '확인 중…' : '새로고침'}
                </button>
            </div>
            <OrderList orders={orders} onEdit={logout} loggingOut={loggingOut} />
            <a className="text-link" href="/inquiries/">문의하기</a>
        </>}
    </article>;
}
