import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { displayPhone } from '../write/phone-field.jsx';
import { api } from './client.js';
import { inquiryOrderLabel } from './inquiry-order.js';
import { useVisibleRefresh } from './visible-refresh.js';
import { deliveryLabels } from './sms-labels.js';

const filters = [
    ['pending', '미답변'], ['answered', '답변 완료'], ['failed', '알림 실패'], ['all', '전체 문의'],
];

const notificationLabels = { pending: '알림 대기', failed: '알림 등록 실패', sent: '개발 메시지함 기록', unverified: '미인증 · 문자 미발송' };
const notificationText = item => deliveryLabels[item.deliveryStatus] || notificationLabels[item.notificationStatus];
const isFailed = item => item.notificationStatus === 'failed' || item.deliveryStatus === 'failed';

function useInquiryRead(path, receive, onDenied, poll, mutation) {
    const request = useRef(null);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const cancel = useCallback(() => {
        request.current?.abort();
        request.current = null;
        setLoading(false);
    }, []);
    const refresh = useCallback(async (background = false) => {
        if (request.current || mutation?.current) return;
        const current = new AbortController();
        request.current = current;
        if (!background) setLoading(true);
        try {
            const data = await api(path, { signal: current.signal });
            if (!current.signal.aborted) { receive(data); setError(''); }
        } catch (e) {
            if (!current.signal.aborted && !onDenied(e)) {
                setError(e.status === 404 ? '문의를 찾을 수 없어요.' : e.message);
            }
        } finally {
            if (request.current === current) { request.current = null; setLoading(false); }
        }
    }, [path, receive, onDenied, mutation]);
    useEffect(() => {
        refresh();
        return cancel;
    }, [refresh, cancel]);
    useVisibleRefresh(refresh, cancel, 3000, poll);
    return { refresh, cancel, loading, error };
}

