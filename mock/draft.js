import { normalizePhone } from '../write/phone-field.jsx';

const prefix = 'postcard.mock.';
const draftPrefix = prefix + 'draft.';
const draftTab = prefix + 'tab';
const attemptKey = prefix + 'checkout';
const retryKey = prefix + 'retry';
const freshKey = prefix + 'fresh';
const legacyKey = 'letterave_formData';
let active = null;

function read(storage, key) {
    try { return JSON.parse(storage.getItem(key)); }
    catch { return null; }
}

export function uniqueId() {
    // getRandomValues works on HTTP LAN origins as well.
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

function records() {
    return Object.keys(localStorage).filter(key => key.startsWith(draftPrefix))
        .map(key => read(localStorage, key)).filter(Boolean);
}

function normalize(form) {
    return { ...form, receiverPhone: normalizePhone(form.receiverPhone), senderPhone: normalizePhone(form.senderPhone) };
}

export function readDraft() {
    const previous = read(sessionStorage, draftTab);
    if (!previous && sessionStorage.getItem(freshKey)) return null;
    const local = previous ? read(localStorage, draftPrefix + previous.id) : null;
    // A tab returning after another tab edited the draft keeps its own version.
    active = previous && local ? previous : !previous && records().sort((a, b) => b.updated - a.updated)[0];
    if (!active && !previous) {
        const legacy = read(localStorage, legacyKey);
        if (legacy && typeof legacy === 'object') {
            active = { id: uniqueId(), formData: normalize(legacy), step: 1, legacy: JSON.stringify(legacy) };
        }
    }
    if (active) return { ...active, formData: normalize(active.formData) };
    return null;
}

export function saveDraft({ formData, step, review = null }) {
    // Do not create an empty recovery record merely by opening the writing page.
    if (!active && !['message','receiverName','receiverPhone','senderName','senderPhone'].some(k => formData[k])) return;
    const stored = active && read(localStorage, draftPrefix + active.id);
    if (active && stored && step === active.step && JSON.stringify(review) === JSON.stringify(active.review ?? null) &&
        JSON.stringify(formData) === JSON.stringify(active.formData)) {
        sessionStorage.setItem(draftTab, JSON.stringify(active));
        return;
    }
    // Fork when another tab has advanced (or completed) the same saved version.
    const fork = !active || (active.revision && active.revision !== stored?.revision);
    const draft = {
        id: fork ? uniqueId() : active.id, revision: uniqueId(), updated: Date.now(),
        formData, step, review, ...(active?.legacy && { legacy: active.legacy }),
    };
    try {
        sessionStorage.setItem(draftTab, JSON.stringify(draft));
        localStorage.setItem(draftPrefix + draft.id, JSON.stringify(draft));
        active = draft;
        sessionStorage.removeItem(freshKey);
    } catch { /* prepareAttempt checks storage before submitting. */ }
}

export function orderFields(form) {
    return { message: form.message, receiverName: form.receiverName.trim(), receiverPhone: form.receiverPhone,
        senderName: form.senderName?.trim() ?? '', senderPhone: form.senderPhone };
}

export const readAttempt = () => read(sessionStorage, attemptKey);

export function prepareAttempt(form) {
    const fingerprint = JSON.stringify(orderFields(form));
    const old = readAttempt();
    if (old?.fingerprint === fingerprint) return old;
    const attempt = { requestId: uniqueId(), fingerprint, draftId: active?.id };
    saveAttempt(attempt);
    return attempt;
}

export function saveAttempt(attempt) {
    try {
        sessionStorage.setItem(attemptKey, JSON.stringify(attempt));
        if (attempt.orderId && attempt.draftId) {
            // A sender opening a payment link in a different tab can retire its draft.
            localStorage.setItem(prefix + 'order.' + attempt.orderId, JSON.stringify({
                draftId: attempt.draftId, fingerprint: attempt.fingerprint,
            }));
        }
    } catch { throw new Error('이 탭에서 초안을 보관할 수 없어요. 브라우저의 사이트 저장 공간을 확인해 주세요.'); }
}

export function rememberRetry(token, status) {
    if (readAttempt()?.ownerToken !== token) return false;
    sessionStorage.setItem(retryKey, status);
    return true;
}

export function takeRetry() {
    const status = sessionStorage.getItem(retryKey);
    sessionStorage.removeItem(retryKey);
    return status === 'failed' ? '결제에 실패했어요. 주문 내용을 확인하고 다시 시도해 주세요.'
        : status === 'cancelled' ? '결제를 취소했어요. 주문 내용은 그대로예요.' : '';
}

function matchesPaidDraft(draft, fingerprint) {
    if (!draft || JSON.stringify(orderFields(draft.formData)) !== fingerprint) return false;
    const { review, formData } = draft;
    // Another tab can still be editing the completed order's original draft.
    if (review?.mode === 'message') return review.message === formData.message;
    if (review?.mode === 'receiver' || review?.mode === 'sender') {
        const name = review.mode + 'Name', phone = review.mode + 'Phone';
        return review[name] === formData[name] && review[phone] === formData[phone];
    }
    return true;
}

export function finishPaidDraft(token, orderId) {
    const attempt = readAttempt();
    const refKey = prefix + 'order.' + orderId;
    const paid = read(localStorage, refKey) || (attempt?.ownerToken === token && attempt);
    if (paid?.draftId) {
        const current = read(localStorage, draftPrefix + paid.draftId);
        if (matchesPaidDraft(current, paid.fingerprint)) {
            localStorage.removeItem(draftPrefix + current.id);
            if (current.legacy && JSON.stringify(read(localStorage, legacyKey)) === current.legacy) localStorage.removeItem(legacyKey);
        }
        const tab = read(sessionStorage, draftTab);
        if (tab?.id === paid.draftId && matchesPaidDraft(tab, paid.fingerprint)) {
            sessionStorage.removeItem(draftTab);
            sessionStorage.setItem(freshKey, '1');
        }
        localStorage.removeItem(refKey);
    }
    if (attempt?.ownerToken === token) sessionStorage.removeItem(attemptKey);
}
