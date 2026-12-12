import { copySucceeded, shareKeys, track } from './analytics.mjs';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { RecipientPreview } from './address.jsx';
import { api, orderPath } from './client.js';
import { GiftMessageFields, validGiftMessage } from './gift-message.jsx';
import { recipientLinks, recipientMessage } from './recipient-links.mjs';

export function absoluteOrderLink(page, token) {
    const origin = window.__POSTCARD_SHARE_ORIGIN__ || location.origin;
    return new URL(orderPath(page, token), origin).href;
}

function copySelection(dialog, url) {
    // On HTTP LAN the clipboard API is unavailable. The temporary selection must be
    // inside the active modal, and the command must run during the copy-button click.
    const field = document.createElement('textarea');
    field.className = 'clipboard-selection';
    field.tabIndex = -1;
    field.readOnly = true;
    field.setAttribute('aria-label', '복사할 받는 분 전용 링크');
    field.value = url;
    dialog.append(field);
    try {
        field.focus({ preventScroll: true });
        field.select();
        field.setSelectionRange(0, url.length);
        return document.activeElement === field && field.selectionStart === 0 && field.selectionEnd === url.length
            && document.execCommand('copy') === true;
    } catch {
        return false;
    } finally {
        field.remove();
    }
}

async function copyRecipientLink(el, url, save, isCurrent) {
    let deferredCopy;
    // Safari needs the clipboard request during the tap. Supply the text only after
    // the server confirms the wording, so a failed save never writes a stale link.
    if (save && window.isSecureContext && window.ClipboardItem && navigator.clipboard?.write) {
        const content = save.then(() => {
            if (!isCurrent()) throw new Error('Dialog closed');
            return new Blob([url], { type: 'text/plain' });
        });
        content.catch(() => {}); // The browser can decline before reading the item.
        try {
            const item = new ClipboardItem({ 'text/plain': content });
            deferredCopy = navigator.clipboard.write([item]).then(() => true, () => false);
        } catch { /* Older browsers may accept only a resolved clipboard item. */ }
    }
    if (save) await save;
    if (!isCurrent()) return false;
    if (deferredCopy && await deferredCopy) return true;
    if (!isCurrent()) return false;
    try {
        if (window.isSecureContext && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(url);
            return true;
        }
    } catch { /* Try a selection when the clipboard API is unavailable or denied. */ }
    return isCurrent() && copySelection(el, url);
}

