import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, inquiryPath } from './client.js';
import { displayPhone } from '../write/phone-field.jsx';

const eventNames = {
    reminder24: '주소 미등록 1차 안내', reminder72: '주소 미등록 2차 안내',
    paid: '결제 완료', address: '주소 등록 완료', reminder: '주소 입력 안내',
    resend: '주문 링크 다시 받기', shipped: '우편 접수 안내', arrival: '우편함 도착 안내', saved: '나중에 주소 입력하기',
    'lookup-code': '내 엽서 조회 인증번호', 'inquiry-answer': '문의 답변 도착',
};
const previewTypes = ['reminder', 'resend', 'shipped'];
const clock = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

function answerLink({ inquiryId, link }) {
    const legacy = inquiryPath(inquiryId);
    const path = legacy.replace('/#', '/?via=sms#');
    if (!link) return path;
    try {
        const url = new URL(link, location.origin);
        // The server supplies the customer's origin. Only link to this inquiry on it.
        if (['http:', 'https:'].includes(url.protocol) && (url.href === url.origin + path || url.href === url.origin + legacy)) return url.href;
    } catch { /* Older messages can use the inbox origin. */ }
    return path;
}

function Message({ message }) {
    const date = new Date(message.createdAt);
    return <li className="inbox-message">
        <div className="message-heading"><h3>{eventNames[message.type] || '주문 안내'}</h3>
            {Number.isFinite(+date) && <time dateTime={date.toISOString()}>{clock.format(date)}</time>}</div>
        {message.fromPhone && <p className="message-to">보낸 번호 · {displayPhone(message.fromPhone)}</p>}
        {message.phone && <p className="message-to">받는 번호 · {displayPhone(message.phone)}</p>}
        <p className="message-body">{message.text}</p>
        {['reminder24','reminder72'].includes(message.type) && <a className="text-link" href={message.link}>내 엽서 확인하기</a>}
        {message.type === 'inquiry-answer'
            ? message.inquiryId && <a className="text-link" href={answerLink(message)}>답변 확인하기</a>
            : message.orderId && <>
                <p className="message-order">주문번호 {message.orderId}</p>
                {message.link && <a className="text-link" href={new URL(message.link, window.__POSTCARD_SHARE_ORIGIN__ || location.origin).href}>{message.linkLabel}</a>}
            </>}
    </li>;
}

export function Inbox() {
    const [messages, setMessages] = useState(null);
    const [error, setError] = useState('');
    const [forbidden, setForbidden] = useState(false);
    const [orderId, setOrderId] = useState('');
    const [type, setType] = useState('reminder');
    const [busy, setBusy] = useState(false);
    const [feedback, setFeedback] = useState('');
    const submitLock = useRef(false);
    const controller = useRef(null);
    const refresh = useCallback(async () => {
        controller.current?.abort();
        const request = new AbortController();
        controller.current = request;
        try {
            const result = await api('inbox', { signal: request.signal });
            if (request.signal.aborted) return;
            const rows = Array.isArray(result) ? result : result.messages;
            const list = rows.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
            setMessages(list);
            setError('');
            setForbidden(false);
            setOrderId(current => current && list.some(m => m.orderId === current)
                ? current : list.find(m => m.orderId)?.orderId || '');
        } catch (e) {
            if (request.signal.aborted) return;
            if (e.status === 401 || e.status === 403) {
                setMessages(null); setForbidden(true);
                setError('개발 메시지함은 서버를 실행한 Mac의 localhost에서 열어 주세요.');
            } else setError(e.message);
        }
    }, []);

    useEffect(() => {
        refresh();
        return () => controller.current?.abort();
    }, [refresh]);

    useEffect(() => {
        if (forbidden) return;
        function visible() { if (!document.hidden) refresh(); }
        const timer = setInterval(visible, 5000);
        document.addEventListener('visibilitychange', visible);
        return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
    }, [forbidden, refresh]);

    async function preview(e) {
        e.preventDefault();
        if (submitLock.current || !orderId) return;
        submitLock.current = true;
        setBusy(true); setFeedback('');
        try {
            const result = await api('inbox/preview', { body: { orderId, type } });
            await refresh();
            setFeedback(result.created === false ? '현재 주문 상태에서는 샘플이 추가되지 않았어요.'
                : eventNames[type] + ' 샘플을 메시지함에 추가했어요.');
        } catch (e) {
            setFeedback(type === 'reminder' && e.status === 409
                ? '이미 주소가 등록된 주문에는 주소 입력 안내를 추가할 수 없어요.' : e.message);
        } finally { setBusy(false); submitLock.current = false; }
    }

    const orders = [...new Set(messages?.map(m => m.orderId).filter(Boolean))];
    return <><h1>개발 메시지함</h1><p className="intro">주문 알림, 문의 답변 알림과 휴대전화 인증용 모의 문자를 확인할 수 있어요.</p>
        {error && <p className="error" role="alert">{error}</p>}
        {!forbidden && <>
            {messages === null && !error && <p role="status">메시지를 불러오고 있어요…</p>}
            {orders.length > 0 && <form className="sample-form" onSubmit={preview}>
                <fieldset disabled={busy}><legend>샘플 알림 만들기</legend>
                    <label htmlFor="sample-order">주문번호</label>
                    <select id="sample-order" value={orderId} onChange={e => { setOrderId(e.target.value); setFeedback(''); }}>
                        {orders.map(id => <option key={id} value={id}>{id}</option>)}</select>
                    <label htmlFor="sample-type">알림 종류</label>
                    <select id="sample-type" value={type} onChange={e => { setType(e.target.value); setFeedback(''); }}>
                        {previewTypes.map(key => <option key={key} value={key}>{eventNames[key]}</option>)}</select>
                    <button type="submit" className="secondary" disabled={!orderId}>{busy ? '추가하는 중…' : '샘플 추가'}</button>
                </fieldset>
                {feedback && <p role="status" className="field-help">{feedback}</p>}
            </form>}
            <div className="message-heading"><h2>받은 메시지{messages && ' (' + messages.length + ')'}</h2>
                <button type="button" className="text-button" onClick={refresh}>새로고침</button></div>
            {messages?.length === 0 && <p className="intro">아직 받은 메시지가 없어요.</p>}
            {messages?.length > 0 && <ul className="inbox-list">{messages.map(message =>
                <Message key={message.type + ':' + message.id} message={message} />)}</ul>}
        </>}
    </>;
}
