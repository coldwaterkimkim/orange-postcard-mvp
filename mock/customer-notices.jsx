import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { customerPolicy } from './customer-policy.mjs';

const buyerNotices = customerPolicy();
const recipientNotices = customerPolicy(true);

export function CustomerNotices({ recipient = false }) {
    const panelId = useId();
    const [active, setActive] = useState(null);
    const notices = recipient ? recipientNotices : buyerNotices;
    const group = useRef(null);
    useLayoutEffect(() => {
        if (active) group.current.scrollIntoView({ block: 'nearest' });
    }, [active]);

    return <div className="customer-notices" ref={group} role="group" aria-label="판매 준비 중인 서비스 안내">
        <p className="policy-note">{recipient
            ? '주소는 우편 발송에 쓰며, 보관 기간은 미정이에요. 미리보기에서는 예시 주소를 입력해 주세요.'
            : '지금은 판매 준비 중이에요. 모의 결제라 실제로 청구되지 않아요.'}</p>
        <div className="policy-choices">
            {notices.map(notice => <button type="button" key={notice.id} id={panelId + notice.id}
                aria-expanded={active === notice} aria-controls={panelId}
                onClick={() => setActive(active === notice ? null : notice)}>
                {notice.title}
            </button>)}
        </div>
        <div id={panelId} className="policy-copy" hidden={!active} role="region"
            aria-labelledby={active ? panelId + active.id : undefined}>
            {active?.paragraphs.map(text => <p key={text}>{text}</p>)}
            {active?.id === 'seller' && <a className="text-link" href="/inquiries/" target="_blank"
                rel="noopener noreferrer">1:1 문의하기 (새 탭)</a>}
        </div>
    </div>;
}
