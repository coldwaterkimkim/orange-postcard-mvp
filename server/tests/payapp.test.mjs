import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { merchant, paymentUrl, startPayapp, verifyFeedback } from '../payapp.mjs';
import bridge from '../../api/bridge.mjs';

const account = merchant({PAYAPP_USERID:'test',PAYAPP_LINKKEY:'key',PAYAPP_LINKVAL:'value',PAYAPP_REQUESTKEY:'fixture'});
const token = 'd'.repeat(64);
const attemptId = randomUUID();
const reservation = {action:'request', amount:3900, phone:'01000000000', attemptId};
const signature = date => createHash('sha256').update('test'+date+'fixture').digest('hex');

test('payment request signs a minimal form, binds a provider URL and never forwards the order key', async () => {
    const calls = [];
    const rpc = async (name, args) => {
        calls.push([name,args]);
        return name === 'begin' ? reservation : {ok:true};
    };
    const result = await startPayapp(account, token, rpc, async (url, options) => {
        assert.equal(url,'https://api.payapp.kr/oapi/v2');
        assert.equal(options.redirect, 'error');
        const form = Object.fromEntries(new URLSearchParams(options.body));
        assert.match(form.requestdate,/^\d{14}$/);
        assert.equal(form.hash,signature(form.requestdate));
        assert.equal(form.var1,attemptId);
        for (const field of ['linkkey','linkval','requestkey','message','receiverPhone','senderName']) {
            assert.ok(!Object.hasOwn(form,field));
        }
        assert.ok(!options.body.includes(token));
        return new Response('state=1&mul_no=00001&payurl=http%3A%2F%2Fpayapp.kr%2FL%2Fexample');
    });
    assert.deepEqual(result,{status:'ready',payUrl:'https://payapp.kr/L/example'});
    assert.deepEqual(calls,[['begin',{}],['bind',{attemptId,mulNo:'00001',payUrl:result.payUrl}]]);
});

test('only an explicit rejection releases the issuing lock',async () => {
    const calls = [];
    const rpc = async (name) => {
        calls.push(name);
        return name === 'begin' ? reservation : {ok:true};
    };
    for (const send of [async()=>{throw Error('timeout');}, async()=>new Response('state=0',{status:503}),
        async()=>new Response('state=1&mul_no=1&payurl=https://other.invalid'),
        async()=>new Response('state=1&state=0'), async()=>new Response('state=0&mul_no=123')]) {
        await assert.rejects(startPayapp(account,token,rpc,send));
    }
    assert.deepEqual(calls,Array(5).fill('begin'));
    assert.deepEqual(await startPayapp(account,token,rpc,async()=>new Response('state=0&errorMessage=invalid')),
        {status:'failed'});
    assert.equal(calls.at(-1),'fail');
    for (const action of ['pending','paid']) {
        const result = await startPayapp(account,token,async()=>({action}),async()=>assert.fail('issued twice'));
        assert.deepEqual(result,{status:action});
    }
});

test('reject invalid recipients, amounts and unsafe redirects before navigation',async () => {
    for (const change of [{amount:1},{phone:'invalid'},{attemptId:'invalid'}]) {
        await assert.rejects(startPayapp(account,token,async()=>({...reservation,...change}),async()=>assert.fail('issued')),/reservation/);
    }
    for (const path of ['https://payapp.kr.example.org/','https://payapp.kr@other.invalid/',
        'https://other.invalid@payapp.kr/','https://payapp.kr:1234/', 'javascript:alert(1)', 'https://payapp.kr/'+token]) {
        assert.throws(()=>paymentUrl(path,token));
    }
});

test('callback validation rejects partial reversals, conflicting fields and invalid signatures', () => {
    const stamp = '20261212120000';
    const receipt = {userid:'test',linkkey:'key',linkval:'value',responsedate:stamp,hash:signature(stamp),
        price:'3900',pay_state:'4',var1:attemptId,mul_no:'12345',ignored:'field'};
    const raw = new URLSearchParams(receipt).toString();
    for (const input of [receipt,raw,Buffer.from(raw)]) {
        assert.deepEqual(verifyFeedback(account,input),{attemptId,mulNo:'12345',price:3900,state:4});
    }
    for (const invalid of [{userid:'other'},{linkkey:''},{linkval:'bad'},{hash:'bad'},
        {responsedate:'20261212120001'},{price:'3900.0'},{pay_state:'70'},{pay_state:'71'},
        {var1:token},{mul_no:'abc'},{orig_mul_no:'12346'},{price:['3900','3900']}]) {
        assert.throws(()=>verifyFeedback(account,{...receipt,...invalid}));
    }
    assert.throws(()=>verifyFeedback(account,raw+'&pay_state=9'));
    assert.equal(merchant({}),null);
});

test('feedback route is POST-only, production-only and form-only', async t => {
    const prev = process.env.VERCEL_ENV;
    t.after(()=>{ if (prev === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV=prev; });
    const send = t.mock.method(globalThis,'fetch',()=>assert.fail('unexpected network call'));
    for (const [env,method,host,status] of [['preview','POST','orangepostcard.vercel.app',403],
        ['production','GET','orangepostcard.vercel.app',405],['production','POST','other.invalid',403],
        ['production','POST','orangepostcard.vercel.app',415]]) {
        process.env.VERCEL_ENV = env;
        const res = {setHeader(){},status(code){this.code=code;return this;},end(value){this.body=value;}};
        await bridge({method,query:{route:'payapp/feedback'},headers:{host,'content-type':'application/json'}},res);
        assert.equal(res.code,status);
        assert.equal(res.body,'FAIL');
    }
    assert.equal(send.mock.callCount(),0);
});

test('PayApp browser return drops the entire form, even if it claims success',async t => {
    const send = t.mock.method(globalThis,'fetch',()=>assert.fail('unexpected network call'));
    for (const method of ['POST','GET']) {
        const res = {setHeader(key,value){this[key]=value;},status(code){this.code=code;return this;},end(){}};
        await bridge({method,query:{route:'payapp/return',url:'https://other.invalid/'},
            headers:{origin:'https://www.payapp.kr','sec-fetch-site':'cross-site'},body:{pay_state:'4',var1:attemptId}},res);
        assert.equal(res.code,303);
        assert.equal(res.Location,'/pay/?return=1');
        assert.equal(res['Referrer-Policy'],'no-referrer');
    }
    assert.equal(send.mock.callCount(),0);
});
