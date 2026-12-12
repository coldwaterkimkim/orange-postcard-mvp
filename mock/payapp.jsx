import React, { useCallback, useEffect, useRef, useState } from 'react';
import { paymentWindow, retryPayment, startPayment, whenVisible } from './analytics.mjs';
import { api } from './client.js';
import { rememberRetry } from './draft.js';

const retryable = status => status === 'failed' || status === 'cancelled';
const canOpen = status => status === 'pending' || retryable(status);
const openError = '결제창을 열지 못했어요. 결제 상태를 확인한 뒤 다시 시도해 주세요.';

function destination(value, token) {
    if (typeof value !== 'string' || !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) || /[\s\\]/.test(value)) return null;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*payapp\.kr$/.test(url.hostname)) return null;
    // The provider URL must stand on its own. Never forward the order credential.
    if (decodeURIComponent(url.href).toLowerCase().includes(token)) return null;
    return url.href;
}

function freshEntry() {
    const navigation = performance.getEntriesByType('navigation')[0];
    return !new URLSearchParams(location.search).has('return') && !history.state?.postcardPayappOpened &&
        (!navigation || navigation.type === 'navigate');
}

export function PayappActions({ token, order, refresh, error }) {
    const first = useRef(true);
    const active = useRef(null);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState('');

    const stop = useCallback(() => {
        active.current?.abort();
        active.current = null;
        setBusy(false);
    }, []);

    useEffect(() => {
        // A page restored from the back/forward cache keeps React state. It must
        // recheck the order (useVisibleRefresh) without reopening the provider.
        function leave() { first.current = false; stop(); }
        window.addEventListener('pagehide', leave);
        return () => {
            window.removeEventListener('pagehide', leave);
            active.current?.abort();
        };
    }, [stop]);

    const open = useCallback(async (manual = false) => {
        if (active.current || document.hidden) return;
        const request = new AbortController();
        active.current = request;
        setBusy(true);
        setProblem('');
        const timeout = setTimeout(() => {
            stop();
            setProblem(openError);
            refresh(true);
        }, 15000);
        request.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
        let started = false;
        let leaving = false;
        try {
            // A late approval may have arrived since the customer came back.
            const current = manual ? await refresh() : order;
            if (request.signal.aborted || document.hidden || !canOpen(current?.status)) return;
            if (manual) {
                retryPayment(current.status);
                startPayment();
            }
            history.replaceState({ ...history.state, postcardPayappOpened: true }, '');
            started = true;
            const result = await api('payapp/start', { token, body: {}, signal: request.signal });
            if (request.signal.aborted || document.hidden) return;
            if (result.status === 'ready') {
                const url = destination(result.payUrl, token);
                if (url) {
                    paymentWindow({ ...current, paymentProvider: 'payapp' });
                    location.assign(url);
                    leaving = true;
                    return;
                }
                setProblem(openError);
            } else if (result.status !== 'pending' && result.status !== 'paid') {
                setProblem(openError);
            }
        } catch {
            if (!request.signal.aborted) setProblem(openError);
        } finally {
            // Even a "paid" start response is only a hint. Pay redirects solely
            // from the authenticated order read, never from return parameters.
            if (!leaving && !request.signal.aborted) {
                stop();
                if (started && !document.hidden) refresh();
            }
        }
    }, [order, refresh, stop, token]);

    useEffect(() => {
        if (error || !canOpen(order.status)) {
            first.current = false;
            stop();
            return;
        }
        if (!first.current) return;
        return whenVisible(() => {
            first.current = false;
            if (freshEntry()) open();
        });
    }, [order.status, error, open, stop]);

    function backToWriter() {
        if (retryable(order.status) && rememberRetry(token, order.status)) retryPayment(order.status);
    }

    const status = order.status;
    return <>
        <p className="status-line" role="status">{busy ? '결제창을 열고 있어요…'
            : status === 'cancelled' ? '결제를 취소했어요. 작성한 엽서는 그대로예요.'
            : status === 'failed' ? '결제에 실패했어요. 작성한 엽서는 그대로예요.'
            : status === 'pending' ? '결제가 아직 확인되지 않았어요. 이미 결제했다면 결제 상태를 다시 확인해 주세요.'
            : '결제 결과를 확인하고 있어요…'}</p>
        {problem && canOpen(status) && <p className="error" role="alert">{problem}</p>}
        {!busy && status !== 'paid' && <div className="actions">
            {canOpen(status) && <button type="button" className="postcard-cta action" onClick={() => open(true)}>
                {retryable(status) ? '다시 결제하기' : '결제창 다시 열기'}
            </button>}
            <button type="button" className="secondary" onClick={() => refresh()}>결제 상태 다시 확인하기</button>
        </div>}
        {!busy && canOpen(status) && <a className="text-link" href="/write/" onClick={backToWriter}>작성 화면으로 돌아가기</a>}
    </>;
}
