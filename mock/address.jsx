import { payappEnabled } from './cloud-runtime.js';
import { uniqueId } from './draft.js';
import { checkoutAnalytics, failure, once, orderKeys, shareKeys, track, whenVisible } from './analytics.mjs';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './client.js';
import { useRefreshPace, useVisibleRefresh } from './visible-refresh.js';
import { pairedOrigin } from './postcode-origin.js';
import { recipientMessage } from './recipient-links.mjs';

const helperOrigin = pairedOrigin(window.__POSTCARD_POSTCODE_ORIGIN__);
const helperURL = helperOrigin && new URL('/build/mock-postcode.html', helperOrigin);
if (helperURL) helperURL.searchParams.set('parentOrigin', location.origin);
const searchUnavailable = '주소 검색을 불러오지 못했어요. 주소를 직접 입력해 주세요.';

export function SenderAddress({ metrics, token, addressRevision, onRegistered, draft, triggerRef, disabled }) {
    const [open, setOpen] = useState(false);
    return <>
        <button ref={triggerRef} type="button" className="postcard-cta action" aria-haspopup="dialog" disabled={disabled}
            onClick={() => setOpen(true)}>우편번호 · 주소 검색하기</button>
        {open && <AddressForm metrics={metrics} addressRevision={addressRevision} token={token} onRegistered={onRegistered} draft={draft}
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
            <h2 id="address-dialog-title" ref={title} tabIndex={-1}>주소 입력하기</h2>
            <button className="text-button" type="button" disabled={busy} onClick={onClose}>닫기</button>
        </header>
        {children}
    </dialog>;
}

function AddressSearchField({ id, label, value, hint, onSearch }) {
    return <button type="button" id={id} className="address-search-field"
        aria-label={`${label} 검색, ${value || hint}`} onClick={onSearch}>
        {value || <span>{hint}</span>}
    </button>;
}

function AddressForm({ metrics, token, addressRevision, onRegistered, draft, onClose, triggerRef }) {
    const sender = Boolean(draft);
    const initial = draft?.current;
    const [mode, setMode] = useState(initial?.mode ?? 'start');
    const fields = mode !== 'search' && (sender || mode !== 'start');
    const showSearchFields = sender && mode !== 'manual';
    const [postcode, setPostcode] = useState(initial?.postcode ?? '');
    const [base, setBase] = useState(initial?.base ?? '');
    const [detail, setDetail] = useState(initial?.detail ?? '');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const ready = fields && /^\d{5}$/.test(postcode) && Boolean(base.trim());
    const frame = useRef(null);
    const formRef = useRef(null);
    const beforeSearch = useRef({ mode, triggerId: '' });
    const submitLock = useRef(false);
    const attempt = useRef(null);
    const submission = useRef(null);
    useEffect(() => () => submission.current?.abort(), []);

    const nextFocus = useRef('');

    const searchStart = useRef(null);
    const invalid = useRef(false);
    useEffect(() => {
        if (sender) track('address_modal_opened', metrics);
    }, []);
    function observeInvalid(event) {
        if (invalid.current) return;
        invalid.current = true;
        queueMicrotask(() => { invalid.current = false; });
        track('validation_failed', { field: event.target.id === 'postcode' ? 'postcode' : 'base_address', error_code: 'invalid' });
    }
    function manual(message = '', error_code = 'unavailable') {
        if (message) {
            if (searchStart.current !== null) track('address_search_failed', { ...metrics, error_code });
            searchStart.current = null;
        } else if (mode !== 'manual') track('address_manual_selected', metrics);
        setError('');
        setNotice(message);
        if (mode === 'manual') { formRef.current.elements.namedItem('postcode')?.focus(); return; }
        nextFocus.current = 'postcode';
        setMode('manual');
    }

    useLayoutEffect(() => {
        if (nextFocus.current) formRef.current.elements.namedItem(nextFocus.current)?.focus();
        nextFocus.current = '';
    }, [mode]);

    useEffect(() => {
        if (mode !== 'search') return;
        const timer = setTimeout(() => manual(searchUnavailable, 'timeout'), 12000);
        function receive(event) {
            if (event.source !== frame.current?.contentWindow || event.origin !== helperOrigin ||
                event.data?.channel !== 'postcard-postcode') return;
            const { type, postcode, baseAddress } = event.data;
            if (type === 'ready') clearTimeout(timer);
            else if (type === 'error') manual(searchUnavailable);
            else if (type === 'select' && /^\d{5}$/.test(postcode) && typeof baseAddress === 'string' && baseAddress.trim()) {
                if (postcode !== beforeSearch.current.postcode || baseAddress !== beforeSearch.current.base) setDetail('');
                if (searchStart.current !== null) track('address_search_selected', {
                    ...metrics, search_duration: Math.round((performance.now() - searchStart.current) / 1000),
                });
                searchStart.current = null;
                setPostcode(postcode);
                setBase(baseAddress);
                nextFocus.current = 'detailAddress';
                setMode('selected');
                setNotice(sender ? '주소를 선택했어요.' : '');
            }
        }
        function offline() { manual(searchUnavailable, 'offline'); }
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
        track('address_submit_attempted', { ...metrics, method: mode === 'manual' ? 'manual' : 'search' });
        if (!base.trim()) { track('validation_failed', { field: 'base_address', error_code: 'invalid' }); document.getElementById('baseAddress')?.focus(); setError('기본주소를 입력해 주세요.'); return; }
        submitLock.current = true;
        setBusy(true);
        setError('');
        // A stalled request must eventually release the modal's close and retry controls.
        const controller = new AbortController();
        submission.current = controller;
        const timeout = setTimeout(() => controller.abort(), 15000);
        const { signal } = controller;
        const body = { postcode: postcode.trim(), baseAddress: base.trim(), detailAddress: detail.trim(), addressRevision };
        const value = JSON.stringify(body);
        if (attempt.current?.value !== value) {
            const submissionId = uniqueId();
            attempt.current = { value, submissionId };
        }
        try {
            const context = checkoutAnalytics();
            const analytics = context && { ...context, method: mode === 'manual' ? 'manual' : 'search',
                ...(!sender && { share_mode: metrics.mode }) };
            const result = await api('address', { token, signal, body: { ...body, submissionId: attempt.current.submissionId, analytics } });
            if (result.registered && !signal.aborted) onRegistered();
        } catch (e) {
            track('address_submit_failed', { ...metrics, reason_code: failure(e) });
            if (e.status === 409 || e.status === 404) {
                setError('이 링크의 상태가 변경되어 입력한 주소는 저장되지 않았어요. 최신 링크를 확인해 주세요.');
                return;
            }
            // Retry with the same opaque ID. A GET alone cannot identify the winning submission.
            setError(signal.aborted ? '주소 등록을 확인하지 못했어요. 다시 시도해 주세요.' : e.message);
        } finally {
            clearTimeout(timeout);
            submitLock.current = false;
            setBusy(false);
        }
    }

    function toggleSearch(event) {
        setError('');
        setNotice('');
        if (mode === 'search') {
            nextFocus.current = sender ? beforeSearch.current.triggerId : '';
            setMode(sender ? beforeSearch.current.mode : (base ? 'selected' : 'start'));
            return;
        }
        searchStart.current = performance.now();
        track('address_search_started', { ...metrics, entry_method: event.currentTarget.id === 'postcode' ? 'postcode' :
            event.currentTarget.id === 'baseAddress' ? 'base_address' : 'button' });
        if (!helperURL || (sender && !navigator.onLine)) { manual(searchUnavailable, navigator.onLine ? 'unavailable' : 'offline'); return; }
        beforeSearch.current = { mode, postcode, base, triggerId: event.currentTarget.id };
        nextFocus.current = sender ? 'address-search-back' : '';
        setMode('search');
    }
    function close() {
        if (submitLock.current) return;
        track('address_modal_closed', { ...metrics, last_step: mode });
        draft.current = { mode: mode === 'search' ? beforeSearch.current.mode : mode, postcode, base, detail };
        onClose();
    }

    const manualButton = mode !== 'manual' && <button type="button" className="text-button"
        onClick={() => manual()}>주소 직접 입력</button>;
    const submit = <button type="submit" disabled={busy || (sender && !ready)} className="postcard-cta action">
        {busy ? '등록 중…' : '주소 등록하기'}
    </button>;
    const postcodeControl = showSearchFields
        ? <AddressSearchField id="postcode" label="우편번호" value={postcode} hint="우편번호 찾기" onSearch={toggleSearch} />
        : <input id="postcode" name="postcode" autoComplete="postal-code" value={postcode}
            placeholder={sender ? '숫자 5자리' : undefined} readOnly={mode !== 'manual'}
            required inputMode="numeric" maxLength={5} pattern="[0-9]{5}"
            title="우편번호 숫자 5자리" onChange={e => { setPostcode(e.target.value); setDetail(''); }} />;
    const form = <form ref={formRef} className="address-form" onInvalid={observeInvalid} onSubmit={register} autoComplete="off">
        <div className={sender ? 'address-dialog-body' : undefined}>
            <fieldset disabled={busy || !token} aria-labelledby={sender ? 'address-dialog-title' : undefined}>
                {!sender && <legend>받을 주소</legend>}
                {!sender && <button className="search-address"
                    type="button" aria-expanded={mode === 'search'} onClick={toggleSearch}>
                    <span aria-hidden="true" className="lens" />
                    {mode === 'search' ? '주소 검색 닫기' : base ? '주소 다시 검색' : '우편번호 · 주소 검색'}
                </button>}
                {sender && mode === 'search' && <button id="address-search-back" type="button" className="text-button"
                    onClick={toggleSearch}>뒤로</button>}
                {mode === 'search' && <iframe title="카카오 우편번호 검색" className="postcode-frame" ref={frame}
                    referrerPolicy="no-referrer" sandbox="allow-same-origin allow-scripts allow-forms" src={helperURL.href} />}
                {!sender && !fields && manualButton}
                {!sender && <p className="policy-note">{payappEnabled
                    ? '등록한 주소는 우편 발송에 사용해요. 주소를 수정하려면 보내는 분께 알려 주세요.'
                    : '주소는 우편 발송에 쓰며, 보관 기간은 미정이에요. 미리보기에서는 예시 주소를 입력해 주세요.'}</p>}
                {notice && <p role="status" className="field-help">{notice}</p>}
                {fields && <div className="address-fields">
                    <label htmlFor="postcode">우편번호</label>
                    {sender ? <div className="postcode-search-row">
                        {postcodeControl}
                        <button id="address-search-button" type="button" className="postcode-search-button" onClick={toggleSearch}>
                            <span className="lens" aria-hidden="true" />주소 검색
                        </button>
                    </div> : postcodeControl}
                    <label htmlFor="baseAddress">기본주소</label>
                    {showSearchFields
                        ? <AddressSearchField id="baseAddress" label="기본주소" value={base} hint="도로명·건물명·지번으로 검색" onSearch={toggleSearch} />
                        : <input id="baseAddress" name="baseAddress" autoComplete="address-line1" value={base} required maxLength={200}
                            placeholder={sender ? '예) 서울 중구 세종대로 110' : undefined}
                            readOnly={mode !== 'manual'} onChange={e => { setBase(e.target.value); setDetail(''); }} />}
                    <label htmlFor="detailAddress">상세주소 <span>(선택)</span></label>
                    <input id="detailAddress" name="detailAddress" autoComplete="address-line2" value={detail}
                        maxLength={160} placeholder="동·호수 등" onChange={e => setDetail(e.target.value)} />
                    {!sender && manualButton}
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

export function useAddressStatus(token, initiallyRegistered = null, endpoint = 'address') {
    const [observed, setObserved] = useState(null);
    const [delay, observe] = useRefreshPace(5000);
    const [invalid, setInvalid] = useState(false);
    const [analyticsKey, setAnalyticsKey] = useState(null);
    const [shareKey, setShareKey] = useState(null);
    const [giftMessage, setGiftMessage] = useState(null);
    const [senderName, setSenderName] = useState('');
    const registered = initiallyRegistered === true ? true : observed ?? initiallyRegistered;
    const [error, setError] = useState('');
    const controller = useRef(null);
    const cancelRead = useCallback(() => controller.current?.abort(), []);
    const refresh = useCallback(async (background = false) => {
        if (background === true && (document.hidden || (controller.current && !controller.current.signal.aborted))) return;
        controller.current?.abort();
        if (!token) { setError('받은 주소 입력 링크 전체를 다시 열어 주세요.'); return; }
        const request = new AbortController();
        controller.current = request;
        try {
            const result = await api(endpoint, { token, signal: request.signal });
            if (!request.signal.aborted) {
                setInvalid(false);
                observe(result);
                setAnalyticsKey(result.analyticsKey ?? null);
                setShareKey(result.shareKey ?? null);
                setSenderName(result.senderName ?? '');
                if (endpoint === 'gift-address') {
                    const next = result.giftMessage ?? null;
                    setGiftMessage(current => current?.title === next?.title && current?.description === next?.description ? current : next);
                }
                setObserved(current => current === true || result.registered);
                setError('');
            }
        } catch (e) {
            if (!request.signal.aborted) {
                if ([401, 404, 409].includes(e.status)) { setObserved(null); setInvalid(true); }
                setError([404, 409].includes(e.status) ? '사용할 수 없는 주소 링크예요. 보내는 분께 새 링크를 요청해 주세요.' : e.message);
            }
        } finally { if (controller.current === request) controller.current = null; }
    }, [token, endpoint, observe]);

    useEffect(() => {
        if (initiallyRegistered === null && !document.hidden) refresh();
        return cancelRead;
    }, [initiallyRegistered, refresh, cancelRead]);
    useVisibleRefresh(refresh, cancelRead, invalid ? null : delay, registered !== true && !!token);

    return { registered, analyticsKey, shareKey, senderName, giftMessage, error, refresh, markRegistered: () => { cancelRead(); setObserved(true); } };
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

function RecipientScreen({ metrics, message, token, onRegistered, preview, editButton, children }) {
    const { title, description } = message;
    const form = <AddressForm metrics={metrics} token={token} onRegistered={onRegistered} />;
    return <div className="recipient-screen">
        <header className="recipient-intro">
            {editButton}
            {children || <>
                <h1 className="recipient-title">{title}</h1>
                <p className="intro recipient-description">{description}</p>
            </>}
        </header>
        {preview ? <div inert="" aria-hidden="true">{form}</div> : form}
    </div>;
}

export function RecipientPreview({ message, editButton, children }) {
    return <figure className="recipient-preview">
        <figcaption>받는 분이 링크를 열면, 아래 화면으로 보여요.</figcaption>
        <div className="recipient-preview-frame">
            <RecipientScreen message={message} preview editButton={editButton}>{children}</RecipientScreen>
        </div>
    </figure>;
}

export function SharedAddress({ token, page = 'address' }) {
    const gift = page === 'gift-address';
    const { registered, analyticsKey, shareKey, senderName, giftMessage, error, refresh, markRegistered } = useAddressStatus(token, null, gift ? 'gift-address' : 'address');
    const metrics = { ...shareKeys(orderKeys({ analyticsKey, shareKey }), gift ? 'gift' : 'postcard'), actor: 'recipient_link' };
    useEffect(() => {
        if (registered !== false || !metrics.order_key || error) return;
        function interact(event) {
            if (!event.isTrusted || document.hidden || !event.target.closest?.('.recipient-screen')) return;
            const action = event.type === 'keydown' ? 'keyboard' : event.type;
            once('recipient_interacted', { ...metrics, action }, metrics.share_key + '.' + metrics.mode);
        }
        const cancel = whenVisible(() => {
            once('recipient_link_viewed', metrics, metrics.share_key + '.' + metrics.mode);
            for (const type of ['click', 'input', 'keydown']) document.addEventListener(type, interact, true);
        });
        return () => {
            cancel();
            for (const type of ['click', 'input', 'keydown']) document.removeEventListener(type, interact, true);
        };
    }, [registered, metrics.share_key, error]);
    if (registered) return <AddressFinish title="주소 입력이 완료되었습니다." description={<>2~3일 뒤 우편함을 확인해주세요.<br /><span>이제 이 창을 닫아도 돼요.</span></>} />;
    return <>
        {registered === false && <RecipientScreen metrics={metrics} message={(gift && giftMessage) || recipientMessage(page, senderName)}
            token={token} onRegistered={markRegistered} />}
        {registered === null && !error && <p role="status">등록 상태를 확인하고 있어요…</p>}
        {error && <><p role="alert" className="error">{error}</p>
            {token && <button className="text-button" onClick={refresh}>등록 상태 다시 확인</button>}</>}
    </>;
}