function ShareDialog({ metrics, shareToken, senderName, giftMessage, saving, onSave, onCopied, triggerRef, onClose }) {
    const dialog = useRef(null);
    const title = useRef(null);
    const manualField = useRef(null);
    const [page, setPage] = useState(null);
    const activeCopy = useRef(null);
    const [busy, setBusy] = useState(false);
    const [screen, setScreen] = useState('choices');
    const [giftDraft, setGiftDraft] = useState(null);
    const [editing, setEditing] = useState(false);
    const beforeEdit = useRef(null);
    const editButton = useRef(null);
    const wasEditing = useRef(false);
    const [saveError, setSaveError] = useState('');
    const gift = page === 'gift-address';
    const message = giftDraft ?? giftMessage ?? recipientMessage('gift-address', senderName);
    const valid = !gift || validGiftMessage(message);
    const locked = busy || saving;
    const details = shareKeys(metrics, gift ? 'gift' : 'postcard');
    const wasCustomized = useRef(false);
    function editStarted() {
        const original = recipientMessage('gift-address', senderName);
        wasCustomized.current = message.title !== original.title || message.description !== original.description;
        track('gift_edit_started', { ...metrics, previously_customized: wasCustomized.current });
    }
    function editCancelled() {
        track('gift_edit_cancelled', { ...metrics, previously_customized: wasCustomized.current });
    }
    function editCompleted() {
        const previous = beforeEdit.current ?? recipientMessage('gift-address', senderName);
        const title = previous.title !== message.title;
        const description = previous.description !== message.description;
        track('gift_edit_completed', { ...metrics, changed_fields: title && description ? 'both' :
            title ? 'title' : description ? 'description' : 'none' });
    }
    function close() {
        if (editing) editCancelled();
        onClose();
    }

    useLayoutEffect(() => {
        if (screen === 'preview') track('share_preview_viewed', details);
    }, [screen, page]);

    useLayoutEffect(() => {
        const el = dialog.current;
        const trigger = triggerRef.current;
        el.showModal();
        track('share_modal_opened', metrics);
        return () => {
            activeCopy.current = null;
            el.close();
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        };
    }, [triggerRef]);

    useLayoutEffect(() => {
        dialog.current.scrollTop = 0;
        if (manualField.current) {
            const field = manualField.current;
            field.focus();
            field.select();
            field.setSelectionRange(0, field.value.length);
        } else if (screen === 'choices' && page) {
            dialog.current.querySelector('button[value="' + page + '"]').focus();
        } else if (screen === 'preview' && editing) {
            const field = dialog.current.querySelector('textarea[name="title"]');
            field.focus();
            field.setSelectionRange(field.value.length, field.value.length);
        } else if (screen === 'preview' && wasEditing.current) {
            editButton.current.focus();
        } else {
            title.current.focus({ preventScroll: true });
        }
        wasEditing.current = editing;
    }, [page, screen, editing]);

    async function copy() {
        const el = dialog.current;
        if (!el?.open || activeCopy.current || saving || !valid) return;
        track('share_copy_attempted', { ...details, method: 'automatic' });
        const attempt = Symbol();
        activeCopy.current = attempt;
        setBusy(true);
        setSaveError('');
        const url = absoluteOrderLink(page, shareToken);
        const isCurrent = () => activeCopy.current === attempt && el.open;
        try {
            // Another tab may have changed the wording since this preview opened.
            const save = gift ? onSave({ title: message.title.trim(), description: message.description.trim() }) : null;
            const copied = await copyRecipientLink(el, url, save, isCurrent);
            if (copied) {
                if (editing) { editCompleted(); setEditing(false); }
                copySucceeded(details);
                onCopied();
            } else if (isCurrent()) track('share_copy_failed', { ...details, reason_code: 'clipboard' });
            if (isCurrent()) setScreen(copied ? 'copied' : 'manual');
        } catch (error) {
            if (isCurrent()) track('share_copy_failed', { ...details, reason_code: 'save' });
            if (isCurrent()) setSaveError(error.status === 413
                ? '문구가 너무 길어 저장할 수 없어요. 제목이나 설명을 줄여 주세요.'
                : '깜짝 문구를 저장하지 못했어요. 다시 시도해 주세요.');
        } finally {
            if (isCurrent()) { activeCopy.current = null; setBusy(false); }
        }
    }

    function onManualCopy(event) {
        const field = event.currentTarget;
        const nativeEvent = event.nativeEvent;
        if (!nativeEvent.isTrusted || field.selectionStart !== 0 || field.selectionEnd !== field.value.length) return;
        track('share_copy_attempted', { ...details, method: 'manual' });
        // Leave the selected field in place through the browser's default copy action.
        window.setTimeout(() => {
            if (nativeEvent.defaultPrevented) return track('share_copy_failed', { ...details, reason_code: 'clipboard' });
            copySucceeded(details);
            onCopied();
            if (field.isConnected && dialog.current?.open) setScreen('copied');
        }, 0);
    }

    const mode = recipientLinks[page];
    const headings = {
        choices: '받는 분께 어떻게 보여드릴까요?',
        preview: mode?.choice,
        copied: mode?.copiedTitle,
        manual: '링크를 직접 복사해 주세요',
    };
    return <dialog ref={dialog} className="order-dialog share-dialog" aria-labelledby="share-dialog-title"
        onCancel={e => { e.preventDefault(); close(); }}>
        <header className="panel-heading">
            <h2 ref={title} tabIndex={-1} id="share-dialog-title"
                className={screen === 'copied' ? 'share-copy-success' : undefined}>{headings[screen]}</h2>
            <button type="button" className="text-button" onClick={close}>닫기</button>
        </header>
        {screen === 'choices' && <div className="share-choices">
            {Object.entries(recipientLinks).map(([page, mode]) => (
                <button key={page} value={page} type="button" className="share-choice"
                    aria-labelledby={page + '-choice'} aria-describedby={page + '-explanation'}
                    onClick={() => {
                        track('share_mode_selected', shareKeys(metrics, page === 'gift-address' ? 'gift' : 'postcard'));
                        if (page === 'gift-address' && !validGiftMessage(message)) {
                            editStarted();
                            setEditing(true);
                        }
                        setPage(page);
                        setScreen('preview');
                    }}>
                    <img src={mode.image} alt="" />
                    <span><strong id={page + '-choice'}>{mode.choice}</strong>
                        <span id={page + '-explanation'}>{mode.explanation}</span></span>
                </button>
            ))}
        </div>}
        {screen === 'preview' && <>
            <RecipientPreview message={gift ? message : recipientMessage(page, senderName)}
                editButton={gift && <div className="gift-edit-tools">
                    {editing && <button type="button" disabled={locked} onClick={() => {
                        editCancelled();
                        setGiftDraft(beforeEdit.current);
                        setSaveError('');
                        setEditing(false);
                    }}><span>취소</span></button>}
                    <button ref={editButton} type="button" disabled={locked || (editing && !valid)} onClick={() => {
                        if (editing) editCompleted();
                        else {
                            editStarted();
                            beforeEdit.current = { title: message.title, description: message.description };
                            setGiftDraft(beforeEdit.current);
                        }
                        setSaveError('');
                        setEditing(!editing);
                    }}><span>{editing ? '완료' : '문구 변경'}</span></button>
                </div>}>
                {gift && editing && <GiftMessageFields value={message} disabled={locked} onChange={next => {
                    setGiftDraft(next);
                    setSaveError('');
                }} />}
            </RecipientPreview>
            {saveError && <p className="error" role="alert">{saveError}</p>}
            <button type="button" className="postcard-cta action" disabled={!valid || locked}
                onClick={copy}>이 링크 복사하기</button>
        </>}
        {screen === 'manual' && <div className="link-field"><label>받는 분 전용 링크
            <input ref={manualField} type="text" value={absoluteOrderLink(page, shareToken)} readOnly spellCheck={false}
                autoCapitalize="none" aria-describedby="manual-copy-help" onCopy={onManualCopy} /></label>
            <p className="field-help" id="manual-copy-help">링크를 길게 누르거나 복사 명령을 사용해 주세요.</p>
        </div>}
        {(screen === 'preview' || screen === 'manual') &&
            <button type="button" className="secondary share-choose-again" disabled={locked}
                onClick={() => {
                    if (editing) editCancelled();
                    track('share_mode_reselected', { ...metrics, previous_mode: details.mode });
                    setEditing(false); setSaveError(''); setScreen('choices');
                }}>다른 방식 고르기</button>}
        {screen === 'copied' && <p className="share-instruction">카카오톡이나 문자에 붙여넣어 보내주세요.</p>}
    </dialog>;
}

