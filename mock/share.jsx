import React, { useEffect, useRef, useState } from 'react';
import { orderPath } from './client.js';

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

    return <><button type="button" className="secondary" onClick={async () => {
        setResult(await copyLink(url) ? 'copied' : 'manual');
    }}>내 주문 링크 보관하기</button>
        {result === 'manual' && <ManualLink label="나만 보관할 내 주문 링크" url={url} onCopied={() => setResult('copied')} />}
        {result === 'copied' && <p role="status" className="field-help">내 주문 링크를 복사했어요.</p>}
    </>;
}

export function ShareOptions({ shareToken, onFinish }) {
    const [open, setOpen] = useState(false);
    const [manual, setManual] = useState(false);
    const [busy, setBusy] = useState(false);
    const shareTrigger = useRef(null);
    const friendURL = shareToken && absoluteOrderLink('address', shareToken);

    async function shareWithFriend() {
        setBusy(true);
        try {
            if (navigator.share) {
                try {
                    await navigator.share({ title: '엽서 받을 주소', url: friendURL });
                    onFinish('shared');
                    return;
                } catch (e) {
                    if (e.name === 'AbortError') {
                        requestAnimationFrame(() => shareTrigger.current?.focus());
                        return;
                    }
                }
            }
            if (await copyLink(friendURL)) onFinish('copied');
            else setManual(true);
        } finally { setBusy(false); }
    }

    return <section className="share-options">
        <button className="postcard-cta action" type="button" disabled={busy} aria-expanded={open} aria-controls="address-options"
            onClick={() => { setOpen(!open); setManual(false); }}>주소를 모르시나요?</button>
        {open && <div id="address-options" className="actions">
            <button ref={shareTrigger} className="secondary" type="button" disabled={!friendURL || busy} onClick={shareWithFriend}>받는 분께 링크 보내기</button>
            <button className="secondary" type="button" disabled={busy} onClick={() => onFinish('later')}>나중에 내가 입력하기</button>
            {manual && <ManualLink label="받는 분 전용 링크" url={friendURL} onCopied={() => onFinish('copied')} />}
        </div>}
    </section>;
}
