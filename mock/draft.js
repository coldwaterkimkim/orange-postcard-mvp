const prefix = 'postcard.mock.';
const draftPrefix = prefix + 'draft.';
const refPrefix = prefix + 'order.';
const draftTab = prefix + 'tab';
const attemptKey = prefix + 'checkout';
const retryKey = prefix + 'retry';
const freshKey = prefix + 'fresh';
const lifetime = 24 * 60 * 60_000;
const local = 'localStorage';
const tab = 'sessionStorage';
let active = null;
let timer;
let nextCleanup = Infinity;

function read(storage, key) {
    try { return JSON.parse(window[storage].getItem(key)); }
    catch { return null; }
}

function write(storage, key, value) {
    try {
        if (value === null) window[storage].removeItem(key);
        else window[storage].setItem(key, JSON.stringify(value));
        return true;
    } catch { return false; }
}

function keys() {
    try { return Object.keys(localStorage); }
    catch { return []; }
}

export function uniqueId() {
    // getRandomValues works on HTTP LAN origins as well.
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

function valid(record) {
    const age = Date.now() - record?.updated;
    return Number.isFinite(record?.updated) && age >= 0 && age < lifetime;
}

function schedule(updated) {
    const expires = updated + lifetime;
    if (expires >= nextCleanup) return;
    clearTimeout(timer);
    nextCleanup = expires;
    timer = setTimeout(cleanup, Math.max(1, expires - Date.now()));
}

function cleanup() {
    clearTimeout(timer);
    nextCleanup = Infinity;
    // The original form had neither a trustworthy timestamp nor a separate
    // contact record. Never import that data into a new tab.
    write(local, 'letterave_formData', null);
    for (const key of keys()) {
        if (key.startsWith(prefix + 'pending-order.')) {
            write(local, key, null);
            continue;
        }
        if (!key.startsWith(draftPrefix) && !key.startsWith(refPrefix)) continue;
        const item = read(local, key);
        if (!valid(item)) {
            write(local, key, null);
            continue;
        }
        if (key.startsWith(draftPrefix)) {
            // Migrate dated drafts with a strict allowlist, never review
            // forms, contact data or snapshots of earlier storage.
            const { id, revision, updated } = item;
            const message = item.message ?? item.formData?.message;
            if (key !== draftPrefix + id || typeof message !== 'string' || !revision) {
                write(local, key, null);
                continue;
            }
            if (Object.keys(item).some(k => !['id', 'revision', 'updated', 'message'].includes(k))) {
                if (!write(local, key, { id, revision, updated, message })) write(local, key, null);
            }
        } else if (!item.revision || !item.draftId || item.fingerprint) {
            write(local, key, null);
            continue;
        }
        schedule(item.updated);
    }
    const draft = read(tab, draftTab);
    if (!valid(draft) || !draft.formData || draft.legacy) write(tab, draftTab, null);
    else schedule(draft.updated);
    const attempt = readAttempt();
    if (!attempt) {
        write(tab, attemptKey, null);
        write(tab, retryKey, null);
    } else schedule(attempt.updated);
    if (active && !valid(active)) {
        active = null;
        write(tab, freshKey, true);
        location.reload();
    }
}

export function maintainDrafts() {
    cleanup();
    window.addEventListener('pagehide', () => clearTimeout(timer));
    window.addEventListener('pageshow', event => { if (event.persisted) cleanup(); });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && Date.now() >= nextCleanup) cleanup();
    });
}

export function readDraft() {
    const previous = read(tab, draftTab);
    if (valid(previous)) {
        active = previous;
        return active;
    }
    if (read(tab, freshKey)) return null;
    const latest = keys().filter(key => key.startsWith(draftPrefix))
        .map(key => read(local, key)).filter(valid).sort((a, b) => b.updated - a.updated)[0];
    if (!latest) return null;
    const { id, revision, updated, message } = latest;
    active = { id, revision, updated, formData: { message }, step: 1, review: null, recovered: true };
    return active;
}

export function orderFields(form) {
    return { message: form.message, receiverName: form.receiverName?.trim() ?? '', receiverPhone: form.receiverPhone ?? '',
        senderName: form.senderName?.trim() ?? '', senderPhone: form.senderPhone ?? '' };
}

