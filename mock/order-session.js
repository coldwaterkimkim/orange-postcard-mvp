import { useCallback, useEffect, useRef } from 'react';

const source = Math.random().toString(36); // A page-local marker to ignore our own verification.
const channelName = () => window.__POSTCARD_SANDBOX__ ? 'postcard.sandbox.lookup' : 'postcard.lookup';

// No customer data or credentials cross tabs. Both logout and a new verification
// invalidate any view authorized by the previous cookie.
export function lookupChanged() {
    if (typeof BroadcastChannel === 'function') {
        const channel = new BroadcastChannel(channelName());
        channel.postMessage(source);
        channel.close();
    } else {
        try { localStorage.setItem(channelName(), String(Date.now())); } catch { /* Recheck on focus. */ }
    }
}

export function useOrderSession(end, viaLookup) {
    const timer = useRef(null);
    const deadline = useRef(null);
    const reset = useCallback(() => {
        clearTimeout(timer.current);
        deadline.current = null;
    }, []);
    const expire = useCallback(() => { reset(); end(); }, [reset, end]);
    const arm = useCallback(ms => {
        reset();
        deadline.current = Date.now() + ms;
        timer.current = setTimeout(expire, ms);
    }, [expire, reset]);
    useEffect(() => {
        // Frozen pages can resume long after the timer should have fired.
        function resume() {
            if (deadline.current !== null && Date.now() >= deadline.current) expire();
        }
        function stored(event) { if (event.key === channelName()) expire(); }
        const channel = viaLookup && typeof BroadcastChannel === 'function' ? new BroadcastChannel(channelName()) : null;
        if (channel) channel.onmessage = event => { if (event.data !== source) expire(); };
        else if (viaLookup) window.addEventListener('storage', stored);
        document.addEventListener('visibilitychange', resume);
        window.addEventListener('pageshow', resume);
        return () => {
            reset();
            channel?.close();
            window.removeEventListener('storage', stored);
            document.removeEventListener('visibilitychange', resume);
            window.removeEventListener('pageshow', resume);
        };
    }, [expire, reset, viaLookup]);
    return { arm, reset };
}
