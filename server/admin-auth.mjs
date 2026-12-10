import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fields, HttpError } from './input.mjs';

const digest = value => createHash('sha256').update(value).digest();
const validPassword = value => typeof value === 'string' && !!value.trim() && !/[\p{Cc}]/u.test(value);
export const ADMIN_SESSION_SECONDS = 60 * 60;

// CLI only. Publish a complete file without replacing the password of a concurrently starting server.
export function cliAdminPassword(file, configured) {
    if (configured !== undefined) {
        if (!validPassword(configured)) throw new Error('Invalid administrator password setting');
        return configured;
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    let fd;
    try { fd = openSync(file, flags); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const temp = file + '.' + randomBytes(12).toString('hex');
        writeFileSync(temp, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
        try { linkSync(temp, file); } catch (err) {
            if (err.code !== 'EEXIST') throw err;
        } finally { unlinkSync(temp); }
        fd = openSync(file, flags);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 8192) throw new Error('Invalid administrator password file');
        if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
        const password = readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
        if (!validPassword(password)) throw new Error('Invalid administrator password file');
        return password;
    } finally { closeSync(fd); }
}

export function adminAuth(password, clock) {
    const expected = validPassword(password) ? digest(password) : null;
    const sessions = new Map();
    let failures = 0;
    let retryAt = 0;
    function requireConfigured() {
        if (!expected) throw new HttpError(503, '관리자 인증을 설정해 주세요.');
    }
    function logout(token) {
        if (token) sessions.delete(digest(token).toString('hex'));
    }
    return {
        login(body, oldToken) {
            requireConfigured();
            fields(body, ['password']);
            const now = clock();
            if (now >= retryAt) { failures = 0; retryAt = now + 5 * 60_000; }
            if (failures >= 10) throw new HttpError(429, '잠시 뒤 다시 시도해 주세요.');
            if (typeof body.password !== 'string' || !timingSafeEqual(expected, digest(body.password))) {
                failures++;
                throw new HttpError(401, '관리자 비밀번호를 확인해 주세요.');
            }
            failures = 0;
            logout(oldToken);
            for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key);
            const token = randomBytes(32).toString('hex');
            sessions.set(digest(token).toString('hex'), now + ADMIN_SESSION_SECONDS * 1000);
            return token;
        },
        requireSession(token) {
            requireConfigured();
            const expires = token && sessions.get(digest(token).toString('hex'));
            if (!expires || expires <= clock()) {
                logout(token);
                throw new HttpError(401, '관리자 로그인이 필요해요.');
            }
        },
        logout,
    };
}
