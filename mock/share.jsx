import React, { useEffect, useRef, useState } from 'react';
import { orderPath } from './client.js';

export function absoluteOrderLink(page, token) {
    const origin = window.__POSTCARD_SHARE_ORIGIN__ || location.origin;
    return new URL(orderPath(page, token), origin).href;
}

export function LinkField({ label, url, status, onCopy, select }) {
    const input = useRef(null);
    useEffect(() => {
        if (select) {
            input.current.focus();
            input.current.select();
            input.current.setSelectionRange(0, url.length);
        }
    }, [select, url]);
    return <div className="link-field"><label>{label}
        <input ref={input} type="text" value={url} readOnly autoComplete="off" autoCapitalize="none"
            spellCheck={false} onFocus={e => e.currentTarget.select()} /></label>
        <button type="button" className="secondary" onClick={onCopy}>링크 복사</button>
        {status && <p role="status" className="field-help">{status}</p>}
    </div>;
}

export function ShareOptions({ ownerToken, shareToken }) {
    const [open, setOpen] = useState(false);
    const [kind, setKind] = useState(null);
    const [status, setStatus] = useState('');
    const [select, setSelect] = useState(0);
    const ownerURL = absoluteOrderLink('complete', ownerToken);
    const friendURL = shareToken && absoluteOrderLink('address', shareToken);

    async function copy(url) {
        try {
            await navigator.clipboard.writeText(url);
            setStatus('링크를 복사했어요.');
        } catch {
            setSelect(n => n + 1);
            setStatus('링크가 선택됐어요. 길게 누르거나 복사 명령을 사용해 주세요.');
        }
    }

    async function shareWithFriend() {
        setKind('friend'); setSelect(0); setStatus('');
        if (navigator.share) {
            try {
                await navigator.share({ title: '엽서 받을 주소', url: friendURL });
                setStatus('공유 메뉴를 닫았어요.');
                return;
            } catch (e) {
                if (e.name === 'AbortError') return;
            }
        }
        await copy(friendURL);
    }

    return <section className="share-options">
        <button className="postcard-cta action" type="button" aria-expanded={open} aria-controls="address-options" onClick={() => {
            setOpen(!open); setKind(null); setStatus(''); setSelect(0);
        }}>주소를 모르시나요?</button>
        {open && <div id="address-options" className="actions">
            <button className="secondary" type="button" disabled={!friendURL} onClick={shareWithFriend}>받는 분께 링크 보내기</button>
            <button className="secondary" type="button" onClick={() => { setKind('owner'); setSelect(0); setStatus(''); }}>나중에 내가 입력하기</button>
            {kind && <div className="share-details">
                <p>{kind === 'friend' ? '받는 분이 이 링크에서 주소를 입력할 수 있어요.' : '내 주문 링크를 보관해 두세요. 이 화면을 다시 열어 주소를 입력할 수 있어요.'}</p>
                <LinkField label={kind === 'friend' ? '받는 분 전용 링크' : '나만 보관할 내 주문 링크'}
                    select={select} status={status} url={kind === 'friend' ? friendURL : ownerURL}
                    onCopy={() => copy(kind === 'friend' ? friendURL : ownerURL)} />
            </div>}
        </div>}
    </section>;
}
