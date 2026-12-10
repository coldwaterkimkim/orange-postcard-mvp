import { PREVIEW_APP_ORIGIN, PREVIEW_POSTCODE_ORIGIN } from './preview-origins.mjs';

(() => {
    if (location.origin === PREVIEW_POSTCODE_ORIGIN) {
        const notice = document.createElement('p');
        notice.textContent = '주소 검색은 엽서의 주소 입력 화면에서 열어 주세요.';
        document.body.replaceChildren(notice);
        return;
    }
    const lock = document.getElementById('preview-lock');
    const content = document.getElementById('preview-content');
    const form = document.getElementById('preview-form');
    const input = document.getElementById('preview-pin');
    const error = document.getElementById('preview-error');
    const note = document.getElementById('preview-note');
    const submit = form.querySelector('button[type="submit"], button:not([type])');
    const expected = document.querySelector('meta[name="postcard-preview-pin"]')?.content.toLowerCase();
    const sessionKey = 'postcard.preview.pinDigest';
    const storageNotice = '이 탭에서 PIN을 기억할 수 없어요. 다음 페이지에서 다시 입력해 주세요.';
    let checking = false;
    let opened = false;

    function loadScript(marker) {
        const url = new URL(marker.dataset.previewScript, document.baseURI);
        if (url.origin !== location.origin || !['https:', 'http:'].includes(url.protocol)) {
            throw new Error('Invalid preview script');
        }
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.async = false;
            script.src = url.href;
            script.referrerPolicy = 'no-referrer';
            script.onload = resolve;
            script.onerror = reject;
            marker.replaceWith(script);
        });
    }

    async function openPage(remembered) {
        if (opened) return;
        opened = true;
        window.__POSTCARD_PREVIEW__ = true;
        window.__POSTCARD_MOCK__ = true;
        window.__POSTCARD_SHARE_ORIGIN__ = location.hostname.endsWith('.vercel.app') ? PREVIEW_APP_ORIGIN : location.origin;
        window.__POSTCARD_POSTCODE_ORIGIN__ = PREVIEW_POSTCODE_ORIGIN;
        document.body.replaceChildren(content.content);
        if (!remembered) {
            const status = document.createElement('p');
            status.setAttribute('role', 'status');
            status.textContent = storageNotice;
            document.body.prepend(status);
        }
        try {
            for (const marker of document.querySelectorAll('template[data-preview-script]')) {
                await loadScript(marker);
            }
        } catch {
            const message = document.createElement('p');
            message.setAttribute('role', 'alert');
            message.textContent = '화면을 불러오지 못했어요. 연결을 확인한 뒤 새로고침해 주세요.';
            document.body.prepend(message);
        }
    }

    function showError(message) {
        error.textContent = message;
        error.hidden = false;
    }

    // The form never navigates or sends the PIN. Verification stays in this tab.
    form.noValidate = true;
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (checking || opened || submit.disabled) return;
        if (!/^[0-9]{4}$/.test(input.value)) {
            showError('숫자 네 자리 PIN을 입력해 주세요.');
            input.setAttribute('aria-invalid', 'true');
            input.focus();
            return;
        }
        checking = true;
        submit.disabled = true;
        input.readOnly = true;
        try {
            const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.value));
            const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
            if (digest !== expected) {
                showError('PIN이 맞지 않아요. 다시 입력해 주세요.');
                input.setAttribute('aria-invalid', 'true');
                input.focus();
                input.select();
                return;
            }
            input.value = '';
            let remembered = true;
            try { sessionStorage.setItem(sessionKey, digest); }
            catch { remembered = false; }
            await openPage(remembered);
        } catch {
            showError('PIN을 확인할 수 없어요. HTTPS 주소로 다시 열어 주세요.');
        } finally {
            checking = false;
            submit.disabled = false;
            input.readOnly = false;
        }
    });
    input.addEventListener('input', () => {
        input.removeAttribute('aria-invalid');
        error.textContent = '';
    });

    if (/^[a-f0-9]{64}$/.test(expected)) {
        try {
            if (sessionStorage.getItem(sessionKey) === expected) {
                openPage(true);
                return;
            }
        } catch {
            if (note) note.textContent = storageNotice;
        }
        if (!window.crypto?.subtle) {
            showError('이 주소에서는 PIN을 확인할 수 없어요. HTTPS 주소로 열어 주세요.');
            submit.disabled = input.disabled = true;
        }
    } else {
        showError('미리보기 PIN 설정을 확인할 수 없어요.');
        submit.disabled = input.disabled = true;
    }
    lock.hidden = false;
})();
