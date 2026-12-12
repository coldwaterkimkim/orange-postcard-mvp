import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './client.js';

const parties = [['sender', '보내는 분'], ['receiver', '받는 분']];

function formatPhone(phone) {
    return phone.replace(/^(02|0\d{2})(\d{3,4})(\d{4})$/, '$1-$2-$3');
}

// Raw digits stay in this detail component only, never the parent order cache.
export function AdminContacts({ path, order, onDenied }) {
    const [revealed, setRevealed] = useState(null);
    const [error, setError] = useState('');
    const request = useRef(null);
    const timer = useRef(null);
    const conceal = useCallback(() => {
        clearTimeout(timer.current);
        request.current?.abort();
        request.current = null;
        setRevealed(null);
    }, []);
    useEffect(() => {
        document.addEventListener('visibilitychange', conceal);
        window.addEventListener('pagehide', conceal);
        return () => {
            document.removeEventListener('visibilitychange', conceal);
            window.removeEventListener('pagehide', conceal);
            clearTimeout(timer.current);
            request.current?.abort();
        };
    }, [conceal]);

    async function toggle(party) {
        if (request.current) return;
        conceal();
        setError('');
        if (party === revealed?.party) return;
        const current = new AbortController();
        request.current = current;
        try {
            const { phone } = await api(path + '/contact', { body: { party }, signal: current.signal });
            if (current.signal.aborted || document.hidden) return;
            setRevealed({ party, phone: formatPhone(phone) });
            timer.current = setTimeout(conceal, 30_000);
        } catch (e) {
            if (!current.signal.aborted && !onDenied(e)) setError(e.message);
        } finally {
            if (request.current === current) request.current = null;
        }
    }
    return <>{parties.map(([party, label]) => {
        const active = revealed?.party === party;
        const action = active ? '가리기' : '전체 보기';
        return <React.Fragment key={party}>
            <dt>{label}</dt><dd>{order[party + 'Name'] || '미입력'}
                <div className="admin-phone ph-no-capture">
                    <span>{active ? revealed.phone : order[party + 'Phone']}</span>
                    <button type="button" className="text-button" onClick={() => toggle(party)}
                        aria-label={label + ' 전화번호 ' + action}>{action}</button>
                </div>
            </dd>
        </React.Fragment>;
    })}{error && <dd role="alert" className="error">{error}</dd>}</>;
}
