import React, { useState } from 'react';

const mobile = /^010\d{8}$/;
const internetPhone = /^070\d{8}$/;
const landline = /^(02|03[1-3]|04[1-4]|05[1-5]|06[1-4])(\d{3,4})(\d{4})$/;
const maxPhoneDigits = 11;

export function isValidPhone(name, phone) {
    if (mobile.test(phone)) return true;
    return name === 'receiverPhone' && (landline.test(phone) || internetPhone.test(phone));
}

export function normalizePhone(value) {
    const text = String(value ?? '');
    const compact = text.replace(/[\s()-]/g, '');
    if (compact.startsWith('+82')) {
        const domestic = '0' + compact.slice(3);
        if (isValidPhone('receiverPhone', domestic)) return domestic;
    }
    if (/^\d+$/.test(compact)) return compact;
    return text.trim();
}

export function displayPhone(phone) {
    if (/^0[17]0\d{1,8}$/.test(phone)) {
        return [phone.slice(0, 3), phone.slice(3, 7), phone.slice(7)].filter(Boolean).join('-');
    }
    return phone.replace(landline, '$1-$2-$3');
}

export function contactReady(role, name, phone) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    return trimmed.length <= 80 && /^[가-힣ㄱ-ㅎㅏ-ㅣa-zA-Z ]+$/.test(trimmed) &&
        isValidPhone(role + 'Phone', phone);
}

export function NameField({ role, id = role + 'Name', value, onChange, label }) {
    const sender = role === 'sender';
    return <div className="flex flex-col">
        <label htmlFor={id} className="text-xs font-bold text-gray-400 mb-2 uppercase tracking-wide">
            {label ?? (sender ? '보내는 사람 이름 (필수)' : '받는 사람 이름')}
        </label>
        <input id={id} name={role + 'Name'} type="text" value={value ?? ''} maxLength={80} required
            onChange={event => onChange(role + 'Name', event.target.value.replace(/[^가-힣ㄱ-ㅎㅏ-ㅣa-zA-Z ]/g, ''))}
            placeholder={sender ? '김철수' : '홍길동'}
            className="bg-transparent border-b border-[#E5E5E5] pb-2 outline-none text-xl font-medium focus:border-black transition-colors" />
    </div>;
}

export function PhoneField({ name, id = name, value, onChange, description, autoComplete }) {
    const [editingText, setEditingText] = useState(null);
    const invalid = editingText === null && Boolean(value) && !isValidPhone(name, value);
    const error = invalid ? '휴대전화 번호를 확인해 주세요.' : '';
    const descriptionIds = [description && id + '-help', error && id + '-error'].filter(Boolean).join(' ');

    function handleChange(event) {
        const field = event.target;
        const phone = normalizePhone(field.value);
        const digits = phone.replace(/\D/g, '').length;
        // Older drafts can be over the limit. Allow edits that shorten them.
        if (digits > maxPhoneDigits && digits >= value.replace(/\D/g, '').length) return;

        // Let the browser keep the caret in place for edits in the middle and deletions.
        const typingAtEnd = field.selectionStart === field.value.length &&
            !event.nativeEvent.inputType?.startsWith('delete');
        setEditingText(typingAtEnd ? displayPhone(phone) : field.value);
        onChange(name, phone);
    }

    return (
        <div className="flex flex-col">
            <label htmlFor={id} className="text-xs font-bold text-gray-400 mb-2 uppercase tracking-wide">휴대전화 번호</label>
            <input
                id={id} name={name} type="tel" inputMode="tel" required
                autoComplete={autoComplete ?? `section-${name.toLowerCase()} tel`}
                value={editingText ?? displayPhone(value)}
                onChange={handleChange}
                onFocus={() => setEditingText(displayPhone(value))}
                onBlur={() => setEditingText(null)}
                aria-invalid={error ? true : undefined}
                aria-describedby={descriptionIds || undefined}
                placeholder="010-0000-0000"
                className="bg-transparent border-b border-[#E5E5E5] pb-2 outline-none text-xl font-medium focus:border-black transition-colors"
            />
            {description && <p id={id + '-help'} className="text-xs text-gray-400 mt-2">{description}</p>}
            <p id={id + '-error'} aria-live="polite" className="text-sm text-[#875012] empty:hidden mt-2">{error}</p>
        </div>
    );
}
