import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, won } from './client.js';
import { useVisibleRefresh } from './visible-refresh.js';
import { orderNumberLabel } from './order-label.mjs';
import { deliveryLabels } from './sms-labels.js';
import { InquiryDetail } from './admin-inquiries.jsx';

const labels = {
    total: '아직 발송하지 못한 엽서', waiting: '주소 대기', produce: '제작할 엽서', ship: '발송할 엽서', review: '확인 필요',
    today: '신규 결제', amount: '결제 금액', pending: '미답변 문의', registration: '답변 문자 등록 실패',
    over24: '주소 미등록 24시간 이상', over72: '주소 미등록 72시간 이상', over7: '주소 미등록 7일 이상',
    payment_review: '결제 확인 필요', payment_issuing: '결제창 발급 중', payment_waiting: '결제 통보 대기',
    ship_late: '발송 지연', late: '제작 대기 48시간 이상', held: '처리 보류', undated: '결제 시각 미확인', shipped: '배송 중', delivered: '도착 완료',
    ...Object.fromEntries(Object.entries(deliveryLabels).map(([key, label]) => ['sms_' + key, label])),
};
const attention = {
    payment_review: { threshold: '15분 이상', hint: '결제 요청 후 15분 이상 지난 주문입니다. 재결제를 요청하기 전에 페이앱 거래 내역과 대조해 주세요.' },
    ship_late: { threshold: '24시간 이상', hint: '제작 완료 후 24시간 이상 발송 등록이 없는 주문입니다. 우편 접수 여부를 확인해 주세요.' },
};
const categories = {
    all: '모든 문자', otp: '인증번호', reply: '문의 답변', paid: '결제 완료', address: '주소 등록',
    reminder24: '주소 미등록 1차', reminder72: '주소 미등록 2차', shipped: '우편 발송', arrival: '우편함 도착',
};
const backupStatus = { off: '보고 꺼짐', ok: '정상', stale: '지연', failed: '실패', unknown: '확인 필요' };
const alerts = {
    backup_failed: '마지막 백업에 실패했습니다. 아이맥 백업 작업을 확인해 주세요.',
    backup_unknown: '최근 백업이 완료됐는지 확인해 주세요.',
    backup_stale: '마지막 백업 후 26시간이 지났습니다.',
    worker: '아이맥 응답을 확인해 주세요.', otp: '인증번호가 30초 이상 대기 중입니다.',
    account: '솔라피 잔액 또는 발송 한도가 최신인지 확인할 수 없습니다.',
    balance: '잔액이 부족할 수 있습니다.', quota: '오늘 남은 발송 한도가 적습니다.',
    budget: '오늘의 예상 발송 비용이 한도에 도달했습니다.', failure: '실패하거나 결과를 확인해야 하는 문자가 있습니다.',
};
const reasons = {
    order_cost: '주문당 비용 한도', phone_cost: '번호당 비용 한도', daily_cost: '하루 비용 한도',
    blocked: '주문 처리 보류', burst: '유형별 반복 발송 제한', balance: '잔액 부족', quota: '발송 한도 부족',
    paused: '운영자 중지', uncertain: '접수 결과 미확인', unmatched: '솔라피 기록 불일치',
    receipt_timeout: '전달 결과 지연', rejected: '발송 또는 전달 실패', quiet: '안내 시간 대기',
    spacing: '이전 안내와 간격 조정', expired: '인증번호 만료 또는 사용', ineligible: '발송 대상에서 제외',
    superseded: '안내 조건 변경', link: '조회 링크 확인 필요', changed: '문자 내용 변경',
};
const pageSize = 25;
const number = value => value == null ? '미확인' : value.toLocaleString('ko-KR');
const when = (date, formatter) => date ? formatter.format(new Date(date)) : '미확인';

