import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, orderPath, won } from './client.js';
import { SenderAddress, useAddressStatus } from './address.jsx';
import { SaveOrderLink, ShareOptions } from './share.jsx';
import { rememberPendingOrder, forgetPendingOrder } from './pending-orders.js';
import { finishPaidDraft, rememberRetry } from './draft.js';

const statuses = {
    pending: '결제 대기', processing: '결제 확인 중', paid: '결제 완료',
    failed: '결제 실패', cancelled: '결제 취소',
};

export function useOrder(token) {
    const [order, setOrder] = useState(null);
    const [error, setError] = useState('');
    const controller = useRef(null);
    const refresh = useCallback(async () => {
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
            setOrder(next);
            setError('');
            if (next.status === 'paid') finishPaidDraft(token, next.orderId);
            return next;
        } catch (e) {
            if (!request.signal.aborted) {
                if ([401, 403, 404].includes(e.status)) setOrder(null);
                setError(e.message);
            }
        }
    }, [token]);

    useEffect(() => {
        refresh();
        function visible() { if (!document.hidden) refresh(); }
        document.addEventListener('visibilitychange', visible);
        window.addEventListener('pageshow', refresh);
        return () => {
            controller.current?.abort();
            document.removeEventListener('visibilitychange', visible);
            window.removeEventListener('pageshow', refresh);
        };
    }, [refresh]);

    useEffect(() => {
        if (order?.status !== 'processing' || error) return;
        const timer = setTimeout(refresh, 1000);
        return () => clearTimeout(timer);
    }, [order, refresh, error]);

    return { order, error, refresh };
}

export function OrderIssue({ error, retry }) {
    return <><p role={error ? 'alert' : 'status'} className={error ? 'error' : 'intro'}>{error || '주문을 확인하고 있어요…'}</p>
        {error && <button className="secondary" onClick={retry}>다시 확인하기</button>}</>;
}

export function Pay({ token }) {
    const { order, error, refresh } = useOrder(token);
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState('');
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
            await api('mock-payment', { token, body: { outcome } });
        } catch (e) { setActionError(e.message); }
        finally {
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
    return <><h1>개발용 결제창</h1><p className="intro">모의 결제 결과를 선택해 주세요.</p>
        {(!order || error) && <OrderIssue error={error} retry={refresh} />}
        {order && !error && <>
            <div className="receipt"><p>손글씨 엽서 1장</p><strong>{won(order.amount)}</strong><small>주문번호 {order.orderId}</small></div>
            <p className="status-line" role="status">{statuses[order.status]}
                {order.status === 'processing' && ' · 서버의 승인 결과를 기다리고 있어요.'}
                {['failed', 'cancelled'].includes(order.status) && ' · 작성한 엽서는 그대로예요. 다시 결제할 수 있어요.'}</p>
            {actionError && <p className="error" role="alert">{actionError}</p>}
            <div className="actions">
                <button className="postcard-cta action" disabled={locked} onClick={() => submit('approve')}>모의 승인</button>
                <button className="secondary" disabled={locked} onClick={() => submit('delay')}>지연 승인</button>
                <div className="paired"><button className="secondary" disabled={locked} onClick={() => submit('cancel')}>결제 취소</button>
                    <button className="secondary" disabled={locked} onClick={() => submit('fail')}>결제 실패</button></div>
            </div>
            {!locked && <a className="text-link" href="/write/">작성 화면으로 돌아가기</a>}
        </>}
    </>;
}

function orderNumberLabel({ orderId, postcardNumber }) {
    if (postcardNumber) {
        const [, month, day] = postcardNumber.day.split('-');
        return `${Number(month)}월 ${Number(day)}일 ${postcardNumber.sequence}번째 엽서`;
    }
    return `주문번호 끝 ${orderId.slice(-8)}`;
}

function OrderProgress({ addressRegistered }) {
    const steps = [
        ['작성', '완료'],
        ['결제', '완료'],
        ['주소 등록', addressRegistered ? '완료' : '현재'],
        ['제작', addressRegistered ? '현재' : '예정'],
        ['발송', '예정'],
    ];
    return <ol className="paid-progress" role="list" aria-label="엽서 진행 상황">
        {steps.map(([label, status]) => (
            <li key={label} aria-label={`${label} ${status}`}
                aria-current={status === '현재' ? 'step' : undefined}
                className={status === '완료' ? 'is-complete' : undefined}>
                <span className="progress-marker" aria-hidden="true">{status === '완료' && '✓'}</span>
                <span className="progress-label">{label}</span>
            </li>
        ))}
    </ol>;
}

