import React, { useEffect, useRef, useState } from 'react';
import { api, orderPath } from './client.js';

const stages = [
    ['awaiting_address', '결제 완료 · 주소 대기'],
    ['ready_to_produce', '주소 등록 · 제작 대기'],
    ['ready_to_ship', '제작 완료 · 발송 대기'],
    ['shipped', '배송 중'],
    ['delivered', '도착 완료'],
    ['failed', '결제 실패'],
    ['cancelled', '결제 취소'],
];

// This component runs on the disposable loopback origin, never on the parent admin page.
export function TestOrderEntry({ id }) {
    const [error, setError] = useState('');
    useEffect(() => {
        const request = new AbortController();
        async function enter() {
            try {
                const { ownerToken, status } = await api('test-orders/' + id, { signal: request.signal });
                if (request.signal.aborted) return;
                if (!/^[a-f0-9]{64}$/.test(ownerToken)) throw new Error();
                sessionStorage.setItem('postcard.mock.order-access', ownerToken);
                location.replace(status === 'paid' ? '/complete/' : '/pay/');
            } catch (e) {
                if (!request.signal.aborted) setError(e.status === 401 ? '관리자 로그인이 필요해요.' :
                    '테스트 주문을 열지 못했어요. 테스트 설정에서 새 주문을 만들어 주세요.');
            }
        }
        enter();
        return () => request.abort();
    }, [id]);
    return error ? <p role="alert">{error}</p> : <p role="status">테스트 주문을 열고 있어요…</p>;
}

export function TestOrderPanel({ onDenied }) {
    const [expanded, setExpanded] = useState(location.hash === '#test-orders');
    const [stage, setStage] = useState(stages[0][0]);
    const [result, setResult] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [confirming, setConfirming] = useState(false);
    const request = useRef(null);
    useEffect(() => () => request.current?.abort(), []);

    async function run(action) {
        if (request.current) return;
        const current = new AbortController();
        request.current = current;
        setBusy(true); setError('');
        try {
            const create = action === 'create';
            const response = await api('admin/test-orders' + (create ? '' : '/' + action), {
                body: create ? { stage } : {}, signal: current.signal,
            });
            if (current.signal.aborted) return;
            if (action === 'open') {
                location.assign(response.origin + '/write/?fresh=1');
                return;
            }
            setResult(response);
            setConfirming(false);
        } catch (e) {
            if (!current.signal.aborted && !onDenied(e)) setError(e.message);
        } finally {
            if (!current.signal.aborted) setBusy(false);
            request.current = null;
        }
    }

    return <section className="admin-tests" id="test-orders" aria-label="로컬 테스트 주문">
        <button type="button" className="admin-tests-toggle" aria-expanded={expanded} aria-controls="test-orders-panel"
            onClick={() => setExpanded(value => !value)}>
            <span>테스트 주문 만들기</span><span aria-hidden="true">{expanded ? '−' : '+'}</span>
        </button>
        <div hidden={!expanded} id="test-orders-panel">
            <p>이 Mac에서만 열려요. 실제 결제와 문자 발송은 없어요. 가상 정보만 입력해 주세요.</p>
            <button type="button" className="secondary" disabled={busy} onClick={() => run('open')}>처음부터 주문하기</button>
            <fieldset disabled={busy}>
                <legend>또는 원하는 단계에서 시작</legend>
                <div className="admin-tests-options">
                    {stages.map(([value, label]) => <label key={value}>
                        <input type="radio" name="test-stage" checked={stage === value} value={value}
                            onChange={() => { setStage(value); setConfirming(false); }} />{label}
                    </label>)}
                </div>
            </fieldset>
            <button type="button" className="postcard-cta action" disabled={busy} onClick={() => run('create')}>테스트 주문 생성</button>
            {error && <p role="alert" className="error">{error}</p>}
            {result?.ok && <p role="status">테스트 주문과 문자함을 초기화했어요.</p>}
            {result?.orderId && <div className="admin-tests-ready">
                <p role="status"><strong>{stages.find(([value]) => value === result.stage)?.[1]}</strong> · 주문번호 끝 {result.orderId.slice(-8)}</p>
                <p>보내는 분 · 테스트발신 <span>010-0000-0000</span></p>
                <nav aria-label="테스트 화면 열기">
                    <a target="_blank" rel="noopener" href={result.origin + '/admin/#test-order=' + result.orderId}>주문 열기</a>
                    {result.shareToken && <>
                        <a target="_blank" rel="noopener" href={result.origin + orderPath('address', result.shareToken)}>엽서 공유 화면</a>
                        <a target="_blank" rel="noopener" href={result.origin + orderPath('gift-address', result.shareToken)}>선물 공유 화면</a>
                    </>}
                    <a target="_blank" rel="noopener" href={result.origin + '/admin/'}>테스트 주문 관리</a>
                    <a target="_blank" rel="noopener" href={result.origin + '/inbox/'}>개발 문자함</a>
                </nav>
            </div>}
            {confirming ? <div className="admin-tests-confirm">
                <p>이 Mac의 테스트 주문, 문의, 문자함을 모두 비울까요? 열어 둔 테스트 링크도 만료돼요.</p>
                <button type="button" className="text-button" disabled={busy} onClick={() => setConfirming(false)}>취소</button>
                <button type="button" className="text-button" disabled={busy} onClick={() => run('reset')}>모두 초기화</button>
            </div> : <button type="button" className="text-button" disabled={busy}
                onClick={() => setConfirming(true)}>테스트 주문 초기화</button>}
        </div>
    </section>;
}