function System({ data, dateFormat, command, working, stale }) {
    const { local, paused, heartbeat, alerts: warnings, balance, remaining, checkedAt, backupAt, cost, dailyCap, oldestSeconds } = data;
    return <section className="ops-section">
        <h3>시스템</h3>
        {local ? <p>로컬 테스트입니다. 문자와 이메일은 실제로 발송하지 않습니다.</p> : <>
            {!data.enabled && <p className="error">문자 발송기가 비활성화되어 있습니다.</p>}
            {warnings.length > 0 && <ul className="ops-alerts">{warnings.map(key => <li key={key}>{alerts[key] ?? '운영 상태를 확인해 주세요.'}</li>)}</ul>}
        </>}
        <dl className="admin-facts">
            <dt>주문 서버</dt><dd>{stale ? '연결 확인 필요' : '정상'}</dd>
            <dt>아이맥 문자 발송기</dt><dd>{local ? '연결 안 함' : warnings.includes('worker') ? '주의' : '정상'}</dd>
            {!local && <><dt>마지막 응답</dt><dd>{when(heartbeat, dateFormat)}</dd>
                <dt>솔라피 잔액</dt><dd>{balance == null ? '미확인' : won(balance)}</dd>
                <dt>오늘 남은 발송 한도</dt><dd>{remaining == null ? '미확인' : number(remaining) + '건'}</dd>
                <dt>계정 조회 시각</dt><dd>{when(checkedAt, dateFormat)}</dd>
                <dt>오늘 예약한 비용</dt><dd>{won(cost)} / {won(dailyCap)}</dd>
                <dt>백업 상태</dt><dd>{backupStatus[data.backupStatus] ?? '미확인'}</dd>
                <dt>마지막 백업</dt><dd>{when(backupAt, dateFormat)}</dd></>}
            <dt>가장 오래된 대기</dt><dd>{number(oldestSeconds)}초</dd>
        </dl>
        <details className="ops-controls">
            <summary>문자 발송 중지·재개{paused.length ? ' · 중지 ' + paused.length + '개' : ''}</summary>
            <p>접수된 문자는 취소할 수 없습니다. 재개하면 발송 조건을 다시 확인합니다.</p>
            {Object.entries(categories).map(([kind, label]) => {
                const stopped = paused.includes(kind);
                return <button key={kind} disabled={working} className="ops-link" type="button"
                    onClick={() => command({ action: stopped ? 'resume' : 'pause', kind })}>
                    <span>{label}</span><strong>{stopped ? '재개' : '중지'}</strong>
                </button>;
            })}
        </details>
        {!!paused.length && <p className="error">발송 중지 중 · {paused.map(key => categories[key]).join(', ')}</p>}
    </section>;
}

function Dashboard({ snapshot, select, ...props }) {
    const { counts, system } = snapshot;
    function row(key) {
        const value = counts[key] || 0;
        return <button className="ops-link" type="button" key={key} onClick={() => select(key === 'amount' ? 'today' : key)}>
            <span>{labels[key]}{attention[key] && ' · ' + attention[key].threshold}</span><strong>{key === 'amount' ? won(value) : number(value) + '건'}</strong>
        </button>;
    }
    return <>
        <div className="ops-summary">
            <button type="button" onClick={() => select('total')}>{labels.total} <strong>{number(counts.total || 0)}장</strong></button>
            <div>{['waiting', 'produce', 'ship', 'review'].map(row)}</div>
        </div>
        <div className="ops-grid">
            <div>
                <section className="ops-section"><h3>오늘의 주문</h3>{['today', 'amount', 'pending'].map(row)}</section>
                <section className="ops-section"><h3>확인 필요</h3>
                    {['payment_review', 'ship_late', 'over24', 'over72', 'over7', 'late', 'held', 'undated', 'registration'].map(row)}
                    <p>미등록 주문은 가장 오래된 구간에 한 번만 집계합니다. 7일이 지나면 확인 필요 항목으로 옮깁니다.</p>
                </section>
            </div>
            <div>
                <section className="ops-section"><h3>문자 발송</h3>
                    {['sms_failed', 'sms_unknown', 'sms_held', 'sms_queued', 'sms_accepted', 'sms_delivered', 'sms_expired',
                        ...(system.local ? ['sms_simulated'] : [])].map(row)}
                </section>
                <System data={system} {...props} />
            </div>
        </div>
    </>;
}

