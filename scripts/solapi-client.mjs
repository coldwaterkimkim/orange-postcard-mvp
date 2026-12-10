import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

export function solapiRelayOrigin(value) {
    let url;
    try { url = new URL(value); } catch { throw Error('Set POSTCARD_SOLAPI_RELAY_URL to the iMac relay origin.'); }
    const [first, second] = url.hostname.split('.').map(Number);
    const isPrivateRoute = first === 127 || (first === 100 && second >= 64 && second <= 127);
    if (!isIPv4(url.hostname) || !isPrivateRoute || url.protocol !== 'http:' ||
        (value !== url.origin && value !== url.origin + '/')) {
        throw Error('The SOLAPI relay requires a loopback or Tailscale IPv4 HTTP origin.');
    }
    return url.origin;
}

export function readRelayToken(file = join(homedir(), '.config/codex-secrets/credentials.env')) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
            throw Error('Private credentials file must be owner-only.');
        }
        const key = 'POSTCARD_SOLAPI_RELAY_TOKEN';
        const matches = readFileSync(fd, 'utf8').match(/^[ \t]*(?:export[ \t]+)?POSTCARD_SOLAPI_RELAY_TOKEN[ \t]*=.*$/gm) || [];
        const token = matches.length === 1 ? parseEnv(matches[0])[key] : '';
        if (!/^[A-Za-z0-9_+.=/-]{32,256}$/.test(token)) throw Error('Set POSTCARD_SOLAPI_RELAY_TOKEN in the private credentials file.');
        return token;
    } finally { closeSync(fd); }
}

export function solapiTransport(config, getToken = readRelayToken) {
    const origin = solapiRelayOrigin(config.solapiOrigin);
    function request(path, payload) {
        const token = getToken();
        // curl reads the header and body through stdin. Neither appears in the process list.
        const options = ['header = ' + JSON.stringify('Authorization: Bearer ' + token)];
        if (payload) {
            options.push('header = "Content-Type: application/json"', 'data-binary = ' + JSON.stringify(JSON.stringify(payload)));
        }
        const result = spawnSync('/usr/bin/curl', ['--disable', '--silent', '--noproxy', '*', '--proto', '=http',
            '--max-redirs', '0', '--connect-timeout', '4', '--max-time', path === '/health' ? '6' : '25',
            '--max-filesize', '8192', '--config', '-', '--write-out', '\\n%{http_code}', origin + path], {
            input: options.join('\n') + '\n', encoding: 'utf8', env: { PATH: '/usr/bin:/bin' },
            maxBuffer: 16384, timeout: 28000, stdio: ['pipe', 'pipe', 'ignore'],
        });
        if (result.status !== 0 || !result.stdout) return null;
        const end = result.stdout.lastIndexOf('\n');
        return { status: Number(result.stdout.slice(end + 1)), body: result.stdout.slice(0, end) };
    }
    return {
        check() { return request('/health')?.status === 200; },
        send(text, id) {
            const response = request('/send', { id, text, to: config.domestic });
            if (!response) return { state: 'unknown' };
            let body;
            try { body = JSON.parse(response.body); } catch { return { state: 'unknown' }; }
            if (response.status >= 400 && body?.state === 'failed') return { state: 'failed' };
            if (response.status < 200 || response.status >= 300) return { state: 'unknown' };
            if (!['accepted', 'failed', 'unknown'].includes(body?.state)) return { state: 'unknown' };
            const answer = { state: body.state };
            if (typeof body.messageId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(body.messageId)) {
                answer.messageId = body.messageId;
            }
            return answer;
        },
    };
}

export function sendOwnerTest(transport) {
    if (!transport.check()) return { state: 'failed' };
    return transport.send('문자 수신 테스트', 'solapi-owner-smoke-v1');
}
