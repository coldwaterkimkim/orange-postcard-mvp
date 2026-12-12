import emojiRegex from 'emoji-regex';

export class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function fields(body, allowed) {
    if (!body || Array.isArray(body) || typeof body !== 'object' ||
        Object.keys(body).some(key => !allowed.includes(key))) {
        throw new HttpError(400, '요청 항목을 확인해 주세요.');
    }
}

export function singleLine(value, max, required = true) {
    if (typeof value !== 'string' || value.length > max || /[\p{Cc}]/u.test(value) ||
        (required && !value.trim())) {
        throw new HttpError(400, '입력한 내용을 확인해 주세요.');
    }
    return value.trim();
}

function name(value, required = true) {
    const result = singleLine(value, 80, required);
    if (!/^[가-힣ㄱ-ㅎㅏ-ㅣa-zA-Z ]*$/u.test(result)) throw new HttpError(400, '이름을 확인해 주세요.');
    return result;
}
const mobile = /^010\d{8}$/;

function senderContact(body, requireName) {
    const senderName = name(body.senderName === undefined && !requireName ? '' : body.senderName, requireName);
    const senderPhone = singleLine(body.senderPhone, 11);
    if (!mobile.test(senderPhone)) throw new HttpError(400, '연락처를 확인해 주세요.');
    return { senderName, senderPhone };
}

export function lookupInput(body) {
    fields(body, ['senderName', 'senderPhone', 'purpose']);
    const { purpose = 'lookup' } = body;
    if (!['lookup', 'inquiry', 'reply_notification', 'link_order'].includes(purpose)) {
        throw new HttpError(400, '인증 목적을 확인해 주세요.');
    }
    return { ...senderContact(body, true), purpose };
}

function plainText(value, allowLineBreaks, errorMessage) {
    const normalized = typeof value === 'string' ? value.replaceAll('\r\n', '\n') : '';
    const text = normalized.trim();
    const checked = allowLineBreaks ? normalized.replaceAll('\n', '') : normalized;
    if (!text || !text.isWellFormed() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(checked)) {
        throw new HttpError(400, errorMessage);
    }
    return text;
}

export function giftMessageInput(body) {
    fields(body, ['title', 'description']);
    const error = '깜짝 문구의 내용을 확인해 주세요.';
    return { title: plainText(body.title, false, error), description: plainText(body.description, true, error) };
}

function validRequestId(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(value);
}

export function inquiryInput(input) {
    fields(input, ['requestId', 'orderId', 'body']);
    if (!validRequestId(input.requestId)) throw new HttpError(400, '문의 요청 번호를 확인해 주세요.');
    if (input.orderId !== null && (typeof input.orderId !== 'string' ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.orderId))) {
        throw new HttpError(400, '관련 주문을 확인해 주세요.');
    }
    return { requestId: input.requestId, orderId: input.orderId === null ? null : input.orderId.toLowerCase(),
        body: plainText(input.body, true, '문의 내용을 확인해 주세요.') };
}

export function inquiryReplyInput(input) {
    fields(input, ['body']);
    return plainText(input.body, true, '답변 내용을 확인해 주세요.');
}

export function guestInquiryInput(input) {
    fields(input, ['requestId', 'senderName', 'senderPhone', 'body']);
    const { requestId, body } = inquiryInput({ requestId: input.requestId, body: input.body, orderId: null });
    return { requestId, body, ...senderContact(input, true) };
}

export function orderInput(body) {
    fields(body, ['requestId', 'message', 'receiverName', 'receiverPhone', 'senderName', 'senderPhone']);
    if (!validRequestId(body.requestId)) {
        throw new HttpError(400, '주문 요청 번호를 확인해 주세요.');
    }
    const message = body.message;
    if (typeof message !== 'string' || !message.trim() || message.length > 150 ||
        message.split('\n').length > 5 || /[\p{Cc}]/u.test(message.replaceAll('\n', '')) ||
        Array.from(message.matchAll(emojiRegex())).some(([symbol]) => /\p{Emoji_Presentation}|[\uFE0F\u200D\u20E3]/u.test(symbol))) {
        throw new HttpError(400, '엽서 내용을 확인해 주세요.');
    }
    const receiverName = name(body.receiverName);
    // An exact retry may still refer to a legacy order whose sender name was optional.
    const { senderName, senderPhone } = senderContact(body, false);
    const receiverPhone = singleLine(body.receiverPhone, 11);
    if (!(mobile.test(receiverPhone) || /^070\d{8}$/.test(receiverPhone) ||
        /^(02|03[1-3]|04[1-4]|05[1-5]|06[1-4])\d{7,8}$/.test(receiverPhone))) {
        throw new HttpError(400, '연락처를 확인해 주세요.');
    }
    return { requestId: body.requestId, message, receiverName, receiverPhone, senderName, senderPhone };
}
