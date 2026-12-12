import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import bridge from '../../api/bridge.mjs';
import { isMockProvider } from '../sales-policy.mjs';
import { fixture, draft } from './helpers.mjs';

function setProvider(t, value) {
    const original = process.env.POSTCARD_PAYMENT_PROVIDER;
    if (value === undefined) delete process.env.POSTCARD_PAYMENT_PROVIDER;
    else process.env.POSTCARD_PAYMENT_PROVIDER = value;
    t.after(() => {
        if (original === undefined) delete process.env.POSTCARD_PAYMENT_PROVIDER;
        else process.env.POSTCARD_PAYMENT_PROVIDER = original;
    });
}

test('설정이 없거나 mock일 때만 기존 모의 경로를 유지한다', t => {
    setProvider(t, undefined);
    assert.ok(isMockProvider());
    assert.ok(isMockProvider('mock'));
    for (const value of ['live', 'paid', 'true', '', 'MOCK', 'mock ', null]) {
        assert.equal(isMockProvider(value), false);
    }
});

test('출시 점검과 모든 배포 파일 생성 단계가 미승인 판매 설정을 거부한다', async t => {
    const cwd = await mkdtemp('.policy-test-');
    t.after(() => rm(cwd, { recursive: true, force: true }));
    for (const script of ['check-sales-policy', 'prepare-dist', 'prepare-dev', 'prepare-preview']) {
        // A regression must never replace the actual build directories.
        const run = spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/' + script + '.mjs', import.meta.url))], {
            cwd, encoding: 'utf8', env: { POSTCARD_PAYMENT_PROVIDER: 'live' },
        });
        assert.equal(run.status, 1, run.stderr);
        assert.match(run.stderr, /사업자/);
        assert.match(run.stderr, /취소·청약철회·환불/);
        assert.match(run.stderr, /원문·주소/);
    }
});

test('주문·모의 승인 거부 시 클라우드에 요청하지 않는다', async t => {
    setProvider(t, 'live');
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected RPC'); });
    for (const [route, body] of [['orders', draft()], ['mock-payment', { outcome: 'approve' }]]) {
        const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(value) { this.body = value; } };
        await bridge({ method: 'POST', headers: { 'content-type': 'application/json' }, query: { route }, body }, res);
        assert.equal(res.code, 503);
        assert.match(res.body.error, /유료 주문/);
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test('실행 중 잘못된 결제 설정으로 바뀌면 기존 주문 조회를 유지하고 신규 주문과 승인을 막는다', async t => {
    setProvider(t, 'mock');
    const app = await fixture(t);
    const { ownerToken } = await app.create();
    process.env.POSTCARD_PAYMENT_PROVIDER = 'live';
    assert.equal((await app.call('/api/orders', { body: draft() })).status, 503);
    assert.equal((await app.pay(ownerToken, 'approve')).status, 503);
    assert.equal((await app.call('/api/order', { token: ownerToken })).body.status, 'pending');
});
