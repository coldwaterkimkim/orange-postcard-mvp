(() => {
    const viewport = document.querySelector('.collage-marquee');
    const track = viewport.querySelector('.collage-track');
    const group = track.firstElementChild;
    const tile = group.firstElementChild;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const tileDuration = 28000;
    let animation;
    let duration = 0;
    let groupWidth = 0;
    let visible = false;
    let pausedByUser = false;
    let drag = null;
    let wheelTimer = 0;

    function updatePlayback() {
        if (!animation) return;
        if (visible && !document.hidden && !reducedMotion.matches && !pausedByUser && !drag && !wheelTimer) {
            animation.play();
        } else {
            animation.pause();
        }
    }

    function layout() {
        const overlap = -parseFloat(getComputedStyle(tile).marginRight);
        const tileStep = tile.getBoundingClientRect().width - overlap;
        if (tileStep <= 0) return;
        const count = Math.ceil((viewport.clientWidth + overlap) / tileStep);
        if (group.childElementCount !== count || !group.nextElementSibling) {
            group.nextElementSibling?.remove();
            group.replaceChildren(tile);
            tile.style.zIndex = count;
            for (let i = 1; i < count; i++) {
                const copy = tile.cloneNode();
                copy.alt = '';
                copy.style.zIndex = count - i;
                group.append(copy);
            }
            const duplicate = group.cloneNode(true);
            duplicate.setAttribute('aria-hidden', 'true');
            track.append(duplicate);
        }
        const width = group.getBoundingClientRect().width;
        if (width === groupWidth) return;
        const time = animation?.currentTime ?? 0;
        groupWidth = width;
        duration = count * tileDuration;
        animation?.cancel();
        animation = track.animate(
            [{ transform: 'translateX(0)' }, { transform: 'translateX(-50%)' }],
            { duration, iterations: Infinity }
        );
        animation.currentTime = time % duration;
        updatePlayback();
    }

    // Scrub the same compositor animation that drives autoplay.
    function moveBy(pixels) {
        if (!animation) return;
        const time = animation.currentTime + pixels * duration / groupWidth;
        animation.currentTime = ((time % duration) + duration) % duration;
    }

    viewport.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
        viewport.setPointerCapture(event.pointerId);
        updatePlayback();
    });
    viewport.addEventListener('pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        const distance = drag.x - event.clientX;
        if (!drag.horizontal) {
            if (Math.abs(distance) < 4 || Math.abs(distance) < Math.abs(event.clientY - drag.y)) return;
            drag.horizontal = true;
        }
        drag.x = event.clientX;
        moveBy(distance);
    });
    viewport.addEventListener('lostpointercapture', event => {
        if (drag?.id !== event.pointerId) return;
        drag = null;
        updatePlayback();
    });

    viewport.addEventListener('wheel', event => {
        if (event.ctrlKey || !animation) return;
        const distance = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
        if (!distance || (!event.shiftKey && Math.abs(distance) <= Math.abs(event.deltaY))) return;
        event.preventDefault();
        clearTimeout(wheelTimer);
        wheelTimer = setTimeout(() => {
            wheelTimer = 0;
            updatePlayback();
        }, 140);
        updatePlayback();
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientWidth : 1;
        moveBy(distance * unit);
    }, { passive: false });

    viewport.addEventListener('keydown', event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            moveBy((event.key === 'ArrowLeft' ? -1 : 1) * viewport.clientWidth / 2);
        } else if (event.key === ' ') {
            event.preventDefault();
            if (event.repeat) return;
            pausedByUser = !pausedByUser;
            updatePlayback();
        }
    });

    new ResizeObserver(layout).observe(viewport);
    new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting;
        updatePlayback();
    }).observe(viewport);
    document.addEventListener('visibilitychange', updatePlayback);
    reducedMotion.addEventListener('change', updatePlayback);
    layout();
})();
