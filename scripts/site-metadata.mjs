// Only build-time copy belongs here. Order data and the visitor's URL never enter link previews.
const home = {
    title: '오렌지포스트카드',
    description: '길게 말고, 짧게 한 장. 지금 떠오른 그 사람에게 문자 대신 진짜 엽서를.',
};

// Keep the shared link independent of the message shown after opening it.
export const recipientMetadata = {
    address: { title: '엽서를 받을 주소를 입력해주세요' },
    'gift-address': { title: '주소를 입력해주세요' },
};

export function shareTags({ title, description }, origin) {
    const summary = description ? `<meta property="og:description" content="${description}">\n` : '';
    return `<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
${summary}<meta property="og:image" content="${origin}/assets/orange-postcard-og-v1.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="미색 바탕 중앙에 있는 주황색 원">`;
}

export function homeMetadata(html, origin) {
    return html.replace('</head>', `<meta name="description" content="${home.description}">
<link rel="canonical" href="${origin}/">
<meta property="og:url" content="${origin}/">
${shareTags(home, origin)}
</head>`);
}
