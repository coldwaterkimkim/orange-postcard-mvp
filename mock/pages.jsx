import React from 'react';
import { createRoot } from 'react-dom/client';
import { Pay, Complete } from './payment.jsx';
import { tokenFromLink } from './client.js';

const routes = { pay: Pay, complete: Complete };
function render() {
    const page = location.pathname.split('/')[1];
    const Page = routes[page];
    const token = tokenFromLink();
    root.render(<main className="order-page"><Page key={token} token={token} /></main>);
}
const root = createRoot(document.getElementById('root'));
window.addEventListener('hashchange', render);
render();
