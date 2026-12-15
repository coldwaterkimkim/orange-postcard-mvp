import { trackingURL, validTrackingNumber } from './fulfillment.js';
import { uniqueId } from './draft.js';
import React, { useRef, useState } from 'react';
import { orderNumberLabel } from './order-label.mjs';

function TrackingInput({ label, value, onChange, disabled, previous }) {
    const valid = validTrackingNumber(value) && value !== previous;
    const message = value === previous ? '기존 번호와 다른 번호를 입력해 주세요.' : '숫자 13자리를 입력해 주세요.';
    return <label className="tracking-field">{label}
        <input type="text" aria-label={label} inputMode="numeric" pattern="[0-9]{13}" required autoComplete="off"
            placeholder="숫자 13자리" disabled={disabled} value={value} aria-invalid={Boolean(value) && !valid}
            onChange={event => onChange(event.target.value.trim())} />
        {value && !valid && <small role="status">{message}</small>}
    </label>;
}

const confirmations = {
    ship: ['발송 등록', '발송할 엽서를 확인해 주세요', '확인 후 발송 등록'],
    'correct-tracking': ['준등기 번호 정정', '준등기 번호를 정정할까요?', '정정하기'],
    deliver: ['수동 도착 확인', '우편함 도착을 확인했나요?', '도착 완료 등록'],
};

export function ShipConfirmation({ order, disabled, run, endpoint = 'ship' }) {
    const dialog = useRef(null);
    const [number, setNumber] = useState('');
    const [confirmed, setConfirmed] = useState(false);
    const [label, title, submit] = confirmations[endpoint];
    const initial = endpoint === 'ship';
    const delivery = endpoint === 'deliver';
    const valid = delivery ? confirmed : validTrackingNumber(number) && number !== order.trackingNumber;
    function save(event) {
        event.preventDefault();
        if (disabled || !valid || !dialog.current.open) return;
        const body = {};
        if (!initial) body.expectedTrackingNumber = order.trackingNumber;
        if (!delivery) body.trackingNumber = number;
        dialog.current.close();
        run({ endpoint, body });
    }
    return <>
        <button type="button" className={initial ? 'postcard-cta action' : 'secondary'} disabled={disabled}
            aria-haspopup="dialog" onClick={() => {
                setNumber(''); setConfirmed(false);
                dialog.current.showModal();
            }}>{label}</button>
        <dialog className="order-dialog admin-ship-dialog ph-no-capture" ref={dialog} aria-labelledby={endpoint + '-title'}>
            <form onSubmit={save}>
                <h3 id={endpoint + '-title'}>{title}</h3>
                <p>{orderNumberLabel(order)} · 받는 분 <strong>{order.receiverName}</strong></p>
                {!initial && <p>현재 준등기 번호 <strong>{order.trackingNumber}</strong></p>}
                {delivery ? <>
                    <p>등록하면 보내는 분께 도착 안내 문자가 발송돼요.</p>
                    <label className="tracking-check">
                        <input type="checkbox" required checked={confirmed} disabled={disabled}
                            onChange={event => setConfirmed(event.target.checked)} />
                        우체국 배송조회에서 배달 완료를 확인했어요.
                    </label>
                </> : <>
                    <p>{initial ? '실제로 발송한 뒤 영수증의 준등기 번호를 입력해 주세요.'
                        : '번호를 정정해도 발송 안내 문자는 다시 보내지 않아요.'}</p>
                    <TrackingInput label={initial ? '준등기 번호' : '새 준등기 번호'} value={number}
                        onChange={setNumber} disabled={disabled} previous={order.trackingNumber} />
                </>}
                <button className="secondary" type="button" onClick={() => dialog.current.close()}>취소</button>
                <button className="postcard-cta action" type="submit" disabled={disabled || !valid}>{submit}</button>
            </form>
        </dialog>
    </>;
}

const labels = { returned: '반송', lost: '분실', reshipped: '재발송' };

export function ShippingHistory({ order, disabled, run, dateFormat }) {
    const { incidents = [] } = order;
    const allowReship = ['returned', 'lost'].includes(incidents[0]?.kind);
    const url = trackingURL(order.trackingNumber);
    const inTransit = order.fulfillmentStatus === 'shipped' && !order.onHold && !order.deliveredAt;
    const [number, setNumber] = useState('');
    const [kind, setKind] = useState('returned');
    const [reason, setReason] = useState('');
    const [followUp, setFollowUp] = useState('');
    const attempt = useRef(null);
    const reship = kind === 'reshipped';
    const canSave = !disabled && reason.trim() && followUp.trim() &&
        (!reship || (allowReship && validTrackingNumber(number) && number !== order.trackingNumber));
    function save(event) {
        event.preventDefault();
        if (!canSave) return;
        const body = { kind, reason: reason.trim(), followUp: followUp.trim(), expectedCount: incidents.length };
        if (reship) body.trackingNumber = number;
        const fingerprint = JSON.stringify(body);
        if (attempt.current?.fingerprint !== fingerprint) {
            const requestId = uniqueId();
            attempt.current = { fingerprint, requestId };
        }
        run({ endpoint: 'incident', body: { ...body, requestId: attempt.current.requestId } });
    }
    return <section className="admin-shipping-history">
        {url && <div className="admin-tracking ph-no-capture">
            <h3>준등기 번호</h3>
            <div><strong>{order.trackingNumber}</strong>
                <a className="text-link" href={url} target="_blank" rel="noopener noreferrer"
                    referrerPolicy="no-referrer" title="새 창에서 열기">우체국 배송조회</a>
            </div>
            {inTransit && <>
                <ShipConfirmation endpoint="correct-tracking" order={order} disabled={disabled} run={run} />
                {!allowReship && <ShipConfirmation endpoint="deliver" order={order} disabled={disabled} run={run} />}
            </>}
        </div>}
        <h3>반송·분실·재발송 이력</h3>
        {incidents.length > 0 && <ol>{incidents.map((row, i) => <li key={i}>
            <strong>{labels[row.kind]}</strong> · <time dateTime={row.at}>{dateFormat.format(new Date(row.at))}</time>
            {validTrackingNumber(row.trackingNumber) && <p className="ph-no-capture">준등기 번호 {row.trackingNumber}</p>}
            <p>사유 · {row.reason}</p><p>후속 처리 · {row.followUp}</p>
        </li>)}</ol>}
        {!order.onHold && <form onSubmit={save} className="ph-no-capture">
            <label>처리 구분<select value={kind} onChange={e => setKind(e.target.value)} disabled={disabled}>
                {Object.entries(labels).map(([key, label]) => <option key={key} value={key}
                    disabled={key === 'reshipped' && !allowReship}>{label}</option>)}
            </select></label>
            {reship && <TrackingInput label="재발송 준등기 번호" value={number}
                onChange={setNumber} disabled={disabled} previous={order.trackingNumber} />}
            <label>발생 사유<input required maxLength={200} value={reason} disabled={disabled}
                onChange={e => setReason(e.target.value)} /></label>
            <label>후속 처리 내용<input required maxLength={300} value={followUp} disabled={disabled}
                onChange={e => setFollowUp(e.target.value)} /></label>
            <p>주소와 연락처는 적지 마세요. 재발송은 실제로 다시 보낸 뒤 기록해 주세요.</p>
            <button type="submit" className="secondary" disabled={!canSave}>처리 이력 저장</button>
        </form>}
    </section>;
}
