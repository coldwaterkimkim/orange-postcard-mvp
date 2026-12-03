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

export function orderInput(body) {
    fields(body, ['requestId', 'message', 'receiverName', 'receiverPhone', 'senderName', 'senderPhone']);
    if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(body.requestId)) {
        throw new HttpError(400, '주문 요청 번호를 확인해 주세요.');
    }
    const message = body.message;
    if (typeof message !== 'string' || !message.trim() || message.length > 150 ||
        message.split('\n').length > 5 || /[\p{Cc}]/u.test(message.replaceAll('\n', '')) ||
        Array.from(message.matchAll(emojiRegex())).some(([symbol]) => /\p{Emoji_Presentation}|[\uFE0F\u200D\u20E3]/u.test(symbol))) {
        throw new HttpError(400, '엽서 내용을 확인해 주세요.');
    }
    const receiverName = singleLine(body.receiverName, 80);
    const senderName = singleLine(body.senderName === undefined ? '' : body.senderName, 80, false);
    if (![receiverName, senderName].every(name => /^[가-힣ㄱ-ㅎㅏ-ㅣa-zA-Z ]*$/u.test(name))) {
        throw new HttpError(400, '이름을 확인해 주세요.');
    }
    // The writing form sends normalized domestic digits. Only the recipient can use a landline.
    const mobile = /^010\d{8}$/;
    const receiverPhone = singleLine(body.receiverPhone, 11);
    const senderPhone = singleLine(body.senderPhone, 11);
    if (!mobile.test(senderPhone) || !(mobile.test(receiverPhone) || /^070\d{8}$/.test(receiverPhone) ||
        /^(02|03[1-3]|04[1-4]|05[1-5]|06[1-4])\d{7,8}$/.test(receiverPhone))) {
        throw new HttpError(400, '연락처를 확인해 주세요.');
    }
    return { requestId: body.requestId, message, receiverName, receiverPhone, senderName, senderPhone };
}
