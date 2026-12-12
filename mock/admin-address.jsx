import React, { useState } from 'react';
import { absoluteOrderLink } from './share.jsx';

const events = { hold: '처리 보류', resume: '보류 해제', reissue: '주소 링크 재발급' };
const modes = { envelope: '봉투만 교체', remake: '엽서 재제작', standard: '주소 정정' };
export function AddressActions({ order, disabled, run, dateFormat }) {
    const [mode, setMode] = useState('');
    const [copied, setCopied] = useState(false);
    const made = !!order.producedAt || ['envelope', 'remake'].includes(order.rework);
    const link = order.replacementToken && absoluteOrderLink('address', order.replacementToken);
    async function copy() {
        try {
            await navigator.clipboard.writeText(link);
            setCopied(true);
        } catch { document.getElementById('replacement-link')?.select(); }
    }
    return <section className="admin-address-actions">
        {order.status === 'paid' && !order.shippedAt && <>
            <h3>주소 및 처리 보류</h3>
            {order.onHold ? <>
                <p>보류 중에는 주소 입력과 제작·발송이 중단돼요.</p>
                <button type="button" className="text-button" disabled={disabled}
                    onClick={() => run({ endpoint: 'resume' })}>기존 주소·링크 유지하고 보류 해제</button>
                <fieldset disabled={disabled}>
                    <legend>새 주소 받기</legend>
                    <p>기존 주소와 링크는 더 이상 사용할 수 없어요. 새 주소를 받으면 제작 목록에 다시 표시돼요.</p>
                    {made && ['envelope', 'remake'].map(value => <label key={value}>
                        <input type="radio" name="rework" value={value} checked={mode === value}
                            onChange={() => setMode(value)} /> {modes[value]}
                    </label>)}
                    <button type="button" className="secondary" disabled={made && !mode}
                        onClick={() => run({ endpoint: 'reissue', body: { mode: made ? mode : 'standard' } })}>주소 링크 재발급</button>
                </fieldset>
            </> : <>
                {link && <div className="ph-no-capture">
                    <label htmlFor="replacement-link">새 주소 입력 링크</label>
                    <input readOnly id="replacement-link" value={link} onFocus={event => event.target.select()} />
                    <button type="button" className="text-button" onClick={copy}>{copied ? '복사했어요' : '링크 복사'}</button>
                    <p>보내는 분의 주문 화면에도 새 링크가 반영돼요.</p>
                </div>}
                <button type="button" className="text-button" disabled={disabled}
                    onClick={() => run({ endpoint: 'hold' })}>처리 보류</button>
            </>}
        </>}
        {order.addressHistory && <details><summary>주소 처리 이력</summary>
            {order.addressHistory.map((item, i) => <p key={i}>
                <time dateTime={item.at}>{dateFormat.format(new Date(item.at))}</time> · {events[item.kind]}
                {item.mode && ' · ' + modes[item.mode]}
            </p>)}
        </details>}
    </section>;
}
