import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './client.js';
import { legacyShipment } from './fulfillment.js';
import { orderNumberLabel } from './order-label.mjs';
import { useRefreshPace, useVisibleRefresh } from './visible-refresh.js';
import { ShipConfirmation, ShippingHistory } from './admin-shipping.jsx';
import { AddressActions } from './admin-address.jsx';
import { AdminContacts } from './admin-contacts.jsx';
import { AdminOperations } from './admin-operations.jsx';
import { AdminInquiries } from './admin-inquiries.jsx';
import { TestOrderEntry, TestOrderPanel } from './admin-test-orders.jsx';

const localTools = typeof __POSTCARD_INCLUDE_INBOX__ === 'undefined' || __POSTCARD_INCLUDE_INBOX__
    ? { TestOrderEntry, TestOrderPanel } : null;

const filters = [
    ['ready_to_produce', '제작할 엽서'],
    ['ready_to_ship', '발송할 엽서'],
    ['shipped', '배송 중'],
    ['delivered', '도착 완료'],
    ['awaiting_address', '주소 대기'],
    ['held', '처리 보류'],
    ['unpaid', '미결제'],
    ['all', '전체 주문'],
];
const stages = {
    awaiting_address: '주소 대기', ready_to_produce: '제작 대기',
    ready_to_ship: '발송 대기', shipped: '배송 중', delivered: '도착 완료',
    pending: '결제 대기', processing: '결제 확인 중', failed: '결제 실패', cancelled: '결제 취소',
};
const actions = {
    ready_to_produce: { endpoint: 'produce', label: '제작 완료' },
    ready_to_ship: { endpoint: 'ship', label: '발송 등록' },
};
const dateFormat = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function stageName(order) {
    if (order.onHold) return '처리 보류';
    if (legacyShipment(order)) return '발송 완료';
    if (order.fulfillmentStatus === 'ready_to_produce') {
        if (order.rework === 'envelope') return '봉투 교체';
        if (order.rework === 'remake') return '재제작';
    }
    return stages[order.fulfillmentStatus] || stages[order.status] || '상태 확인 필요';
}
const stageTimeFields = {
    awaiting_address: 'paidAt', ready_to_produce: 'readyAt',
    ready_to_ship: 'producedAt', shipped: 'shippedAt', delivered: 'deliveredAt', pending: 'createdAt',
    processing: 'paymentUpdatedAt', failed: 'paymentUpdatedAt', cancelled: 'paymentUpdatedAt',
};
function StageTime({ order }) {
    const time = order[stageTimeFields[order.fulfillmentStatus || order.status]];
    return time ? <time dateTime={time}>{dateFormat.format(new Date(time))}</time> : '시각 미확인';
}

function Login({ onLogin, onDenied }) {
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const request = useRef(null);
    const field = useRef(null);
    useEffect(() => () => request.current?.abort(), []);

    async function submit(event) {
        event.preventDefault();
        if (!password || request.current) return;
        const current = new AbortController();
        request.current = current;
        setBusy(true); setError('');
        try {
            await api('admin/login', { body: { password }, signal: current.signal, readResponse: false });
            if (current.signal.aborted) return;
            setPassword('');
            await onLogin();
        } catch (e) {
            if (current.signal.aborted || (e.status === 403 && onDenied(e))) return;
            if (e.status === 401) {
                setError('관리자 비밀번호를 확인해 주세요.');
                field.current?.focus();
                field.current?.select();
            } else setError(e.status === 429 ? '잠시 후 다시 로그인해 주세요.' : e.message);
        } finally {
            if (!current.signal.aborted) setBusy(false);
            request.current = null;
        }
    }
    return <form className="admin-login" onSubmit={submit}>
        <h1>관리자 로그인</h1>
        <label htmlFor="admin-password">관리자 비밀번호</label>
        <input id="admin-password" ref={field} type="password" autoComplete="current-password"
            required value={password} onChange={e => { setPassword(e.target.value); setError(''); }}
            aria-describedby={error ? 'admin-login-error' : undefined} />
        {error && <p role="alert" id="admin-login-error" className="error">{error}</p>}
        <button type="submit" className="postcard-cta action" disabled={!password || busy}>{busy ? '로그인 중…' : '로그인'}</button>
    </form>;
}

