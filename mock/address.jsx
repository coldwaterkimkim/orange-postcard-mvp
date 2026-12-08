import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './client.js';
import { pairedOrigin } from './postcode-origin.js';

const helperOrigin = pairedOrigin(window.__POSTCARD_POSTCODE_ORIGIN__);
const helperURL = helperOrigin && new URL('/build/mock-postcode.html', helperOrigin);
if (helperURL) helperURL.searchParams.set('parentOrigin', location.origin);
const searchUnavailable = '주소 검색을 불러오지 못했어요. 주소를 직접 입력해 주세요.';

export function SenderAddress({ token, onRegistered, draft, triggerRef }) {
    const [open, setOpen] = useState(false);
    return <>
        <button ref={triggerRef} type="button" className="postcard-cta action" aria-haspopup="dialog"
            onClick={() => setOpen(true)}>우편번호 · 주소 검색하기</button>
        {open && <AddressForm token={token} onRegistered={onRegistered} draft={draft}
            onClose={() => setOpen(false)} triggerRef={triggerRef} />}
    </>;
}

function AddressDialog({ onClose, busy, triggerRef, children }) {
    const dialog = useRef(null);
    const title = useRef(null);

    useLayoutEffect(() => {
        const el = dialog.current;
        const trigger = triggerRef.current;
        const viewport = window.visualViewport;
        function fitKeyboard() {
            el.style.setProperty('--address-height', viewport.height + 'px');
            el.style.setProperty('--address-middle', (viewport.offsetTop + viewport.height / 2) + 'px');
        }
        if (viewport) {
            fitKeyboard();
            viewport.addEventListener('resize', fitKeyboard);
            viewport.addEventListener('scroll', fitKeyboard);
        }
        el.showModal();
        title.current.focus({ preventScroll: true });
        return () => {
            viewport?.removeEventListener('resize', fitKeyboard);
            viewport?.removeEventListener('scroll', fitKeyboard);
            el.close();
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        };
    }, [triggerRef]);

    return <dialog className="order-dialog address-dialog" ref={dialog} aria-labelledby="address-dialog-title"
        onCancel={event => { event.preventDefault(); onClose(); }}>
        <header className="panel-heading">
            <h2 id="address-dialog-title" ref={title} tabIndex={-1}>엽서 받을 주소</h2>
            <button className="text-button" type="button" disabled={busy} onClick={onClose}>닫기</button>
        </header>
        {children}
    </dialog>;
}

