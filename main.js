function setupLanding() {
    // ─── Original CTA Button Logic ────────────────────────────────
    const nextBtn = document.querySelector('.primary-btn');
    if (nextBtn) {
        nextBtn.addEventListener('click', () => {
            window.location.href = '/write/';
        });
    }

    const offer = document.getElementById('sticky-cta');
    if (!offer) return;

    function updateOffer() {
        const atTop = window.scrollY <= 0;
        if (offer.inert === atTop) return;
        offer.inert = atTop;
        offer.classList.toggle('is-visible', !atTop);
    }

    window.addEventListener('scroll', updateOffer, { passive: true });
    window.addEventListener('pageshow', updateOffer);
    updateOffer();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupLanding, { once: true });
else setupLanding();