function SmsRow({ item, command, working, open, dateFormat, local }) {
    const [messageId, setMessageId] = useState('');
    const { kind, state, id, attempts, reason, providerStatus, ref, checking } = item;
    return <li>
        <strong>{categories[kind]} · {deliveryLabels[state]}</strong>
        <small>{when(item.createdAt, dateFormat)} · {attempts}회 시도</small>
        {reason && <p>{reasons[reason] || '상태 확인 필요'}{providerStatus && ' · ' + providerStatus}</p>}
        {item.messageId && <small>솔라피 ID {item.messageId}</small>}
        {ref && <button type="button" className="text-button" onClick={() => open({ id: ref, type: kind === 'reply' ? 'inquiry' : 'order' })}>
            {kind === 'reply' ? '문의' : '주문'} 상세 · {ref.slice(-8)}
        </button>}
        {state === 'failed' && kind !== 'otp' && <button type="button" disabled={working} className="secondary"
            onClick={() => command({ action: 'retry', id, attempts })}>실패한 문자 다시 보내기</button>}
        {state === 'failed' && kind === 'otp' && <p>인증번호는 고객이 새로 요청해야 합니다.</p>}
        {state === 'unknown' && (checking ? <p role="status">솔라피 내역 대조 중</p> : <div>
            <p>발송 결과가 불확실해 재발송을 막았습니다. 솔라피의 발송 기록과 대조해 주세요.</p>
            {!local && <form onSubmit={event => {
                event.preventDefault();
                command({ action: 'check', id, attempts, ...(!item.messageId && { messageId }) });
            }}>
                {!item.messageId && <label className="admin-search">솔라피 메시지 ID
                    <input required value={messageId} maxLength={96} autoComplete="off"
                        onChange={e => setMessageId(e.target.value.trim())} />
                </label>}
                <button className="secondary" type="submit" disabled={working || (!item.messageId && !/^M[A-Za-z0-9_-]{8,95}$/.test(messageId))}>
                    발송 없이 결과 대조
                </button>
            </form>}
        </div>)}
    </li>;
}

function List({ items, open, dateFormat, ...props }) {
    if (!items.length) return <p className="admin-empty">이 조건에 해당하는 기록이 없습니다.</p>;
    return <ul className="ops-list">{items.map(item => item.type === 'sms'
        ? <SmsRow key={item.id} item={item} open={open} dateFormat={dateFormat} {...props} />
        : <li key={item.id}><button type="button" onClick={() => open(item)}>
            {item.type === 'order' ? <strong>{orderNumberLabel({ orderId: item.id,
                postcardNumber: item.day ? { day: item.day, sequence: item.sequence } : null })} · {labels[item.stage]}</strong>
                : <strong>문의번호 끝 {item.id.slice(-8)}</strong>}
            <small>{item.stage === 'ship_late' ? '제작 완료 ' : item.stage?.startsWith('payment_') ? '결제 요청 ' : ''}
                {when(item.createdAt, dateFormat)}{item.amount != null && ' · ' + won(item.amount)}</small>
        </button></li>)}</ul>;
}

