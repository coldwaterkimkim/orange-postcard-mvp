export async function api(path, { token, body, signal, readResponse = true } = {}) {
    if (token?.reference) {
        path = 'lookup/' + path;
        token = token.reference;
    }
    let response;
    try {
        const prefix = window.__POSTCARD_SANDBOX__ && !path.startsWith('admin/') ? '/api/admin/sandbox/' : '/api/';
        response = await fetch(prefix + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                ...(token && { Authorization: 'Bearer ' + token }),
                ...(body !== undefined && { 'Content-Type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            signal,
        });
    } catch (error) {
        if (error.name === 'AbortError') throw error;
        throw new Error('개발 서버에 연결할 수 없어요. 연결을 확인하고 다시 시도해 주세요.');
    }
    if (!response.ok) {
        const messages = {
            400: '입력한 내용을 다시 확인해 주세요.',
            401: '링크를 확인해 주세요. 받은 링크 전체를 다시 열어 주세요.',
            403: '이 화면에 접근할 권한이 없어요.',
            404: '주문을 찾을 수 없어요. 받은 링크를 다시 확인해 주세요.',
            409: '주문 상태가 바뀌었어요. 상태를 다시 확인해 주세요.',
        };
        const error = new Error(messages[response.status] || '처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.');
        error.status = response.status;
        throw error;
    }
    if (readResponse) return response.json();
}

export function tokenFromLink() {
    return location.hash.slice(1);
}

export function orderPath(page, token) {
    if (page === 'pay' || page === 'complete') return '/' + page + '/';
    return '/' + page + '/#' + encodeURIComponent(token);
}

export function inquiryPath(id) {
    return '/inquiries/#' + encodeURIComponent(id);
}

export function won(amount) {
    return Number(amount).toLocaleString('ko-KR') + '원';
}
