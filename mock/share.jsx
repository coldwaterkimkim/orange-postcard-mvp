import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { orderPath } from './client.js';
import { recipientLinks } from './recipient-links.mjs';

export function absoluteOrderLink(page, token) {
    const origin = window.__POSTCARD_SHARE_ORIGIN__ || location.origin;
    return new URL(orderPath(page, token), origin).href;
}

async function copyLink(url) {
    try {
        await navigator.clipboard.writeText(url);
        return true;
    } catch { return false; }
}

function ManualLink({ label, url, onCopied }) {
    const input = useRef(null);
    const [selection, setSelection] = useState(0);
    useEffect(() => {
        input.current.focus();
        input.current.select();
        input.current.setSelectionRange(0, url.length);
    }, [selection, url]);

    return <div className="link-field"><label>{label}
        <input ref={input} type="text" value={url} readOnly autoComplete="off" autoCapitalize="none" spellCheck={false}
            onFocus={e => e.currentTarget.select()} onCopy={event => {
                const field = event.currentTarget;
                if (!event.defaultPrevented && field.selectionStart === 0 && field.selectionEnd === url.length) {
                    // Let the native copy finish before replacing this input with the next screen.
                    window.setTimeout(onCopied, 0);
                }
            }} /></label>
        <button type="button" className="secondary" onClick={async () => {
            if (await copyLink(url)) onCopied();
            else setSelection(n => n + 1);
        }}>링크 복사</button>
        <p role="status" className="field-help">링크가 선택됐어요. 길게 누르거나 복사 명령을 사용해 주세요.</p>
    </div>;
}

export function SaveOrderLink({ token }) {
    const url = absoluteOrderLink('complete', token);
    const [result, setResult] = useState(null);

    return <><button type="button" className="text-button paid-text-action" onClick={async () => {
        setResult(await copyLink(url) ? 'copied' : 'manual');
    }}>내 주문 링크 보관하기</button>
        {result === 'manual' && <ManualLink label="나만 보관할 내 주문 링크" url={url} onCopied={() => setResult('copied')} />}
        {result === 'copied' && <p role="status" className="field-help">내 주문 링크를 복사했어요.</p>}
    </>;
}

function ShareDialog({ shareToken, triggerRef, onClose, onFinish }) {
    const dialog = useRef(null);
    const title = useRef(null);
    const working = useRef(false);
    const [busy, setBusy] = useState(false);
    const [manualURL, setManualURL] = useState('');

    useLayoutEffect(() => {
        const el = dialog.current;
        const trigger = triggerRef.current;
        el.showModal();
        title.current.focus();
        return () => {
            el.close();
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        };
    }, [triggerRef]);

    async function share(page, button) {
        if (working.current) return;
        working.current = true;
        setManualURL('');
        setBusy(true);
        const mode = recipientLinks[page];
        const url = absoluteOrderLink(page, shareToken);
        try {
            if (navigator.share) {
                try {
                    await navigator.share({ title: mode.title, text: mode.description, url });
                    if (dialog.current?.open) onFinish('shared');
                    return;
                } catch (e) {
                    if (e.name === 'AbortError') {
                        requestAnimationFrame(() => { if (dialog.current?.open) button.focus(); });
                        return;
                    }
                }
            }
            if (!dialog.current?.open) return;
            const copied = await copyLink(url);
            if (!dialog.current?.open) return;
            if (copied) onFinish('copied');
            else setManualURL(url);
        } finally {
            working.current = false;
            setBusy(false);
        }
    }

    return <dialog ref={dialog} className="order-dialog share-dialog" aria-labelledby="share-dialog-title"
        onCancel={e => { e.preventDefault(); onClose(); }}>
        <header className="panel-heading">
            <h2 ref={title} tabIndex={-1} id="share-dialog-title">받는 분께 어떻게 보여드릴까요?</h2>
            <button type="button" className="text-button" onClick={onClose}>닫기</button>
        </header>
        <div className="share-choices">
            {Object.entries(recipientLinks).map(([page, mode]) => (
                <button key={page} type="button" className="share-choice" disabled={busy}
                    aria-labelledby={page + '-choice'} aria-describedby={page + '-explanation'}
                    onClick={e => share(page, e.currentTarget)}>
                    <img src={mode.image} alt="" />
                    <span><strong id={page + '-choice'}>{mode.choice}</strong>
                        <span id={page + '-explanation'}>{mode.explanation}</span></span>
                </button>
            ))}
        </div>
        {manualURL && <ManualLink label="받는 분 전용 링크" url={manualURL}
            onCopied={() => { if (dialog.current?.open) onFinish('copied'); }} />}
    </dialog>;
}

export function ShareOptions({ shareToken, onFinish, onLater }) {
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
            onClose={() => setOpen(false)} onFinish={onFinish} />}
        <button className="secondary paid-outline" type="button" aria-labelledby="paid-later-label"
            aria-describedby="paid-later-help" onClick={onLater}>
            <span id="paid-later-label">직접 물어보고 나중에 입력할게요</span>
            <span className="paid-share-help" id="paid-later-help">(주소를 직접 물어보고, 돌아와서 입력해요.)</span>
        </button>
    </section>;
}
