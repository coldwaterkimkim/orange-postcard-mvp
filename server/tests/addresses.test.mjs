import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './helpers.mjs';

const sample = { postcode: '00000', baseAddress: '가상시 합성로 1', detailAddress: '모형 일호' };

test('only a paid owner gets a persistent link restricted to that order’s address', async t => {
    const app = await fixture(t);
    const receiverName = '모의수신인';
    const buyer = await app.create({ receiverName });
    const other = await app.create();
    assert.equal((await app.call('/api/address', { token: buyer.ownerToken })).status, 409);
    assert.equal((await app.call('/api/address', { token: buyer.ownerToken, body: sample })).status, 409);
    assert.equal((await app.call('/api/address')).status, 401);
    const pending = (await app.call('/api/order', { token: buyer.ownerToken })).body;
    assert.equal(pending.shareToken, undefined);
    assert.equal(pending.receiverName, undefined);
    assert.equal(pending.senderName, undefined);
    await app.pay(buyer.ownerToken, 'approve');
    const paid = (await app.call('/api/order', { token: buyer.ownerToken })).body;
    assert.equal(paid.receiverName, receiverName);
    const { shareToken } = paid;
    assert.match(shareToken, /^[0-9a-f]{64}$/);
    assert.notEqual(shareToken, buyer.ownerToken);
    assert.equal((await app.call('/api/order', { token: shareToken })).status, 404);
    assert.equal((await app.pay(shareToken, 'approve')).status, 404);
    assert.equal((await app.call('/api/address', { token: shareToken, body: { ...sample, orderId: other.orderId } })).status, 400);
    assert.deepEqual((await app.call('/api/address', { token: buyer.ownerToken })).body, { registered: false, senderName: '보낸분' });
    for (const path of ['/api/address', '/api/gift-address']) {
        assert.deepEqual(await app.call(path, { token: shareToken }), { status: 200, body: { registered: false, senderName: '보낸분' } });
    }
    await app.stop();
    await app.boot();
    assert.equal((await app.call('/api/order', { token: buyer.ownerToken })).body.shareToken, shareToken);
    assert.deepEqual((await app.call('/api/address', { token: shareToken, body: sample })).body, { registered: true });
    const updated = (await app.call('/api/order', { token: buyer.ownerToken })).body;
    assert.equal(updated.addressRegistered, true);
    assert.equal(updated.receiverName, receiverName);
    for (const path of ['/api/address', '/api/gift-address']) {
        assert.deepEqual(await app.call(path, { token: shareToken }), { status: 200, body: { registered: true } });
    }
    assert.deepEqual((await app.call('/api/address', { token: buyer.ownerToken })).body, { registered: true });
    await app.pay(other.ownerToken, 'approve');
    assert.deepEqual((await app.call('/api/address', { token: other.ownerToken })).body, { registered: false, senderName: '보낸분' });
});

test('simultaneous owner and shared submissions save only the first address and never return it', async t => {
    const app = await fixture(t);
    const { ownerToken } = await app.create();
    await app.pay(ownerToken, 'approve');
    const { shareToken } = (await app.call('/api/order', { token: ownerToken })).body;
    for (const invalid of [{ postcode: '1234' }, { baseAddress: '' }, { detailAddress: null }]) {
        assert.equal((await app.call('/api/address', { token: shareToken, body: { ...sample, ...invalid } })).status, 400);
    }
    const competing = [sample, { ...sample, detailAddress: '모형 이호' }];
    const attempts = await Promise.all(competing.map((body, i) => app.call('/api/address', { token: [ownerToken, shareToken][i], body })));
    for (const result of attempts) assert.deepEqual(result, { status: 200, body: { registered: true } });
    await app.call('/api/address', { token: shareToken, body: { ...sample, detailAddress: '나중 입력' } });
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        const stored = db.prepare('SELECT detailAddress FROM addresses').all();
        assert.equal(stored.length, 1);
        assert.ok(competing.some(value => value.detailAddress === stored[0].detailAddress));
    } finally { db.close(); }
    const state = (await app.call('/api/order', { token: ownerToken })).body;
    assert.deepEqual(Object.keys(state).sort(), ['addressRegistered', 'amount', 'fulfillmentStatus', 'orderId', 'postcardNumber', 'receiverName', 'senderName', 'shareToken', 'status']);
    assert.match(state.postcardNumber.day, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(state.postcardNumber.sequence, 1);
    assert.equal(state.addressRegistered, true);
});

