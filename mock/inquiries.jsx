import { elapsedSince, entrySource, once, track, whenVisible } from './analytics.mjs';
import { analysisId } from './analytics-schema.mjs';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, inquiryPath } from './client.js';
import { InquiryCompose } from './inquiry-compose.jsx';
import { inquiryOrderLabel } from './inquiry-order.js';
import { VerifySender } from './verify-sender.jsx';
import { useVisibleRefresh } from './visible-refresh.js';

const listUrl = '/inquiries/';
const newUrl = listUrl + '#new';
const dateFormat = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function InquiryMeta({ inquiry, live = false }) {
    return <div className="inquiry-meta">
        <strong aria-live={live ? 'polite' : undefined}>{inquiry.status === 'answered' ? '답변 완료' : '답변 대기'}</strong>
        <time dateTime={inquiry.createdAt}>{dateFormat.format(new Date(inquiry.createdAt))}</time>
    </div>;
}

function ReplySms({ id, contact, onEnabled }) {
    const [step, setStep] = useState('idle');
    const [error, setError] = useState('');
    const request = useRef(null);
    useEffect(() => () => request.current?.abort(), []);

    async function enable(verified = false) {
        if (request.current) return;
        const current = new AbortController();
        request.current = current;
        setStep('saving');
        setError('');
        try {
            await api('lookup/inquiries/' + encodeURIComponent(id) + '/notifications', {
                body: {}, signal: current.signal, readResponse: false,
            });
            if (!current.signal.aborted) {
                if (!verified) track('verified_session_reused', { purpose: 'reply_notification' });
                setStep('enabled'); onEnabled?.();
            }
        } catch (e) {
            if (current.signal.aborted) return;
            if (!verified && (e.status === 401 || (contact && [403, 404].includes(e.status)))) setStep('verify');
            else {
                setStep('idle');
                setError('답변 문자 설정을 확인하지 못했어요. 다시 시도해 주세요.');
            }
        } finally {
            if (request.current === current) request.current = null;
        }
    }

    return <div className="inquiry-reply-sms">
        {step === 'enabled' ? <p role="status">답변 알림 문자를 신청했어요.</p>
            : step === 'verify' ? <>
                <VerifySender purpose="reply_notification" fixedContact={contact} intro="답변 알림을 받을 휴대전화 번호를 인증해 주세요."
                    verifyLabel="인증하고 답변 문자 받기" onVerified={() => enable(true)} />
                <button className="text-button" type="button" onClick={() => setStep('idle')}>취소</button>
            </> : <button className="secondary" type="button" onClick={() => enable()} disabled={step === 'saving'}>
                {step === 'saving' ? '설정 중…' : '답변 문자 받기'}</button>}
        {error && <p className="error" role="alert">{error}</p>}
    </div>;
}

function InquiryDetail({ inquiry, onEnabled }) {
    useEffect(() => {
        if (!inquiry.reply) return;
        const inquiry_key = inquiry.analyticsKey;
        return whenVisible(() => once('inquiry_answer_viewed', {
            inquiry_key, source: entrySource === 'direct' ? 'unknown' : entrySource,
            elapsed: elapsedSince(inquiry.reply.createdAt),
        }, analysisId(inquiry_key) ? inquiry_key : 'unknown'));
    }, [inquiry.analyticsKey, inquiry.reply?.createdAt]);
    return <div className="inquiry-detail">
        <InquiryMeta inquiry={inquiry} live />
        <h2>문의 내용</h2>
        <p className="inquiry-body">{inquiry.body}</p>
        {inquiry.relatedOrder && <section className="inquiry-related">
            <h2>관련 주문</h2>
            <p>{inquiryOrderLabel(inquiry.relatedOrder)}</p>
        </section>}
        {inquiry.reply && <section className="inquiry-reply" aria-labelledby="inquiry-reply-title">
            <h2 id="inquiry-reply-title">답변</h2>
            <time dateTime={inquiry.reply.createdAt}>{dateFormat.format(new Date(inquiry.reply.createdAt))}</time>
            <p>{inquiry.reply.body}</p>
        </section>}
        {!inquiry.reply && inquiry.replySmsEnabled === false && <ReplySms id={inquiry.id} onEnabled={onEnabled} />}
        {!inquiry.reply && inquiry.replySmsEnabled === true && <p className="inquiry-hint" role="status">답변이 등록되면 문자로 알려드려요.</p>}
    </div>;
}

function InquiryList({ items }) {
    return <section className="inquiry-list" aria-labelledby="my-inquiries-title">
        <h2 id="my-inquiries-title">내 문의</h2>
        {items.length ? <ul>{items.map(item => <li key={item.id}>
            <a href={inquiryPath(item.id)}><InquiryMeta inquiry={item} /><span>{item.preview}</span></a>
        </li>)}</ul> : <p className="inquiry-hint">아직 남긴 문의가 없어요.</p>}
    </section>;
}