function OrderDetail({ id, summary, onBack, onUpdate, onDenied }) {
    const [order, setOrder] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const request = useRef(null);
    const title = useRef(null);
    const path = 'admin/orders/' + encodeURIComponent(id);
    useLayoutEffect(() => { title.current?.focus(); }, []);

    const load = useCallback(async (action, background = false) => {
        if (request.current) return;
        const current = new AbortController();
        request.current = current;
        setBusy(true); setError(''); setNotice('');
        try {
            const { order: result } = await api(action ? path + '/' + action.endpoint : path, {
                signal: current.signal, body: action?.body,
            });
            if (current.signal.aborted) return;
            setOrder(result);
            if (action) {
                if (action.endpoint === 'produce') onBack();
                onUpdate(result);
                setNotice(({ produce: '제작 완료를 기록했어요.', ship: '발송을 등록했어요.',
                    'correct-tracking': '준등기 번호를 정정했어요.', deliver: '도착 완료로 등록했어요.',
                    incident: '처리 이력을 저장했어요.', hold: '처리를 보류했어요.',
                    resume: '보류를 해제했어요.', reissue: '기존 링크를 폐기하고 새 주소 입력 링크를 발급했어요.' })[action.endpoint]);
            }
        } catch (e) {
            if (current.signal.aborted || onDenied(e)) return;
            // A different admin may have completed the transition, or the response may have been lost.
            // Get the current detail before exposing another mutation.
            if (action) {
                try {
                    const { order: latest } = await api(path, { signal: current.signal });
                    if (current.signal.aborted) return;
                    if (action.endpoint === 'produce' && latest.fulfillmentStatus === 'ready_to_ship') onBack();
                    setOrder(latest); onUpdate(latest);
                    setNotice('현재 주문 상태를 다시 확인했어요.');
                    setError(e.message);
                    return;
                } catch (other) {
                    if (current.signal.aborted || onDenied(other)) return;
                }
            }
            if (!background) setOrder(null);
            setError(e.message);
        } finally {
            if (!current.signal.aborted) setBusy(false);
            if (request.current === current) request.current = null;
        }
    }, [path, onUpdate, onDenied, onBack]);

    useEffect(() => {
        load();
        return () => { request.current?.abort(); request.current = null; };
    }, [load]);

    // Refresh the private detail only after the compact list signals a change.
    const outdated = Boolean(order && summary &&
        (order.fulfillmentStatus !== summary.fulfillmentStatus || order.status !== summary.status ||
            order.addressRevision !== summary.addressRevision ||
            ('trackingNumber' in summary && order.trackingNumber !== summary.trackingNumber) ||
            ('lastTrackedAt' in summary && order.lastTrackedAt !== summary.lastTrackedAt)));
    useEffect(() => {
        if (outdated) load(null, true);
    }, [summary, outdated, load]);

    const action = order && !order.onHold && actions[order.fulfillmentStatus];
    function run(next) {
        if (['incident', 'correct-tracking', 'deliver'].includes(next.endpoint)) return load(next);
        return load({ ...next, body: { ...next.body, addressRevision: order.addressRevision ?? 0 } });
    }
    return <section className="admin-detail" aria-labelledby="admin-detail-title">
        <div className="admin-panel-heading">
            <h2 id="admin-detail-title" ref={title} tabIndex={-1}>주문 상세</h2>
            <button className="text-button" type="button" onClick={onBack}>목록으로</button>
        </div>
        {busy && !order && <p role="status">주문을 확인하고 있어요…</p>}
        {error && <p role="alert" className="error">{error}</p>}
        {!order && error && <button className="secondary" type="button" onClick={() => load()}>다시 확인하기</button>}
        {order && <>
            <div className="admin-detail-summary"><strong>{orderNumberLabel(order)}</strong><span>{stageName(order)}</span></div>
            <dl className="admin-facts">
                <dt>주문번호</dt><dd>{order.orderId}</dd>
                <AdminContacts path={path} order={order} onDenied={onDenied} />
                <dt>우편번호</dt><dd>{order.postcode || '미등록'}</dd>
                <dt>주소</dt><dd>{order.baseAddress || '미등록'}{order.detailAddress && <><br />{order.detailAddress}</>}</dd>
            </dl>
            <h3>엽서 본문</h3>
            <p className="admin-message">{order.message}</p>
            <dl className="admin-facts admin-times">
                {[['paidAt', '결제 완료'], ['readyAt', '주소 등록'], ['producedAt', '제작 완료'], ['shippedAt', '발송 등록'],
                    ['lastTrackedAt', '최근 배송조회'], ['deliveredAt', '도착 완료']]
                    .map(([key, label]) => order[key] && <React.Fragment key={key}>
                        <dt>{label}</dt><dd><time dateTime={order[key]}>{dateFormat.format(new Date(order[key]))}</time></dd>
                    </React.Fragment>)}
            </dl>
            {notice && <p role="status" className="admin-notice">{notice}</p>}
            {action?.endpoint === 'ship' && <ShipConfirmation key={'ship-' + (order.addressRevision ?? 0)} order={order} disabled={busy || outdated} run={run} />}
            {order.shippedAt && <ShippingHistory key={[order.trackingNumber, order.fulfillmentStatus, order.incidents?.length].join(':')} order={order}
                disabled={busy || outdated} run={run} dateFormat={dateFormat} />}
            {action?.endpoint === 'produce' && <button type="button" className="postcard-cta action" disabled={busy || outdated}
                onClick={() => run(action)}>{busy ? '처리 중…' : order.rework === 'envelope'
                    ? '봉투 교체 완료' : action.label}</button>}
            <AddressActions key={'address-' + (order.addressRevision ?? 0)} order={order} disabled={busy || outdated}
                run={run} dateFormat={dateFormat} />
        </>}
    </section>;
}

