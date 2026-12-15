# 서버 결과 이벤트와 원장 대조

## 기록 기준

주문, 결제 결과, 주소 등록, 제작·발송, 보류·재발급·반송·재발송, 인증 결과, 문의와 문자 영수증은 동일한 DB 트랜잭션에서 분석 전송 기록을 남긴다. 승인 수는 승인 원장에 실제로 삽입된 행을 센다. 결제 실패와 취소는 주문 상태가 해당 값으로 바뀔 때 기록한다. 같은 상태인 동안의 반복 응답은 한 번으로 처리한다. 페이앱 거래 번호, 실제 결제 시도 ID와 결제창 URL은 분석에 보내지 않는다. 주소 재등록은 버전을 올리고, 주문과 승인 건수에는 영향을 주지 않는다. 답변 문자 접수나 로컬 수신함에 표시된 기록으로 실제 전달을 추정하지 않는다.

브라우저는 `POST /api/analytics`에 JSON으로 `event`, `properties`, `distinct_id`, `uuid`만 보낸다. 서버는 허용된 화면 이벤트와 `mock/analytics-schema.mjs`의 속성 검사를 모두 통과한 항목만 전송한다. 운영 사이트의 같은 출처, 일반 고객, 운영 환경 조건을 확인한다. 개발 서버는 검사만 한다. 화면 이벤트는 별도 재전송 큐에 보관하지 않는다. 이용자가 보낸 이름과 속성으로 서버 결과를 만들 수 없다.

- 주문 생성에 선택적으로 넣는 `analytics`에는 UUID v4 형식의 `journey_id`, `visit_id`, `distinct_id` 세 값이 필요하다. 재시도해도 처음 연결된 값은 바뀌지 않는다.
- 소유자·수신인 조회 응답의 `analyticsKey`는 분석 전용 주문 키다. 결제된 주문의 `shareKey`는 링크 재발급 때 교체한다. 문의 열람은 `inquiry.analyticsKey`로 연결한다. 이 키들은 주문이나 문의를 여는 권한을 부여하지 않는다.
- 주소 제출의 선택적 `analytics`는 방문자의 세 ID와 `method`(manual 또는 search), `share_mode`(postcard 또는 gift), 선택적 UUID `share_key`를 받는다. 서버가 인증된 발신인, 최초 발신인, 수신인 링크 사용자를 구분한다. 전송하지 않은 방법·공유 유형은 unknown으로 두고 수신인에게 발신인의 방문 ID를 복사하지 않는다.
- 휴대전화 인증은 `/api/lookup/start`에서 `purpose`로 조회(`lookup`), 문의(`inquiry`), 답변 알림(`reply_notification`), 주문 연결(`link_order`)을 구분한다. 서버는 발급 때 기록한 목적을 검증 결과에 사용한다. 목적을 생략한 구형 요청은 조회로 분류하고 발급 기록을 찾을 수 없는 검증 실패는 `unknown`으로 표시한다.
- 문자마다 분석 전용 UUID인 `message_key`를 발급한다. 대기·실패·전달과 답변 문자 전달 이벤트가 같은 키를 사용하므로 재시도와 날짜가 바뀐 뒤의 전달도 최초 대기 건과 연결할 수 있다. 문자 원본 ID는 전송하지 않는다. 주소 등록 알림의 `message_kind`는 `reminder24`, `reminder72`로 구분한다.
- DB의 실제 식별자는 내부 매핑에만 사용한다. 관리자 클릭, 원문, 주소, 번호, 토큰, 세션과 링크는 분석 전송 대상에서 제외한다. DB에 기록된 타임스탬프는 UTC 기준이며 기간은 한국 날짜로 지정한다.

## 준등기 배송과 도착 안내

