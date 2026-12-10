// Run via the authenticated Supabase CLI from the checkout that owns the SQLite data.
// Only credential digests reach Postgres. The existing test phone stays allowlisted.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { readRelayToken } from './solapi-client.mjs';

function setting(path,name) {
    const line = readFileSync(path,'utf8').split(/\r?\n/).filter(s=>s.trimStart().startsWith(name+'='));
    if (line.length !== 1) throw Error('Missing setting '+name);
    return parseEnv(line[0])[name];
}
const sum = v => createHash('sha256').update(v).digest('hex');
if (readFileSync('supabase/.temp/project-ref','utf8').trim() !== 'xgpeosmvripklwlzfrrg') throw Error('Unexpected Supabase project');
const phone = setting('.postcard-local/messages.env','POSTCARD_SMS_TEST_TO').replace(/[- ]/g,'');
if (!/^010\d{8}$/.test(phone)) throw Error('Invalid test phone');
const bridge = setting('.postcard-local/bridge.env','POSTCARD_BRIDGE_TOKEN');
if (bridge.length < 32) throw Error('Invalid bridge credential');
const password = readFileSync('.postcard-local/admin-password','utf8').replace(/\r?\n$/,'');
const worker = createHmac('sha256',readRelayToken()).update('orangepostcard/supabase-sms-worker/v1').digest('hex');
const settings = {bridge_sha256:sum(bridge),admin_sha256:sum(password),worker_sha256:sum(worker),test_phone:phone,sms_from:phone};
const tuples = Object.entries(settings).map(([k,v])=>"('"+k+"','"+v+"')").join(',');
const sql = 'begin; insert into postcard.settings(key,value) values '+tuples+
    ' on conflict(key) do update set value=excluded.value; '+
    "insert into postcard.settings(key,value) values ('sms_enabled','0') on conflict do nothing; commit;";
try {
    execFileSync(process.env.SUPABASE_CLI || 'supabase',['db','query','--linked','--file','/dev/stdin'],{input:sql,stdio:['pipe','pipe','pipe']});
    console.log('Bridge, worker and admin digests configured.');
} catch { console.error('Configuration failed. Check the linked project and CLI login.');process.exitCode=1; }