const initialQuery = { filter: 'ready_to_produce', search: '', page: 1 };

function OrderDesk({ queue, query, refreshing, reload, onUpdate, onDenied }) {
    const [filter, setFilter] = useState(query.current.filter);
    const [search, setSearch] = useState(query.current.search);
    const [id, setId] = useState(null);
    const opener = useRef(null);
    const selectedFilter = useRef(null);
    const { orders: visible, counts, page, total, pageSize, selected } = queue;
    const term = search.trim();
    const matches = queue.filter === filter && queue.search === term;
    const pages = Math.ceil(total / pageSize);
    const back = useCallback(() => {
        query.current.selectedId = null;
        setId(null);
        requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : selectedFilter.current)?.focus());
    }, [query]);
    useEffect(() => {
        if (term === query.current.search) return;
        const timer = setTimeout(() => reload(false, { filter, search: term, page: 1 }), 250);
        return () => clearTimeout(timer);
    }, [term, filter, reload, query]);
    useEffect(() => () => { query.current.selectedId = null; }, [query]);
    function show(next, number = 1) {
        setFilter(next);
        setId(null);
        reload(false, { filter: next, search: term, page: number });
    }

    return <div className={'admin-workspace' + (id ? ' has-detail' : '')}>
        <section className="admin-queue" aria-label="주문 목록">
            <div className="admin-filters" role="group" aria-label="주문 상태 필터">
                {filters.map(([key, label]) => <button type="button" key={key} aria-pressed={key === filter}
                    ref={key === filter ? selectedFilter : undefined} onClick={() => show(key)}>
                    {label} <span>{counts[key] || 0}</span>
                </button>)}
            </div>
            <label className="admin-search" htmlFor="admin-order-search">주문 검색
                <input type="search" maxLength={100} id="admin-order-search" placeholder="주문번호, 보내는 분, 받는 분" value={search}
                    onChange={e => { setSearch(e.target.value); query.current.selectedId = null; setId(null); }} />
            </label>
            <div className="admin-panel-heading">
                <h2>{matches ? '주문 ' + total + '건' : '주문 검색'}</h2>
                <button type="button" className="text-button" disabled={refreshing} onClick={() => reload()}>새로고침</button>
            </div>
            {!matches ? <p className="admin-empty" role="status">{refreshing || term !== query.current.search
                ? '주문을 찾고 있어요…' : '새로고침으로 다시 확인해 주세요.'}</p> : visible.length ? <ul className="admin-orders">
                {visible.map(order => <li key={order.orderId}>
                    <button type="button" aria-current={order.orderId === id ? 'true' : undefined}
                        onClick={e => { opener.current = e.currentTarget; query.current.selectedId = order.orderId; setId(order.orderId); }}>
                        <strong><span className="admin-sr">보내는 분 </span>{order.senderName || '미입력'} <span aria-hidden="true">→</span> <span className="admin-sr">받는 분 </span>{order.receiverName || '미입력'}</strong>
                        <span className="admin-order-state">{filter === 'all' && order.status === 'paid' && '결제 완료 · '}{stageName(order)}</span>
                        <span>{orderNumberLabel(order)}</span><span><StageTime order={order} /></span>
                        <small>주문번호 {order.orderId}</small>
                    </button>
                </li>)}
            </ul> : <p className="admin-empty">{term ? '검색 결과가 없어요.' : '이 상태의 주문이 없어요.'}</p>}
            {matches && pages > 1 && <nav className="admin-pagination" aria-label="주문 페이지">
                <button type="button" className="text-button" disabled={refreshing || page <= 1}
                    onClick={() => show(filter, page - 1)}>이전</button>
                <span aria-live="polite">{page} / {pages}</span>
                <button type="button" className="text-button" disabled={refreshing || page >= pages}
                    onClick={() => show(filter, page + 1)}>다음</button>
            </nav>}
        </section>
        {id && <OrderDetail key={id} id={id} summary={selected?.orderId === id ? selected : visible.find(row => row.orderId === id)}
            onBack={back} onUpdate={onUpdate} onDenied={onDenied} />}
    </div>;
}

