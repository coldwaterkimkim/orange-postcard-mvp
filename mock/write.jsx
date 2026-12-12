import './cloud-runtime.js';
import './analytics.mjs';
import { writingMetrics } from './write-metrics.mjs';
import React from 'react';
import { createRoot } from 'react-dom/client';
import Wizard from '../write/app.jsx';
import OrderReview from './review.jsx';
import { enterWriter } from './handoff.mjs';
import { api, orderPath } from './client.js';
import { maintainDrafts, readDraft, saveDraft, readAttempt, finishPaidDraft, takeRetry } from './draft.js';

maintainDrafts();

async function start() {
    const root = createRoot(document.getElementById('root'));
    if (window.__POSTCARD_MOCK__ !== true) {
        root.render(<Wizard />);
        return;
    }
    enterWriter();
    if (window.__POSTCARD_SANDBOX__ && new URLSearchParams(location.search).get('fresh') === '1') {
        history.replaceState(null, '', '/write/');
        // Returning via the sandbox banner can reuse the same tab after a failed checkout.
        // Leave drafts in other tabs intact, but never retry the preceding order here.
        try {
            for (const name of ['tab', 'checkout', 'retry', 'order-access']) sessionStorage.removeItem('postcard.mock.' + name);
            sessionStorage.setItem('postcard.mock.fresh', '1');
        } catch { /* Checkout will report unavailable storage before submission. */ }
        root.render(<Wizard checkout={{ draft: null, retry: '', saveDraft, Review: OrderReview }} />);
        return;
    }
    const attempt = readAttempt();
    if (attempt?.ownerToken) {
        root.render(<p className="page-status" role="status">이전 주문을 확인하고 있어요…</p>);
        try {
            const order = await api('order', { token: attempt.ownerToken });
            if (order.status === 'paid') finishPaidDraft(attempt.ownerToken, order.orderId);
            if (order.status === 'processing') {
                location.replace(orderPath('pay', attempt.ownerToken));
                return;
            }
        } catch { /* The saved request ID also protects a retry after a lost response. */ }
    }
    const draft = readDraft();
    const retry = takeRetry();
    root.render(<Wizard checkout={{ draft, retry, saveDraft, Review: OrderReview, metrics: writingMetrics(draft, retry) }} />);
}

window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
start();
