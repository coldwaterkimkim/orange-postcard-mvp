import React, { useCallback, useEffect, useRef, useState } from 'react';
import { lookupPath, forgetOrder } from './order-access.js';
import { api, orderPath, won } from './client.js';
import { SenderAddress } from './address.jsx';
import { fulfillmentState, fulfillmentStates } from './fulfillment.js';
import { useVisibleRefresh } from './visible-refresh.js';
import { ShareOptions } from './share.jsx';
import { forgetPendingOrder } from './pending-orders.js';
import { finishPaidDraft, rememberRetry } from './draft.js';
import { orderNumberLabel, recipientLabel } from './order-label.mjs';
import { VerifySender } from './verify-sender.jsx';

const statuses = {
    pending: '결제 대기', processing: '결제 확인 중', paid: '결제 완료',
    failed: '결제 실패', cancelled: '결제 취소',
};

export function useOrder(token, watchPaid = false) {
    const [order, setOrder] = useState(null);
    const [error, setError] = useState('');
    const controller = useRef(null);
    const finalizedDraft = useRef(null);
    const cancelRead = useCallback(() => controller.current?.abort(), []);
    const refresh = useCallback(async (background = false) => {
        if (background === true && (document.hidden || (controller.current && !controller.current.signal.aborted))) return;
        controller.current?.abort();
        if (!token) {
            setError('링크의 뒷부분이 빠졌어요. 받은 링크 전체를 다시 열어 주세요.');
            return;
        }
        const request = new AbortController();
        controller.current = request;
        try {
            const next = await api('order', { token, signal: request.signal });
            if (request.signal.aborted) return;
            setOrder(current => {
                if (current?.orderId === next.orderId && next.status === 'paid') {
                    const previous = fulfillmentState(current);
                    if (fulfillmentStates.indexOf(previous) > fulfillmentStates.indexOf(fulfillmentState(next))) {
                        return { ...next, addressRegistered: true, fulfillmentStatus: previous };
                    }
                }
                return next;
            });
            setError('');
            if (next.status === 'paid' && finalizedDraft.current !== next.orderId) {
                finishPaidDraft(token, next.orderId);
                finalizedDraft.current = next.orderId;
            }
            return next;
        } catch (e) {
            if (!request.signal.aborted) {
                if ([401, 403, 404].includes(e.status)) {
                    setOrder(null);
                    forgetOrder(token);
                    location.replace(lookupPath(token.reference));
                }
                setError(e.message);
            }
        } finally {
            if (controller.current === request) controller.current = null;
        }
    }, [token]);

    useEffect(() => {
        if (!document.hidden) refresh();
        return cancelRead;
    }, [refresh, cancelRead]);

    const interval = order?.status === 'processing' ? 1000 : watchPaid && order?.status === 'paid' ? 3000 : null;
    useVisibleRefresh(refresh, cancelRead, interval);

    function rememberGiftMessage(giftMessage) {
        // A GET started before the confirmed edit must not restore the older wording.
        controller.current?.abort();
        setOrder(current => current && { ...current, giftMessage });
    }
    function markAddressRegistered() {
        setOrder(current => current && { ...current, addressRegistered: true,
            fulfillmentStatus: fulfillmentState(current) === 'awaiting_address' ? 'ready_to_produce' : fulfillmentState(current),
        });
    }
    return { order, error, refresh, rememberGiftMessage, markAddressRegistered };
}

export function OrderIssue({ error, retry }) {
    return <><p role={error ? 'alert' : 'status'} className={error ? 'error' : 'intro'}>{error || '주문을 확인하고 있어요…'}</p>
        {error && <button className="secondary" onClick={retry}>다시 확인하기</button>}</>;
}

function OrderInquiryLink({ orderId }) {
    return <a className="text-link" href={'/inquiries/?order=' + encodeURIComponent(orderId) + '#new'}>이 엽서 문의하기</a>;
}

