import { recipientLabel } from './order-label.mjs';

export const recipientLinks = {
    address: {
        title: '보내고 싶은 엽서가 있어요.',
        description: '엽서를 받을 주소를 입력해 주세요.',
        image: '/mock/postcard-preview.png',
        choice: '엽서라고 알려주기',
        copiedTitle: '엽서 링크를 복사했어요',
        explanation: '손글씨 엽서를 보낸다는 걸 알려줘요.',
    },
    'gift-address': {
        title: '보내고 싶은 선물이 있어요.',
        description: '선물을 받을 주소를 입력해 주세요.',
        image: '/mock/gift-preview.png',
        choice: '깜짝 선물로 보내기',
        copiedTitle: '깜짝 선물 링크를 복사했어요',
        explanation: '어떤 선물인지는 도착할 때까지 비밀이에요.',
    },
};

export function recipientMessage(page, senderName) {
    const { title, description } = recipientLinks[page];
    return { title: senderName?.trim() ? recipientLabel(senderName, '이') + ' ' + title : title, description };
}
