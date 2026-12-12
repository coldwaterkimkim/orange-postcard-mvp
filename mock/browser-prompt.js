import { createHandoff, instagramOS, journey, markSeen, readHandoff, resumeFromMenu, skipPrompt } from './handoff.mjs';

function showPrompt(trigger, os, cta_position) {
    const source = new URL(location.href);
    const dialog = document.createElement('dialog');
    dialog.id = 'browser-prompt';
    dialog.setAttribute('aria-labelledby', 'browser-title');
    dialog.setAttribute('aria-describedby', 'browser-reason');
    dialog.innerHTML = `
        <button type="button" id="browser-close" aria-label="닫기">
            <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <path d="M5 5l14 14M19 5L5 19"/>
            </svg>
        </button>
        <svg id="browser-arrow" aria-hidden="true" viewBox="0 0 150 148" fill="none"
            stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6 142c39-7 79-40 71-60-6-16-30 1-16 12 20 16 62-26 78-88"/>
            <path d="M113 28q15-11 26-22 1 19 6 33"/>
        </svg>
        <div id="browser-guide">
            <h2 id="browser-title" tabindex="-1" autofocus aria-label="오른쪽 위 더보기를 누르고 외부 브라우저에서 열기를 선택해 주세요.">
                오른쪽 위 ⋯를 누르고<br>
                <strong><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M14 3h7v7M21 3L10 14"/>
                </svg>외부 브라우저에서 열기</strong>를<br>
                선택해 주세요.
            </h2>
            <p id="browser-reason">더 안정적인 작성과 결제를 위해 추천해요.</p>
        </div>
        <div id="browser-actions">
            <button type="button" id="browser-continue">여기서 계속 작성하기</button>
            <button type="button" id="browser-copy">작성 링크 복사하기</button>
            <p role="status"></p>
            <input type="text" readonly hidden aria-label="복사할 작성 링크" spellcheck="false">
        </div>`;
    const find = selector => dialog.querySelector(selector);
    const copy = find('#browser-copy');
    const status = find('[role="status"]');
    const field = find('input');
    let url;
    let menuURL;
    function emit(name, extra) {
        journey(name, { os, cta_position, ...extra });
    }
    function dismiss(method) {
        if (!dialog.open) return;
        if (location.href === menuURL?.href) {
            try { history.replaceState(history.state, '', source); } catch { /* Keep the page usable. */ }
        }
        dialog.close();
        dialog.remove();
        window.removeEventListener('pagehide', leave);
        trigger.focus({ preventScroll: true });
        if (method) emit('inapp_prompt_closed', { close_method: method });
    }
    function leave() { dismiss(); }
    function prepareHandoff() {
        if (!url || !readHandoff(url)) {
            url = createHandoff(source, cta_position);
            // Opening from Instagram's menu uses the page URL, not the clipboard.
            menuURL = new URL('/' + url.search, source.origin);
            try { history.replaceState(history.state, '', menuURL); } catch { /* Copy still works. */ }
        }
        return url.searchParams.get('handoff_id');
    }
    find('#browser-close').onclick = () => dismiss('button');
    dialog.oncancel = event => { event.preventDefault(); dismiss('escape'); };
    dialog.onclick = event => {
        if (event.target === dialog) dismiss('backdrop');
    };
    find('#browser-continue').onclick = () => {
        emit('inapp_continue_selected');
        dismiss();
        location.assign(trigger.href);
    };
    copy.onclick = async () => {
        if (copy.hasAttribute('aria-disabled')) return;
        const details = { method: 'copy', handoff_id: prepareHandoff() };
        emit('external_open_attempted', details);
        copy.setAttribute('aria-disabled', 'true');
        try {
            await navigator.clipboard.writeText(url.href);
            emit('external_link_copied', details);
            field.hidden = true;
            status.textContent = '작성 링크를 복사했어요. 브라우저 주소창에 붙여넣어 주세요.';
        } catch {
            if (!dialog.open) return;
            status.textContent = '아래 링크를 길게 눌러 직접 복사해 주세요.';
            field.value = url.href;
            field.hidden = false;
            field.focus();
            field.select();
            field.setSelectionRange(0, field.value.length);
        } finally { copy.removeAttribute('aria-disabled'); }
    };
    document.body.append(dialog);
    dialog.showModal();
    markSeen();
    // Preparing the menu URL does not tell us whether the user opened it.
    emit('inapp_prompt_viewed', { handoff_id: prepareHandoff() });
    window.addEventListener('pagehide', leave, { once: true });
}

export function setupBrowserPrompt() {
    resumeFromMenu();
    const os = instagramOS(navigator.userAgent);
    if (!os || !window.HTMLDialogElement?.prototype.showModal || !window.crypto?.getRandomValues) return;
    let shown = false;
    for (const [position, selector] of [['top', '#hero-cta-button'], ['bottom', 'a.postcard-cta'], ['sticky', 'a.postcard-stamp']]) {
        const trigger = document.querySelector(selector);
        trigger?.addEventListener('click', event => {
            if (shown || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey ||
                event.shiftKey || event.altKey || skipPrompt()) return;
            showPrompt(trigger, os, position);
            shown = true;
            event.preventDefault();
        });
    }
}
