import './cloud-runtime.js';
import { setupBrowserPrompt } from './browser-prompt.js';
import { enabled, trackEntry, whenVisible } from './analytics.mjs';
import { maintainDrafts } from './draft.js';
maintainDrafts();

if (enabled) whenVisible(trackEntry);

function setupMenu(menu) {
    const toggle = menu.querySelector('#home-menu-toggle');
    const panel = menu.querySelector('dialog');
    const closeButton = menu.querySelector('#home-menu-close');
    let returnPosition;
    let pressedBackdrop = false;

    function openMenu() {
        if (panel.open) return;
        returnPosition = { top: window.scrollY, left: window.scrollX };
        panel.showModal();
        toggle.setAttribute('aria-expanded', 'true');
        closeButton.focus({ preventScroll: true });
    }

    function closeMenu() {
        if (!panel.open) return;
        panel.close();
        toggle.setAttribute('aria-expanded', 'false');
        pressedBackdrop = false;
        toggle.focus({ preventScroll: true });
        window.scrollTo({ ...returnPosition, behavior: 'instant' });
    }

    function onBackdrop(event) {
        if (event.target !== panel) return false;
        const bounds = panel.getBoundingClientRect();
        return event.clientX < bounds.left || event.clientX >= bounds.right ||
            event.clientY < bounds.top || event.clientY >= bounds.bottom;
    }

    toggle.addEventListener('click', openMenu);
    closeButton.addEventListener('click', closeMenu);
    panel.addEventListener('cancel', event => { event.preventDefault(); closeMenu(); });
    panel.addEventListener('pointerdown', event => { pressedBackdrop = onBackdrop(event); });
    panel.addEventListener('pointercancel', () => { pressedBackdrop = false; });
    panel.addEventListener('click', event => {
        if (pressedBackdrop && onBackdrop(event)) closeMenu();
        pressedBackdrop = false;
    });
    panel.addEventListener('keydown', event => {
        if (event.key !== 'Tab') return;
        const links = panel.querySelectorAll('nav a[href]');
        const last = links[links.length - 1] || closeButton;
        const edge = event.shiftKey ? closeButton : last;
        if (document.activeElement === edge) {
            event.preventDefault();
            (event.shiftKey ? last : closeButton).focus();
        }
    });
    // Close before Safari caches the home page, so history restores the unlocked page and its position.
    window.addEventListener('pagehide', closeMenu);
    menu.hidden = false;
}

if (window.__POSTCARD_MOCK__ === true) {
    setupMenu(document.getElementById('home-menu'));
    setupBrowserPrompt();
}
