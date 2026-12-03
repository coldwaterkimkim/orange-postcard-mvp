import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './client.js';
import { pairedOrigin } from './postcode-origin.js';

const helperOrigin = pairedOrigin(window.__POSTCARD_POSTCODE_ORIGIN__);
const helperURL = helperOrigin && new URL('/build/mock-postcode.html', helperOrigin);
if (helperURL) helperURL.searchParams.set('parentOrigin', location.origin);
const searchUnavailable = '주소 검색을 불러오지 못했어요. 주소를 직접 입력해 주세요.';

function AddressForm({ token, onRegistered }) {
    const [mode, setMode] = useState('start');
    const [postcode, setPostcode] = useState('');
    const [base, setBase] = useState('');
    const [detail, setDetail] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const frame = useRef(null);
    const first = useRef(null);
    const detailField = useRef(null);
    const submitLock = useRef(false);
    const nextFocus = useRef('');

    function manual(message = '') {
        setNotice(message);
        nextFocus.current = 'postcode';
        setMode('manual');
    }

    useEffect(() => {
        if (nextFocus.current === 'detail') detailField.current?.focus();
        if (nextFocus.current === 'postcode') first.current?.focus();
        nextFocus.current = '';
        if (mode !== 'search') return;
        const timer = setTimeout(() => manual(searchUnavailable), 12000);
        function receive(event) {
            if (event.source !== frame.current?.contentWindow || event.origin !== helperOrigin ||
                event.data?.channel !== 'postcard-postcode') return;
            const { type, postcode, baseAddress } = event.data;
            if (type === 'ready') clearTimeout(timer);
            else if (type === 'error') manual(searchUnavailable);
            else if (type === 'select' && /^\d{5}$/.test(postcode) && typeof baseAddress === 'string' && baseAddress.trim()) {
                setPostcode(postcode);
                setBase(baseAddress);
                nextFocus.current = 'detail';
                setMode('selected');
                setNotice('주소를 선택했어요.');
            }
        }
        window.addEventListener('message', receive);
        return () => { clearTimeout(timer); window.removeEventListener('message', receive); };
    }, [mode]);

    async function register(event) {
        event.preventDefault();
        if (submitLock.current) return;
        if (!base.trim()) { document.getElementById('baseAddress')?.focus(); setError('기본주소를 입력해 주세요.'); return; }
        submitLock.current = true;
        setBusy(true);
        setError('');
        try {
            const result = await api('address', { token, body: {
                postcode: postcode.trim(), baseAddress: base.trim(), detailAddress: detail.trim(),
            } });
            if (result.registered) onRegistered(false);
        } catch (e) {
            // A different browser can finish first, or our success response can get lost.
            try {
                const result = await api('address', { token });
                if (result.registered) { onRegistered(true); return; }
            } catch { /* Keep the input and allow a retry after connectivity returns. */ }
            setError(e.message);
        } finally {
            submitLock.current = false;
            setBusy(false);
        }
    }

    const fields = mode === 'manual' || mode === 'selected';
    return <form className="address-form" onSubmit={register} autoComplete="off">
        <fieldset disabled={busy}>
            <legend>받을 주소</legend>
            <button className="search-address" type="button" aria-expanded={mode === 'search'} onClick={() => {
                setError('');
                if (!helperURL) { manual(searchUnavailable); return; }
                setNotice('');
                setMode(mode === 'search' ? (base ? 'selected' : 'start') : 'search');
            }}><span aria-hidden="true" className="lens"></span>{mode === 'search' ? '주소 검색 닫기' : base ? '주소 다시 검색' : '우편번호 · 주소 검색'}</button>
            {mode === 'search' && <iframe title="카카오 우편번호 검색" className="postcode-frame" ref={frame}
                referrerPolicy="no-referrer" sandbox="allow-same-origin allow-scripts allow-forms" src={helperURL.href} />}
            {mode !== 'manual' && <button type="button" className="text-button" onClick={() => manual()}>주소 직접 입력</button>}
            {notice && <p role="status" className="field-help">{notice}</p>}
            {fields && <div className="address-fields">
                <label htmlFor="postcode">우편번호</label>
                <input ref={first} id="postcode" name="postcode" autoComplete="postal-code" value={postcode}
                    readOnly={mode === 'selected'} required inputMode="numeric" maxLength={5} pattern="[0-9]{5}"
                    title="우편번호 숫자 5자리" onChange={e => setPostcode(e.target.value)} />
                <label htmlFor="baseAddress">기본주소</label>
                <input id="baseAddress" name="baseAddress" autoComplete="address-line1" value={base} required maxLength={200}
                    readOnly={mode === 'selected'} onChange={e => setBase(e.target.value)} />
                <label htmlFor="detailAddress">상세주소 <span>(선택)</span></label>
                <input ref={detailField} id="detailAddress" name="detailAddress" autoComplete="address-line2" value={detail}
                    maxLength={160} placeholder="동·호수 등" onChange={e => setDetail(e.target.value)} />
                <p className="field-help">등록한 주소는 다시 보거나 수정할 수 없어요.</p>
                <button type="submit" className="postcard-cta action">{busy ? '등록 중…' : '주소 등록하기'}</button>
            </div>}
        </fieldset>
        {error && <p role="alert" className="error">{error}</p>}
    </form>;
}

export function AddressSection({ token, initiallyRegistered, children }) {
    const [registered, setRegistered] = useState(initiallyRegistered ?? null);
    const [error, setError] = useState('');
    const [already, setAlready] = useState(false);
    const [justSubmitted, setJustSubmitted] = useState(false);
    const resultHeading = useRef(null);
    const controller = useRef(null);
    const refresh = useCallback(async () => {
        controller.current?.abort();
        if (!token) { setError('받은 주소 입력 링크 전체를 다시 열어 주세요.'); return; }
        const request = new AbortController();
        controller.current = request;
        try {
            const result = await api('address', { token, signal: request.signal });
            if (!request.signal.aborted) {
                setRegistered(current => current === true || result.registered);
                setError('');
            }
        } catch (e) { if (!request.signal.aborted) setError(e.message); }
    }, [token]);

    useEffect(() => {
        if (registered === true) return;
        if (registered === null) refresh();
        function visible() { if (!document.hidden) refresh(); }
        // A second phone can register while the sender is still looking at this screen.
        const timer = setInterval(visible, 5000);
        document.addEventListener('visibilitychange', visible);
        window.addEventListener('pageshow', visible);
        return () => {
            clearInterval(timer); controller.current?.abort();
            document.removeEventListener('visibilitychange', visible);
            window.removeEventListener('pageshow', visible);
        };
    }, [registered, refresh]);

    useEffect(() => {
        if (justSubmitted) resultHeading.current?.focus();
    }, [justSubmitted]);

    if (registered) return <section className="address-result" aria-live="polite">
        <h2 ref={resultHeading} tabIndex={-1}>{already ? '주소가 이미 등록됐어요' : '받을 주소가 등록됐어요'}</h2>
        <p>입력한 주소는 다시 표시되지 않아요.</p>
    </section>;
    return <>
        {registered === false && <AddressForm token={token} onRegistered={previous => {
            setAlready(previous); setRegistered(true); setJustSubmitted(true);
        }} />}
        {registered === null && !error && <p role="status">등록 상태를 확인하고 있어요…</p>}
        {error && <><p role="alert" className="error">{error}</p>
            {token && <button className="text-button" onClick={refresh}>등록 상태 다시 확인</button>}</>}
        {registered === false && children}
    </>;
}

export function SharedAddress({ token }) {
    return <><h1>엽서 받을 주소</h1><AddressSection token={token} /></>;
}
