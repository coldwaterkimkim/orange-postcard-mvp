import './cloud-runtime.js';
import { enabled, trackEntry, whenVisible } from './analytics.mjs';
import { maintainDrafts } from './draft.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Pay, Complete } from './payment.jsx';
import { Inbox } from './inbox.jsx';
import { SharedAddress } from './address.jsx';
import { MyPostcards } from './my-postcards.jsx';
import { Admin } from './admin.jsx';
import { Inquiries } from './inquiries.jsx';
import { orderAccess } from './order-access.js';
import { tokenFromLink } from './client.js';

maintainDrafts();
if (enabled) whenVisible(trackEntry);

const routes = { pay: Pay, complete: Complete, address: SharedAddress, 'gift-address': SharedAddress, 'my-postcards': MyPostcards, inquiries: Inquiries, admin: Admin };
if (typeof __POSTCARD_INCLUDE_INBOX__ === 'undefined' || __POSTCARD_INCLUDE_INBOX__) routes.inbox = Inbox;
function render() {
    const page = location.pathname.split('/')[1];
    const Page = routes[page];
    const fragment = tokenFromLink();
    const token = page === 'pay' || page === 'complete' ? orderAccess(page, fragment) : fragment;
    if (token === null) { root.render(null); return; }
    root.render(<main className="order-page"><Page key={fragment} token={token} page={page} /></main>);
}
const root = createRoot(document.getElementById('root'));
window.addEventListener('hashchange', render);
render();
