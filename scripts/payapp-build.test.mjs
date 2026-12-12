import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

test('유료 빌드에서 결제와 분석 설정을 구분하고 인증 정보는 정적 파일에 넣지 않는다',async t => {
    const cwd = await mkdtemp(join(tmpdir(),'orange-public-'));
    t.after(()=>rm(cwd,{recursive:true,force:true}));
    for (const path of ['index.html','write','mock','node_modules']) await symlink(resolve(path),join(cwd,path));
    const env = {
        PATH:process.env.PATH, VERCEL_ENV:'production',
        POSTCARD_PAYMENT_PROVIDER:'payapp',POSTCARD_POLICY_APPROVED:'1',
        PAYAPP_USERID:'syntheticMerch123',PAYAPP_LINKKEY:'syntheticKey123',PAYAPP_LINKVAL:'syntheticValue123',
        PAYAPP_REQUESTKEY:'syntheticSign123',POSTCARD_POSTHOG_KEY:'phc_syntheticProject123',
        POSTCARD_SELLER_COMPANY:'가상상호',POSTCARD_SELLER_REGISTRATION:'가상등록',POSTCARD_SELLER_REPORT:'가상신고',
        POSTCARD_SELLER_ADDRESS:'가상주소',POSTCARD_SELLER_PHONE:'가상연락처',POSTCARD_SELLER_EMAIL:'service@example.invalid',
        POSTCARD_ANALYTICS_ENABLED:'1',POSTCARD_ANALYTICS_ENV:'production',
    };
    const run = name => execFileSync(process.execPath,[resolve('scripts/'+name+'.mjs')],{cwd,env,stdio:'pipe'});
    run('check-sales-policy');
    run('prepare-dev');
    run('prepare-public');
    const dir = join(cwd,'dist');
    const read = file => readFile(join(dir,file),'utf8');
    const home = await read('index.html');
    assert.match(home,/가상상호/);
    assert.doesNotMatch(home,/모의 결제|판매 준비 중이에요/);
    assert.match(await read('pay/index.html'),/결제 확인 ·/);
    for (const file of await readdir(dir,{recursive:true})) {
        if (!/\.(html|js)$/.test(file)) continue;
        const source = await read(file);
        assert.doesNotMatch(source,/synthetic(Merch|Key|Value|Sign|Project)123/);
        if (file.endsWith('index.html')) {
            assert.match(source,/name="postcard-payment" content="payapp"/);
            assert.equal(source.includes('name="postcard-analytics" content="production"'),!file.startsWith('admin/'),file);
        }
    }
    env.VERCEL_ENV = 'preview';
    run('prepare-public');
    assert.doesNotMatch(await read('index.html'),/name="postcard-analytics"/);
    env.VERCEL_ENV = 'production';
    delete env.POSTCARD_PAYMENT_PROVIDER;
    run('prepare-public');
    for (const file of ['index.html', 'write/index.html', 'complete/index.html', 'admin/index.html']) {
        assert.doesNotMatch(await read(file), /name="postcard-(analytics|payment)"/);
    }
});
