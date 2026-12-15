import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { networkPolicy } from '../network.mjs';
import { fixture } from './helpers.mjs';

const address = { postcode: '00000', baseAddress: '가상시 시험로 10', detailAddress: '테스트동' };
const inbox = async app => (await app.call('/api/inbox')).body.messages;

test('paid and address confirmations persist exactly once; failed and cancelled attempts have no mail', async t => {
    const app = await fixture(t, { smsFrom: '01000001111' });
    const order = await app.create({ senderPhone: '01000002222', receiverPhone: '01000003333' });
    await app.pay(order.ownerToken, 'fail');
    await app.pay(order.ownerToken, 'cancel');
    assert.deepEqual(await inbox(app), []);
    await Promise.all([app.pay(order.ownerToken, 'approve'), app.pay(order.ownerToken, 'approve')]);
    const { shareToken } = (await app.call('/api/order', { token: order.ownerToken })).body;
    await Promise.all([shareToken, order.ownerToken].map(token => app.call('/api/address', { token, body: address })));
    const before = await inbox(app);
    assert.deepEqual(before.map(message => message.type), ['address', 'paid']);
    for (const message of before) {
        const keys = ['createdAt', 'id', 'linkLabel', 'orderId', 'link', 'phone', 'text', 'type'];
        if (message.type === 'paid') {
            keys.push('fromPhone');
            assert.equal(message.fromPhone, '01000001111');
            assert.match(message.link, /^\/my-postcards\/#r=[a-f0-9]{64}$/);
            assert.ok(!message.link.includes(shareToken));
        }
        assert.deepEqual(Object.keys(message).sort(), keys.sort());
        assert.equal(message.phone, '01000002222');
        assert.ok(!message.text.includes(address.baseAddress));
        assert.equal(message.linkLabel, '내 엽서 확인하기');
        assert.equal(message.text, message.type === 'paid'
            ? '[오렌지포스트카드] 엽서 1장(3,900원) 결제가 완료되었습니다.\n받는 분의 주소를 입력하거나 주소 입력 링크를 공유해 주세요.'
            : '[오렌지포스트카드] 받는 분의 주소가 등록되었습니다.');
        assert.ok(!message.link.includes(order.ownerToken));
        assert.equal(message.orderId, order.orderId);
        assert.ok(Number.isFinite(Date.parse(message.createdAt)));
    }
    await app.stop();
    await app.boot();
    assert.deepEqual(await inbox(app), before);
});

test('delayed settlement records one event on the timer and one event per recovered order', async t => {
    const options = { smsFrom: '01000001111' };
    const app = await fixture(t, options);
    const first = await app.create();
    await app.pay(first.ownerToken, 'delay');
    await app.pay(first.ownerToken, 'delay');
    assert.deepEqual(await inbox(app), []);
    await wait(2200);
    // Inspect SQLite first to verify the timer committed in the absence of HTTP polling.
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inbox_messages WHERE type='paid'").get().n, 1);
    } finally { db.close(); }
    const second = await app.create();
    await app.pay(second.ownerToken, 'delay');
    await app.stop();
    await wait(2100);
    options.smsFrom = '01000002222';
    await app.boot();
    await app.pay(first.ownerToken, 'approve');
    await app.pay(second.ownerToken, 'approve');
    const rows = await inbox(app);
    assert.deepEqual(rows.map(row => row.orderId), [second.orderId, first.orderId]);
    assert.deepEqual(rows.map(row => row.fromPhone), ['01000002222', '01000001111']);
    assert.ok(rows.every(row => row.type === 'paid'));
});

test('preview eligibility follows payment and address registration, even for a previously recorded reminder', async t => {
    const app = await fixture(t);
    const order = await app.create();
    const preview = type => app.call('/api/inbox/preview', { body: { orderId: order.orderId, type } });
    for (const type of ['reminder', 'resend', 'shipped']) assert.equal((await preview(type)).status, 409);
    await app.pay(order.ownerToken, 'approve');
    assert.equal((await preview('paid')).status, 400);
    assert.equal((await preview('shipped')).status, 409);
    assert.deepEqual(await preview('reminder'), { status: 200, body: { created: true } });
    const { analyticsKey, shareKey } = (await app.call('/api/order', { token: order.ownerToken })).body;
    assert.deepEqual((await app.call('/api/address', { token: order.ownerToken })).body,
        { registered: false, senderName: '보낸분', analyticsKey, shareKey });
    await app.call('/api/address', { token: order.ownerToken, body: address });
    assert.equal((await preview('reminder')).status, 409);
    assert.deepEqual(await preview('resend'), { status: 200, body: { created: true } });
    assert.deepEqual(await preview('shipped'), { status: 200, body: { created: true } });
    const messages = await inbox(app);
    assert.deepEqual(messages.map(row => row.type), ['shipped', 'resend', 'address', 'reminder', 'paid']);
    assert.equal(messages[0].linkLabel, '배송 확인하기');
    assert.match(messages[0].text, /우편함에 도착하면 다시 안내/);
});

