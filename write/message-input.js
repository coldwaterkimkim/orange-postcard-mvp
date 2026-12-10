import { useRef, useState } from 'react';
import emojiRegex from 'emoji-regex';

const MAX_LENGTH = 150;
const MAX_LINES = 5;

// Bare text symbols such as ©, ♥ and ↔ can be handwritten. Their emoji
// versions carry a presentation selector, or take part in a longer sequence.
const picturePresentation = /\p{Emoji_Presentation}|[\uFE0F\u200D\u20E3]/u;

function pictureMatches(value) {
    return Array.from(value.matchAll(emojiRegex())).filter(match => picturePresentation.test(match[0]));
}

function prepareEdit(previous, value, caret, input) {
    // Preserve both sides of the edit, including emojis in an older draft.
    const tail = value.slice(caret);
    let end = previous.endsWith(tail) ? caret : value.length;
    const prefixLimit = input && value.slice(0, caret).endsWith(input) ? caret - input.length : caret;
    let start = 0;
    while (start < prefixLimit && previous[start] === value[start]) start++;

    let clean = '';
    let cursor = start;
    let removed = false;
    for (const match of pictureMatches(value)) {
        const matchEnd = match.index + match[0].length;
        if (matchEnd <= start || match.index >= end) continue;
        // A new selector or modifier can turn the preceding symbol into an emoji.
        start = Math.min(start, match.index);
        end = Math.max(end, matchEnd);
        clean += value.slice(cursor, match.index);
        cursor = matchEnd;
        removed = true;
    }
    clean += value.slice(cursor, end);

    const before = value.slice(0, start);
    const after = value.slice(end);
    const availableLines = Math.max(1, MAX_LINES - ((before + after).split('\n').length - 1));
    const availableLength = Math.max(0, MAX_LENGTH - before.length - after.length);
    clean = clean.split('\n').slice(0, availableLines).join('\n').slice(0, availableLength);
    // The native textarea limit counts UTF-16 units. Keep supplementary text intact.
    clean = clean.replace(/[\uD800-\uDBFF]$/, '');
    return {
        text: before + clean + after,
        caret: before.length + clean.length,
        start, oldEnd: previous.length - after.length, insertion: clean, removed,
    };
}

export function useMessageInput(message, save, overflowsPaper) {
    const composing = useRef(false);
    const pasted = useRef(null);
    const [composition, setComposition] = useState(null);
    const [removedEmoji, setRemovedEmoji] = useState(false);
    const containsEmoji = pictureMatches(message).length > 0;

    function commit(field, input) {
        const value = field.value;
        const caret = field.selectionStart;
        const edit = prepareEdit(message, value, caret, input);
        if (value !== message) setRemovedEmoji(edit.removed);
        if (field.value !== edit.text) {
            field.value = edit.text;
            field.setSelectionRange(edit.caret, edit.caret);
        }
        if (edit.text.length > message.length && overflowsPaper(field, edit.text)) {
            field.value = message;
            const originalCaret = Math.max(0, caret - (value.length - message.length));
            field.setSelectionRange(originalCaret, originalCaret);
            return;
        }
        if (message !== edit.text) save(edit.text);
    }

    function handlePaste(event) {
        const field = event.currentTarget;
        const input = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
        pasted.current = input;
        if (!input || composing.current) return;

        const { value, selectionStart, selectionEnd, selectionDirection } = field;
        const candidate = value.slice(0, selectionStart) + input + value.slice(selectionEnd);
        const edit = prepareEdit(value, candidate, selectionStart + input.length, input);
        if (!edit.removed) return;

        const doc = field.ownerDocument;
        if (doc.activeElement !== field || !doc.execCommand) return;
        pasted.current = null;
        if (value === edit.text) {
            event.preventDefault();
            field.setSelectionRange(edit.caret, edit.caret);
            setRemovedEmoji(true);
            return;
        }

        // One native replacement keeps the selected original in Undo history.
        field.setSelectionRange(edit.start, edit.oldEnd);
        let applied = false;
        try {
            applied = doc.execCommand(edit.insertion ? 'insertText' : 'delete', false, edit.insertion);
        } catch {
            // Some editing contexts refuse commands. Let the normal paste/input path filter it.
        }
        if (applied) {
            event.preventDefault();
            setRemovedEmoji(true);
        } else {
            field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
            pasted.current = input;
        }
    }

    function resetInputState() {
        composing.current = false;
        pasted.current = null;
        setComposition(null);
        setRemovedEmoji(false);
    }

    const warning = containsEmoji
        ? '저장된 글에 그림 이모지가 있어요. 이모지를 지우면 다음 단계로 갈 수 있어요.'
        : removedEmoji ? '손글씨로 옮겨 적을 수 있도록 그림 이모지는 뺐어요.' : '';
    return {
        canContinue: composition === null && !!message.trim() && message.length <= MAX_LENGTH &&
            message.split('\n').length <= MAX_LINES && !containsEmoji,
        warning,
        resetInputState,
        fieldProps: {
            value: composition ?? message,
            'aria-invalid': containsEmoji || undefined,
            'aria-describedby': warning ? 'message-warning' : undefined,
            onPaste: handlePaste,
            onCompositionStart(event) {
                composing.current = true;
                setComposition(event.currentTarget.value);
            },
            onCompositionEnd(event) {
                composing.current = false;
                setComposition(null);
                commit(event.currentTarget, event.data);
            },
            onChange(event) {
                const input = pasted.current ?? event.nativeEvent.data;
                pasted.current = null;
                if (composing.current || event.nativeEvent.isComposing) {
                    setComposition(event.currentTarget.value);
                } else if (['historyUndo', 'historyRedo'].includes(event.nativeEvent.inputType)) {
                    // Undo may restore an emoji from a draft written before input filtering.
                    setRemovedEmoji(false);
                    if (message !== event.currentTarget.value) save(event.currentTarget.value);
                } else {
                    commit(event.currentTarget, input);
                }
            },
        },
    };
}
