import { useCallback, useEffect, useRef, useState } from 'react';

// Preserve component state for unchanged JSON responses. Only compare on
// successful reads, never on keystrokes or unrelated renders.
export function useRefreshPace(base = 3000) {
    const last = useRef(null);
    const repeats = useRef(0);
    const [delay, setDelay] = useState(base);
    const observe = useCallback(snapshot => {
        const fingerprint = JSON.stringify(snapshot);
        const unchanged = last.current === fingerprint;
        repeats.current = unchanged ? repeats.current + 1 : 0;
        last.current = fingerprint;
        const factor = repeats.current >= 10 ? 3 : repeats.current >= 5 ? 2 : 1;
        setDelay(base * factor);
        return !unchanged;
    }, [base]);
    return [delay, observe];
}

// Initial loads and explicit user actions run separately. Background reads share
// the page's in-flight request guard and never interrupt a mutation.
export function useVisibleRefresh(refresh, cancelRead, interval, enabled = true) {
    useEffect(() => {
        if (!enabled) return;
        let timer;
        let resumeTimer;
        function stop() {
            clearInterval(timer);
            clearTimeout(resumeTimer);
        }
        function schedule() {
            if (interval && !document.hidden) timer = setInterval(() => refresh(true), interval);
        }
        function resume() {
            stop();
            if (document.hidden) {
                cancelRead();
                return;
            }
            // Returning from another tab commonly fires both focus and visibilitychange.
            resumeTimer = setTimeout(() => { refresh(true); schedule(); }, 40);
        }
        function restored(event) { if (event.persisted) resume(); }
        function suspend() { stop(); cancelRead(); }
        schedule();
        window.addEventListener('focus', resume);
        window.addEventListener('pageshow', restored);
        window.addEventListener('pagehide', suspend);
        document.addEventListener('visibilitychange', resume);
        return () => {
            stop();
            window.removeEventListener('focus', resume);
            window.removeEventListener('pageshow', restored);
            window.removeEventListener('pagehide', suspend);
            document.removeEventListener('visibilitychange', resume);
        };
    }, [refresh, cancelRead, interval, enabled]);
}
