import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, openSync, closeSync, realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sendOwnerTest, solapiRelayOrigin, solapiTransport } from './solapi-client.mjs';
import { addressNotice, orderLinkLabel, orderLookupPath, paidNotice, replyLinkLabel, replyNotice, shippedLinkLabel, shippedNotice, verificationNotice } from '../server/sms-copy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const OTP_TTL = 180_000;
const MAX_BATCH = 12;
const messagesScript = `use framework "Foundation"
use scripting additions
on run
    set dataIn to current application's NSFileHandle's fileHandleWithStandardInput()'s readDataToEndOfFile()
    set params to current application's NSJSONSerialization's JSONObjectWithData:dataIn options:0 |error|:(missing value)
    set wanted to (params's objectForKey:"service") as text
    set actionMode to (params's objectForKey:"mode") as text
    if actionMode is "send" then
        set targetNumber to (params's objectForKey:"to") as text
        set messageText to (params's objectForKey:"text") as text
    end if
    with timeout of 18 seconds
        tell application id "com.apple.MobileSMS"
            if wanted is "SMS" then
                if actionMode is "check" then return exists (first account whose service type is SMS and enabled is true)
                send messageText to participant targetNumber of (first account whose service type is SMS and enabled is true)
            else
                if actionMode is "check" then return exists (first account whose service type is iMessage and enabled is true)
                send messageText to participant targetNumber of (first account whose service type is iMessage and enabled is true)
            end if
        end tell
    end timeout
    return true
end run`;

export function relayConfig(env) {
    const number = (env.POSTCARD_SMS_TEST_TO || '').replace(/[ -]/g, '');
    const to = /^010\d{8}$/.test(number) ? '+82' + number.slice(1) : number;
    if (!/^\+8210\d{8}$/.test(to)) throw Error('POSTCARD_SMS_TEST_TO must be a Korean mobile number.');
    let url;
    try { url = new URL(env.POSTCARD_PUBLIC_ORIGIN); } catch { throw Error('Set POSTCARD_PUBLIC_ORIGIN to the public HTTPS origin.'); }
    if (url.protocol !== 'https:' || url.origin !== env.POSTCARD_PUBLIC_ORIGIN || !url.hostname.includes('.') ||
        isIP(url.hostname) || url.hostname.endsWith('.local') || url.hostname.endsWith('.localhost')) {
        throw Error('Set POSTCARD_PUBLIC_ORIGIN to the public HTTPS origin.');
    }
    const service = env.POSTCARD_MESSAGES_SERVICE || 'iMessage';
    if (!['SMS', 'iMessage', 'SOLAPI'].includes(service)) throw Error('POSTCARD_MESSAGES_SERVICE must be SMS, iMessage or SOLAPI.');
    return {
        to, domestic: '0' + to.slice(3), origin: url.origin, service,
        ...(service === 'SOLAPI' ? { solapiOrigin: solapiRelayOrigin(env.POSTCARD_SOLAPI_RELAY_URL) } : {}),
        source: resolve(env.POSTCARD_DB || join(root, '.postcard-local/orders.sqlite')),
        state: resolve(env.POSTCARD_RELAY_STATE || join(root, '.postcard-local/sms-relay')),
    };
}

// Only the constant program is visible in process arguments. The recipient, OTP and link
// are stdin data, never AppleScript source. Messages account identifiers and errors stay private.
function messagesAction(mode, service, payload = {}) {
    if (process.platform !== 'darwin') return false;
    const result = spawnSync('/usr/bin/osascript', ['-e', messagesScript], {
        input: JSON.stringify({ mode, service, ...payload }), timeout: 22_000, killSignal: 'SIGKILL',
        env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'],
    });
    return !result.error && result.status === 0 && result.stdout.trim() === 'true';
}