export function ShareOptions({ metrics, ownerToken, shareToken, senderName, giftMessage, onSaved, onCopied }) {
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const shareTrigger = useRef(null);
    async function saveGiftMessage(body) {
        setSaving(true);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
            const { giftMessage: saved } = await api('order/gift-message', { token: ownerToken, body, signal: controller.signal });
            if (saved?.title !== body.title || saved.description !== body.description) throw new Error('Unconfirmed gift message');
            onSaved(saved);
        } finally {
            clearTimeout(timeout);
            setSaving(false);
        }
    }
    return <section className="paid-share" aria-labelledby="paid-share-title">
        <h2 id="paid-share-title">주소를 모르시나요? 괜찮아요!</h2>
        <button ref={shareTrigger} className="secondary paid-outline" type="button"
            aria-labelledby="paid-share-label" aria-describedby="paid-share-help"
            aria-haspopup="dialog" disabled={!shareToken} onClick={() => setOpen(true)}>
            <span id="paid-share-label">받는 분께 주소 입력 링크 보내기</span>
            <span className="paid-share-help" id="paid-share-help">(받는 분이 링크를 통해 직접 적을 수 있어요.)</span>
        </button>
        {open && <ShareDialog metrics={metrics} shareToken={shareToken} senderName={senderName} giftMessage={giftMessage} saving={saving} onSave={saveGiftMessage} triggerRef={shareTrigger}
            onCopied={onCopied} onClose={() => setOpen(false)} />}
        <p className="paid-later-note">주소는 나중에 입력해도 괜찮아요.<br />
            문자 또는 홈의 <strong>내 엽서 확인하기</strong>에서 이어서 입력할 수 있어요.</p>
    </section>;
}
