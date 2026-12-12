import { enabled, track, writeEntry, whenVisible } from './analytics.mjs';

const steps = ['', 'message', 'recipient', 'sender'];
function age(updated) {
    const minutes = (Date.now() - updated) / 60000;
    return !Number.isFinite(minutes) || minutes < 0 ? 'unknown' : minutes < 5 ? 'under_5m' :
        minutes < 60 ? '5m_1h' : minutes < 360 ? '1h_6h' : minutes < 1440 ? '6h_24h' : 'over_24h';
}

export function writingMetrics(draft, retry) {
    if (!enabled) return;
    let started = Boolean(draft);
    let since = null, total = 0;
    let current = draft?.step ?? 1;
    function pause() {
        if (since !== null) total += performance.now() - since;
        since = null;
    }
    function resume() {
        if (since === null && started && document.hasFocus() && !document.hidden) since = performance.now();
    }
    function stepView(direction) {
        if (current > 1) track(steps[current] + '_step_viewed', { direction });
    }
    return {
        mount() {
            const show = whenVisible(() => {
                writeEntry(Boolean(draft), Boolean(retry));
                if (draft) track('draft_resumed', {
                    last_step: draft.review ? 'review' : steps[current], elapsed_bucket: age(draft.updated),
                });
                stepView('restored');
                resume();
            });
            const change = () => document.hidden ? pause() : resume();
            document.addEventListener('visibilitychange', change);
            window.addEventListener('focus', resume);
            window.addEventListener('blur', pause);
            return () => {
                show();
                document.removeEventListener('visibilitychange', change);
                window.removeEventListener('focus', resume);
                window.removeEventListener('blur', pause);
            };
        },
        begin(start_method) {
            if (started) return;
            started = true;
            resume();
            track('writing_started', { start_method });
        },
        next(length, lines) {
            pause();
            const duration = Math.round(total / 1000);
            if (current === 1) {
                track('writing_completed', {
                    length_bucket: length <= 30 ? '1-30' : length <= 60 ? '31-60' : length <= 100 ? '61-100' : length <= 150 ? '101-150' : '151+',
                    line_bucket: lines === 1 ? '1' : lines <= 3 ? '2-3' : lines <= 5 ? '4-5' : '6+',
                    active_seconds: duration,
                });
            } else track(steps[current] + '_step_completed', { duration });
            total = 0;
            if (current < 3) {
                current++;
                stepView('forward');
                resume();
            }
        },
        back() {
            track('write_step_back', { from: steps[current], to: steps[current - 1] });
            current--;
            total = 0;
            since = null;
            stepView('back');
            resume();
        },
        invalid(field) {
            track('validation_failed', { field, error_code: 'invalid' });
        },
        resume,
    };
}