export function AdminOperations({ onDenied, dateFormat, OrderDetail, initialFilter = null }) {
    const [snapshot, setSnapshot] = useState(null);
    const [filter, setFilter] = useState(initialFilter);
    const [offset, setOffset] = useState(0);
    const [items, setItems] = useState(null);
    const [detail, open] = useState(null);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');
    const [working, setWorking] = useState(false);
    const heading = useRef(null);
    const read = useRef(null);
    const mutation = useRef(null);
    const cancel = useCallback(() => { read.current?.abort(); read.current = null; }, []);
    const load = useCallback(async () => {
        if (read.current || mutation.current) return;
        const controller = new AbortController();
        read.current = controller;
        const { signal } = controller;
        try {
            const path = 'admin/operations';
            // Keep the session check alive without fetching private details again
            // or replacing a draft while an order or inquiry is open.
            if (detail) {
                await api(path, { signal, readResponse: false });
                return;
            }
            const [summary, list] = await Promise.all([
                api(path, { signal }), filter && api(path, { body: { filter, offset }, signal }),
            ]);
            if (!signal.aborted) {
                setSnapshot(summary);
                setItems(list?.items ?? null);
                setError('');
            }
        } catch (e) {
            if (!signal.aborted && !onDenied(e)) setError('운영 현황을 갱신하지 못했습니다. 다시 확인해 주세요.');
        } finally {
            if (read.current === controller) read.current = null;
        }
    }, [onDenied, filter, offset, detail]);
    useVisibleRefresh(load, cancel, 30000);
    useEffect(() => { if (!detail) load(); return cancel; }, [load, cancel, detail]);
    useEffect(() => () => mutation.current?.abort(), []);
    useLayoutEffect(() => { if (!detail) heading.current?.focus(); }, [filter, offset, detail]);
    const update = useCallback(() => setNotice('처리 내용을 저장했습니다.'), []);
    function select(next, start = 0) {
        if (mutation.current) return;
        cancel();
        setItems(null); setFilter(next); setOffset(start); setNotice('');
    }
    async function command(body) {
        if (mutation.current) return;
        cancel();
        const controller = new AbortController();
        mutation.current = controller;
        setWorking(true); setNotice('');
        try {
            await api('admin/sms', { body, signal: controller.signal });
            if (!controller.signal.aborted) setNotice(body.action === 'check' ? '결과 대조를 요청했습니다.' :
                body.action === 'retry' ? '재시도를 요청했습니다.' : '발송 설정을 변경했습니다.');
        } catch (e) {
            if (!controller.signal.aborted && !onDenied(e)) setNotice('요청 결과를 확인할 수 없어 최신 상태를 다시 조회합니다.');
        } finally {
            mutation.current = null;
            if (!controller.signal.aborted) { setWorking(false); load(); }
        }
    }

    if (detail) {
        const Detail = detail.type === 'order' ? OrderDetail : InquiryDetail;
        return <Detail id={detail.id} onDenied={onDenied} onUpdate={update} onBack={() => open(null)} dateFormat={dateFormat} />;
    }
    const count = snapshot?.counts[filter] || 0;
    return <div className="admin-operations">
        <div className="admin-panel-heading">
            <h2 ref={heading} tabIndex={-1}>{filter ? labels[filter] : '운영 현황'}{filter && snapshot && ' ' + number(count) + '건'}</h2>
            {filter && <button type="button" className="text-button" disabled={working} onClick={() => select(null)}>현황으로</button>}
            <button type="button" className="text-button" disabled={working} onClick={load}>새로고침</button>
        </div>
        {snapshot && <p className="ops-time">{when(snapshot.asOf, dateFormat)} 기준 · 한국 시간{snapshot.system.local && ' · 로컬 테스트'}</p>}
        {error && <p role="alert" className="error">{error}</p>}
        {notice && <p role="status" className="admin-notice">{notice}</p>}
        {!error && (!snapshot || (filter && !items)) && <p role="status">운영 현황을 확인하고 있습니다…</p>}
        {snapshot && !filter && <Dashboard stale={Boolean(error)} snapshot={snapshot} select={select} dateFormat={dateFormat} command={command} working={working} />}
        {snapshot && filter && items && <>
            {attention[filter] && <p className="ops-time">{attention[filter].hint}</p>}
            <List items={items} open={open} dateFormat={dateFormat} command={command} working={working} local={snapshot.system.local} />
            {(offset > 0 || count > pageSize) && <div className="admin-panel-heading">
                <button type="button" className="text-button" disabled={working || !offset} onClick={() => select(filter, offset - pageSize)}>이전</button>
                <span>{offset / pageSize + 1}페이지</span>
                <button type="button" className="text-button" disabled={working || offset + pageSize >= count} onClick={() => select(filter, offset + pageSize)}>다음</button>
            </div>}
        </>}
    </div>;
}
