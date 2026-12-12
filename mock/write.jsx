import './cloud-runtime.js';
import './analytics.mjs';
import React from 'react';
import { createRoot } from 'react-dom/client';
import Wizard from '../write/app.jsx';
import OrderReview from './review.jsx';
import { enterWriter } from './handoff.mjs';
import { api, orderPath } from './client.js';
import { readDraft, saveDraft, readAttempt, finishPaidDraft, takeRetry } from './draft.js';

async function start() {
    const root = createRoot(document.getElementById('root'));
    if (window.__POSTCARD_MOCK__ !== true) {
        root.render(<Wizard />);
        return;
    }
    enterWriter();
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
    root.render(<Wizard checkout={{ draft: readDraft(), retry: takeRetry(), saveDraft, Review: OrderReview }} />);
}

window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
start();
