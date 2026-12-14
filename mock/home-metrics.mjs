import { enabled, once, selectCta, selectMenu, track, trackEntry, whenVisible } from './analytics.mjs';

const names = ['hero', 'photos', 'archive', 'service', 'paper', 'examples', 'closing'];
const ctas = [
    ['top', '#hero-cta-button', 'hero'],
    ['bottom', 'main section .postcard-cta:not(#hero-cta-button)', 'closing'],
    ['sticky', '#sticky-cta .postcard-stamp', 'sticky'],
];

function exposure() {
    const sections = Array.from(document.querySelectorAll('main > section'), (element, index) =>
        ({ element, section: names[index], position: index + 1, since: null, timer: null }));
    const buttons = ctas.map(([position, selector]) => ({ position, element: document.querySelector(selector) }));
    const heroButton = document.getElementById('hero-btn-wrap');
    let frame;
    let scrolled = false;
    const depths = [25, 50, 75, 90, 100];
    function visible(element, threshold) {
        if (!element || element.closest('[inert], [hidden]')) return false;
        const rect = element.getBoundingClientRect();
        const height = Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0);
        return height > 0 && height >= Math.min(rect.height, innerHeight) * threshold && rect.width > 0;
    }
    function end(item) {
        clearTimeout(item.timer);
        const elapsed = performance.now() - item.since;
        if (item.since !== null && elapsed >= 1000) {
            once('section_viewed', { section: item.section, position: item.position }, item.section);
            track('section_engaged', { section: item.section, active_seconds: Math.round(elapsed / 1000) });
        }
        item.since = null;
    }
    function suspend() {
        cancelAnimationFrame(frame);
        frame = null;
        sections.forEach(end);
    }
    function measure() {
        frame = null;
        if (document.hidden || !document.hasFocus() || document.querySelector('dialog[open]')) return suspend();
        for (const item of sections) {
            if (!item.section || !visible(item.element, 0.25)) {
                if (item.since !== null) end(item);
            } else if (item.since === null) {
                item.since = performance.now();
                item.timer = setTimeout(() => {
                    if (!document.hidden && document.hasFocus() && visible(item.element, 0.25)) {
                        once('section_viewed', { section: item.section, position: item.position }, item.section);
                    }
                }, 1000);
            }
        }
        for (const button of buttons) {
            if (!button.element || !visible(button.element, 0.5)) continue;
            // The hero button has a layout box during its 2.2 s invisible delay.
            if (button.position === 'top' && heroButton && Number(getComputedStyle(heroButton).opacity) === 0) continue;
            once('cta_viewed', { position: button.position }, button.position);
            button.element = null;
        }
        if (scrolled && depths.length) {
            const progress = (scrollY + innerHeight + 1) * 100 / document.documentElement.scrollHeight;
            while (depths.length && progress >= depths[0]) {
                const depth = depths.shift();
                once('scroll_depth_reached', { depth }, depth);
            }
        }
    }
    function schedule() { frame ??= requestAnimationFrame(measure); }
    for (const event of ['wheel', 'touchmove', 'keydown', 'pointerdown']) {
        window.addEventListener(event, e => {
            if (!e.isTrusted || (event === 'keydown' && !['ArrowDown', 'PageDown', 'End', ' '].includes(e.key))) return;
            if (event === 'pointerdown' && e.clientX < document.documentElement.clientWidth) return;
            if (event === 'wheel' && Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
            scrolled = true;
        }, { passive: true });
    }
    for (const event of ['scroll', 'resize', 'focus', 'pageshow']) window.addEventListener(event, schedule, { passive: true });
    for (const event of ['blur', 'pagehide']) window.addEventListener(event, suspend);
    document.addEventListener('visibilitychange', () => document.hidden ? suspend() : schedule());
    heroButton?.addEventListener('animationend', schedule);
    document.getElementById('sticky-cta')?.addEventListener('transitionend', schedule);
    new MutationObserver(schedule).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['inert', 'open'] });
    schedule();
    return () => {
        // A visitor may click during the fade, before animationend.
        cancelAnimationFrame(frame);
        measure();
        suspend();
    };
}

function carouselMetrics(rail, carousel) {
    if (!rail) return;
    let start, wheel, lastSwipe = -Infinity, paused = false;
    function index() {
        const cards = [...rail.querySelectorAll('.carousel-item')];
        const size = rail.querySelectorAll('.carousel-item:not([aria-hidden])').length;
        if (!size) return 0;
        const bounds = rail.getBoundingClientRect();
        const center = bounds.left + bounds.width / 2;
        const distances = cards.map(card => {
            const rect = card.getBoundingClientRect();
            return Math.abs(center - rect.left - rect.width / 2);
        });
        return distances.indexOf(Math.min(...distances)) % size;
    }
    function emit(action) {
        track('carousel_interacted', { carousel, action, index: index() });
    }
    function begin(e) { start = [e.clientX, e.clientY]; }
    function release(e) {
        if (start && Math.abs(e.clientX - start[0]) > Math.max(8, Math.abs(e.clientY - start[1]))) {
            lastSwipe = performance.now();
            emit('swipe');
        }
        start = null;
    }
    rail.addEventListener('pointerdown', e => { if (e.isTrusted && e.pointerType !== 'touch' && e.isPrimary) begin(e); });
    rail.addEventListener('pointerup', e => { if (e.isTrusted && e.pointerType !== 'touch' && e.isPrimary) release(e); });
    rail.addEventListener('touchstart', e => { if (e.isTrusted && e.touches.length === 1) begin(e.touches[0]); }, { passive: true });
    rail.addEventListener('touchend', e => { if (e.isTrusted && e.changedTouches.length) release(e.changedTouches[0]); }, { passive: true });
    rail.addEventListener('click', e => { if (e.isTrusted && performance.now() - lastSwipe > 300) emit('click'); });
    rail.addEventListener('wheel', e => {
        if (!e.isTrusted || e.ctrlKey || (!e.shiftKey && Math.abs(e.deltaX) <= Math.abs(e.deltaY))) return;
        clearTimeout(wheel);
        wheel = setTimeout(() => emit('wheel'), 180);
    }, { passive: true });
    rail.addEventListener('keydown', e => {
        if (!e.isTrusted || e.repeat) return;
        if (['ArrowLeft', 'ArrowRight'].includes(e.key)) emit('keyboard');
        if (carousel === 'photos' && e.key === ' ') {
            paused = !paused;
            emit(paused ? 'pause' : 'resume');
        }
    });
}

if (enabled) {
    whenVisible(trackEntry);
    const beforeNavigation = exposure();
    carouselMetrics(document.querySelector('.collage-marquee'), 'photos');
    carouselMetrics(document.querySelector('.peeking-carousel'), 'examples');
    document.addEventListener('click', e => {
        if (!e.isTrusted) return;
        for (const [position, selector, section] of ctas) {
            if (!e.target.closest(selector)) continue;
            // Flush the active interval before navigation. A pagehide request
            // can be lost during teardown even with fetch keepalive enabled.
            if (!e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) beforeNavigation();
            return selectCta(position, section);
        }
        const link = e.target.closest('#home-menu-links a');
        if (link) selectMenu(link.pathname.split('/')[1]);
    }, true);
}
