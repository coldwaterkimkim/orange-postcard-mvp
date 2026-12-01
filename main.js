document.addEventListener('DOMContentLoaded', () => {
    // ─── Original CTA Button Logic ────────────────────────────────
    const nextBtn = document.querySelector('.primary-btn');
    if (nextBtn) {
        nextBtn.addEventListener('click', () => {
            window.location.href = '/write/';
        });
    }

    const offer = document.getElementById('sticky-cta');
    const hero = document.getElementById('hero-section');
    const heroButton = document.getElementById('hero-cta-button');
    if (!offer || !hero || !heroButton) return;

    let buttonBottom = 0;
    function updateOffer() {
        const visible = window.scrollY > 0 && window.scrollY >= buttonBottom;
        offer.classList.toggle('is-visible', visible);
        offer.inert = !visible;
    }

    function measureHero() {
        buttonBottom = heroButton.getBoundingClientRect().bottom + window.scrollY;
        updateOffer();
    }

    new ResizeObserver(measureHero).observe(hero);
    window.addEventListener('scroll', updateOffer, { passive: true });
    window.addEventListener('pageshow', measureHero);
    measureHero();
});
