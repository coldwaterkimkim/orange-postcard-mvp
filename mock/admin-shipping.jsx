import { uniqueId } from './draft.js';
import React, { useRef, useState } from 'react';
import { orderNumberLabel } from './order-label.mjs';

export function ShipConfirmation({ order, disabled, run }) {
    const dialog = useRef(null);
    return <>
        <button type="button" className="postcard-cta action" disabled={disabled}
            aria-haspopup="dialog" onClick={() => dialog.current.showModal()}>발송 등록</button>
        <dialog className="order-dialog admin-ship-dialog" ref={dialog} aria-labelledby="ship-confirm-title">
            <h3 id="ship-confirm-title">발송할 엽서를 확인해 주세요</h3>
            <p>{orderNumberLabel(order)}</p>
            <p>받는 분 <strong>{order.receiverName}</strong></p>
            <p>실제로 발송했다면 등록해 주세요. 발송 완료 안내가 한 번 기록돼요.</p>
            <button className="secondary" type="button" onClick={() => dialog.current.close()}>취소</button>
            <button className="postcard-cta action" type="button" disabled={disabled}
                onClick={() => { dialog.current.close(); run({ endpoint: 'ship' }); }}>확인 후 발송 등록</button>
        </dialog>
    </>;
}

const labels = { returned: '반송', lost: '분실', reshipped: '재발송' };

export function ShippingHistory({ order, disabled, run, dateFormat }) {
    const { incidents = [] } = order;
    const allowReship = incidents.length > 0 && incidents[0].kind !== 'reshipped';
    const [kind, setKind] = useState('returned');
    const [reason, setReason] = useState('');
    const [followUp, setFollowUp] = useState('');
    const attempt = useRef(null);
    function save(event) {
        event.preventDefault();
        const body = { kind, reason: reason.trim(), followUp: followUp.trim(), expectedCount: incidents.length };
        const fingerprint = JSON.stringify(body);
        if (attempt.current?.fingerprint !== fingerprint) {
            const requestId = uniqueId();
            attempt.current = { fingerprint, requestId };
        }
        run({ endpoint: 'incident', body: { ...body, requestId: attempt.current.requestId } });
    }
    return <section className="admin-shipping-history">
        <h3>반송·분실·재발송 이력</h3>
        {incidents.length > 0 && <ol>{incidents.map((row, i) => <li key={i}>
            <strong>{labels[row.kind]}</strong> · <time dateTime={row.at}>{dateFormat.format(new Date(row.at))}</time>
            <p>사유 · {row.reason}</p><p>후속 처리 · {row.followUp}</p>
        </li>)}</ol>}
        <form onSubmit={save} className="ph-no-capture">
            <label>처리 구분<select value={kind} onChange={e => setKind(e.target.value)} disabled={disabled}>
                {Object.entries(labels).map(([key, label]) => <option key={key} value={key}
                    disabled={key === 'reshipped' && !allowReship}>{label}</option>)}
            </select></label>
            <label>발생 사유<input required maxLength={200} value={reason} disabled={disabled}
                onChange={e => setReason(e.target.value)} /></label>
            <label>후속 처리 내용<input required maxLength={300} value={followUp} disabled={disabled}
                onChange={e => setFollowUp(e.target.value)} /></label>
            <p>주소와 연락처는 적지 마세요. 재발송은 실제로 다시 보낸 뒤 기록해 주세요.</p>
            <button type="submit" className="secondary" disabled={disabled || !reason.trim() || !followUp.trim()}>처리 이력 저장</button>
        </form>
    </section>;
}
