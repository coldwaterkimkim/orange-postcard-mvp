// Execute the exact Apps Script source against local service doubles only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import vm from 'node:vm';

const script = readFileSync(new URL('./ops-monitor.gs', import.meta.url), 'utf8');
const digest = text => createHash('sha256').update(text).digest();
const counters = {paid: 0, address: 0, cancelled: 0, inquiry: 0};

function fixture() {
    const host = 'https://abcdefghijklmnopqrst.supabase.co';
    const props = new Map([['POSTCARD_SUPABASE_URL', host], ['POSTCARD_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test']]);
    const f = {props, logs: [], sent: [], triggers: [], locked: false, error: false, requests: 0};
    const lock = {
        waitLock() { assert.equal(f.locked, false); f.locked = true; },
        tryLock() { if (f.locked) return false; f.locked = true; return true; },
        releaseLock() { f.locked = false; }
    };
    f.mock = vm.createContext({
        PropertiesService: {getScriptProperties: () => ({
            getProperty: k => props.get(k), setProperty: (k,v) => props.set(k,v)
        })},
        Utilities: {getUuid: randomUUID, DigestAlgorithm: {SHA_256: 'sha256'}, Charset: {UTF_8:'utf8'},
            computeDigest: (_,text) => [...new Int8Array(digest(text))]},
        Session: {getEffectiveUser: () => ({getEmail: () => 'owner@example.invalid'})},
        Logger: {log: line => f.logs.push(line)},
        LockService: {getScriptLock: () => lock},
        ScriptApp: {
            getProjectTriggers: () => [...f.triggers],
            deleteTrigger(t) { f.triggers.splice(f.triggers.indexOf(t),1); },
            newTrigger(name) { return {timeBased() {return this;}, everyMinutes(n) {assert.equal(n,1);return this;},
                create() {f.triggers.push({getHandlerFunction: () => name});}}; }
        },
        UrlFetchApp: {fetch(url, options) {
            f.requests++;
            f.request = {url, options};
            if (f.offline) throw Error('Private response');
            return {getResponseCode: () => f.code, getContentText: () => JSON.stringify(f.data)};
        }},
        MailApp: {sendEmail(to,subject,body) {
            if (f.error) throw Error('Private mail error');
            f.sent.push({to,subject,body});
        }}
    });
    vm.runInContext(script, f.mock);
    f.run = (faults = [], changes = {}, code = 200) => {
        f.data = {faults, counts:{...counters,...changes}, raw:'Private response'};
        f.code = code;
        f.mock.runMonitor();
    };
    f.mock.setup();
    return f;
}

test('setup stores a generated token, logs only its digest and installs one timer', () => {
    const f = fixture();
    const token = f.props.get('POSTCARD_MONITOR_TOKEN');
    assert.match(token,/^[0-9a-f]{64}$/);
    f.mock.setup();
    assert.equal(f.props.get('POSTCARD_MONITOR_TOKEN'),token);
    assert.deepEqual(f.logs,Array(2).fill('sms_monitor_sha256=' + digest(token).toString('hex')));
    assert.equal(f.triggers.length,1);
    assert.equal(f.requests,0);
    f.run([],{},403);
    assert.equal(f.sent.length,0);
    assert.equal(f.request.options.followRedirects,false);
    assert.equal(f.request.url,'https://abcdefghijklmnopqrst.supabase.co/rest/v1/rpc/postcard_sms_monitor');
    assert.deepEqual(JSON.parse(f.request.options.payload), {p_token:token});
    f.locked = true;
    f.run(['worker']);
    assert.equal(f.requests,1);
    f.locked = false;
    f.mock.stopMonitor();
    f.run(['worker']);
    assert.equal(f.triggers.length,0);
    assert.equal(f.requests,1);
    f.props.set('POSTCARD_SUPABASE_URL','https://example.invalid');
    assert.throws(()=>f.mock.setup(),/Supabase/);
    assert.equal(f.requests,1);
});

test('only changed conditions and newly committed counts are emailed without customer fields', () => {
    const f = fixture();
    const events = {paid:2, address:1, cancelled:1, inquiry:3};
    f.run(['worker']);
    f.run(['worker','otp'],events);
    f.run(['otp','worker'],events);
    f.run(['otp'],events);
    f.run([],events);
    assert.equal(f.sent.length,4);
    const {body,to} = f.sent[1];
    assert.equal(to,'owner@example.invalid');
    for(const name of ['결제 승인 2건','주소 등록 1건','결제 취소 1건','새 문의 3건','문의 관리','인증번호','/admin/']) {
        assert.ok(body.includes(name));
    }
    assert.doesNotMatch(body,/아이맥|Private/);
    assert.match(f.sent[2].body,/복구.*아이맥/);
    assert.doesNotMatch(f.sent[2].body,/인증번호|신규/);
    assert.match(f.sent[3].body,/복구.*인증번호/);
    assert.ok(!JSON.stringify(f.sent).includes(f.props.get('POSTCARD_MONITOR_TOKEN')));
    assert.doesNotMatch(f.props.get('POSTCARD_MONITOR_STATE_V2'),/Private/);
});

test('a failed probe cannot recover prior faults, and failed mail does not advance the cursor', () => {
    const f = fixture();
    f.run(['worker']);
    f.offline=true;
    f.run();
    f.offline=false;
    f.run(['Private response']);
    f.run([], {paid:-1});
    assert.equal(f.sent.length,2);
    assert.match(f.sent[1].body,/발생.*조회 실패/);
    assert.doesNotMatch(f.sent[1].body,/복구|Private/);
    f.error=true;
    assert.throws(()=>f.run(['worker'],{paid:1}),/운영 메일 발송 실패/);
    assert.equal(f.locked,false);
    f.error=false;
    f.run(['worker'],{paid:1});
    f.run(['worker'],{paid:1});
    assert.equal(f.sent.length,3);
    assert.match(f.sent[2].body,/복구.*조회 실패/);
    assert.match(f.sent[2].body,/결제 승인 1건/);
    assert.doesNotMatch(f.sent[2].body,/아이맥/);
});

test('one type opens its admin list and mixed mail opens operations', () => {
    for (const [code, route] of Object.entries({
        inquiry:'#inquiries',paid:'#operations/today',address:'#operations/produce',cancelled:'',
        payment_review:'#operations/payment_review',ship_late:'#operations/ship_late',production:'#operations/produce'
    })) {
        const f=fixture();
        if (code in counters) f.run([], {[code]:1});
        else f.run([code]);
        assert.ok(f.sent[0].body.includes('/admin/'+route+'\n'), code);
    }
    const f=fixture();
    f.run(['payment_review'], {paid:1});
    assert.ok(f.sent[0].body.includes('/admin/#operations\n'));
});

test('배송 장애 알림은 중복 없이 발생·복구만 발송한다', () => {
    const f = fixture();
    const faults = ['postal_missing','postal_late','postal_problem','postal_outage'];
    f.run(faults);
    f.run(faults);
    f.run([]);
    assert.equal(f.sent.length, 2);
    assert.match(f.sent[0].body, /발생.*준등기/);
    assert.match(f.sent[1].body, /복구.*우체국/);
});