test('concurrent and restarted preview retries report whether a row was created', async t => {
    const app = await fixture(t);
    const order = await app.create();
    const preview = type => app.call('/api/inbox/preview', { body: { orderId: order.orderId, type } });
    await app.pay(order.ownerToken, 'approve');
    for (const type of ['reminder', 'resend', 'shipped']) {
        if (type === 'shipped') await app.call('/api/address', { token: order.ownerToken, body: address });
        const results = await Promise.all([preview(type), preview(type)]);
        for (const result of results) assert.equal(result.status, 200);
        assert.deepEqual(results.map(result => result.body.created).sort(), [false, true]);
    }
    const before = await inbox(app);
    await app.stop();
    await app.boot();
    for (const type of ['resend', 'shipped']) {
        assert.deepEqual(await preview(type), { status: 200, body: { created: false } });
    }
    assert.deepEqual(await inbox(app), before);
});

test('opening a pre-inbox database captures existing paid/address facts only once', async t => {
    const app = await fixture(t);
    const order = await app.create();
    await app.pay(order.ownerToken, 'approve');
    await app.call('/api/address', { token: order.ownerToken, body: address });
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try { db.exec('DROP TRIGGER inbox_on_paid; DROP TRIGGER inbox_on_address; DROP TABLE inbox_messages'); }
    finally { db.close(); }
    await app.boot();
    const before = await inbox(app);
    assert.deepEqual(before.map(message => message.type), ['address', 'paid']);
    await app.stop();
    await app.boot();
    assert.deepEqual(await inbox(app), before);
});

test('Mac inbox requires a loopback peer, local socket address and a loopback Host', async t => {
    const app = await fixture(t, { host: '0.0.0.0' });
    await mkdir(join(app.dist, 'inbox'));
    await writeFile(join(app.dist, 'inbox/index.html'), '<html><head></head></html>');
    assert.equal((await fetch(app.origin + '/inbox/')).status, 200);
    assert.equal((await app.call('/api/inbox')).status, 200);
    const policy = networkPolicy(app.port, '0.0.0.0');
    const loopback = '127.0.0.1';
    const lan = '192.168.0.100';
    for (const [remoteAddress, localAddress, allowed] of [[loopback, loopback, true], [lan, loopback, false],
        [loopback, lan, false], [lan, lan, false]]) {
        const result = policy.check({ headers: { host: new URL(app.origin).host, 'x-forwarded-for': loopback },
            socket: { remoteAddress, localAddress } });
        assert.equal(result.local, allowed);
    }
    if (app.lan) {
        const order = await app.create();
        const localHtml = await (await fetch(app.origin + '/write/')).text();
        assert.ok(localHtml.includes(JSON.stringify(app.lan)));
        const lanOrder = await app.call('/api/order', { token: order.ownerToken, origin: app.lan });
        assert.equal(lanOrder.body.orderId, order.orderId);
        for (const path of ['/inbox', '/inbox/', '/inbox/index.html', '/api/inbox', '/api/inbox/preview']) {
            const response = await fetch(app.lan + path, { headers: { 'X-Forwarded-For': loopback, 'X-Forwarded-Host': new URL(app.origin).host } });
            assert.equal(response.status, 403);
        }
        // Even a loopback Host sent to the LAN listening address cannot view the inbox.
        const code = await new Promise((resolve, reject) => {
            request(app.lan + '/api/inbox', { headers: { Host: new URL(app.origin).host } }, res => {
                res.resume(); resolve(res.statusCode);
            }).on('error', reject).end();
        });
        assert.equal(code, 403);
        t.diagnostic('Verified the LAN URL on this Mac.');
    }
});