test('existing paid orders gain address access when upgrading a stage-one database', async t => {
    const app = await fixture(t);
    const { ownerToken } = await app.create();
    await app.pay(ownerToken, 'approve');
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try { db.exec('DROP TABLE addresses; DROP TABLE address_links'); } finally { db.close(); }
    await app.boot();
    const { shareToken } = (await app.call('/api/order', { token: ownerToken })).body;
    assert.deepEqual((await app.call('/api/address', { token: shareToken })).body, { registered: false, senderName: '보낸분' });
});

test('postcode helper uses its own origin for localhost and LAN and serves two public files', async t => {
    const app = await fixture(t, { host: '0.0.0.0' });
    const framePath = '/build/mock-postcode.html';
    const scriptPath = '/build/mock-postcode.js';
    const html = '<html><head><script src="' + scriptPath + '"></script></head></html>';
    await mkdir(join(app.dist, 'build'));
    await writeFile(join(app.dist, framePath), html);
    await writeFile(join(app.dist, scriptPath), '// synthetic helper');
    for (const route of ['complete', 'address', 'pay']) {
        await mkdir(join(app.dist, route));
        await writeFile(join(app.dist, route, 'index.html'), '<html><head></head></html>');
    }
    const parentOrigins = [app.origin, 'http://localhost:' + app.port];
    if (app.lan) parentOrigins.push(app.lan);
    for (const parentOrigin of parentOrigins) {
        for (const route of ['complete', 'address', 'pay']) {
            const response = await fetch(parentOrigin + '/' + route + '/');
            assert.equal(response.status, 200);
            const parentHtml = await response.text();
            const helperOrigin = JSON.parse(parentHtml.match(/window\.__POSTCARD_POSTCODE_ORIGIN__=("[^"]+");/)[1]);
            assert.equal(new URL(helperOrigin).hostname, new URL(parentOrigin).hostname);
            assert.notEqual(new URL(helperOrigin).port, new URL(parentOrigin).port);
            const policy = response.headers.get('content-security-policy');
            assert.equal(policy.includes('frame-src ' + helperOrigin + framePath), route !== 'pay');
            assert.ok(!policy.includes('kakao'));
            assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
            if (route !== 'address') continue;

            const helper = await fetch(helperOrigin + framePath);
            assert.equal(helper.status, 200);
            assert.equal(await helper.text(), html);
            assert.equal(helper.headers.get('referrer-policy'), 'no-referrer');
            const helperPolicy = helper.headers.get('content-security-policy');
            assert.ok(helperPolicy.includes('frame-ancestors ' + parentOrigin));
            assert.ok(helperPolicy.includes('sandbox allow-scripts allow-same-origin allow-forms'));
            assert.ok(helperPolicy.includes('https://t1.kakaocdn.net'));
            assert.ok(helperPolicy.includes('https://postcode.map.kakao.com'));
            assert.ok(helperPolicy.includes("connect-src 'none'"));
            const script = await fetch(helperOrigin + scriptPath);
            assert.equal(script.status, 200);
            assert.equal(script.headers.get('access-control-allow-origin'), null);
            for (const path of ['/write/index.html', '/api/order', '/api/orders', '/api/address', '/api/inbox', '/build/write.js']) {
                assert.equal((await fetch(helperOrigin + path)).status, 404);
            }
            assert.equal((await fetch(helperOrigin + framePath, { method: 'POST' })).status, 405);
            assert.equal((await fetch(parentOrigin + '/api/order', { headers: { Origin: helperOrigin } })).status, 403);
            assert.equal((await fetch(parentOrigin + framePath)).status, 404);
            assert.equal((await fetch(parentOrigin + scriptPath)).status, 404);
            assert.equal((await fetch(parentOrigin + '/build//mock-postcode.js')).status, 404);
        }
    }
});

test('stopping the order server closes both listeners', async t => {
    const app = await fixture(t);
    const parentOrigin = app.origin;
    const page = await (await fetch(parentOrigin + '/write/')).text();
    const helperOrigin = JSON.parse(page.match(/window\.__POSTCARD_POSTCODE_ORIGIN__=("[^"]+");/)[1]);
    await app.stop();
    for (const origin of [parentOrigin, helperOrigin]) {
        await assert.rejects(fetch(origin), error => error.cause?.code === 'ECONNREFUSED' ||
            error.cause?.code === 'UND_ERR_SOCKET' || error.cause?.code === 'ECONNRESET');
    }
});