export function InquiryDetail({ id, summary, onBack, onUpdate, onDenied, dateFormat }) {
    const path = 'admin/inquiries/' + encodeURIComponent(id);
    const [detail, setDetail] = useState(null);
    const [draft, setDraft] = useState('');
    const [working, setWorking] = useState('');
    const [actionError, setActionError] = useState('');
    const [needsCheck, setNeedsCheck] = useState(false);
    const [notice, setNotice] = useState('');
    const mutation = useRef(null);
    const title = useRef(null);
    const editor = useRef(null);
    const replyHeading = useRef(null);
    const moveToReply = useRef(false);

    const receive = useCallback(({ inquiry }) => {
        if (inquiry.reply) {
            if (editor.current?.contains(document.activeElement)) moveToReply.current = true;
            setDraft('');
        }
        setDetail(inquiry);
        setNeedsCheck(false);
    }, []);
    const read = useInquiryRead(path, receive, onDenied, false, mutation);
    const outdated = Boolean(detail && summary && (detail.status !== summary.status ||
        summary.deliveryStatus !== detail.deliveryStatus || summary.smsAttempts !== detail.smsAttempts ||
        (summary.notificationStatus !== undefined && detail.notificationStatus !== summary.notificationStatus)));
    useEffect(() => {
        if (outdated) read.refresh(true);
    }, [outdated, summary?.status, summary?.notificationStatus, summary?.deliveryStatus, summary?.smsAttempts, read.refresh]);
    useLayoutEffect(() => { title.current?.focus(); }, []);
    useLayoutEffect(() => {
        if (moveToReply.current && replyHeading.current) {
            replyHeading.current.focus();
            moveToReply.current = false;
        }
    }, [detail?.reply]);
    useEffect(() => () => mutation.current?.abort(), []);

    const retryable = detail?.reply && (['pending', 'failed'].includes(detail.notificationStatus) || detail.deliveryStatus === 'failed');
    const canAnswer = detail?.status === 'pending' && !detail.reply && Boolean(draft.trim());
    async function submit(kind) {
        if (mutation.current || needsCheck || outdated || !(kind === 'answer' ? canAnswer : retryable)) return;
        const current = new AbortController();
        mutation.current = current;
        read.cancel();
        setWorking(kind); setActionError(''); setNotice('');
        const retry = kind === 'notify' && detail.deliveryStatus === 'failed';
        const body = kind === 'answer' ? { body: draft.trim() } : retry ?
            { action: 'retry', id: detail.smsId, attempts: detail.smsAttempts } : {};
        try {
            let result;
            let failure;
            try {
                if (retry) {
                    await api('admin/sms', { body, signal: current.signal });
                    result = await api(path, { signal: current.signal });
                } else result = await api(path + '/' + kind, { body, signal: current.signal });
            } catch (e) {
                if (current.signal.aborted || onDenied(e)) return;
                failure = e;
                // A lost response may already have committed the reply or notification.
                result = await api(path, { signal: current.signal });
            }
            if (current.signal.aborted) return;
            const inquiry = result.inquiry;
            // Disabling the submit button can move focus to the document before the response arrives.
            if (kind === 'answer' && inquiry.reply && document.activeElement === document.body) moveToReply.current = true;
            receive(result);
            onUpdate(inquiry);
            if (kind === 'answer' && inquiry.reply) {
                setNotice(inquiry.reply.body === body.body ? '답변을 등록했어요.' : '이미 등록된 답변을 확인해 주세요.');
            } else if (kind === 'notify' && inquiry.notificationStatus === 'sent' && !isFailed(inquiry)) {
                setNotice('답변 알림을 기록했어요.');
            } else if (failure) {
                setActionError(failure.status === 413 ? '답변 내용을 줄인 뒤 다시 등록해 주세요.' :
                    kind === 'answer' ? '답변을 등록하지 못했어요. 내용을 확인하고 다시 시도해 주세요.' :
                        '알림을 기록하지 못했어요. 알림만 다시 시도해 주세요.');
            }
        } catch (e) {
            if (!current.signal.aborted && !onDenied(e)) setNeedsCheck(true);
        } finally {
            if (mutation.current === current) mutation.current = null;
            if (!current.signal.aborted) setWorking('');
        }
    }

    return <section className="admin-detail admin-inquiry-detail" aria-labelledby="admin-inquiry-detail">
        <div className="admin-panel-heading">
            <h2 id="admin-inquiry-detail" ref={title} tabIndex={-1}>문의 상세</h2>
            <button type="button" className="text-button" onClick={onBack}>목록으로</button>
        </div>
        {!detail && !read.error && <p role="status">문의를 확인하고 있어요…</p>}
        {(read.error || needsCheck) && <div>
            <p className="error" role="alert">{needsCheck ? '처리 결과를 확인하지 못했어요. 다시 확인해 주세요.' : read.error}</p>
            <button type="button" className="text-button" disabled={read.loading || Boolean(working)} onClick={() => read.refresh()}>다시 확인하기</button>
        </div>}
        {detail && <>
            <div className="admin-detail-summary"><strong>{detail.senderName}</strong>
                <span>{detail.status === 'answered' ? '답변 완료' : '미답변'}</span></div>
            <dl className="admin-facts">
                <dt>연락처</dt><dd>{displayPhone(detail.senderPhone)}</dd>
                {!detail.reply && detail.notificationStatus === 'unverified' &&
                    <><dt>답변 문자</dt><dd>{notificationLabels.unverified}</dd></>}
                <dt>접수 시각</dt><dd><time dateTime={detail.createdAt}>{dateFormat.format(new Date(detail.createdAt))}</time></dd>
                <dt>관련 엽서</dt><dd>{detail.relatedOrder ? <>{inquiryOrderLabel(detail.relatedOrder)}<br />주문번호 {detail.relatedOrder.orderId}</> : '없음'}</dd>
            </dl>
            <h3>문의 내용</h3><p className="admin-message">{detail.body}</p>
            {detail.reply ? <>
                <h3 ref={replyHeading} tabIndex={-1}>등록된 답변</h3>
                <p className="admin-message">{detail.reply.body}</p>
                <dl className="admin-facts admin-times">
                    <dt>답변 시각</dt><dd><time dateTime={detail.reply.createdAt}>{dateFormat.format(new Date(detail.reply.createdAt))}</time></dd>
                    <dt>답변 문자</dt><dd>{notificationText(detail) || '기록 없음'}</dd>
                </dl>
                {detail.deliveryStatus === 'unknown' && <p className="admin-notice">운영 현황에서 솔라피 내역을 대조해 주세요. 확인 전에는 다시 보내지 않아요.</p>}
                {retryable && <div className="admin-inquiry-notify">
                    <p>{detail.deliveryStatus === 'failed' ? '답변은 저장됐어요. 문자 전달에 실패했어요.' : detail.notificationStatus === 'failed'
                        ? '답변은 저장됐어요. 문자 알림을 등록하지 못했어요.'
                        : '답변은 저장됐어요. 문자 알림은 대기 중이에요.'}</p>
                    <button type="button" className="secondary" disabled={Boolean(working) || needsCheck || outdated}
                        onClick={() => submit('notify')}>{working === 'notify' ? '알림 처리 중…' : '알림 다시 보내기'}</button>
                </div>}
            </> : detail.status === 'pending' && <form className="admin-inquiry-editor" ref={editor}
                onSubmit={event => { event.preventDefault(); submit('answer'); }}>
                <label htmlFor="admin-reply-body">답변 내용</label>
                <textarea id="admin-reply-body" rows={5} required value={draft} readOnly={Boolean(working) || needsCheck}
                    onChange={event => { setDraft(event.target.value); setActionError(''); }} />
                <button type="submit" className="postcard-cta action" disabled={!canAnswer || Boolean(working) || needsCheck || outdated}>
                    {working === 'answer' ? '등록 중…' : '답변 등록'}</button>
            </form>}
            {actionError && <p className="error" role="alert">{actionError}</p>}
            {notice && <p className="admin-notice" role="status">{notice}</p>}
        </>}
    </section>;
}

