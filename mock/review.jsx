import React, { useEffect, useRef, useState } from 'react';
import { api, orderPath } from './client.js';
import { orderFields, prepareAttempt, saveAttempt } from './draft.js';
import { displayPhone } from '../write/phone-field.jsx';

export default function OrderReview({ formData, onClose, onEdit, retry }) {
    const dialog = useRef(null);
    const title = useRef(null);
    const working = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        const el = dialog.current;
        const trigger = document.activeElement === document.body
            ? document.querySelector('[data-gtm="submit"]') : document.activeElement;
        el.showModal();
        title.current.focus();
        const previous = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            el.close();
            document.body.style.overflow = previous;
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        };
    }, []);

    function keepFocus(event) {
        if (event.key !== 'Tab') return;
        const buttons = dialog.current.querySelectorAll('button:enabled');
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (!first || (event.shiftKey && [first, title.current].includes(document.activeElement)) ||
            (!event.shiftKey && document.activeElement === last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
        }
    }

    async function pay() {
        if (working.current) return;
        working.current = true;
        setBusy(true);
        setError('');
        try {
            const attempt = prepareAttempt(formData);
            const order = await api('orders', { body: { ...orderFields(formData), requestId: attempt.requestId } });
            saveAttempt({ ...attempt, ownerToken: order.ownerToken, orderId: order.orderId });
            location.assign(orderPath(order.status === 'paid' ? 'complete' : 'pay', order.ownerToken));
        } catch (e) {
            setError(e.message);
            setBusy(false);
            working.current = false;
        }
    }

    return <dialog className="order-dialog" ref={dialog} aria-labelledby="review-title"
        onCancel={event => { event.preventDefault(); if (!working.current) onClose(); }} onKeyDown={keepFocus}>
        <div className="panel-heading"><h2 ref={title} tabIndex={-1} id="review-title">주문 확인</h2>
            <button type="button" disabled={busy} className="text-button" onClick={onClose}>닫기</button></div>
        <p className="intro">손글씨 엽서 1장</p>
        {retry && <p role="status" className="status-line">{retry}</p>}
        <section className="review-row"><div><h3>엽서 내용</h3><button type="button" disabled={busy} onClick={() => onEdit(1, 'message')}>본문 수정</button></div>
            <p className="message-preview">{formData.message}</p></section>
        <section className="review-row"><div><h3>받는 분</h3><button type="button" disabled={busy} onClick={() => onEdit(2, 'receiverName')}>받는 분 수정</button></div>
            <p>{formData.receiverName} · {displayPhone(formData.receiverPhone)}</p></section>
        <section className="review-row"><div><h3>보내는 분</h3><button type="button" disabled={busy} onClick={() => onEdit(3, 'senderPhone')}>보내는 분 수정</button></div>
            <p>{formData.senderName || '익명'}</p><p>알림 받을 번호 · {displayPhone(formData.senderPhone)}</p></section>
        <div className="order-total"><span>총 결제 금액</span><strong>3,900원</strong></div>
        {error && <p role="alert" className="error">{error}</p>}
        <button type="button" className="postcard-cta action" disabled={busy} onClick={pay}>{busy ? '주문 확인 중…' : '3,900원 결제하기'}</button>
    </dialog>;
}