- 최초 발송은 기존 `shipment_registered`, 반송은 `shipment_returned`, 재발송은 `shipment_resent`를 사용한다. 준등기 번호만 정정하면 새 발송으로 집계하지 않는다.
- 우체국 조회에서 배송 이상이 확인돼 `postal_shipments.problem`이 처음 켜질 때 `shipment_exception`을 기록한다. 조회 실패나 일시적인 응답 누락은 배송 이상으로 계산하지 않는다. 같은 이상 상태의 반복 조회도 제외한다.
- 우체국 결과 또는 관리자 확인으로 현재 배송의 `addresses.deliveredat`이 처음 채워질 때 `shipment_delivered`를 기록한다. 재발송하면 새 배송의 도착을 따로 센다. 두 배송 이벤트의 업무 속성은 익명 `order_key`뿐이다. 우편함 도착은 수신인이 직접 읽었다는 뜻이 아니다.
- 도착 안내 문자에는 `message_kind=arrival`을 사용한다. `sms_queued`와 `sms_delivered` 또는 `sms_failed`를 같은 `message_key`로 연결한다. [문자 링크 진입과 배송조회 클릭](analytics-browser.md#준등기-배송조회와-도착-문자-유입)은 화면 행동으로 별도 집계한다. 이 이벤트로 배송 상태를 바꾸지 않는다.

## PostHog 전송 규격

- 릴레이와 작업자는 같은 [PostHog 단일 이벤트 API](https://posthog.com/docs/api/capture)를 쓴다. 선택한 지역의 `https://us.i.posthog.com/i/v0/e/` 또는 `https://eu.i.posthog.com/i/v0/e/`로 JSON을 POST한다. 요청 최상위에는 `api_key`, `event`, `distinct_id`, `uuid`, `timestamp`, `properties`가 있다. 승인된 속성에 `event_source`(browser 또는 server), `event_id`(이벤트 UUID), `environment`(production), `traffic_type`(customer)을 서버가 붙인다. 방문자 프로필 생성을 끄고(`$process_person_profile=false`) 위치 추정도 끈다(`$geoip_disable=true`). 고객 IP·브라우저 헤더와 DB 인증 정보는 전달하지 않는다.
- 화면 릴레이는 `orangepostcard.vercel.app`의 같은 출처에서 온 JSON만 받는다. 허용된 고객 페이지에 한정하고 GPC 요청, 자동화와 테스트 표시는 제외한다. 결제 이벤트, 주문 키가 있는 이벤트와 결제·완료·주소 페이지는 서버의 `POSTCARD_PAYMENT_PROVIDER=payapp`일 때만 전송한다. 결제창 노출은 화면에도 `provider=payapp`이 있어야 한다. 브라우저의 출처와 트래픽 표시는 방문자 신원 증명이 아니므로 매출과 승인 수에는 DB 원장을 사용한다.
- 릴레이 한 인스턴스에서 같은 UUID·방문자·이벤트로 1분 안에 반복된 요청은 한 번만 전송한다. 최대 4,096건의 해시를 사용하고 실패한 건은 바로 해제한다. 화면 요청이 실패해도 고객 동작을 다시 실행하지 않는다. 인스턴스 간 중복과 작업자 재시도에는 [PostHog 중복 제거 기준](https://posthog.com/docs/data/events#event-deduplication)에 맞춰 같은 UUID, 이벤트명, 방문자 ID와 UTC 발생 시각을 쓴다. 집계에서 중복이 사라지기까지 시간이 걸릴 수 있다.
- HTTP 200일 때 본문 `1`, `{"status":1}` 또는 미국 수집 서버에서 확인한 `{"status":"Ok"}`를 수신 확인으로 처리한다. 문자열 `Ok`는 대소문자가 정확히 일치하고 `application/json` 응답에 `status` 필드만 있을 때 허용한다. 빈 응답, 잘못된 본문, 전송 시간 초과와 HTTP 오류는 전송 완료로 처리하지 않는다. 작업자는 이때 재시도를 예약하고 해당 실행을 끝낸다. 모의·비운영 결과, 필수 키 누락, 이벤트별 허용 목록을 벗어난 속성은 전송하지 않고 `rejected`로 분리한다. DB가 응답 확인을 저장하지 못하면 점유 시간이 끝난 후 같은 이벤트를 다시 가져올 수 있다.

## 집 아이맥에서 실행할 때

[launchd 예시](../scripts/kr.orangepostcard.analytics.plist.example)는 설치 전 상태이고 실행 스위치가 0이다. 아이맥에서 Node의 실제 경로와 저장소의 절대 경로를 확인한다. 문자 발송기와는 별개로 실행한다. [아이맥용 진입점](../scripts/analytics-mac.mjs)은 미국 프로젝트 전용이다.

1. 아이맥 사용자 계정의 `~/.config/codex-secrets/credentials.env`에 `POSTCARD_SUPABASE_URL`, `POSTCARD_SUPABASE_PUBLISHABLE_KEY`, `POSTCARD_ANALYTICS_WORKER_TOKEN`, `POSTCARD_POSTHOG_KEY`가 각각 한 번씩 있어야 한다. 파일 권한은 600, 상위 폴더는 700이다. 결제나 문자 키를 복제할 필요가 없다.
2. 아래 DB 설정과 데이터 전송 승인이 끝난 뒤 예시를 사용자 LaunchAgents 폴더에 복사한 파일에서 경로를 바꾸고 스위치를 1로 지정한다. 비밀값은 plist에 넣지 않는다. 먼저 같은 계정에서 `POSTCARD_ANALYTICS_ENABLED=1 node scripts/analytics-mac.mjs`로 한 차례 실제 전송을 확인한 뒤에만 예약한다.
3. 간격은 60초다. DB에서 `sent_ms`가 기록되는지 확인한다. 작업자를 중지할 때는 해당 분석 작업만 내린다. 문자 발송기는 그대로 둔다.

## 전송 스위치

기본값은 외부 전송 중지다. 아래는 운영 담당자의 실행 순서다. 계측 검증만 할 때는 아래 설정을 넣지 않고 이 문서 끝의 격리 테스트만 실행한다.

1. 브라우저 릴레이와 전송 작업자는 각각 `POSTCARD_ANALYTICS_ENABLED=1`, `POSTCARD_ANALYTICS_ENV=production`, `POSTCARD_POSTHOG_KEY`가 있어야 동작한다. `POSTCARD_POSTHOG_REGION`에는 us 또는 eu만 쓴다. 미설정 시 기본값은 us다. [프로젝트 토큰](https://posthog.com/docs/privacy)은 `phc_`로 시작해야 한다. 개인용 키나 프로젝트 비밀 키는 거부한다. 두 실행 환경의 프로젝트와 지역을 먼저 대조한다. 릴레이는 추가로 `VERCEL_ENV=production`을 검사한다. 사이트의 CSP는 외부 분석 도메인을 허용할 필요가 없다.
2. DB의 `postcard.settings`에서 `analytics_environment`가 production이고 모의 결제가 꺼진 경우에만 새 운영 이벤트가 발송 대상이 된다. DB 계측이 꺼진 동안의 이벤트와 과거 이관 자료는 계측을 켜도 소급 전송하지 않는다. 주문의 `paymentprovider`가 mock 또는 빈 값이면 발송과 운영 매출 집계에서 제외한다. SQLite는 테스트용이며 발송 경로가 없다.
3. 전송 작업자는 기존 `POSTCARD_SUPABASE_URL`, `POSTCARD_SUPABASE_PUBLISHABLE_KEY`와 전용 `POSTCARD_ANALYTICS_WORKER_TOKEN`을 사용한다. 64자리 소문자 16진 난수인 전용 토큰의 SHA-256 다이제스트만 `postcard.settings.analytics_worker_sha256` 키 값으로 저장한다. 문자·브리지 비밀과 분리한다. Supabase 키는 `sb_publishable_`로 시작하는 공개 키 또는 기존 anon 역할 JWT만 허용한다. 서비스 역할 키를 넣지 않는다.
4. 화면 수집은 [브라우저 빌드 설정](analytics-browser.md)도 별도로 적용한다. `node scripts/analytics-worker.mjs`는 한 번에 최대 25개를 처리하고 종료한다. 예약 실행 시 1분 간격을 권장한다. 동시에 실행되어도 한 작업자가 한 행을 60초간 점유한다. 전송 실패 시 5초부터 최대 1시간까지 대기 간격을 늘린다. 응답 손실이나 중단 후 재시도에는 원래 UUID, 방문자 ID와 시각을 재사용한다. 잘못된 속성은 전송을 보류하고 rejected 수에 표시한다. 첫 실행의 출력에서 `enabled:false`는 비활성, `sent`는 수신 확인, `stale`은 점유 만료 등으로 DB 완료 처리를 적용하지 못한 수다. `retry`, `rejected`, `stale`이 하나라도 있거나 큐에 접근할 수 없으면 종료 코드가 1이다. 승인된 첫 운영 건의 이벤트 UUID를 PostHog에서 확인하고 DB의 `reconciliation`과 대조한다. 외부 서비스 응답만으로 실제 집계 반영을 확정하지 않는다.
5. 전송 장애 때 릴레이와 작업자만 끄면 DB에 새 결과가 계속 대기한다. 중단 기간에 발생한 결과를 이후에도 전송하지 않으려면 DB의 `analytics_environment`도 off로 바꾼다. 복원·시험 환경은 두 스위치를 끄고, 전용 작업자 토큰과 운영 전송 키를 주입하지 않는다.

## 통계 조회

내부 DB 권한으로 `select postcard.analytics_report(date '2026-06-01',date '2026-06-30');`을 실행한다. 날짜 양 끝을 포함한다. 공개 API와 익명 역할에는 접근을 허용하지 않는다. SQLite에서는 `server/analytics-report.mjs`의 `sqliteAnalyticsReport(db, firstDay, lastDay)`를 같은 날짜 형식으로 호출한다. SQLite 결과는 항상 test로 표시한다.

- DB 계측을 중단해도 실제 주문과 이에 연결된 문의는 운영 통계에 포함한다. 주문 없는 새 문의는 모의 결제가 꺼진 DB에서 운영 건으로 구분한다. 이관 전에 접수한 주문 미연결 문의는 운영 여부를 확인할 수 없어 제외한다. 계측 중단 기간에는 원장 건수와 전송 대상 건수가 다를 수 있다.
- 매출은 기간 중 승인받고 현재 정상 결제 상태인 주문 금액이다. 취소와 환불은 상태 변경일로 구분한다. 현재 스키마에는 별도 환불 처리나 부분 환불 금액 원장이 없다. 환불 지표는 해당 상태가 지원될 때까지 실제 환불 증빙에 사용할 수 없다.
- 추정 재주문율은 기간 내 발신인 이름·번호 조합 중 정상 승인 주문이 2건 이상인 조합의 비율이다. 미인증 주문을 포함하고 이름이 비어 있는 과거 주문은 고객 수에서 제외한다.
- 주소 미등록률은 승인 후 24·72·168시간이 지난 주문만 각 분모에 포함한다. 정정 전 최초 등록 시각을 보존한다. 소요 시간은 초 단위 중앙값과 90번째 백분위수로 표시한다. 아직 분모가 없으면 비율은 null이다.
- `reconciliation`은 이벤트 발생일 기준으로 원장 건수(database), 저장한 결과(recorded), 전송 응답을 받은 건수(sent), 건수 또는 금액이 다른 분석 키 수(mismatched_keys)를 비교한다. 승인 후 다른 날에 등록한 주소는 승인일과 등록일의 집계가 다르다. `queue`는 날짜에 관계없이 남은 발송 대기와 검증 보류를 보여 준다.
- `sms`는 기간 내 생성된 문자별 현재 처리 결과다. 로컬 상태 테이블을 아직 만들지 않은 경우 SQLite에서는 null이다. `inquiries`는 접수한 문의와 답변 수만 보여 주며 고객의 해결 여부를 추정하지 않는다.

격리된 빈 PostgreSQL에 선행 마이그레이션까지 적용한 뒤 `supabase/tests/analytics_outbox.sql`, `supabase/tests/analytics_report.sql`, `supabase/tests/postal_metrics.sql`을 실행한다. 각 검사는 트랜잭션을 되돌린다. 릴레이와 작업자는 `node --test server/tests/analytics*.test.mjs`로 검증한다. 합성 요청과 가짜 PostHog·Supabase 응답을 사용한다. 실제 프로젝트 키와 운영 DB는 필요 없다.
