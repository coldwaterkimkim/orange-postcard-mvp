# 3,900원 결제와 PostHog 전환

결제창을 여는 기능과 실제 판매 개시는 따로 확인한다. 기본 빌드는 모의 결제를 유지한다. 결제와 고객 분석을 켜기 전에는 운영자가 공개 고지, 결제사 계정 및 운영 환경을 확인한다. 저장소에는 실키를 넣지 않는다.

## 현재 확인한 범위

- [페이앱 REST 연동 규격](https://docs.payapp.kr/dev_center01.html)에 맞춰 판매자 계정의 설정 항목을 확인했다. 외부 결제창 발급, 실제 승인, 정산, 카드 취소는 아직 검증 전이다.
- [OrangePostcard 대시보드](https://us.posthog.com/project/811841/dashboards)는 ULTRA_DOLMAENG 조직의 미국 리전에 있다. 합성 이벤트 수신과 대시보드 6개 및 인사이트 28개의 연결을 확인했다. 모의 빌드는 키를 설정해도 웹 계측을 시작하지 않으며 서버도 화면 이벤트를 전달하지 않는다. 모의 승인 중에는 DB 결과도 전송하지 않는다. 유료 전환 시 웹과 아이맥 작업자의 수신을 각각 검증한다.
- 운영 DB에 결제 원장과 [결제창 주소 보관 규칙](../supabase/migrations/20261212144601_payapp_window_lifetime.sql)을 적용했다. 결제 대기 중에만 결제창 주소를 재사용한다. 승인·취소 후 늦게 돌아온 요청도 주소를 다시 저장하지 않는다. 결제사 거래번호와 상태 이력은 대조용으로 남긴다.
- 판매 문구는 [홈 푸터 원본](../mock/customer-policy.mjs)에서 수정한다. [검토 항목](customer-policy.md)에서 실제 판매자·공급 기한·환불 절차·제작 자료 보관 기간·국외 이전·시행일을 확인한 뒤 승인한다. 초안의 국내 우편료 포함 가격과 주소 등록 후 1~2영업일 내 발송 목표도 확인 대상이다.

## 운영 전환 순서

1. 현 운영 빌드와 DB 설정값을 기록하고 암호화 백업과 격리 복원을 확인한다. 해당 Supabase 프로젝트의 적용 이력을 대조한 뒤 [결제 마이그레이션](../supabase/migrations/20261212132209_payapp_checkout.sql)을 적용한다. 새 스위치는 0이고 기존 모의 스위치는 유지된다. 기존 승인 건을 재분류하지 않는다. 별도 백업 계정의 신규 테이블과 시퀀스 읽기 권한도 확인한다.
2. 판매자가 승인한 환경에서 아래 값을 설정한다. 개발 서버와 미리보기 환경에는 운영 키를 배포하지 않는다. `node scripts/check-sales-policy.mjs`가 성공해야 유료 빌드를 만들 수 있다. 검사는 항목의 존재만 확인한다. 실키를 셸 명령행이나 로그에 넣지 않는다.
3. 모의 주문을 마감하고 미처리 주문을 확인한다. 운영 DB의 `postcard.settings`에서 `mock_checkout_enabled`와 `payapp_checkout_enabled`를 둘 다 0으로 둔다. 운영 빌드를 전환한 뒤 홈 고지와 관리자 조회, 결제 복귀 경로를 확인한다. 호스트는 `orangepostcard.vercel.app`으로 고정돼 있다. 도메인을 바꾸면 요청 출처와 복귀·통보 경로도 함께 바꾼다.
4. 운영자가 분석 전송을 승인한 경우에만 [분석 작업자](analytics-server.md)를 준비한다. 웹과 작업자 양쪽에 같은 프로젝트 키와 미국 리전을 설정한다. 작업자의 전용 난수 토큰은 공개 설정에 넣지 않는다. DB에는 SHA-256 다이제스트만 둔다. 운영 DB에서 `analytics_environment=production`을 지정한 뒤 작업자에서 `node scripts/analytics-worker.mjs`를 1분 주기로 실행한다. 고객 화면 이벤트는 웹에서, 결제·등록·발송 결과는 이 작업자에서 전송한다. 모의 주문·과거 데이터는 소급 전송하지 않는다.
5. DB에서 `mock_checkout_enabled=0`을 유지하고 `payapp_checkout_enabled=1`을 설정한다. 두 스위치를 동시에 열면 두 경로 모두 주문을 거절한다. 아래 실거래 확인 후 광고를 시작한다.

| 범위 | 환경 변수 |
| --- | --- |
| 판매 서버 및 빌드 | `POSTCARD_PAYMENT_PROVIDER=payapp`, `POSTCARD_POLICY_APPROVED=1`. 신규 결제 요청에는 `VERCEL_ENV=production`이 필요하다. |
| 페이앱 판매자 계정 | `PAYAPP_USERID`, `PAYAPP_LINKKEY`, `PAYAPP_LINKVAL`, `PAYAPP_REQUESTKEY`. 서버에서만 쓰며 브라우저 번들에는 포함하지 않는다. |
| 홈에 표시할 필수 공개값 | `POSTCARD_SELLER_COMPANY`, `POSTCARD_SELLER_ADDRESS`, `POSTCARD_SELLER_PHONE`, `POSTCARD_SELLER_EMAIL` |
| 사업자등록번호 | `POSTCARD_SELLER_REGISTRATION`은 추후 입력한다. 빈 번호는 `POSTCARD_SELLER_REGISTRATION_PENDING=1`과 `POSTCARD_POLICY_APPROVED=1`이 모두 있을 때만 허용한다. 둘 중 하나라도 빠지면 유료 판매를 차단한다. |
| 통신판매업 신고 | `POSTCARD_SELLER_REPORT`는 선택 항목으로 비워 둔다. 값이 없거나 공백이면 홈에서 신고 문단만 생략하며 신고 상태를 추정하지 않는다. |
| 기존 주문 연결 | `POSTCARD_SUPABASE_URL`, `POSTCARD_SUPABASE_PUBLISHABLE_KEY`, `POSTCARD_BRIDGE_TOKEN` |
| 선택적 분석 전송 | `POSTCARD_ANALYTICS_ENABLED=1`, `POSTCARD_ANALYTICS_ENV=production`, `POSTCARD_POSTHOG_REGION=us`, `POSTCARD_POSTHOG_KEY` |
| 분석 작업자만 | 위 분석 설정, Supabase URL과 공개 키, 별도 `POSTCARD_ANALYTICS_WORKER_TOKEN`. [전송 설정](analytics-server.md) 참고 |

2026-12-14 유료 운영 승인에 따라 두 번호의 [표시 규칙](customer-policy.md)을 구분했다. 등록번호를 받으면 공개값을 입력하고 보류 설정을 제거한 뒤 다시 빌드한다. 보류 설정이 남아 있어도 입력한 번호가 우선한다. 판매자 연동 정보와 정책 승인, 필수 공개값 네 개는 계속 확인한다.

## 결제 화면과 서버 통보

- 주문을 만들면 해당 탭의 주문 권한으로 `POST /api/payapp/start`를 호출한다. 금액은 서버가 3,900원으로 고정한다. 결제사에는 구매자 휴대전화, 상품명과 금액, 무작위 결제 요청 번호, 연동 설정을 전달한다. 엽서 본문·수신인 정보·주문 접근 권한은 보내지 않는다. 페이앱의 결제 요청 SMS는 끈다.
- 각 요청에 `https://orangepostcard.vercel.app/api/payapp/feedback`을 지정한다. 판매자 공통 통보 URL은 다른 상품에도 적용될 수 있어 변경하지 않는다. 판매자 식별자와 연동 키·값, 응답 해시, 금액, 요청 번호와 거래 번호를 검증하고 DB가 처리한 뒤에만 HTTP 200과 `SUCCESS`를 돌려준다. 결제 승인 상태 4만 주문을 확정한다.
- `/api/payapp/return`은 GET과 POST 모두 고정된 `/pay/?return=1`로 303 이동한다. 전달받은 폼은 사용하지 않는다. 원래 탭의 주문 권한이 사라진 경우 ‘내 엽서 확인하기’에서 인증한다.
- 결제 요청이 명시적으로 거절되거나 승인 전 취소되면 재시도할 수 있다. 창을 닫고 돌아오면 기존 결제창을 재사용한다. 요청 중 통신이 끊겨 발급 여부를 알 수 없으면 새 창을 발급하지 않는다. 판매자 화면에서 거래를 먼저 대조한다. 통보가 오지 않고 거래 존재 여부가 끝내 불명확하면 결제사에 확인한다. 주문을 임의로 승인하거나 재청구하지 않는다.
- 전액 승인 취소는 페이앱 판매자 화면에서 처리한다. 전액 취소 통보를 받으면 승인 이력을 남기고 작업 대상에서 빼며 아직 점유하지 않은 발송 대기 문자를 중단한다. 이미 보낸 우편이나 접수한 문자는 회수할 수 없다. 부분 취소와 일치하지 않는 거래는 자동 반영하지 않는다. 제작 단계와 우편 접수를 확인하고, 처리 전 주문을 보류한다.

## 확인과 중단

- 격리 검증은 `npm run test:mock`, `npm run test:postgres`, `npm run test:worker`로 실행한다. 가상 판매자, 외부 요청 대역, 별도 로컬 DB만 사용한다.
- 실제 판매자 승인을 받은 뒤 휴대전화로 3,900원 한 건을 결제한다. 승인 전 창 닫기와 재진입, 승인 후 원래 주문 복귀, 새로고침, 주소 등록, 관리자 작업 목록과 문자 중복 여부를 점검한다. 우편을 접수하기 전에 같은 건을 전액 취소하고 결제사 결과, 관리자 상태, 작업 목록 제외와 매출 집계를 대조한다. 결과 통보 누락이나 금액 차이가 있으면 신규 결제를 중단한다.
- [PostHog 이벤트](analytics-browser.md)에서 결제 성공·주소 등록을 전용 분석용 주문 키로 연결하고 주문당 1건인지 확인한다. 원문·이름·전화번호·주소·토큰이 없는지 확인한다. 승인 이벤트 건수와 취소 반영 후 매출은 구분한다. 운영 DB와 페이앱 정산 내역을 우선한다.
- 장애 시 먼저 `payapp_checkout_enabled=0`으로 신규 발급을 막고 모의 승인도 닫아 둔다. 이미 발급한 링크는 계속 결제될 수 있다. 통보 수신 코드와 키를 유지하고 미결 거래를 확인한 뒤 복구한다. 이전 버전으로 즉시 되돌려 통보 경로를 없애거나 원장을 삭제하지 않는다. 분석만 중지하려면 웹과 작업자의 분석 스위치를 끄고 DB 분석 환경을 비활성화한다. 이미 대기 중인 행은 재개 전에 검토한다.