export function Pay({ token }) {
    const { order, error, refresh } = useOrder(token);
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState('');
    const [pendingOutcome, setPendingOutcome] = useState(null);
    const working = useRef(false);

    useEffect(() => {
        if (order?.status === 'paid') location.replace(orderPath('complete', token));
    }, [order, token]);

    async function submit(outcome) {
        if (working.current) return;
        working.current = true;
        setBusy(true);
        setActionError('');
        try {
            const route = window.__POSTCARD_PREVIEW__ ? 'lookup/checkout-payment' : 'mock-payment';
            await api(route, { token, body: { outcome } });
            setPendingOutcome(null);
        } catch (e) {
            if (window.__POSTCARD_PREVIEW__ && e.status === 401) {
                if (pendingOutcome) setActionError('주문할 때 입력한 보내는 분의 이름과 번호로 다시 인증해 주세요.');
                setPendingOutcome(outcome);
            } else {
                setPendingOutcome(null);
                setActionError(e.message);
            }
        } finally {
            const confirmed = await refresh();
            if (['cancelled', 'failed'].includes(confirmed?.status) && rememberRetry(token, confirmed.status)) {
                location.replace('/write/');
                return;
            }
            setBusy(false);
            working.current = false;
        }
    }

    const locked = busy || ['paid', 'processing'].includes(order?.status);
    const preview = window.__POSTCARD_PREVIEW__ === true;
    return <><h1>{preview ? '모의 결제' : '개발용 결제창'}</h1><p className="intro">{preview
        ? '리허설용 결제입니다. 실제 금액은 청구되지 않아요. 모의 결제 결과를 선택해 주세요.'
        : '모의 결제 결과를 선택해 주세요.'}</p>
        {(!order || error) && <OrderIssue error={error} retry={refresh} />}
        {order && !error && <>
            <div className="receipt"><p>손글씨 엽서 1장</p><strong>{won(order.amount)}</strong><small>주문번호 {order.orderId}</small></div>
            <p className="status-line" role="status">{statuses[order.status]}
                {order.status === 'processing' && ' · 서버의 승인 결과를 기다리고 있어요.'}
                {['failed', 'cancelled'].includes(order.status) && ' · 작성한 엽서는 그대로예요. 다시 결제할 수 있어요.'}</p>
            {actionError && <p className="error" role="alert">{actionError}</p>}
            {pendingOutcome && !['paid', 'processing'].includes(order.status) ? <>
                <VerifySender intro="결제를 계속하려면 주문할 때 입력한 보내는 분의 이름과 휴대전화 번호로 인증해 주세요."
                    verifyLabel="인증하고 계속하기" onVerified={() => submit(pendingOutcome)} />
                <button type="button" className="text-button" disabled={busy}
                    onClick={() => { setPendingOutcome(null); setActionError(''); }}>결제창으로 돌아가기</button>
            </> : <div className="actions">
                <button className="postcard-cta action" disabled={locked} onClick={() => submit('approve')}>모의 승인</button>
                <button className="secondary" disabled={locked} onClick={() => submit('delay')}>지연 승인</button>
                <div className="paired"><button className="secondary" disabled={locked} onClick={() => submit('cancel')}>결제 취소</button>
                    <button className="secondary" disabled={locked} onClick={() => submit('fail')}>결제 실패</button></div>
            </div>}
            {!locked && <a className="text-link" href="/write/">작성 화면으로 돌아가기</a>}
            <div><OrderInquiryLink orderId={order.orderId} /></div>
        </>}
    </>;
}

function OrderProgress({ stage }) {
    const completed = 2 + fulfillmentStates.indexOf(stage);
    const current = stage === 'awaiting_address' || stage === 'ready_to_produce' ? completed : null;
    return <ol className="paid-progress" role="list" aria-label="엽서 진행 상황">
        {['작성', '결제', '주소 등록', '제작', '발송'].map((label, index) => {
            const status = index < completed ? '완료' : index === current ? '현재' : '예정';
            return <li key={label} aria-label={`${label} ${status}`}
                aria-current={status === '현재' ? 'step' : undefined}
                className={status === '완료' ? 'is-complete' : undefined}>
                <span className="progress-marker" aria-hidden="true">{status === '완료' && '✓'}</span>
                <span className="progress-label">{label}</span>
            </li>;
        })}
    </ol>;
}

function useRecipientLinkCopied(token, orderId, recorded) {
    // Only an unacknowledged copy needs a tab-local retry marker. It contains no access token.
    const retryKey = 'postcard.mock.pending-copy.' + orderId;
    const [status, setStatus] = useState(() => {
        if (recorded) return 'recorded';
        try { if (sessionStorage.getItem(retryKey)) return 'pending'; } catch { /* Storage is optional. */ }
        return 'initial';
    });

    useEffect(() => {
        if (recorded || status === 'recorded') {
            if (status !== 'recorded') setStatus('recorded');
            try { sessionStorage.removeItem(retryKey); } catch { /* Storage is optional. */ }
            return;
        }
        if (status !== 'pending') return;

        let stopped = false;
        let retryTimer;
        let delay = 1500;
        async function record() {
            const request = new AbortController();
            const timeout = setTimeout(() => request.abort(), 12000);
            try {
                const result = await api('order/recipient-link-copied', { token, body: {}, signal: request.signal });
                if (result.recipientLinkCopied !== true) throw new Error('Unconfirmed copy record');
                if (!stopped) setStatus('recorded');
            } catch (error) {
                if (stopped || (error.status >= 400 && error.status < 500)) return;
                retryTimer = setTimeout(record, delay);
                delay = Math.min(delay * 2, 30000);
            } finally {
                clearTimeout(timeout);
            }
        }
        record();
        // A hash change can open another order while this order's write is still in flight.
        return () => { stopped = true; clearTimeout(retryTimer); };
    }, [recorded, retryKey, status, token]);

    function markCopied() {
        if (recorded || status !== 'initial') return;
        try { sessionStorage.setItem(retryKey, '1'); } catch { /* Keep the in-memory result. */ }
        setStatus('pending');
    }
    return { copied: recorded || status !== 'initial', markCopied };
}

