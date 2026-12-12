import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recipientMessage } from '../../mock/recipient-links.mjs';
import { recipientMetadata, shareTags } from '../../scripts/site-metadata.mjs';
import { start } from '../dev.mjs';
import { fixture } from './helpers.mjs';

const message = { title: '작은 <선물>', description: '모의 주문에만 보이는 한 줄이에요.' };
const address = { postcode: '00000', baseAddress: '가상시 시험로', detailAddress: '' };
const edit = (app, token, body = message, origin) => app.call('/api/order/gift-message', { token, body, origin });
const gift = (app, token) => app.call('/api/gift-address', { token });
const order = (app, token) => app.call('/api/order', { token });

async function paid(app) {
    const { ownerToken } = await app.create();
    await app.pay(ownerToken, 'approve');
    const state = (await order(app, ownerToken)).body;
    return { ownerToken, shareToken: state.shareToken, state };
}

test('recipient defaults personalize both styles while preserving legacy blank and honorific names', () => {
    for (const [page, item] of [['address', '엽서가'], ['gift-address', '선물이']]) {
        const generic = '보내고 싶은 ' + item + ' 있어요.';
        assert.equal(recipientMessage(page, '  ').title, generic);
        for (const name of ['보낸분', ' 보낸분님 ']) assert.equal(recipientMessage(page, name).title, '보낸분님이 ' + generic);
    }
});

test('confirming the default gift text leaves new orders uncustomized and resets only the selected order', async t => {
    const app = await fixture(t);
    const buyer = await paid(app);
    const other = await paid(app);
    const { title, description } = recipientMessage('gift-address', '보낸분');
    const defaults = { title, description };
    const otherText = { title, description: '이 주문에만 남길 설명' };
    await edit(app, other.ownerToken, otherText);
    async function confirmDefault() {
        assert.deepEqual(await edit(app, buyer.ownerToken, { title: ' ' + title, description: description + ' ' }),
            { status: 200, body: { giftMessage: defaults } });
        assert.deepEqual((await order(app, buyer.ownerToken)).body, buyer.state);
        assert.deepEqual((await gift(app, buyer.shareToken)).body, { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: false, senderName: '보낸분' });
    }
    await confirmDefault();
    const custom = { title: '이 주문의 맞춤 제목', description };
    await edit(app, buyer.ownerToken, custom);
    assert.deepEqual((await gift(app, buyer.shareToken)).body.giftMessage, custom);
    await confirmDefault();
    await edit(app, buyer.ownerToken, custom);
    await edit(app, buyer.ownerToken, { title: '보내고 싶은 선물이 있어요.', description: '깜짝 선물을 받을 주소를 입력해 주세요.' });
    assert.deepEqual((await order(app, buyer.ownerToken)).body, buyer.state);
    assert.deepEqual((await gift(app, other.shareToken)).body.giftMessage, otherText);
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        assert.deepEqual(db.prepare('SELECT orderId FROM gift_messages').all().map(row => row.orderId), [other.state.orderId]);
    } finally { db.close(); }
});

test('only the paid owner can edit and only its gift link reads the text; other order, address and SMS data stay intact', async t => {
    const now = Date.now();
    const app = await fixture(t, { clock: () => now });
    const unpaid = await app.create();
    assert.equal((await edit(app)).status, 401);
    assert.equal((await edit(app, '0'.repeat(64))).status, 404);
    assert.equal((await edit(app, unpaid.ownerToken)).status, 409);
    for (const outcome of ['fail', 'cancel', 'delay']) {
        await app.pay(unpaid.ownerToken, outcome);
        assert.equal((await edit(app, unpaid.ownerToken)).status, 409);
    }
    assert.equal((await gift(app)).status, 401);
    const buyer = await paid(app);
    const other = await paid(app);
    const mailbox = await app.call('/api/inbox');
    assert.ok(!Object.hasOwn(buyer.state, 'giftMessage'));
    assert.deepEqual(await gift(app, buyer.shareToken), { status: 200, body: { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: false, senderName: '보낸분' } });
    assert.equal((await gift(app, buyer.ownerToken)).status, 404);
    assert.equal((await gift(app, '0'.repeat(64))).status, 404);
    assert.equal((await edit(app, buyer.shareToken)).status, 404);
    assert.equal((await edit(app, other.ownerToken, { ...message, orderId: buyer.state.orderId })).status, 400);
    assert.equal((await app.call('/api/order/gift-message', { token: buyer.ownerToken, body: message,
        headers: { Origin: 'https://other.invalid' } })).status, 403);

    for (let i = 0; i < 2; i++) {
        assert.deepEqual(await edit(app, buyer.ownerToken, { ...message, title: '  ' + message.title + ' ' }),
            { status: 200, body: { giftMessage: message } });
    }
    assert.deepEqual((await order(app, buyer.ownerToken)).body, { ...buyer.state, giftMessage: message });
    assert.deepEqual((await gift(app, buyer.shareToken)).body, { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: false, senderName: '보낸분', giftMessage: message });
    for (const token of [buyer.ownerToken, buyer.shareToken]) {
        assert.deepEqual((await app.call('/api/address', { token })).body, { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: false, senderName: '보낸분' });
    }
    assert.deepEqual((await gift(app, other.shareToken)).body, { analyticsKey: other.state.analyticsKey, shareKey: other.state.shareKey, registered: false, senderName: '보낸분' });
    assert.deepEqual((await order(app, other.ownerToken)).body, other.state);
    assert.deepEqual(await app.call('/api/inbox'), mailbox);
    await checkPreviews(app, buyer, message);
});

