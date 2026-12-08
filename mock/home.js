function setupMenu(nav) {
    const toggle = nav.querySelector('button');
    const links = nav.querySelector('#home-menu-links');

    function setOpen(open) {
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', open ? '메뉴 닫기' : '메뉴 열기');
        links.hidden = !open;
    }

    toggle.addEventListener('click', () => setOpen(links.hidden));
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || links.hidden) return;
        event.preventDefault();
        setOpen(false);
        toggle.focus();
    });
    nav.addEventListener('focusout', event => {
        if (!nav.contains(event.relatedTarget)) setOpen(false);
    });
    document.addEventListener('pointerdown', event => {
        if (!links.hidden && !nav.contains(event.target)) setOpen(false);
    });
    window.addEventListener('pagehide', () => setOpen(false));
    nav.hidden = false;
}

if (window.__POSTCARD_MOCK__ === true) setupMenu(document.getElementById('home-menu'));
