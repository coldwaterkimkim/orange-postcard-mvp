import React from 'react';
import { recipientLinks } from './recipient-links.mjs';

const fields = [
    { key: 'title', label: '제목', limit: 40 },
    { key: 'description', label: '설명', limit: 120 },
];
const defaults = recipientLinks['gift-address'];

function fieldIssue(value, label, limit) {
    if (!value.trim()) return label + '을 입력해 주세요.';
    if (value.length > limit) return limit + '자 이내로 입력해 주세요.';
    if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return '줄바꿈 없이 한 줄로 입력해 주세요.';
    return '';
}

export function validGiftMessage(message) {
    return fields.every(({ key, label, limit }) => !fieldIssue(message[key], label, limit));
}

export function GiftMessageFields({ value, onChange, disabled }) {
    return <fieldset className="gift-message-fields" aria-label="깜짝 선물 문구" disabled={disabled}>
        {fields.map(({ key, label, limit }, index) => {
            const id = 'gift-' + key;
            const issue = fieldIssue(value[key], label, limit);
            return <div key={key}>
                <label htmlFor={id}>{label}</label>
                <input id={id} name={key} type="text" autoFocus={index === 0} required maxLength={limit}
                    autoComplete="off" aria-invalid={issue ? true : undefined}
                    aria-describedby={id + '-help' + (issue ? ' ' + id + '-issue' : '')}
                    value={value[key]} onChange={e => onChange({ ...value, [key]: e.target.value })} />
                <p className="field-help" id={id + '-help'}>원래 문구 · {defaults[key]} <span>({value[key].length}/{limit})</span></p>
                {issue && <p className="error" id={id + '-issue'}>{issue}</p>}
            </div>;
        })}
        <button className="text-button" type="button" onClick={() => onChange({
            title: defaults.title, description: defaults.description,
        })}>기본 문구로 되돌리기</button>
    </fieldset>;
}