test('long gift titles and multiline descriptions round-trip with LF; invalid edits preserve the saved text', async t => {
    const app = await fixture(t);
    const { ownerToken, shareToken, state } = await paid(app);
    const title = '깜짝 선물 🍊 '.repeat(30).trim();
    const paragraph = '손글씨 엽서에 담아 보낼 이야기. '.repeat(40).trim();
    const saved = { title, description: paragraph + '\n\n  둘째 문단\n마지막 줄' };
    const input = { title: '  ' + title, description: paragraph + '\r\n\r\n  둘째 문단\n마지막 줄  ' };
    assert.deepEqual(await edit(app, ownerToken, input), { status: 200, body: { giftMessage: saved } });
    assert.deepEqual((await order(app, ownerToken)).body.giftMessage, saved);
    for (const bad of [null, [], {}, { title: '', description: '유효' }, { ...message, description: ' \r\n ' },
        { ...message, title: 3 }, { title: '제목' }, { ...message, title: '두\n줄' }, { ...message, title: '끝\r\n' },
        { ...message, description: '끝\r' }, { ...message, description: '문자\u0000사이' }, { ...message, title: '칸\t사이' },
        { ...message, description: '별도\u2028줄' }, { ...message, title: '새\u2029단락' }, { ...message, title: '\ud83c' }]) {
        assert.equal((await edit(app, ownerToken, bad)).status, 400);
    }
    assert.deepEqual((await gift(app, shareToken)).body, { analyticsKey: state.analyticsKey, shareKey: state.shareKey, registered: false, senderName: '보낸분', giftMessage: saved });
});

test('gift writes accept an 8192-byte JSON body and reject the next byte without changing the message', async t => {
    const app = await fixture(t);
    const { ownerToken, shareToken, state } = await paid(app);
    const body = { title: '🍊', description: '편지\n'.repeat(600) };
    body.description += 'a'.repeat(8192 - Buffer.byteLength(JSON.stringify(body)));
    assert.deepEqual(await edit(app, ownerToken, body), { status: 200, body: { giftMessage: body } });
    assert.equal((await edit(app, ownerToken, { ...body, description: body.description + 'b' })).status, 413);
    assert.deepEqual((await gift(app, shareToken)).body, { analyticsKey: state.analyticsKey, shareKey: state.shareKey, registered: false, senderName: '보낸분', giftMessage: body });
});

test('a database predating custom messages keeps its links and default OG; replacements survive a restart', async t => {
    const app = await fixture(t);
    const buyer = await paid(app);
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try { db.exec('DROP TABLE gift_messages'); } finally { db.close(); }
    await app.boot();
    assert.deepEqual((await order(app, buyer.ownerToken)).body, buyer.state);
    assert.deepEqual((await gift(app, buyer.shareToken)).body, { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: false, senderName: '보낸분' });
    await edit(app, buyer.ownerToken);
    const replacement = { title: '최종 제목', description: '수정한 모의 주문 전용 문구' };
    assert.deepEqual((await edit(app, buyer.ownerToken, replacement)).body, { giftMessage: replacement });
    await app.stop();
    await app.boot();
    assert.deepEqual((await order(app, buyer.ownerToken)).body, { ...buyer.state, giftMessage: replacement });
    assert.deepEqual((await gift(app, buyer.shareToken)).body, { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: false, senderName: '보낸분', giftMessage: replacement });
    await checkPreviews(app, buyer, replacement);
});

async function checkPreviews(app, buyer, custom) {
    for (const page of ['gift-address', 'address']) {
        const preview = recipientMetadata[page];
        const meta = `<title>${preview.title}</title>` + shareTags(preview, app.origin);
        await mkdir(join(app.dist, page));
        await writeFile(join(app.dist, page, 'index.html'), '<html><head>' + meta + '</head></html>');
        const html = await (await fetch(app.origin + '/' + page + '/#' + buyer.shareToken)).text();
        assert.ok(html.includes(meta));
        assert.doesNotMatch(html, /og:description/);
        for (const privateValue of [custom.title, custom.description, buyer.shareToken, buyer.ownerToken]) {
            assert.ok(!html.includes(privateValue));
        }
    }
}

test('competing edits keep title and description together, and address registration closes edits and recipient reads', async t => {
    const app = await fixture(t);
    const buyer = await paid(app);
    const peer = await start({ host: '127.0.0.1', port: 0, filename: app.filename, roots: [app.dist] });
    const peerOrigin = 'http://127.0.0.1:' + peer.port;
    try {
        const choices = [message, { title: '두 번째 제목', description: '두 번째 설명' }];
        const edits = await Promise.all(choices.map((body, i) =>
            edit(app, buyer.ownerToken, body, i ? peerOrigin : app.origin)));
        edits.forEach((result, i) => assert.deepEqual(result, { status: 200, body: { giftMessage: choices[i] } }));
        const before = (await gift(app, buyer.shareToken)).body.giftMessage;
        assert.ok(choices.some(choice => choice.title === before.title && choice.description === before.description));

        const last = { title: '마지막 제목', description: '마지막 설명' };
        const [registered, editResult] = await Promise.all([
            app.call('/api/address', { token: buyer.shareToken, body: address, origin: peerOrigin }),
            edit(app, buyer.ownerToken, last),
        ]);
        assert.deepEqual(registered, { status: 200, body: { registered: true } });
        assert.ok([200, 409].includes(editResult.status));
        assert.deepEqual(await gift(app, buyer.shareToken), { status: 200, body: { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: true } });
        assert.equal((await edit(app, buyer.ownerToken)).status, 409);
        assert.deepEqual((await order(app, buyer.ownerToken)).body.giftMessage, editResult.status === 200 ? last : before);
        assert.deepEqual((await app.call('/api/address', { token: buyer.ownerToken })).body, { analyticsKey: buyer.state.analyticsKey, shareKey: buyer.state.shareKey, registered: true });
    } finally { await peer.close(); }
});