function InquiryViewer({ id, onSessionChange }) {
    const [view, setView] = useState('checking');
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    const [wantsAuth, setWantsAuth] = useState(Boolean(id));
    const read = useRef(null);
    const authTitle = useRef(null);
    const verifiedHere = useRef(false);
    useEffect(() => {
        if (view !== 'ready' || verifiedHere.current) return;
        verifiedHere.current = true;
        track('verified_session_reused', { purpose: 'inquiry' });
    }, [view]);

    const refresh = useCallback(async (background = false) => {
        if (document.hidden || (background === true && read.current && !read.current.signal.aborted)) return;
        read.current?.abort();
        const current = new AbortController();
        read.current = current;
        try {
            const result = await api(id ? 'lookup/inquiries/' + encodeURIComponent(id) : 'lookup/inquiries', { signal: current.signal });
            if (current.signal.aborted) return;
            setData(id ? result.inquiry : result.inquiries);
            setView('ready');
            setError('');
            onSessionChange(true);
        } catch (e) {
            if (current.signal.aborted) return;
            setData(null);
            if (e.status === 401) {
                setView('guest');
                onSessionChange(false);
            } else if (id && (e.status === 403 || e.status === 404)) {
                setView('unavailable');
                // The lookup session was accepted, but this inquiry is not available to it.
                onSessionChange(true);
            } else {
                setError(e.message);
                setView('error');
            }
        } finally {
            if (read.current === current) read.current = null;
        }
    }, [id, onSessionChange]);

    const suspend = useCallback(() => {
        read.current?.abort();
        setData(null);
        setView(view => view === 'ready' ? 'checking' : view);
    }, []);
    useEffect(() => {
        refresh();
        return () => read.current?.abort();
    }, [refresh]);
    useVisibleRefresh(refresh, suspend, view === 'ready' ? 3000 : null);

    function verify() {
        setWantsAuth(true);
        requestAnimationFrame(() => authTitle.current?.focus());
    }
    return <>
        {!id && <a href={newUrl} className="postcard-cta action inquiry-new">문의 남기기</a>}
        {view === 'checking' && <p role="status" className="inquiry-hint">문의를 확인하고 있어요…</p>}
        {view === 'guest' && <section className="inquiry-verify" aria-labelledby="inquiry-verify-heading">
            <h2 id="inquiry-verify-heading" ref={authTitle} tabIndex={-1}>{id ? '내 문의 확인하기' : '내 문의'}</h2>
            {wantsAuth ? <VerifySender purpose="inquiry" onVerified={() => { verifiedHere.current = true; return refresh(); }} intro="문의를 남길 때 사용한 이름과 휴대전화 번호로 인증해 주세요."
                verifyLabel="인증하고 내 문의 보기" /> : <>
                <p className="inquiry-hint">이전에 남긴 문의는 이름과 휴대전화 번호로 본인 확인 후 볼 수 있어요.</p>
                <button type="button" className="secondary" onClick={verify}>내 문의 확인하기</button>
            </>}
        </section>}
        {view === 'unavailable' && <p role="alert" className="error">이 문의를 확인할 수 없어요. 내 문의 목록을 확인해 주세요.</p>}
        {view === 'error' && <><p role="alert" className="error">{error}</p>
            <button type="button" className="secondary" onClick={refresh}>다시 확인하기</button></>}
        {view === 'ready' && (id ? <InquiryDetail inquiry={data} onEnabled={refresh} /> : <InquiryList items={data} />)}
    </>;
}

export function Inquiries({ token: fragment }) {
    const [signedIn, setSignedIn] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const [logoutError, setLogoutError] = useState('');
    const [receipt, setReceipt] = useState(null);
    const logoutRequest = useRef(null);
    const heading = useRef(null);
    const isNew = fragment === 'new';
    let id;
    try { id = decodeURIComponent(fragment); } catch { id = null; }
    const invalid = id === null || id === '.' || id === '..';

    useEffect(() => () => logoutRequest.current?.abort(), []);
    useLayoutEffect(() => { heading.current?.focus(); }, [fragment, receipt]);

    async function logout() {
        if (logoutRequest.current) return;
        const current = new AbortController();
        logoutRequest.current = current;
        setLoggingOut(true);
        setLogoutError('');
        try {
            await api('lookup/logout', { body: {}, signal: current.signal, readResponse: false });
        } catch (e) {
            if (current.signal.aborted) return;
            if (e.status !== 401) {
                setLogoutError('로그아웃하지 못했어요. 다시 시도해 주세요.');
                setLoggingOut(false);
                return;
            }
        } finally {
            logoutRequest.current = null;
        }
        if (!current.signal.aborted) {
            // Replace the document to discard any body, order choices and authentication fields.
            location.replace(listUrl);
        }
    }

    return <article className="inquiry-page lookup-page">
        <nav className="lookup-nav" aria-label="문의 메뉴">
            <a href={fragment ? listUrl : '/'}>{fragment ? '문의 목록으로' : '홈으로'}</a>
            {signedIn && <button type="button" disabled={loggingOut} onClick={logout}>로그아웃</button>}
        </nav>
        <h1 ref={heading} tabIndex={-1}>{receipt ? '문의가 접수됐어요.' : isNew ? '문의 남기기' : fragment ? '문의 상세' : '1:1 문의'}</h1>
        {logoutError && <p role="alert" className="error">{logoutError}</p>}
        {invalid ? <p role="alert" className="error">이 문의를 확인할 수 없어요.</p>
            : receipt ? <>
                <p>홈 메뉴의 <a className="text-link" href={listUrl}>1:1 문의</a>에서 답변을 확인할 수 있어요.</p>
                <ReplySms id={receipt.id} contact={receipt.contact} onEnabled={() => setSignedIn(true)} />
            </> : isNew ? <InquiryCompose candidate={new URLSearchParams(location.search).get('order')}
                onSessionChange={setSignedIn} onCreated={(id, contact) => {
                    if (contact) setReceipt({ id, contact });
                    else location.replace(inquiryPath(id));
                }} />
            : <InquiryViewer id={id} onSessionChange={setSignedIn} />}
    </article>;
}