const defaultEntry = { tab: 'orders' };
const alertEntries = new Map([
    ['operations', { tab: 'operations' }],
    ['inquiries', { tab: 'inquiries' }],
    ...['payment_review', 'ship_late', 'produce', 'today'].map(filter =>
        ['operations/' + filter, { tab: 'operations', filter }]),
]);

export function Admin({ token }) {
    const sample = localTools && window.__POSTCARD_SANDBOX__ && /^test-order=([a-f0-9-]{36})$/.exec(token);
    return sample ? <localTools.TestOrderEntry id={sample[1]} /> : <AdminDesk entry={alertEntries.get(token) ?? defaultEntry} />;
}

function AdminDesk({ entry }) {
    const [screen, setScreen] = useState('checking');
    const [view, setView] = useState(entry);
    const { tab } = view;
    const [queue, setQueue] = useState(null);
    const query = useRef({ ...initialQuery });
    const [delay, observe] = useRefreshPace();
    const [error, setError] = useState('');
    const [refreshing, setRefreshing] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const read = useRef(null);
    const logoutRequest = useRef(null);

    const endSession = useCallback(next => {
        read.current?.abort();
        read.current = null;
        query.current = { ...initialQuery };
        observe(null);
        setScreen(next); setQueue(null); setView(entry); setError(''); setRefreshing(false);
    }, [observe, entry]);

    const onDenied = useCallback(e => {
        if (e.status !== 401 && e.status !== 403) return false;
        endSession(e.status === 401 ? 'login' : 'blocked');
        return true;
    }, [endSession]);

    const reload = useCallback(async (background = false, nextQuery) => {
        if (logoutRequest.current || (background === true && (read.current || document.hidden))) return;
        read.current?.abort();
        if (nextQuery) query.current = nextQuery;
        const current = new AbortController();
        read.current = current;
        if (background !== true) setRefreshing(true);
        try {
            const result = await api('admin/orders/search', { body: query.current, signal: current.signal });
            if (current.signal.aborted) return;
            query.current.page = result.page;
            if (observe(result) || background !== true) {
                setQueue({ ...result, filter: query.current.filter, search: query.current.search });
            }
            setScreen('signed-in'); setError('');
        } catch (e) {
            if (current.signal.aborted || onDenied(e)) return;
            setError(e.message);
            setScreen(previous => previous === 'signed-in' ? previous : 'error');
        } finally {
            if (read.current === current) { read.current = null; setRefreshing(false); }
        }
    }, [onDenied, observe]);

    useEffect(() => {
        reload();
        return () => { read.current?.abort(); logoutRequest.current?.abort(); read.current = null; };
    }, [reload]);

    const cancelRead = useCallback(() => {
        read.current?.abort();
        read.current = null;
        setRefreshing(false);
    }, []);
    useVisibleRefresh(reload, cancelRead, delay, screen === 'signed-in' && tab === 'orders');

    const updateOrder = useCallback(order => {
        observe(null);
        setQueue(previous => {
            const updated = { orderId: order.orderId, addressRevision: order.addressRevision, onHold: order.onHold,
                rework: order.rework, status: order.status, fulfillmentStatus: order.fulfillmentStatus,
                readyAt: order.readyAt, producedAt: order.producedAt, shippedAt: order.shippedAt,
                trackingNumber: order.trackingNumber, deliveredAt: order.deliveredAt, lastTrackedAt: order.lastTrackedAt };
            return { ...previous, selected: updated,
                orders: previous.orders.map(row => row.orderId === order.orderId ? { ...row, ...updated } : row) };
        });
        reload();
    }, [reload, observe]);

    async function logout() {
        if (logoutRequest.current) return;
        read.current?.abort();
        const current = new AbortController();
        logoutRequest.current = current;
        setLoggingOut(true);
        try {
            await api('admin/logout', { body: {}, signal: current.signal, readResponse: false });
            if (!current.signal.aborted) endSession('login');
        } catch (e) {
            if (!current.signal.aborted && !onDenied(e)) setError('로그아웃하지 못했어요. 다시 시도해 주세요.');
        } finally {
            logoutRequest.current = null;
            if (!current.signal.aborted) setLoggingOut(false);
        }
    }

    if (screen === 'login') return <article className="admin-page"><Login onLogin={reload} onDenied={onDenied} /></article>;
    if (screen === 'blocked') return <article className="admin-page"><h1>관리자</h1><p role="alert">서버를 실행한 Mac의 localhost에서 열어 주세요.</p></article>;
    if (screen !== 'signed-in') return <article className="admin-page"><h1>관리자</h1>
        {error ? <><p className="error" role="alert">{error}</p><button className="secondary" type="button" onClick={reload}>다시 확인하기</button></>
            : <p role="status">로그인 상태를 확인하고 있어요…</p>}
    </article>;

    const tabs = [['orders', '주문 관리'], ['inquiries', '문의 관리'], ['operations', '운영 현황']];
    function changeTab(event, index) {
        const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length,
            ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        setView({ tab: tabs[next][0] });
        document.getElementById('admin-tab-' + tabs[next][0])?.focus();
    }
    return <article className="admin-page">
        <header className="admin-header"><h1>관리자</h1>
            <button type="button" className="text-button" onClick={logout} disabled={loggingOut}>로그아웃</button>
        </header>
        <div className="admin-tabs" role="tablist" aria-label="관리 메뉴">{tabs.map(([key, name], index) =>
            <button key={key} id={'admin-tab-' + key} role="tab" type="button" aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
                aria-controls={'admin-panel-' + key} onClick={() => setView({ tab: key })} onKeyDown={e => changeTab(e, index)}>{name}</button>)}</div>
        {error && <p role="alert" className="error">{error}</p>}
        <section id="admin-panel-orders" role="tabpanel" aria-labelledby="admin-tab-orders" hidden={tab !== 'orders'}>
            {tab === 'orders' && !window.__POSTCARD_SANDBOX__ && (localTools && window.__POSTCARD_LOCAL_ADMIN__
                ? <localTools.TestOrderPanel onDenied={onDenied} />
                : <p className="admin-tests-note">테스트 주문은 로컬 관리자에서만 만들 수 있어요.</p>)}
            {tab === 'orders' && <OrderDesk queue={queue} query={query} refreshing={refreshing} reload={reload} onUpdate={updateOrder} onDenied={onDenied} />}
        </section>
        <section id="admin-panel-operations" role="tabpanel" aria-labelledby="admin-tab-operations" hidden={tab !== 'operations'}>
            {tab === 'operations' && <AdminOperations initialFilter={view.filter} onDenied={onDenied} dateFormat={dateFormat} OrderDetail={OrderDetail} />}
        </section>
        <section id="admin-panel-inquiries" role="tabpanel" aria-labelledby="admin-tab-inquiries" hidden={tab !== 'inquiries'}>
            {tab === 'inquiries' && <AdminInquiries onDenied={onDenied} dateFormat={dateFormat} />}
        </section>
    </article>;
}
