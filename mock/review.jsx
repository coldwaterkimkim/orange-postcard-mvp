import React, { useEffect, useRef, useState } from 'react';
import { api } from './client.js';
import { orderFields, prepareAttempt, saveAttempt } from './draft.js';
import { NameField, PhoneField, contactReady, displayPhone } from '../write/phone-field.jsx';

function ContactRow({ role, formData, review, setReview, onSave, locked }) {
    const label = role === 'receiver' ? '받는 분' : '보내는 분';
    const nameKey = role + 'Name';
    const phoneKey = role + 'Phone';
    const editing = review.mode === role;
    const editor = useRef(null);
    const editButton = useRef(null);
    const wasEditing = useRef(false);
    useEffect(() => {
        if (editing) editor.current.querySelector('input').focus();
        else if (wasEditing.current) editButton.current?.focus();
        wasEditing.current = editing;
    }, [editing]);

    function update(key, value) {
        setReview(previous => ({ ...previous, [key]: value }));
    }

    function save(event) {
        event.preventDefault();
        if (!contactReady(role, review[nameKey], review[phoneKey])) return;
        onSave({ [nameKey]: review[nameKey].trim(), [phoneKey]: review[phoneKey] });
        setReview({ mode: 'summary' });
    }

    return <section className="review-row" aria-labelledby={'section-' + role}>
        <div><h3 id={'section-' + role}>{label}</h3>
            {!editing && <button ref={editButton} type="button" disabled={locked}
                onClick={() => setReview({ mode: role, [nameKey]: formData[nameKey], [phoneKey]: formData[phoneKey] })}>
                {label} 수정
            </button>}
        </div>
        {editing ? <form className="review-contact-form" ref={editor} onSubmit={save}
            onKeyDown={event => {
                if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
            }}>
            <NameField role={role} id={'review-' + nameKey} value={review[nameKey]} onChange={update} />
            <PhoneField name={phoneKey} id={'review-' + phoneKey} value={review[phoneKey]} onChange={update} />
            {role === 'receiver' && !review[nameKey].trim() &&
                <p role="status" className="field-help">받는 분 이름을 입력해 주세요.</p>}
            <div className="review-edit-actions">
                <button type="button" onClick={() => setReview({ mode: 'summary' })}>취소</button>
                <button type="submit" disabled={!contactReady(role, review[nameKey], review[phoneKey])}>저장</button>
            </div>
        </form> : <>
            <p>이름: {formData[nameKey] || '익명'}</p>
            <p>연락처: {displayPhone(formData[phoneKey])}</p>
        </>}
    </section>;
}

export default function OrderReview({ formData, review, setReview, onClose, onEditMessage, onSaveContact, focusMessageEdit, canPay, retry }) {
    const dialog = useRef(null);
    const title = useRef(null);
    const messageEdit = useRef(null);
    const working = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const editing = review.mode !== 'summary';

    useEffect(() => {
        const el = dialog.current;
        el.showModal();
        const initial = el.querySelector('.review-contact-form input') ?? (focusMessageEdit ? messageEdit.current : title.current);
        initial.focus();
        const previous = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            el.close();
            document.body.style.overflow = previous;
        };
    }, []);

    function keepFocus(event) {
        if (event.key !== 'Tab') return;
        const controls = dialog.current.querySelectorAll('button:enabled, input:enabled');
        const first = controls[0], last = controls[controls.length - 1];
        if (!first || (event.shiftKey && [first, title.current].includes(document.activeElement)) ||
            (!event.shiftKey && document.activeElement === last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
        }
    }

    async function pay() {
        if (working.current || editing || !canPay) return;
        working.current = true;
        setBusy(true);
        setError('');
        try {
            const attempt = prepareAttempt(formData);
            const order = await api('orders', { body: { ...orderFields(formData), requestId: attempt.requestId } });
            saveAttempt({ ...attempt, ownerToken: order.ownerToken, orderId: order.orderId });
            location.assign(order.checkoutUrl);
        } catch (e) {
            setError(e.message);
            setBusy(false);
            working.current = false;
        }
    }

    return <dialog className="order-dialog" ref={dialog} aria-labelledby="review-title"
        onCancel={event => {
            event.preventDefault();
            if (working.current) return;
            if (editing) setReview({ mode: 'summary' });
            else onClose();
        }} onKeyDown={keepFocus}>
        <div className="panel-heading"><h2 ref={title} tabIndex={-1} id="review-title">주문 확인</h2>
            <button type="button" disabled={busy} className="text-button" onClick={onClose}>닫기</button></div>
        <p className="intro">엽서 1장</p>
        {retry && <p role="status" className="status-line">{retry}</p>}
        <section className="review-row"><div><h3>엽서 내용</h3><button ref={messageEdit} type="button" disabled={busy || editing} onClick={onEditMessage}>본문 수정</button></div>
            <p className="message-preview">{formData.message}</p></section>
        {['receiver', 'sender'].map(role => <ContactRow key={role} role={role} formData={formData}
            review={review} setReview={setReview} onSave={onSaveContact} locked={busy || editing} />)}
        <div className="order-total"><span>총 결제 금액</span><strong>3,900원</strong></div>
        {error && <p role="alert" className="error">{error}</p>}
        <button type="button" className="postcard-cta action" disabled={busy || editing || !canPay} onClick={pay}>{busy ? '주문 확인 중…' : '3,900원 결제하기'}</button>
    </dialog>;
}