function PaidOrder({ token, order, error, refresh, backLink, rememberGiftMessage, markAddressRegistered }) {
    const stage = fulfillmentState(order);
    const registered = stage !== 'awaiting_address';
    const shipping = stage === 'ready_to_ship';
    const shipped = stage === 'shipped';
    const { copied, markCopied } = useRecipientLinkCopied(token, order.orderId, order.recipientLinkCopied === true);
    const focusTarget = useRef(null);
    const wasRegistered = useRef(registered);
    const addressDraft = useRef(null);

    useEffect(() => {
        if (registered && !wasRegistered.current) focusTarget.current?.focus();
        wasRegistered.current = registered;
    }, [registered]);

    useEffect(() => {
        if (registered) {
            addressDraft.current = null;
            forgetPendingOrder(token);
        }
    }, [registered, token]);

    let step = '결제는 끝! 주소 입력만 남았어요.';
    let heading = copied ? <>{recipientLabel(order.receiverName, '의')} 주소 입력을 <br />기다리고 있어요.</>
        : <>{recipientLabel(order.receiverName)} 엽서를 전달할 주소를 <br />입력해 주세요.</>;
    let description = '주소가 등록되면 바로 보내드릴게요.';
    if (shipped) {
        step = '발송 완료';
        heading = '엽서를 발송했어요';
        description = <>{recipientLabel(order.receiverName)} 우편으로 전달될 예정이에요.</>;
    } else if (shipping) {
        step = '제작 완료 · 발송 대기';
        heading = '엽서 제작을 마쳤어요';
        description = '우편으로 발송할 준비를 하고 있어요.';
    } else if (registered) {
        step = '모든 단계가 끝났어요!';
        heading = <>{recipientLabel(order.receiverName)} 엽서를 전달해드릴게요.</>;
        description = <>제작 후 전달 완료까지 2~3일이 걸릴 예정이에요.<br />완료 시 안내 문자를 보내드릴게요.</>;
    }
    return <article className="paid-order">
        <header>
            <div className="paid-topline">
                {backLink}
                <details className="paid-number">
                    <summary title="전체 주문번호">{orderNumberLabel(order)}</summary>
                    <small>주문번호 {order.orderId}</small>
                </details>
            </div>
            <p className="paid-receipt"><span>결제 완료 · 엽서 1장</span><strong>{won(order.amount)}</strong></p>
        </header>
        <div className="paid-intro">
            <p className="paid-step">{step}</p>
            <h1 className={registered ? undefined : 'paid-entry-title'}
                ref={registered ? focusTarget : undefined} tabIndex={-1}>{heading}</h1>
            <OrderProgress stage={stage} />
            <p className="paid-description">{description}</p>
        </div>
        {error && <OrderIssue error={error} retry={refresh} />}
        {!registered && <>
            <section className="paid-address" aria-labelledby="paid-address-title">
                <h2 id="paid-address-title">주소를 아시나요? 바로 입력해주세요!</h2>
                <SenderAddress token={token} onRegistered={markAddressRegistered}
                    draft={addressDraft} triggerRef={focusTarget} />
            </section>
            <ShareOptions ownerToken={token} shareToken={order.shareToken} senderName={order.senderName} giftMessage={order.giftMessage}
                onSaved={rememberGiftMessage} onCopied={markCopied} />
        </>}
        <OrderInquiryLink orderId={order.orderId} />
        {registered && <div className="paid-result">
            <a className="postcard-cta action paid-home" href="/">홈으로 가기</a>
        </div>}
    </article>;
}

export function Complete({ token }) {
    const { order, error, refresh, rememberGiftMessage, markAddressRegistered } = useOrder(token, true);
    const fromList = new URLSearchParams(location.search).get('from') === 'my-postcards';
    const backLink = <a className="paid-back" href={fromList ? '/my-postcards/' : '/'}>
        <span>{fromList ? '목록으로 돌아가기' : '홈으로'}</span>
    </a>;
    if (!order) return <>{fromList && backLink}<h1>내 주문</h1><OrderIssue error={error} retry={refresh} /></>;
    if (order.status !== 'paid') return <>{fromList && backLink}<h1>{statuses[order.status]}</h1>
        <a className="secondary" href={orderPath('pay', token)}>결제창 열기</a>
        <OrderInquiryLink orderId={order.orderId} /></>;
    return <PaidOrder key={order.orderId} token={token} order={order} error={error} refresh={refresh} backLink={backLink}
        rememberGiftMessage={rememberGiftMessage} markAddressRegistered={markAddressRegistered} />;
}