export function AdminInquiries({ onDenied, dateFormat }) {
    const [items, setItems] = useState(null);
    const [filter, setFilter] = useState('pending');
    const [id, setId] = useState(null);
    const opener = useRef(null);
    const activeFilter = useRef(null);
    const receive = useCallback(({ inquiries }) => setItems(inquiries), []);
    const read = useInquiryRead('admin/inquiries', receive, onDenied, true);

    function update(inquiry) {
        read.cancel();
        setItems(rows => rows?.map(row => row.id === inquiry.id ?
            { ...row, status: inquiry.status, notificationStatus: inquiry.notificationStatus, deliveryStatus: inquiry.deliveryStatus, smsAttempts: inquiry.smsAttempts } : row));
    }
    function back() {
        setId(null);
        requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : activeFilter.current)?.focus());
    }

    const rows = items || [];
    const counts = { all: rows.length, answered: 0, pending: 0, failed: 0 };
    const visible = [];
    for (const row of rows) {
        counts[row.status]++;
        if (isFailed(row)) counts.failed++;
        if (filter === 'all' || filter === row.status || (filter === 'failed' && isFailed(row))) visible.push(row);
    }
    if (filter === 'pending') visible.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    return <div className={'admin-workspace admin-inquiries' + (id ? ' has-detail' : '')}>
        <section className="admin-queue" aria-label="문의 목록">
            <div className="admin-filters" role="group" aria-label="문의 상태 필터">
                {filters.map(([key, label]) => <button key={key} type="button" aria-pressed={filter === key}
                    ref={filter === key ? activeFilter : undefined} onClick={() => { setFilter(key); setId(null); }}>
                    {label} <span>{counts[key]}</span>
                </button>)}
            </div>
            <div className="admin-panel-heading"><h2>문의 {visible.length}건</h2>
                <button type="button" className="text-button" disabled={read.loading} onClick={() => read.refresh()}>새로고침</button>
            </div>
            {read.error && <p className="error" role="alert">{read.error}</p>}
            {!items && !read.error && <p role="status">문의 목록을 확인하고 있어요…</p>}
            {visible.length > 0 && <ul className="admin-orders admin-inquiry-list">{visible.map(row => <li key={row.id}>
                <button type="button" aria-current={row.id === id ? 'true' : undefined}
                    onClick={event => { opener.current = event.currentTarget; setId(row.id); }}>
                    <strong>{row.senderName}</strong><span className="admin-order-state">{row.status === 'answered' ? '답변 완료' : '미답변'}</span>
                    <span className="admin-inquiry-preview">{row.preview}</span>
                    <small><time dateTime={row.createdAt}>{dateFormat.format(new Date(row.createdAt))}</time>
                        {row.notificationStatus && <span> · {notificationText(row)}</span>}</small>
                </button>
            </li>)}</ul>}
            {items && !visible.length && <p className="admin-empty">이 상태의 문의가 없어요.</p>}
        </section>
        {id && <InquiryDetail key={id} id={id} summary={rows.find(row => row.id === id)}
            onBack={back} onUpdate={update} onDenied={onDenied} dateFormat={dateFormat} />}
    </div>;
}