function AddressForm({ token, onRegistered, draft, onClose, triggerRef }) {
    const sender = Boolean(draft);
    const initial = draft?.current;
    const [mode, setMode] = useState(initial?.mode ?? 'start');
    const fields = mode !== 'search' && (sender || mode !== 'start');
    const [postcode, setPostcode] = useState(initial?.postcode ?? '');
    const [base, setBase] = useState(initial?.base ?? '');
    const [detail, setDetail] = useState(initial?.detail ?? '');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const ready = fields && /^\d{5}$/.test(postcode) && Boolean(base.trim());
    const frame = useRef(null);
    const first = useRef(null);
    const detailField = useRef(null);
    const searchButton = useRef(null);
    const backButton = useRef(null);
    const beforeSearch = useRef(mode);
    const submitLock = useRef(false);
    const nextFocus = useRef('');

    function manual(message = '') {
        setError('');
        setNotice(message);
        if (mode === 'manual') { first.current?.focus(); return; }
        nextFocus.current = 'postcode';
        setMode('manual');
    }

    useLayoutEffect(() => {
        const targets = { postcode: first, detail: detailField, search: searchButton, back: backButton };
        targets[nextFocus.current]?.current?.focus();
        nextFocus.current = '';
    }, [mode]);

    useEffect(() => {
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
        function offline() { manual(searchUnavailable); }
        window.addEventListener('message', receive);
        if (sender) window.addEventListener('offline', offline);
        return () => {
            clearTimeout(timer);
            window.removeEventListener('message', receive);
            if (sender) window.removeEventListener('offline', offline);
        };
    }, [mode, sender]);

    async function register(event) {
        event.preventDefault();
        if (submitLock.current || !fields || (sender && !ready)) return;
        if (!base.trim()) { document.getElementById('baseAddress')?.focus(); setError('기본주소를 입력해 주세요.'); return; }
        submitLock.current = true;
        setBusy(true);
        setError('');
        // A stalled request must eventually release the modal's close and retry controls.
        const controller = sender ? new AbortController() : null;
        const timeout = controller && setTimeout(() => controller.abort(), 15000);
        const signal = controller?.signal;
        try {
            const result = await api('address', { token, signal, body: {
                postcode: postcode.trim(), baseAddress: base.trim(), detailAddress: detail.trim(),
            } });
            if (result.registered) onRegistered();
        } catch (e) {
            // A different browser can finish first, or our success response can get lost.
            try {
                const result = await api('address', { token, signal });
                if (result.registered) { onRegistered(); return; }
            } catch { /* Keep the input and allow a retry after connectivity returns. */ }
            setError(signal?.aborted ? '주소 등록을 확인하지 못했어요. 다시 시도해 주세요.' : e.message);
        } finally {
            clearTimeout(timeout);
            submitLock.current = false;
            setBusy(false);
        }
    }

    function toggleSearch() {
        setError('');
        setNotice('');
        if (mode === 'search') {
            nextFocus.current = sender ? 'search' : '';
            setMode(sender ? beforeSearch.current : (base ? 'selected' : 'start'));
            return;
        }
        if (!helperURL || (sender && !navigator.onLine)) { manual(searchUnavailable); return; }
        beforeSearch.current = mode;
        nextFocus.current = sender ? 'back' : '';
        setMode('search');
    }
    function close() {
        if (submitLock.current) return;
        draft.current = { mode: mode === 'search' ? beforeSearch.current : mode, postcode, base, detail };
        onClose();
    }

    const manualButton = mode !== 'manual' && <button type="button" className="text-button"
        onClick={() => manual()}>주소 직접 입력</button>;
    const submit = <button type="submit" disabled={busy || (sender && !ready)} className="postcard-cta action">
        {busy ? '등록 중…' : '주소 등록하기'}
    </button>;
    const postcodeInput = <input ref={first} id="postcode" name="postcode" autoComplete="postal-code" value={postcode}
        readOnly={mode !== 'manual'} required inputMode="numeric" maxLength={5} pattern="[0-9]{5}"
        title="우편번호 숫자 5자리" onChange={e => setPostcode(e.target.value)} />;
    const form = <form className="address-form" onSubmit={register} autoComplete="off">
        <div className={sender ? 'address-dialog-body' : undefined}>
            <fieldset disabled={busy} aria-labelledby={sender ? 'address-dialog-title' : undefined}>
                {!sender && <legend>받을 주소</legend>}
                {!sender && <button className="search-address"
                    type="button" aria-expanded={mode === 'search'} onClick={toggleSearch}>
                    <span aria-hidden="true" className="lens" />
                    {mode === 'search' ? '주소 검색 닫기' : base ? '주소 다시 검색' : '우편번호 · 주소 검색'}
                </button>}
                {sender && mode === 'search' && <button ref={backButton} type="button" className="text-button"
                    onClick={toggleSearch}>뒤로</button>}
                {mode === 'search' && <iframe title="카카오 우편번호 검색" className="postcode-frame" ref={frame}
                    referrerPolicy="no-referrer" sandbox="allow-same-origin allow-scripts allow-forms" src={helperURL.href} />}
                {!sender && manualButton}
                {notice && <p role="status" className="field-help">{notice}</p>}
                {fields && <div className="address-fields">
                    <label htmlFor="postcode">우편번호</label>
                    {sender ? <div className="postcode-search-row">
                        {postcodeInput}
                        <button ref={searchButton} type="button" className="postcode-search-button" onClick={toggleSearch}>
                            <span className="lens" aria-hidden="true" />주소 검색
                        </button>
                    </div> : postcodeInput}
                    <label htmlFor="baseAddress">기본주소</label>
                    <input id="baseAddress" name="baseAddress" autoComplete="address-line1" value={base} required maxLength={200}
                        readOnly={mode !== 'manual'} onChange={e => setBase(e.target.value)} />
                    <label htmlFor="detailAddress">상세주소 <span>(선택)</span></label>
                    <input ref={detailField} id="detailAddress" name="detailAddress" autoComplete="address-line2" value={detail}
                        maxLength={160} placeholder="동·호수 등" onChange={e => setDetail(e.target.value)} />
                    {!sender && submit}
                </div>}
                {sender && fields && manualButton}
            </fieldset>
            {error && <p role="alert" className="error">{error}</p>}
        </div>
        {sender && <footer>{submit}</footer>}
    </form>;
    return sender ? <AddressDialog onClose={close} busy={busy} triggerRef={triggerRef}>{form}</AddressDialog> : form;
}

export function useAddressStatus(token, initiallyRegistered = null) {
    const [observed, setObserved] = useState(null);
    const registered = initiallyRegistered === true ? true : observed ?? initiallyRegistered;
    const [error, setError] = useState('');
    const controller = useRef(null);
    const refresh = useCallback(async () => {
        controller.current?.abort();
        if (!token) { setError('받은 주소 입력 링크 전체를 다시 열어 주세요.'); return; }
        const request = new AbortController();
        controller.current = request;
        try {
            const result = await api('address', { token, signal: request.signal });
            if (!request.signal.aborted) {
                setObserved(current => current === true || result.registered);
                setError('');
            }
        } catch (e) { if (!request.signal.aborted) setError(e.message); }
    }, [token]);

    useEffect(() => {
        if (registered === true) return;
        if (registered === null) refresh();
        function visible() { if (!document.hidden) refresh(); }
        // The recipient can register while the sender is on a waiting screen.
        const timer = setInterval(visible, 5000);
        document.addEventListener('visibilitychange', visible);
        window.addEventListener('pageshow', visible);
        return () => {
            clearInterval(timer); controller.current?.abort();
            document.removeEventListener('visibilitychange', visible);
            window.removeEventListener('pageshow', visible);
        };
    }, [registered, refresh]);

    return { registered, error, refresh, markRegistered: () => setObserved(true) };
}

export function AddressFinish({ title, description, children }) {
    const heading = useRef(null);
    useEffect(() => { heading.current.focus(); }, [title]);
    return <section className="address-finish">
        <h1 ref={heading} tabIndex={-1}>{title}</h1>
        <p className="intro">{description}</p>
        {children}
    </section>;
}

export function SharedAddress({ token }) {
    const { registered, error, refresh, markRegistered } = useAddressStatus(token);
    if (registered) return <AddressFinish title="주소를 잘 받았어요" description="이제 이 창을 닫아도 돼요." />;
    return <><h1>엽서 받을 주소</h1>
        {registered === false && <AddressForm token={token} onRegistered={markRegistered} />}
        {registered === null && !error && <p role="status">등록 상태를 확인하고 있어요…</p>}
        {error && <><p role="alert" className="error">{error}</p>
            {token && <button className="text-button" onClick={refresh}>등록 상태 다시 확인</button>}</>}
    </>;
}
