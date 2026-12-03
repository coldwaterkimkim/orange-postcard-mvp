import { api, orderPath } from './client.js';
import { forgetPendingOrder, isPendingOrderKey, pendingOrderTokens } from './pending-orders.js';

function startPendingOrders(nav) {
    const verified = new Map();
    let request;
    let timer;
    let rendered = '';

    function link(token, label) {
        const a = document.createElement('a');
        a.href = orderPath('complete', token);
        a.textContent = label;
        return a;
    }

    function render(tokens) {
        const orders = tokens.filter(token => verified.has(token));
        const signature = orders.join(',');
        if (signature === rendered) return;
        rendered = signature;
        const wasOpen = nav.querySelector('details')?.open;
        nav.replaceChildren();
        nav.hidden = !orders.length;
        const label = '내 엽서 이어서 보기';
        if (orders.length === 1) nav.append(link(orders[0], label));
        if (orders.length > 1) {
            const disclosure = document.createElement('details');
            const summary = document.createElement('summary');
            summary.textContent = label + ' · ' + orders.length + '건';
            const list = document.createElement('ul');
            for (const token of orders) {
                const item = document.createElement('li');
                item.append(link(token, '주문번호 끝 ' + verified.get(token).slice(-8)));
                list.append(item);
            }
            disclosure.open = Boolean(wasOpen);
            disclosure.append(summary, list);
            nav.append(disclosure);
        }
    }

    function pause() {
        clearTimeout(timer);
        request?.abort();
    }

    async function refresh() {
        pause();
        if (document.hidden) return;
        const tokens = pendingOrderTokens();
        for (const token of verified.keys()) if (!tokens.includes(token)) verified.delete(token);
        render(tokens);
        if (!tokens.length) return;

        const current = new AbortController();
        request = current;
        await Promise.all(tokens.map(async token => {
            try {
                const order = await api('order', { token, signal: current.signal });
                if (current.signal.aborted) return;
                if (order.status === 'paid' && order.addressRegistered === false && typeof order.orderId === 'string') {
                    verified.set(token, order.orderId);
                } else if (order.addressRegistered === true || ['pending', 'processing', 'failed', 'cancelled'].includes(order.status)) {
                    verified.delete(token);
                    forgetPendingOrder(token);
                }
            } catch (error) {
                if (current.signal.aborted) return;
                if ([401, 404, 410].includes(error.status)) {
                    verified.delete(token);
                    forgetPendingOrder(token);
                }
                // Keep the local record after a connection failure so the next check can recover.
            }
        }));
        if (current.signal.aborted) return;
        const remaining = pendingOrderTokens();
        render(remaining);
        if (remaining.length && !document.hidden) timer = setTimeout(refresh, 4000);
    }

    window.addEventListener('storage', event => {
        if (event.key === null || isPendingOrderKey(event.key)) refresh();
    });
    window.addEventListener('online', refresh);
    window.addEventListener('pagehide', () => {
        pause();
        verified.clear();
        render([]);
    });
    window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
    document.addEventListener('visibilitychange', refresh);
    refresh();
}

if (window.__POSTCARD_MOCK__ === true) startPendingOrders(document.getElementById('pending-orders'));
