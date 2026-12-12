import { salesBlockers } from '../server/sales-policy.mjs';

// A read-only preflight for a paid launch, independent of the current preview build.
if (salesBlockers.length) {
    console.error('유료 판매 차단 · 판매 정책 미승인\n- ' + salesBlockers.join('\n- '));
    process.exitCode = 1;
}
