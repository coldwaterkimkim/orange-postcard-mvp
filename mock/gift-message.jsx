import React from 'react';

function fieldIssue(name, value) {
    if (!value.trim()) return name === 'title' ? '제목을 입력해 주세요.' : '설명을 입력해 주세요.';
    const text = name === 'title' ? value : value.replaceAll('\n', '');
    if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) return '사용할 수 없는 문자가 있어요.';
    return '';
}

export function validGiftMessage(message) {
    return !fieldIssue('title', message.title) && !fieldIssue('description', message.description);
}

function GiftField({ name, value, disabled, onChange }) {
    const title = name === 'title';
    const issue = fieldIssue(name, value);
    const label = title ? '제목' : '설명';
    return <div className={title ? 'recipient-title' : 'intro recipient-description'}>
        <div className="gift-inline-field" data-sizing-text={value}>
            <textarea name={name} rows={1} wrap="soft" required disabled={disabled} value={value}
                aria-label={label} aria-invalid={issue ? true : undefined}
                aria-describedby={issue ? 'gift-' + name + '-issue' : undefined}
                onKeyDown={event => {
                    if (title && event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                        event.preventDefault();
                    }
                }}
                onChange={event => {
                    const input = event.target.value;
                    // A pasted title stays on one logical line. Description line breaks are part of its text.
                    const next = title ? input.replace(/[\n\r\u2028\u2029]+/g, ' ') : input.replace(/[\u2028\u2029]/g, '\n');
                    onChange(name, next);
                }} />
        </div>
        {issue && <p className="gift-field-error" id={'gift-' + name + '-issue'}>{issue}</p>}
    </div>;
}

export function GiftMessageFields({ value, onChange, disabled }) {
    function update(name, next) { onChange({ ...value, [name]: next }); }
    return <>
        <GiftField name="title" value={value.title} disabled={disabled} onChange={update} />
        <GiftField name="description" value={value.description} disabled={disabled} onChange={update} />
    </>;
}