function privateJournal(directory) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) {
        throw Error('POSTCARD_RELAY_STATE must be an owner-only directory (0700).');
    }
    const file = join(directory, 'journal.sqlite');
    try { closeSync(openSync(file, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
        throw Error('Relay journal must be an owner-only file (0600).');
    }
    return new DatabaseSync(file);
}

function transaction(db, work) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const value = work();
        db.exec('COMMIT');
        return value;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

const selectEvents = `
    SELECT 'paid' AS kind,p.orderId AS ref,p.approvedAt AS stamp FROM order_approvals p
        JOIN orders o ON o.orderId=p.orderId WHERE o.senderPhone=$phone
    UNION ALL SELECT 'address',a.orderId,coalesce(a.readyAt,0) FROM addresses a
        JOIN orders o ON o.orderId=a.orderId WHERE o.senderPhone=$phone
    UNION ALL SELECT 'shipped',a.orderId,a.shippedAt FROM addresses a
        JOIN orders o ON o.orderId=a.orderId WHERE o.senderPhone=$phone AND a.shippedAt IS NOT NULL
    UNION ALL SELECT 'otp',id,issuedAt FROM lookup_challenges
        WHERE senderPhone=$phone AND remaining>0 AND issuedAt>$cutoff
    UNION ALL SELECT 'reply',m.inquiryId,m.createdAt FROM inquiry_answer_messages m
        WHERE m.phone=$phone`;

function transportFor(config) {
    if (config.service === 'SOLAPI') return solapiTransport(config);
    return { check: () => messagesAction('check', config.service),
        send: text => messagesAction('send', config.service, { to: config.to, text }) };
}

export function openRelay(config, options = {}) {
    const { clock = Date.now, check, send } = { ...transportFor(config), ...options };
    const source = new DatabaseSync(config.source, { readOnly: true });
    let journal;
    try {
        source.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000');
        const events = source.prepare(selectEvents);
        // Legacy SQLite stores contain rehearsals. Require an explicit non-mock
        // provider on both snapshot and dispatch, including previously queued work.
        const hasProvider = source.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE lower(name)='paymentprovider'").get();
        const paidOrder = hasProvider && source.prepare(`SELECT 1 FROM orders WHERE orderId=? AND status='paid'
            AND lower(trim(paymentProvider)) NOT IN ('','mock')`);
        function eligible(kind, ref) {
            return kind === 'otp' || kind === 'reply' || Boolean(paidOrder?.get(ref));
        }
        const version = source.prepare('PRAGMA data_version');
        const payment = source.prepare('SELECT locator,amount FROM orders WHERE orderId=? AND senderPhone=?');
        const reply = source.prepare('SELECT inquiryId FROM inquiry_answer_messages WHERE inquiryId=? AND phone=?');
        const otp = source.prepare('SELECT code FROM lookup_challenges WHERE id=? AND senderPhone=? AND remaining>0 AND issuedAt>?');
        const meta = statSync(config.source, { bigint: true });
        const binding = createHash('sha256').update([realpathSync(config.source), meta.dev, meta.ino, config.to].join('\n')).digest('hex');
        journal = privateJournal(config.state);
        journal.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS config(binding TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS events(
                kind TEXT NOT NULL, ref TEXT NOT NULL, stamp INTEGER NOT NULL, state TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0, nextTry INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(kind,ref)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS events_pending ON events(nextTry,stamp) WHERE state='pending';`);
        const mark = journal.prepare('INSERT OR IGNORE INTO events(kind,ref,stamp,state) VALUES(?,?,?,?)');
        let lastVersion;
        function scan(baseline) {
            // Check before the snapshot so a simultaneous application commit triggers another scan.
            const current = version.get().data_version;
            if (!baseline && lastVersion === current) return;
            const rows = events.all({ $phone: config.domestic, $cutoff: clock() - OTP_TTL });
            for (const { kind, ref, stamp } of rows) {
                if (eligible(kind, ref)) mark.run(kind, ref, stamp, baseline ? 'historical' : 'pending');
            }
            return current;
        }
        const initial = transaction(journal, () => {
            const row = journal.prepare('SELECT binding FROM config').get();
            if (row && row.binding !== binding) throw Error('Source database or recipient changed. Select a fresh relay state directory.');
            if (row) return false;
            journal.prepare('INSERT INTO config VALUES (?)').run(binding);
            lastVersion = scan(true);
            return true;
        });
        const pending = journal.prepare(`SELECT kind,ref FROM events WHERE state='pending' AND nextTry<=?
            ORDER BY kind='otp' DESC,stamp,rowid LIMIT ?`);
        const reserve = journal.prepare("UPDATE events SET state='unknown' WHERE kind=? AND ref=? AND state='pending'");
        const finish = journal.prepare('UPDATE events SET state=? WHERE kind=? AND ref=? AND state=?');
        const preflightFailed = journal.prepare(`UPDATE events SET attempts=attempts+1,
            state=CASE WHEN attempts>=2 THEN 'failed' ELSE 'pending' END,
            nextTry=?+CASE attempts WHEN 0 THEN 15000 ELSE 60000 END
            WHERE kind=? AND ref=? AND state='pending' AND nextTry<=?`);
        function textFor(kind, ref) {
            if (!eligible(kind, ref)) return null;
            if (kind === 'otp') {
                const row = otp.get(ref, config.domestic, clock() - OTP_TTL);
                return row && verificationNotice(row.code);
            }
            if (kind === 'reply') {
                if (!reply.get(ref, config.domestic)) return null;
                return replyNotice + '\n' + replyLinkLabel + ' ' + config.origin + '/inquiries/?via=sms#' + encodeURIComponent(ref);
            }
            const row = payment.get(ref, config.domestic);
            if (!row) return null;
            const notice = kind === 'paid' ? paidNotice(row.amount) : kind === 'address' ? addressNotice : shippedNotice;
            return notice + '\n' + (kind === 'shipped' ? shippedLinkLabel : orderLinkLabel) + '\n' + config.origin + orderLookupPath(row.locator);
        }
        return {
            initial,
            tick() {
                const current = version.get().data_version;
                if (current !== lastVersion) lastVersion = transaction(journal, () => scan(false));
                const items = pending.all(clock(), MAX_BATCH);
                if (!items.length) return { processed: 0 };
                const available = check();
                let processed = 0;
                let uncertain = 0;
                for (const { kind, ref } of items) {
                    const text = textFor(kind, ref);
                    if (!text) {
                        finish.run('expired', kind, ref, 'pending');
                        continue;
                    }
                    if (!available) {
                        const now = clock();
                        preflightFailed.run(now, kind, ref, now);
                        continue;
                    }
                    // Commit before calling the transport. Even two concurrent agents, a timeout, or a
                    // crash after a successful send cannot automatically dispatch the same event twice.
                    if (!reserve.run(kind, ref).changes) continue;
                    const id = createHash('sha256').update(kind + '\n' + ref).digest('hex');
                    const result = send(text, id);
                    if (result === true || result?.state === 'accepted') finish.run('accepted', kind, ref, 'unknown');
                    else if (result?.state === 'failed') finish.run('rejected', kind, ref, 'unknown');
                    else uncertain++;
                    processed++;
                }
                return { processed, available, uncertain };
            },
            status() {
                return Object.fromEntries(journal.prepare('SELECT state,count(*) AS n FROM events GROUP BY state')
                    .all().map(({ state, n }) => [state, n]));
            },
            retryUnavailable() {
                // Only preflight failures are known to have stopped before the send command.
                return journal.prepare("UPDATE events SET state='pending', attempts=0, nextTry=0 WHERE state='failed'").run().changes;
            },
            close() { source.close(); journal.close(); },
        };
    } catch (error) {
        source.close();
        journal?.close();
        throw error;
    }
}

async function main() {
    process.umask(0o077);
    const mode = process.argv[2];
    if (process.argv.length > 3 || (mode && !['--check', '--test-sms', '--once', '--init', '--status', '--retry-unavailable'].includes(mode))) {
        throw Error('Use --init, --check, --test-sms, --once, --status, --retry-unavailable, or no argument for continuous polling.');
    }
    const config = relayConfig(process.env);
    if (mode === '--test-sms') {
        if (config.service !== 'SOLAPI') throw Error('--test-sms requires the SOLAPI transport.');
        const result = sendOwnerTest(transportFor(config));
        console.log(JSON.stringify(result));
        if (result.state !== 'accepted') process.exitCode = 1;
        return;
    }
    if (mode === '--check') {
        if (!transportFor(config).check()) throw Error('Message transport unavailable. No send was attempted.');
        console.log('Message transport available. No send was attempted.');
        return;
    }
    const relay = openRelay(config);
    const stop = new AbortController();
    const interrupt = () => stop.abort();
    process.once('SIGTERM', interrupt);
    process.once('SIGINT', interrupt);
    try {
        if (mode === '--retry-unavailable') {
            console.log(JSON.stringify({ requeued: relay.retryUnavailable() }));
            return;
        }
        if (mode === '--status' || mode === '--init') {
            console.log(JSON.stringify(relay.status()));
            return;
        }
        do {
            const { processed, available, uncertain } = relay.tick();
            if (mode === '--once') {
                console.log(JSON.stringify(relay.status()));
                if (available === false || uncertain) process.exitCode = 1;
                return;
            }
            if (processed === MAX_BATCH) continue;
            await delay(3000, null, { signal: stop.signal }).catch(error => { if (error.name !== 'AbortError') throw error; });
        } while (!stop.signal.aborted);
    } finally {
        process.off('SIGTERM', interrupt);
        process.off('SIGINT', interrupt);
        relay.close();
    }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    main().catch(error => {
        // SQLite diagnostics can include SQL parameter values on some runtimes.
        const message = error.code ? 'Unable to open or process the local relay database (' + error.code + ').' : error.message;
        console.error(message);
        process.exitCode = 1;
    });
}