function PaidOrder({ token, order, error, refresh }) {
    const address = useAddressStatus(token, order.addressRegistered);
    const [choice, setChoice] = useState('entry');
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState('');
    const saveRequest = useRef(null);
    const view = address.registered ? 'registered' : choice;
    const focusTarget = useRef(null);
    const previousView = useRef(view);
    const addressDraft = useRef(null);

    useEffect(() => () => {
        saveRequest.current?.abort();
        saveRequest.current = null;
    }, [token]);

    async function saveForLater() {
        if (saveRequest.current || address.registered !== false) return;
        const request = new AbortController();
        saveRequest.current = request;
        setSaving(true);
        setSaveError('');
        const timeout = setTimeout(() => request.abort(), 15000);
        try {
            const result = await api('order/save-link', { token, body: {}, signal: request.signal });
            if (saveRequest.current !== request) return;
            if (result.registered === true) address.markRegistered();
            else if (typeof result.created === 'boolean') setChoice('later');
            else throw new Error('보관 결과를 확인하지 못했어요.');
        } catch (e) {
            if (saveRequest.current === request) {
                setSaveError(request.signal.aborted ? '내 주문 링크 보관 결과를 확인하지 못했어요.' : e.message);
            }
        } finally {
            clearTimeout(timeout);
            if (saveRequest.current === request) {
                saveRequest.current = null;
                setSaving(false);
            }
        }
    }

    useEffect(() => {
        if (previousView.current !== view) focusTarget.current?.focus();
        previousView.current = view;
    }, [view]);

    useEffect(() => {
        if (address.registered === true) {
            addressDraft.current = null;
            forgetPendingOrder(token);
        } else if (address.registered === false) rememberPendingOrder(token);
    }, [address.registered, token]);

    useEffect(() => {
        function restore(event) { if (event.persisted) setChoice('entry'); }
        window.addEventListener('pageshow', restore);
        return () => window.removeEventListener('pageshow', restore);
    }, []);

    const issue = error || address.error;
    const retry = error ? refresh : address.refresh;
    const titles = {
        entry: <>엽서를 받을 주소만 <br />입력해주세요</>,
        registered: '엽서를 보낼 준비가 됐어요',
        shared: '받을 주소를 기다리고 있어요',
        copied: '받을 주소를 기다리고 있어요',
        later: '주소는 나중에 입력해도 돼요',
    };
    const descriptions = {
        entry: '주소가 등록되면 바로 보내드릴게요.',
        registered: '손글씨로 옮겨 적어 보내드릴게요.',
        shared: '받는 분이 주소를 입력하면 엽서를 준비할게요.',
        copied: <><span>링크를 복사했어요.</span><br /><span>받는 분께 붙여넣어 보내주세요.</span></>,
        later: '내 주문 링크를 개발용 메시지함에 보관했어요.',
    };

    return <article className="paid-order">
        <header>
            <div className="paid-topline">
                <a className="paid-back" href="/"><span>홈으로</span></a>
                <details className="paid-number">
                    <summary title="전체 주문번호">{orderNumberLabel(order)}</summary>
                    <small>주문번호 {order.orderId}</small>
                </details>
            </div>
            <p className="paid-receipt"><span>결제 완료 · 엽서 1장</span><strong>{won(order.amount)}</strong></p>
        </header>
        <div className="paid-intro">
            <p className="paid-step">{view === 'entry' ? '결제는 끝! 주소 입력만 남았어요.'
                : view === 'registered' ? '주소 등록 완료 · 제작 단계' : '남은 단계 · 받을 주소'}</p>
            <h1 className={view === 'entry' ? 'paid-entry-title' : undefined}
                ref={view === 'entry' ? undefined : focusTarget} tabIndex={-1}>{titles[view]}</h1>
            <OrderProgress addressRegistered={address.registered} />
            <p className="paid-description">{descriptions[view]}</p>
        </div>
        {!address.registered && issue && <OrderIssue error={issue} retry={retry} />}
        {view === 'entry' ? address.registered === false && <>
            <section className="paid-address" aria-labelledby="paid-address-title">
                <h2 id="paid-address-title">주소를 아시나요? 바로 입력해주세요!</h2>
                <SenderAddress token={token} onRegistered={address.markRegistered}
                    draft={addressDraft} triggerRef={focusTarget} disabled={saving} />
            </section>
            <ShareOptions shareToken={order.shareToken} onFinish={setChoice}
                onLater={saveForLater} saving={saving} saveError={saveError} />
        </> : <div className="paid-result">
            {view === 'later' && <button className="secondary paid-outline" type="button"
                onClick={() => setChoice('entry')}>지금 주소 입력하기</button>}
            {view !== 'registered' && <SaveOrderLink token={token} />}
            <a className="postcard-cta action paid-home" href="/">홈으로 가기</a>
        </div>}
    </article>;
}

export function Complete({ token }) {
    const { order, error, refresh } = useOrder(token);
    if (!order) return <><h1>내 주문</h1><OrderIssue error={error} retry={refresh} /></>;
    if (order.status !== 'paid') return <><h1>{statuses[order.status]}</h1><a className="secondary" href={orderPath('pay', token)}>결제창 열기</a></>;
    return <PaidOrder token={token} order={order} error={error} refresh={refresh} />;
}
