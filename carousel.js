(() => {
    const carousel = document.querySelector('.peeking-carousel');
    const cards = Array.from(carousel.children);

    // Native scroll and snap handle each gesture. The extra sets give both ends
    // identical neighbours, so we can quietly return to the middle set.
    function copyCards() {
        return cards.map(card => {
            const copy = card.cloneNode(true);
            copy.setAttribute('aria-hidden', 'true');
            return copy;
        });
    }
    carousel.prepend(...copyCards());
    carousel.append(...copyCards());

    let cardIndex = 0;
    let firstCenter = 0;
    let step = 0;
    let viewportWidth = 0;

    function measure() {
        if (viewportWidth === carousel.clientWidth) return;
        viewportWidth = carousel.clientWidth;
        const first = cards[0].getBoundingClientRect();
        step = cards[1].getBoundingClientRect().left - first.left;
        firstCenter = carousel.scrollLeft + first.left - carousel.getBoundingClientRect().left
            + (first.width - viewportWidth) / 2;
        carousel.scrollLeft = firstCenter + cardIndex * step;
    }

    // Fast swipes can interrupt several successive snaps. Before running out
    // of copies, keep the current offset and finish the snap in the middle set.
    function recenterNearEdge() {
        if (!step) return;
        const position = carousel.scrollLeft;
        const slot = Math.round((position - firstCenter) / step);
        const buffer = Math.floor(cards.length / 2);
        if (slot >= -buffer && slot < cards.length + buffer) return;

        const shift = (slot < 0 ? 1 : -1) * cards.length * step;
        carousel.style.scrollSnapType = 'none';
        carousel.scrollLeft = position + shift;
        requestAnimationFrame(() => {
            carousel.style.removeProperty('scroll-snap-type');
            carousel.scrollTo({
                left: firstCenter + slot * step + shift,
                behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
            });
        });
    }

    function settle() {
        if (!step) return;
        const slot = Math.round((carousel.scrollLeft - firstCenter) / step);
        cardIndex = (slot % cards.length + cards.length) % cards.length;
        if (slot !== cardIndex) carousel.scrollLeft = firstCenter + cardIndex * step;
    }

    measure();
    new ResizeObserver(measure).observe(carousel);
    carousel.addEventListener('touchend', recenterNearEdge, { passive: true });
    carousel.addEventListener('wheel', event => {
        if (event.deltaX) recenterNearEdge();
    }, { passive: true });
    if ('onscrollend' in carousel) {
        carousel.addEventListener('scrollend', settle);
    } else {
        let timer;
        carousel.addEventListener('scroll', () => {
            clearTimeout(timer);
            timer = setTimeout(settle, 150);
        }, { passive: true });
    }
})();
