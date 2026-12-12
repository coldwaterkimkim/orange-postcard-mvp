import { createHandoff, instagramOS, journey, markSeen, readHandoff, resumeFromMenu, skipPrompt } from './handoff.mjs';

function showPrompt(trigger, os, cta_position) {
    const source = new URL(location.href);
    const dialog = document.createElement('dialog');
    dialog.id = 'browser-prompt';
    dialog.setAttribute('aria-labelledby', 'browser-title');
    dialog.setAttribute('aria-describedby', 'browser-reason');
    dialog.innerHTML = `
        <header><button type="button" id="browser-close">닫기</button></header>
        <h2 id="browser-title" tabindex="-1" autofocus>브라우저에서 열어주세요.</h2>
        <p id="browser-reason">더 안정적인 작성과 결제를 위해 Safari 또는 Chrome에서 열어보시는 걸 추천해요.</p>
        <button type="button" class="browser-primary" id="browser-open">브라우저에서 열기</button>
        <div id="browser-guide" hidden>
            <p tabindex="-1" id="browser-help"></p>
            <button type="button" class="browser-primary" id="browser-copy">작성 링크 복사하기</button>
            <p role="status"></p>
            <input type="text" readonly hidden aria-label="복사할 작성 링크" spellcheck="false">
        </div>
        <button type="button" id="browser-continue">여기서 계속 작성하기</button>`;
    const find = selector => dialog.querySelector(selector);
    const guide = find('#browser-guide');
    const open = find('#browser-open');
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
    function attempt(method) {
        if (!url || !readHandoff(url)) {
            url = createHandoff(source, cta_position);
            // Opening from Instagram's menu uses the page URL, not the clipboard.
            menuURL = new URL('/' + url.search, source.origin);
            try { history.replaceState(history.state, '', menuURL); } catch { /* Copy still works. */ }
        }
        const details = { method, handoff_id: url.searchParams.get('handoff_id') };
        emit('external_open_attempted', details);
        return details;
    }
    find('#browser-close').onclick = () => dismiss('button');
    dialog.oncancel = event => { event.preventDefault(); dismiss('escape'); };
    dialog.onclick = event => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) {
            dismiss('backdrop');
        }
    };
    find('#browser-continue').onclick = () => {
        emit('inapp_continue_selected');
        dismiss();
        location.assign(trigger.href);
    };
    open.onclick = () => {
        emit('external_browser_selected');
        const android = os === 'android';
        const help = find('#browser-help');
        help.textContent = (android ? '브라우저가 열리지 않으면 ' : '') +
            '인스타그램 더보기(⋯) 메뉴에서 ‘외부 브라우저에서 열기’를 선택해 주세요. 메뉴가 없다면 아래 링크를 복사해 ' +
            (android ? 'Chrome' : 'Safari') + ' 주소창에 붙여넣어 주세요.';
        open.hidden = true;
        guide.hidden = false;
        help.focus({ preventScroll: true });
        attempt(android ? 'intent' : 'menu');
        if (android) {
            // Keep the guide in place even if the app silently ignores the user-initiated intent.
            const intent = document.createElement('a');
            intent.href = 'intent://' + url.host + url.pathname + url.search +
                '#Intent;scheme=' + url.protocol.slice(0, -1) + ';action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end';
            intent.click();
        }
    };
    copy.onclick = async () => {
        if (copy.hasAttribute('aria-disabled')) return;
        const details = attempt('copy');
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
    emit('inapp_prompt_viewed');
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
