import React, { useEffect, useRef, useState } from 'react';
import { api } from './client.js';
import { rememberOrder } from './order-access.js';
import { orderFields, prepareAttempt, readAttempt, saveAttempt } from './draft.js';
import { NameField, PhoneField, contactReady, displayPhone } from '../write/phone-field.jsx';
import { useMessageInput } from '../write/message-input.js';
import { VerifySender } from './verify-sender.jsx';

function MessageEditor({ review, setReview, onSave, onCancel, overflowsPaper }) {
    const { fieldProps, warning, canContinue } = useMessageInput(review.message,
        message => setReview(previous => ({ ...previous, message })), overflowsPaper);

    return <form className="review-message-form" onSubmit={event => {
        event.preventDefault();
        if (!canContinue) return;
        onSave({ message: review.message, selectedTemplate: review.selectedTemplate });
        setReview({ mode: 'summary' });
    }}>
        <textarea name="message" aria-label="엽서 본문" autoFocus rows={5} {...fieldProps} />
        <small className="field-help">{review.message.length} / 150</small>
        {warning && <p id="message-warning" role="status" className="field-help">{warning}</p>}
        <div className="review-edit-actions">
            <button type="button" onClick={onCancel}>취소</button>
            <button type="submit" disabled={!canContinue}>저장</button>
        </div>
    </form>;
}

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
            {!review[nameKey]?.trim() &&
                <p role="status" className="field-help">{label} 이름을 입력해 주세요.</p>}
            <div className="review-edit-actions">
                <button type="button" onClick={() => setReview({ mode: 'summary' })}>취소</button>
                <button type="submit" disabled={!contactReady(role, review[nameKey], review[phoneKey])}>저장</button>
            </div>
        </form> : <>
            <p>이름: {formData[nameKey]?.trim() || '입력 필요'}</p>
            <p>연락처: {displayPhone(formData[phoneKey])}</p>
        </>}
    </section>;
}

export default function OrderReview({ formData, review, setReview, onClose, onSaveFields, overflowsPaper, canPay, retry }) {
    const dialog = useRef(null);
    const title = useRef(null);
    const messageEdit = useRef(null);
    const working = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [verifySender, setVerifySender] = useState(false);
    const [retryOrderId] = useState(() => retry ? readAttempt()?.orderId : null);
    const editing = review.mode !== 'summary';
    const editingMessage = review.mode === 'message';

    useEffect(() => {
        const el = dialog.current;
        el.showModal();
        const initial = el.querySelector('textarea, .review-contact-form input') ?? title.current;
        initial.focus();
        const previous = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            el.close();
            document.body.style.overflow = previous;
        };
    }, []);

    useEffect(() => {
        if (!editingMessage) return;
        // Mobile Back cancels just this edit, including after restoring an older draft.
        if (!history.state?.postcardMessageEdit) {
            history.pushState({ ...history.state, postcardMessageEdit: true }, '');
        }
        function cancelOnBack() {
            if (!history.state?.postcardMessageEdit) setReview({ mode: 'summary' });
        }
        window.addEventListener('popstate', cancelOnBack);
        return () => {
            window.removeEventListener('popstate', cancelOnBack);
            if (history.state?.postcardMessageEdit) history.back();
            messageEdit.current?.focus();
        };
    }, [editingMessage, setReview]);

    function keepFocus(event) {
        if (event.key !== 'Tab') return;
        const controls = dialog.current.querySelectorAll('button:enabled, input:enabled, textarea:enabled, a[href]');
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
            const route = window.__POSTCARD_PREVIEW__ ? 'lookup/checkout' : 'orders';
            const order = await api(route, { body: { ...orderFields(formData), requestId: attempt.requestId } });
            saveAttempt({ ...attempt, ownerToken: order.ownerToken, orderId: order.orderId });
            rememberOrder(order.ownerToken);
            location.assign(order.checkoutUrl);
        } catch (e) {
            const mustVerify = window.__POSTCARD_PREVIEW__ && e.status === 401;
            if (mustVerify && !verifySender) {
                setVerifySender(true);
                title.current?.focus();
            } else {
                setVerifySender(false);
                setError(mustVerify ? '보내는 분의 이름과 전화번호를 확인하고 다시 인증해 주세요.' : e.message);
            }
            setBusy(false);
            working.current = false;
        }
    }

    function backToSummary() {
        setVerifySender(false);
        setError('');
        title.current?.focus();
    }

    return <dialog className="order-dialog" ref={dialog} aria-labelledby="review-title"
        onCancel={event => {
            event.preventDefault();
            if (working.current) return;
            if (verifySender) backToSummary();
            else if (editing) setReview({ mode: 'summary' });
            else onClose();
        }} onKeyDown={keepFocus}>
        <div className="panel-heading"><h2 ref={title} tabIndex={-1} id="review-title">{verifySender ? '보내는 분 확인' : '주문 확인'}</h2>
            <button type="button" disabled={busy} className="text-button" onClick={onClose}>닫기</button></div>
        {verifySender ? <>
            <VerifySender fixedContact={{ senderName: formData.senderName.trim(), senderPhone: formData.senderPhone }}
                intro="주문 안내를 받을 휴대전화 번호를 인증해 주세요."
                verifyLabel="인증하고 결제창 열기" onVerified={pay} />
            {error && <p role="alert" className="error">{error}</p>}
            <button className="text-button" type="button" disabled={busy} onClick={backToSummary}>주문 확인으로 돌아가기</button>
        </> : <>
        <p className="intro">엽서 1장</p>
        {retry && <p role="status" className="status-line">{retry}</p>}
        {retryOrderId && !busy && !editing && <a className="text-link"
            href={'/inquiries/?order=' + encodeURIComponent(retryOrderId) + '#new'}>이 엽서 문의하기</a>}
        <section className="review-row"><div><h3>엽서 내용</h3>
            {!editingMessage && <button ref={messageEdit} type="button" disabled={busy || editing}
                onClick={() => setReview({ mode: 'message', message: formData.message, selectedTemplate: formData.selectedTemplate })}>
                본문 수정
            </button>}
        </div>
            {editingMessage ? <MessageEditor review={review} setReview={setReview} onSave={onSaveFields} overflowsPaper={overflowsPaper}
                onCancel={() => setReview({ mode: 'summary' })} />
                : <p className="message-preview">{formData.message}</p>}
        </section>
        {['receiver', 'sender'].map(role => <ContactRow key={role} role={role} formData={formData}
            review={review} setReview={setReview} onSave={onSaveFields} locked={busy || editing} />)}
        <div className="order-total"><span>총 결제 금액</span><strong>3,900원</strong></div>
        {window.__POSTCARD_PREVIEW__ && <p className="field-help">미리보기용 모의 결제이며 실제로 청구되지 않아요.</p>}
        {error && <p role="alert" className="error">{error}</p>}
        <button type="button" className="postcard-cta action" disabled={busy || editing || !canPay} onClick={pay}>{busy ? '주문 확인 중…' : '3,900원 결제하기'}</button>
        </>}
    </dialog>;
}
