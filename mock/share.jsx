import React, { useLayoutEffect, useRef, useState } from 'react';
import { RecipientPreview } from './address.jsx';
import { orderPath } from './client.js';
import { recipientLinks } from './recipient-links.mjs';

export function absoluteOrderLink(page, token) {
    const origin = window.__POSTCARD_SHARE_ORIGIN__ || location.origin;
    return new URL(orderPath(page, token), origin).href;
}

function copySelection(dialog, url) {
    // On HTTP LAN the clipboard API is unavailable. The temporary selection must be
    // inside the active modal, and the command must run during the copy-button click.
    const field = document.createElement('textarea');
    field.className = 'clipboard-selection';
    field.tabIndex = -1;
    field.readOnly = true;
    field.setAttribute('aria-label', '복사할 받는 분 전용 링크');
    field.value = url;
    dialog.append(field);
    try {
        field.focus({ preventScroll: true });
        field.select();
        field.setSelectionRange(0, url.length);
        return document.activeElement === field && field.selectionStart === 0 && field.selectionEnd === url.length
            && document.execCommand('copy') === true;
    } catch {
        return false;
    } finally {
        field.remove();
    }
}

function ShareDialog({ shareToken, triggerRef, onClose }) {
    const dialog = useRef(null);
    const title = useRef(null);
    const manualField = useRef(null);
    const [page, setPage] = useState(null);
    const activeCopy = useRef(null);
    const [busy, setBusy] = useState(false);
    const [screen, setScreen] = useState('choices');

    useLayoutEffect(() => {
        const el = dialog.current;
        const trigger = triggerRef.current;
        el.showModal();
        return () => {
            activeCopy.current = null;
            el.close();
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        };
    }, [triggerRef]);

    useLayoutEffect(() => {
        dialog.current.scrollTop = 0;
        if (manualField.current) {
            const field = manualField.current;
            field.focus();
            field.select();
            field.setSelectionRange(0, field.value.length);
        } else if (screen === 'choices' && page) {
            dialog.current.querySelector('button[value="' + page + '"]').focus();
        } else {
            title.current.focus({ preventScroll: true });
        }
    }, [page, screen]);

    async function copy() {
        const el = dialog.current;
        if (!el?.open || activeCopy.current) return;
        const attempt = Symbol();
        activeCopy.current = attempt;
        setBusy(true);
        const url = absoluteOrderLink(page, shareToken);
        let copied = false;
        try {
            if (window.isSecureContext && navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(url);
                copied = true;
            } else {
                copied = copySelection(el, url);
            }
        } catch {
            if (activeCopy.current === attempt && el.open) copied = copySelection(el, url);
        }
        if (activeCopy.current !== attempt || !el.open) return;
        activeCopy.current = null;
        setBusy(false);
        setScreen(copied ? 'copied' : 'manual');
    }

    function onManualCopy(event) {
        const field = event.currentTarget;
        const nativeEvent = event.nativeEvent;
        if (!nativeEvent.isTrusted || field.selectionStart !== 0 || field.selectionEnd !== field.value.length) return;
        // Leave the selected field in place through the browser's default copy action.
        window.setTimeout(() => {
            if (!nativeEvent.defaultPrevented && field.isConnected && dialog.current?.open) {
                setScreen('copied');
            }
        }, 0);
    }

    const mode = recipientLinks[page];
    const headings = {
        choices: '받는 분께 어떻게 보여드릴까요?',
        preview: mode?.choice,
        copied: mode?.copiedTitle,
        manual: '링크를 직접 복사해 주세요',
    };
    return <dialog ref={dialog} className="order-dialog share-dialog" aria-labelledby="share-dialog-title"
        onCancel={e => { e.preventDefault(); onClose(); }}>
        <header className="panel-heading">
            <h2 ref={title} tabIndex={-1} id="share-dialog-title"
                className={screen === 'copied' ? 'share-copy-success' : undefined}>{headings[screen]}</h2>
            <button type="button" className="text-button" onClick={onClose}>닫기</button>
        </header>
        {screen === 'choices' && <div className="share-choices">
            {Object.entries(recipientLinks).map(([page, mode]) => (
                <button key={page} value={page} type="button" className="share-choice"
                    aria-labelledby={page + '-choice'} aria-describedby={page + '-explanation'}
                    onClick={() => { setPage(page); setScreen('preview'); }}>
                    <img src={mode.image} alt="" />
                    <span><strong id={page + '-choice'}>{mode.choice}</strong>
                        <span id={page + '-explanation'}>{mode.explanation}</span></span>
                </button>
            ))}
        </div>}
        {screen === 'preview' && <>
            <RecipientPreview page={page} />
            <button type="button" className="postcard-cta action" disabled={busy} onClick={copy}>이 링크 복사하기</button>
        </>}
        {screen === 'manual' && <div className="link-field"><label>받는 분 전용 링크
            <input ref={manualField} type="text" value={absoluteOrderLink(page, shareToken)} readOnly spellCheck={false}
                autoCapitalize="none" aria-describedby="manual-copy-help" onCopy={onManualCopy} /></label>
            <p className="field-help" id="manual-copy-help">링크를 길게 누르거나 복사 명령을 사용해 주세요.</p>
        </div>}
        {(screen === 'preview' || screen === 'manual') &&
            <button type="button" className="secondary share-choose-again" disabled={busy}
                onClick={() => setScreen('choices')}>다른 방식 고르기</button>}
        {screen === 'copied' && <p className="share-instruction">카카오톡이나 문자에 붙여넣어 보내주세요.</p>}
    </dialog>;
}

export function ShareOptions({ shareToken }) {
    const [open, setOpen] = useState(false);
    const shareTrigger = useRef(null);
    return <section className="paid-share" aria-labelledby="paid-share-title">
        <h2 id="paid-share-title">주소를 모르시나요? 괜찮아요!</h2>
        <button ref={shareTrigger} className="secondary paid-outline" type="button"
            aria-labelledby="paid-share-label" aria-describedby="paid-share-help"
            aria-haspopup="dialog" disabled={!shareToken} onClick={() => setOpen(true)}>
            <span id="paid-share-label">받는 분께 주소 입력 링크 보내기</span>
            <span className="paid-share-help" id="paid-share-help">(받는 분이 링크를 통해 직접 적을 수 있어요.)</span>
        </button>
        {open && <ShareDialog shareToken={shareToken} triggerRef={shareTrigger}
            onClose={() => setOpen(false)} />}
        <p className="paid-later-note">주소는 나중에 입력해도 괜찮아요.<br />
            문자 또는 홈의 <strong>내 엽서 확인하기</strong>에서 이어서 입력할 수 있어요.</p>
    </section>;
}