function sameOrder(left, right) {
    const a = orderFields(left), b = orderFields(right);
    return Object.keys(a).every(key => a[key] === b[key]);
}

export function saveDraft({ formData, step, review = null }) {
    if (!active && !Object.values(orderFields(formData)).some(Boolean)) return;
    // Ordinary contact keystrokes write to this tab only. A committed
    // edit after submission needs a fresh retry key, even for the same text.
    const changedMessage = !active || active.formData.message !== formData.message;
    if (changedMessage || ((active.recovered || active.submitted) && !sameOrder(active.formData, formData))) {
        // A different tab may have advanced this version. Its copy must not
        // be overwritten, including by a later approval in this tab.
        const current = active && read(local, draftPrefix + active.id);
        const fork = !current || current.revision !== active.revision || (active.recovered && changedMessage);
        const id = fork ? uniqueId() : active.id;
        const updated = changedMessage ? Date.now() : active.updated;
        const revision = uniqueId();
        const message = formData.message;
        if (message) write(local, draftPrefix + id, { id, revision, updated, message });
        else write(local, draftPrefix + id, null);
        active = { id, revision, updated };
        schedule(updated);
        if (fork) write(tab, freshKey, null);
    }
    active = { ...active, formData, step, review };
    write(tab, draftTab, active);
}

export function readAttempt() {
    const attempt = read(tab, attemptKey);
    return valid(attempt) && attempt.revision && !attempt.fingerprint ? attempt : null;
}

export function prepareAttempt(form) {
    if (active) active.submitted = true;
    if (!active || !valid(active) || !sameOrder(active.formData, form) || !write(tab, draftTab, active)) {
        throw new Error('이 탭에서 초안을 보관할 수 없어요. 브라우저의 사이트 저장 공간을 확인해 주세요.');
    }
    const old = readAttempt();
    if (old?.draftId === active.id && old.revision === active.revision) return old;
    const attempt = { requestId: uniqueId(), draftId: active.id, revision: active.revision, updated: active.updated };
    saveAttempt(attempt);
    return attempt;
}

export function saveAttempt(attempt) {
    if (!write(tab, attemptKey, attempt)) throw new Error('이 탭에서 주문 요청을 보관할 수 없어요. 사이트 저장 공간을 확인해 주세요.');
    if (attempt.orderId) {
        const { draftId, revision, updated } = attempt;
        write(local, refPrefix + attempt.orderId, { draftId, revision, updated });
    }
}

export function rememberRetry(token, status) {
    if (readAttempt()?.ownerToken !== token) return false;
    return write(tab, retryKey, status);
}

export function takeRetry() {
    const status = read(tab, retryKey);
    write(tab, retryKey, null);
    return status === 'failed' ? '결제에 실패했어요. 주문 내용을 확인하고 다시 시도해 주세요.'
        : status === 'cancelled' ? '결제를 취소했어요. 주문 내용은 그대로예요.' : '';
}

function retire(draftId, revision) {
    if (read(local, draftPrefix + draftId)?.revision === revision) write(local, draftPrefix + draftId, null);
    const current = read(tab, draftTab);
    if (current?.id === draftId && current.revision === revision) {
        write(tab, draftTab, null);
        write(tab, freshKey, true);
        write(tab, retryKey, null);
    }
    if (active?.id === draftId && active.revision === revision) active = null;
}

export function deleteDraft() {
    if (!active) return;
    const { id, revision } = active;
    retire(id, revision);
    if (readAttempt()?.draftId === id) write(tab, attemptKey, null);
    for (const key of keys()) {
        if (key.startsWith(refPrefix) && read(local, key)?.draftId === id) write(local, key, null);
    }
    write(tab, freshKey, true);
    location.reload();
}

export function finishPaidDraft(token, orderId) {
    const attempt = readAttempt();
    const refKey = refPrefix + orderId;
    const sameAttempt = attempt && (attempt.ownerToken === token || attempt.orderId === orderId);
    const paid = read(local, refKey) ?? (sameAttempt && attempt);
    if (paid?.draftId && paid.revision) retire(paid.draftId, paid.revision);
    write(local, refKey, null);
    if (sameAttempt) write(tab, attemptKey, null);
}
