import { salesIssues } from '../server/sales-policy.mjs';

const issues = salesIssues();
if (issues.length) {
    console.error('유료 판매 차단\n- ' + issues.join('\n- '));
    process.exitCode = 1;
} else {
    console.log('판매 설정 항목 확인 완료. 운영 DB 모드와 실제 결제·취소 검증은 별도입니다.');
}
