// Offline creation plan. No SDK, network client, credential or production defaults.
import { pathToFileURL } from 'node:url';

const windowDays = 28;
const where = `FROM events
WHERE timestamp >= now() - INTERVAL ${windowDays} DAY AND timestamp <= now()
  AND properties.environment = 'production' AND properties.traffic_type = 'customer'
  AND coalesce(properties.provider, '') != 'mock'`;
const filter = (key, value, operator = 'exact') => ({ type: 'event', key, operator, value: [value] });
const filters = [filter('environment', 'production'), filter('traffic_type', 'customer'), filter('provider', 'mock', 'is_not')];
const rate = (num, den) => `round(100.0 * (${num}) / nullIf(${den}, 0), 2)`;
const at = (name, condition = '') => `minIf(toInt64(toUnixTimestamp(timestamp)), event = '${name}' ${condition})`;
const count = name => `countIf(event = '${name}')`;
const by = field => `${where} AND coalesce(properties.${field}, '') != '' GROUP BY properties.${field}`;
const sql = (name, query) => ({ name, query: { kind: 'DataTableNode', source: { kind: 'HogQLQuery', query } } });
const native = (name, query) => ({ name, query: { kind: 'InsightVizNode', source: {
    ...query, properties: filters, dateRange: { date_from: '-28d' },
} } });
const series = names => names.map(event => ({ kind: 'EventsNode', event, name: event }));
const durations = (name, start, end, extra = '1 = 1') => {
    const valid = `${start} > 0 AND ${end} >= ${start} AND ${extra}`;
    return `countIf(${valid}) AS ${name}_n,
    avgIf(${end} - ${start}, ${valid}) AS ${name}_avg_s,
    quantileIf(0.5)(${end} - ${start}, ${valid}) AS ${name}_p50_s,
    quantileIf(0.9)(${end} - ${start}, ${valid}) AS ${name}_p90_s`;
};

// This is the cross-device boundary. Never join order outcomes by distinct_id.
// First registration wins even if a later correction is issued on another device.
const orders = `orders AS (
    SELECT properties.order_key AS order_key,
        argMinIf(properties.journey_id, timestamp, event = 'payment_succeeded') AS buyer_journey,
        ${at('payment_succeeded')} AS paid_at,
        maxIf(toInt64OrZero(toString(properties.amount)), event = 'payment_succeeded') AS amount_krw,
        ${at('address_registered')} AS registered_at,
        argMinIf(coalesce(properties.actor, 'unknown'), timestamp, event = 'address_registered') AS actor,
        argMinIf(coalesce(properties.share_mode, 'unknown'), timestamp, event = 'address_registered') AS registered_mode,
        ${at('share_modal_opened')} AS share_at, ${at('gift_edit_completed')} AS edit_at,
        ${at('share_mode_selected', "AND properties.mode = 'gift'")} AS chose_gift,
        ${at('share_mode_selected', "AND properties.mode = 'postcard'")} AS chose_postcard,
        ${at('share_copy_succeeded', "AND properties.mode = 'gift'")} AS gift_copy,
        ${at('share_copy_succeeded', "AND properties.mode = 'postcard'")} AS postcard_copy,
        ${at('recipient_link_viewed', "AND properties.mode = 'gift'")} AS gift_view,
        ${at('recipient_link_viewed', "AND properties.mode = 'postcard'")} AS postcard_view,
        ${at('recipient_interacted')} AS interaction_at,
        ${count('share_copy_succeeded')} AS copies,
        ${at('order_revisited')} AS return_at,
        ${at('sms_delivered', "AND properties.message_kind IN ('reminder24','reminder72')")} AS reminder_at,
        ${at('production_completed')} AS produced_at, ${at('shipment_registered')} AS shipped_at,
        ${at('shipment_returned')} AS returned_at, ${at('shipment_resent')} AS resent_at,
        ${at('address_correction_requested')} AS correction_at
    ${by('order_key')}
)`;
// Instagram's own menu is outside the page. An exposure starts the clock,
// and neither a copy nor a repeated exposure can restart it for this handoff.
const transfers = `transfers AS (
    SELECT handoff, origin_journey, target_journey, platform, arrived_at,
        (arrived_at BETWEEN shown_at AND shown_at + 900) AS is_confirmed
    FROM (
        SELECT properties.handoff_id AS handoff,
            argMinIf(properties.journey_id, timestamp, event = 'inapp_prompt_viewed') AS origin_journey,
            argMinIf(properties.journey_id, timestamp, event = 'external_browser_arrived') AS target_journey,
            argMinIf(properties.os, timestamp, event = 'inapp_prompt_viewed') AS platform,
            ${at('inapp_prompt_viewed')} AS shown_at, ${at('external_browser_arrived')} AS arrived_at
        ${where} AND event IN ('inapp_prompt_viewed', 'external_browser_arrived')
            AND coalesce(properties.handoff_id, '') != '' GROUP BY properties.handoff_id
    ) WHERE shown_at > 0
)`;
const dimensions = ['campaign_id', 'adset_id', 'ad_id', 'placement', 'utm_source', 'utm_medium', 'utm_campaign',
    'utm_content', 'utm_term', 'returning', 'device_type', 'os'];
const touch = (field, fn) => `${fn}If(properties.${field}, timestamp, event = 'landing_viewed')`;
const visits = `visits AS (
    SELECT properties.journey_id AS journey,
        argMinIf(distinct_id, timestamp, event = 'landing_viewed') AS visitor,
        ${dimensions.map(field => touch(field, 'argMin') + ' AS first_' + field).join(',\n        ')},
        ${touch('campaign_id', 'argMax')} AS last_campaign_id, ${touch('ad_id', 'argMax')} AS last_ad_id,
        ${at('landing_viewed')} AS landed_at, ${at('writing_started')} AS started_at,
        ${at('payment_succeeded')} AS approved_at,
        ${at('landing_viewed', "AND properties.browser_context = 'instagram'")} AS instagram_at,
        ${at('inapp_prompt_viewed')} AS prompted_at,
        ${at('inapp_continue_selected')} AS continued_at, ${at('inapp_prompt_closed')} AS closed_at,
        ${at('write_page_viewed')} AS writer_at
    ${by('journey_id')}
)`;
// Multiple handoffs may point back to a single source visit. Collapse
// mappings by target before summing approvals, and never count the arrival twice.
const attribution = `WITH ${orders}, ${transfers}, ${visits},
mapping AS (
    SELECT target_journey, argMin(origin_journey, arrived_at) AS source_journey
    FROM transfers WHERE is_confirmed
        AND target_journey != origin_journey GROUP BY target_journey
), sales AS (
    SELECT buyer_journey, count() AS approvals, sum(amount_krw) AS revenue, countIf(registered_at >= paid_at) AS addressed
    FROM orders WHERE paid_at > 0 GROUP BY buyer_journey
), credited AS (
    SELECT coalesce(nullIf(m.source_journey, ''), v.journey) AS source_id,
        max(v.started_at) AS started, sum(coalesce(s.approvals, 0)) AS payments,
        sum(coalesce(s.revenue, 0)) AS krw, sum(coalesce(s.addressed, 0)) AS registered
    FROM visits v LEFT JOIN mapping m ON v.journey = m.target_journey
        LEFT JOIN sales s ON v.journey = s.buyer_journey GROUP BY source_id
)`;
const advertising = fields => `${attribution}
SELECT ${fields}, count() AS journeys, count(DISTINCT v.visitor) AS visitors,
    ${rate('countIf(c.started >= v.landed_at)', 'count()')} AS start_pct,
    ${rate('countIf(c.payments > 0)', 'count()')} AS paid_pct,
    sum(c.payments) AS approvals, sum(c.krw) AS gross_krw,
    ${rate('sum(c.registered)', 'sum(c.payments)')} AS address_pct
FROM visits v INNER JOIN credited c ON v.journey = c.source_id
WHERE v.landed_at > 0 GROUP BY ${fields} ORDER BY journeys DESC`;

const ad = {
    id: 'ads', name: '01 광고 성과',
    description: '안내 노출 후 15분 이내에 같은 ID로 외부 브라우저에 도착한 경우만 최초 방문에 연결합니다. 광고비와 순매출은 별도 원장과 대조하세요.',
    insights: [
        sql('캠페인별 방문자와 승인 금액', advertising('v.first_campaign_id')),
        sql('광고 세트·소재·노출 위치별 전환', advertising('v.first_adset_id, v.first_ad_id, v.first_placement')),
        sql('유입 채널과 UTM별 성과', advertising('v.first_utm_source, v.first_utm_medium, v.first_utm_campaign, v.first_utm_content, v.first_utm_term')),
        sql('신규·재방문 및 기기별 결제', advertising('v.first_returning, v.first_device_type, v.first_os')),
        sql('여정의 최초·마지막 유입 비교', advertising('v.first_campaign_id, v.last_campaign_id, v.first_ad_id, v.last_ad_id')),
        sql('주간 광고 성과', advertising("toStartOfWeek(toTimeZone(toDateTime(v.landed_at), 'Asia/Seoul'), 1)")),
    ],
};

const cta = position => `SELECT '${position}' AS placement, count() AS exposed,
    countIf(clicked >= viewed) AS clicks, ${rate('countIf(clicked >= viewed)', 'count()')} AS ctr_pct,
    ${rate('countIf(clicked >= viewed AND started >= clicked)', 'countIf(clicked >= viewed)')} AS start_after_click_pct
FROM (
    SELECT properties.visit_id AS visit, ${at('cta_viewed', "AND properties.position = '" + position + "'")} AS viewed,
        ${at('write_cta_clicked', "AND properties.position = '" + position + "'")} AS clicked, ${at('writing_started')} AS started
    ${by('visit_id')}
) WHERE viewed > 0`;
const home = {
    id: 'home', name: '02 홈페이지 탐색',
    description: '노출과 클릭은 같은 위치를 본 방문 단위로 비교합니다. 체류 시간은 활성 노출 구간의 합입니다.',
    insights: [
        sql('상단·하단·스티키 CTA 노출 대비 클릭·작성', ['top', 'bottom', 'sticky'].map(cta).join('\nUNION ALL\n')),
        sql('섹션 도달률과 방문별 활성 체류', `SELECT section, count() AS reached,
    ${rate('count()', "(SELECT count(DISTINCT properties.visit_id) " + where + " AND event = 'landing_viewed')")} AS reach_pct,
    avg(seconds) AS avg_active_s, quantile(0.5)(seconds) AS p50_active_s
FROM (SELECT properties.visit_id AS visit, properties.section AS section,
    sumIf(toInt64OrZero(toString(properties.active_seconds)), event = 'section_engaged') AS seconds
    ${where} AND event IN ('section_viewed', 'section_engaged') GROUP BY visit, section
    HAVING ${count('section_viewed')} > 0) GROUP BY section`),
        sql('스크롤 깊이별 도달 방문', `SELECT properties.depth AS depth, count(DISTINCT properties.visit_id) AS visits
${where} AND event = 'scroll_depth_reached' GROUP BY depth ORDER BY depth`),
        sql('사진·예시 캐러셀 직접 조작률', `SELECT rail, count() AS reached,
    ${rate('countIf(actions > 0)', 'count()')} AS interaction_pct
FROM (SELECT properties.visit_id AS visit, coalesce(properties.carousel, properties.section) AS rail,
    ${count('carousel_interacted')} AS actions ${where}
    AND event IN ('section_viewed','carousel_interacted') AND coalesce(properties.carousel, properties.section) IN ('photos','examples')
    GROUP BY visit, rail HAVING ${count('section_viewed')} > 0) GROUP BY rail`),
        native('홈 이후 탐색과 이탈 경로', { kind: 'PathsQuery', pathsFilter: {
            startPoint: 'landing_viewed', includeEventTypes: ['custom_event'], stepLimit: 7,
        } }),
    ],
};

const confirmed = 'countIf(t.is_confirmed)';
const inapp = {
    id: 'inapp', name: '03 인스타그램 브라우저',
    description: '인스타그램 메뉴 조작은 감지할 수 없습니다. 안내가 표시된 ID 중 15분 이내에 외부 브라우저에 실제 도착한 비율을 봅니다. 링크 복사만으로는 도착으로 세지 않습니다.',
    insights: [
        sql('OS별 인앱 비중과 안내 노출·계속 작성·닫기 이후 30분 이탈 추정', `WITH ${transfers}, ${visits}
SELECT first_os, count() AS landed, countIf(instagram_at > 0) AS instagram,
    ${rate('countIf(instagram_at > 0)', 'count()')} AS instagram_pct,
    ${rate('countIf(prompted_at > 0)', 'countIf(instagram_at > 0)')} AS prompt_pct,
    ${rate('countIf(prompted_at > 0 AND continued_at >= prompted_at)', 'countIf(prompted_at > 0)')} AS continue_pct,
    ${rate('countIf(closed_at > 0 AND closed_at + 1800 <= toUnixTimestamp(now()) AND (writer_at = 0 OR writer_at > closed_at + 1800) AND (coalesce(external_at, 0) = 0 OR external_at > closed_at + 1800))',
        'countIf(closed_at > 0 AND closed_at + 1800 <= toUnixTimestamp(now()))')} AS estimated_exit_pct
FROM visits LEFT JOIN (
    SELECT origin_journey, min(arrived_at) AS external_at FROM transfers WHERE is_confirmed GROUP BY origin_journey
) arrivals ON visits.journey = arrivals.origin_journey
WHERE landed_at > 0 GROUP BY first_os`),
        sql('안내 노출 대비 15분 이내 외부 도착과 도착 후 작성·승인', `WITH ${transfers}, ${visits}
SELECT t.platform, count() AS prompts, ${confirmed} AS confirmed,
    countIf(NOT t.is_confirmed) AS unconfirmed,
    ${rate(confirmed, 'count()')} AS arrival_pct,
    ${rate('countIf(t.is_confirmed AND v.started_at >= t.arrived_at)', confirmed)} AS start_pct,
    ${rate('countIf(t.is_confirmed AND v.approved_at >= t.arrived_at)', confirmed)} AS paid_pct
FROM transfers t LEFT JOIN visits v ON t.target_journey = v.journey GROUP BY t.platform`),
        sql('인앱 계속 작성 선택 후 전환', `WITH ${visits} SELECT first_os, count() AS continued,
    ${rate('countIf(started_at >= continued_at)', 'count()')} AS start_pct,
    ${rate('countIf(approved_at >= continued_at)', 'count()')} AS paid_pct
FROM visits WHERE continued_at > 0 GROUP BY first_os`),
    ],
};

const funnel = ['landing_viewed', 'write_cta_clicked', 'write_page_viewed', 'writing_started', 'writing_completed',
    'recipient_step_completed', 'sender_step_completed', 'order_review_viewed', 'payment_window_viewed', 'payment_succeeded'];
const checkout = {
    id: 'checkout', name: '04 주문 전환',
    description: '같은 방문자의 순차 퍼널과 여정별 지표를 분리합니다. 확인된 브라우저 전환은 광고 성과에서 연결합니다.',
    insights: [
        native('첫 방문부터 승인까지 순차 퍼널', { kind: 'FunnelsQuery', series: series(funnel),
            funnelsFilter: { funnelWindowInterval: 24, funnelWindowIntervalUnit: 'hour', funnelOrderType: 'ordered' } }),
        sql('여정별 작성·결제 전환과 복귀·수정·입력 오류', `WITH journey AS (
    SELECT properties.journey_id AS id, ${at('landing_viewed')} AS home_at, ${at('write_page_viewed')} AS writer_at,
        ${at('writing_started')} AS started_at, ${at('payment_succeeded')} AS approved_at,
        ${at('draft_resumed')} AS resumed_at, ${at('write_step_back')} AS back_at, ${at('validation_failed', "AND properties.page = '/write/'")} AS invalid_at,
        ${at('order_review_viewed')} AS review_at, ${at('order_review_edited')} AS edited_at
    ${by('journey_id')})
SELECT countIf(home_at > 0) AS landings,
    ${rate('countIf(home_at > 0 AND started_at >= home_at)', 'countIf(home_at > 0)')} AS landing_start_pct,
    ${rate('countIf(started_at > 0 AND approved_at >= started_at)', 'countIf(started_at > 0)')} AS start_paid_pct,
    ${rate('countIf(home_at > 0 AND approved_at >= home_at)', 'countIf(home_at > 0)')} AS landing_paid_pct,
    ${rate('countIf(resumed_at > 0 AND writer_at > 0)', 'countIf(writer_at > 0)')} AS resume_pct,
    ${rate('countIf(back_at > 0 AND writer_at > 0)', 'countIf(writer_at > 0)')} AS back_pct,
    ${rate('countIf(invalid_at > 0 AND writer_at > 0)', 'countIf(writer_at > 0)')} AS validation_pct,
    ${rate('countIf(edited_at > 0 AND review_at > 0)', 'countIf(review_at > 0)')} AS edit_pct
FROM journey`),
        sql('작성 분량·직접 입력한 줄 수·활성 시간', `SELECT properties.length_bucket AS size_bucket,
    properties.line_bucket AS lines, count() AS completions, quantile(0.5)(toInt64OrZero(toString(properties.active_seconds))) AS p50_s
${where} AND event = 'writing_completed' GROUP BY size_bucket, lines`),
        sql('결제 시도·서버 실패·취소·재시도', `SELECT ${count('payment_clicked')} AS clicks, ${count('payment_window_viewed')} AS windows,
    ${count('payment_succeeded')} AS approved, ${count('payment_failed')} AS failed, ${count('payment_cancelled')} AS cancelled,
    ${rate(count('payment_failed'), count('payment_window_viewed'))} AS fail_pct,
    ${rate(count('payment_cancelled'), count('payment_window_viewed'))} AS cancel_pct,
    ${rate(count('payment_retried'), count('payment_failed') + ' + ' + count('payment_cancelled'))} AS retry_pct
${where}`),
        sql('30분 이상 다음 행동이 없는 여정의 마지막 작성 단계', `SELECT step, count() AS journeys
FROM (SELECT properties.journey_id AS journey, argMax(event, timestamp) AS step, max(timestamp) AS last_at
    ${where} AND properties.journey_id IS NOT NULL
    AND (event IN ('write_page_viewed','writing_started','draft_resumed','writing_completed','recipient_step_viewed',
        'recipient_step_completed','sender_step_viewed','sender_step_completed','write_step_back',
        'order_review_viewed','order_review_edited','order_review_closed','order_created','payment_clicked',
        'payment_window_viewed','payment_retried','payment_succeeded','payment_failed','payment_cancelled')
        OR (event = 'validation_failed' AND properties.page = '/write/'))
    GROUP BY journey HAVING ${count('payment_succeeded')} = 0)
WHERE last_at < now() - INTERVAL 30 MINUTE GROUP BY step`),
    ],
};

const matured = hours => {
    const cohort = `paid_at + ${hours * 3600} <= toUnixTimestamp(now())`;
    const missing = `registered_at = 0 OR registered_at > paid_at + ${hours * 3600}`;
    return `countIf(${cohort}) AS eligible_${hours}h,
    ${rate('countIf(' + cohort + ' AND (' + missing + '))', 'countIf(' + cohort + ')')} AS missing_${hours}h_pct`;
};
const copyCohort = `WITH ${orders}, cohort AS (
    SELECT *, multiIf(gift_copy > 0 AND postcard_copy > 0, 'mixed', gift_copy > 0, 'gift',
        postcard_copy > 0, 'postcard', 'no_copy') AS strategy,
        multiIf(registered_mode = 'gift', gift_copy, registered_mode = 'postcard', postcard_copy, 0) AS matched_copy
    FROM orders WHERE paid_at > 0
)`;
const sharing = {
    id: 'sharing', name: '05 주소 등록과 공유',
    description: '승인 주문이 분모입니다. 링크 방식은 함께 복사한 주문을 분리하고 실제 첫 등록 경로를 별도로 집계합니다.',
    insights: [
        sql('승인 후 24시간·72시간·7일 시점의 미등록률', `WITH ${orders} SELECT
    ${[24, 72, 168].map(matured).join(',\n    ')},
    ${rate('countIf(paid_at + 259200 <= toUnixTimestamp(now()) AND registered_at BETWEEN paid_at AND paid_at + 259200)',
        'countIf(paid_at + 259200 <= toUnixTimestamp(now()))')} AS registered_72h_pct
FROM orders WHERE paid_at > 0`),
        sql('직접 등록·공유 선택·선물 편집·재복사와 안내 후 등록', `WITH ${orders}
SELECT count() AS approvals,
    ${rate("countIf(registered_at >= paid_at AND actor IN ('sender','verified_sender','owner'))", 'count()')} AS direct_pct,
    ${rate('countIf(share_at > 0)', 'count()')} AS share_open_pct,
    ${rate('countIf(chose_gift > 0 OR chose_postcard > 0)', 'count()')} AS share_choice_pct,
    ${rate('countIf(chose_gift > 0)', 'countIf(share_at > 0)')} AS gift_choice_pct,
    ${rate('countIf(chose_postcard > 0)', 'countIf(share_at > 0)')} AS postcard_choice_pct,
    ${rate('countIf(edit_at > 0)', 'countIf(chose_gift > 0)')} AS gift_edit_pct,
    ${rate('countIf(copies > 1)', 'countIf(copies > 0)')} AS recopy_pct,
    ${rate('countIf(reminder_at > 0 AND registered_at > reminder_at)', 'countIf(reminder_at > 0)')} AS after_reminder_pct
FROM orders WHERE paid_at > 0`),
        sql('링크 방식별 복사·화면 열람·첫 조작·최종 등록', `${copyCohort}
SELECT strategy, count() AS approvals,
    ${rate('countIf((gift_copy > 0 AND gift_view >= gift_copy) OR (postcard_copy > 0 AND postcard_view >= postcard_copy))', 'countIf(copies > 0)')} AS open_pct,
    countIf(interaction_at > 0) AS interacted,
    ${rate('countIf(registered_at >= paid_at)', 'count()')} AS registered_pct,
    countIf(registered_mode = 'gift') AS via_gift, countIf(registered_mode = 'postcard') AS via_postcard,
    countIf(return_at > 0 AND registered_at >= return_at) AS after_revisit,
    ${durations('pay_address', 'paid_at', 'registered_at')},
    ${durations('copy_address', 'matched_copy', 'registered_at', "actor IN ('recipient','recipient_link')")}
FROM cohort GROUP BY strategy`),
        sql('방식별 자동·수동 복사 시도와 실패', `SELECT properties.mode AS share_mode,
    ${count('share_copy_attempted')} AS attempts, ${count('share_copy_failed')} AS failures,
    ${rate(count('share_copy_failed'), count('share_copy_attempted'))} AS failed_pct
${where} AND event IN ('share_copy_attempted', 'share_copy_failed') GROUP BY share_mode`),
    ],
};

// Live work is a separate, internal DB snapshot. A hold or an obsolete address
// revision in PostHog cannot tell us what is currently awaiting production.
export const currentQueueSQL = `SELECT
    count(*) FILTER (WHERE stage IN ('produce', 'late')) AS production_wait,
    count(*) FILTER (WHERE stage IN ('produce', 'late') AND readyat <= ms - 86400000) AS production_wait_24h,
    count(*) FILTER (WHERE stage = 'ship') AS shipment_wait,
    count(*) FILTER (WHERE stage = 'ship' AND producedat <= ms - 86400000) AS shipment_wait_24h,
    count(*) FILTER (WHERE stage = 'held') AS held
FROM postcard.ops_orders`;

// Start with distinct sends queued inside the reporting period. A late receipt
// for an older send, a duplicate event or a retry must not add to the numerator.
const smsCohort = `WITH messages AS (
    SELECT properties.message_key AS message_key,
        argMinIf(properties.message_kind, timestamp, event = 'sms_queued') AS kind,
        ${at('sms_queued')} AS queued_at, ${at('sms_delivered')} AS delivered_at,
        ${at('sms_failed')} AS failed_at,
        argMinIf(toFloat(properties.delivery_duration), timestamp, event = 'sms_delivered') AS duration_s
    ${where} AND event IN ('sms_queued','sms_delivered','sms_failed')
        AND coalesce(properties.message_key, '') != ''
    GROUP BY properties.message_key
)
SELECT kind, count() AS queued, countIf(delivered_at >= queued_at) AS delivered,
    countIf(failed_at >= queued_at AND delivered_at < queued_at) AS failed,
    ${rate('countIf(delivered_at >= queued_at)', 'count()')} AS delivered_to_queued_pct,
    avgIf(duration_s, delivered_at >= queued_at) AS avg_s,
    quantileIf(0.5)(duration_s, delivered_at >= queued_at) AS p50_s,
    quantileIf(0.9)(duration_s, delivered_at >= queued_at) AS p90_s
FROM messages WHERE queued_at > 0 GROUP BY kind`;

const operations = {
    id: 'operations', name: '06 주문 운영과 문의',
    description: '주문과 문의의 첫 처리 시각을 비교합니다. 현재 대기와 보류 건수는 관리자 운영 현황에서 확인합니다.',
    insights: [
        sql('결제 → 주소 → 제작 → 발송 평균·중앙값·90백분위', `WITH ${orders} SELECT
    ${durations('pay_address', 'paid_at', 'registered_at')},
    ${durations('address_produce', 'registered_at', 'produced_at')},
    ${durations('produce_ship', 'produced_at', 'shipped_at')}
FROM orders WHERE paid_at > 0`),
        sql('승인 주문의 주소 정정·반송·재발송 이력과 재방문', `WITH ${orders} SELECT
    countIf(correction_at > 0) AS corrections,
    countIf(returned_at > 0) AS returned, countIf(resent_at > 0) AS resent,
    ${rate('countIf(return_at > 0)', 'count()')} AS revisit_pct
FROM orders WHERE paid_at > 0`),
        sql('기간 내 대기열에 등록한 문자별 전달·실패와 전달 시간', smsCohort),
        sql('목적별 인증 실패율과 재요청', `SELECT properties.purpose AS purpose,
    ${count('verification_started')} AS starts, ${count('verification_resent')} AS resends, ${count('verification_failed')} AS failures,
    ${rate(count('verification_failed'), count('verification_failed') + ' + ' + count('verification_succeeded'))} AS failed_pct
${where} AND event IN ('verification_started','verification_resent','verification_failed','verification_succeeded') GROUP BY purpose`),
        sql('문의 등록·답변 완료·문자 전달·열람과 소요 시간', `WITH tickets AS (
    SELECT properties.inquiry_key AS ticket,
        ${at('inquiry_submitted')} AS asked_at, ${at('inquiry_answered')} AS answered_at,
        minIf(toInt64(toUnixTimestamp(timestamp)), event = 'reply_notification_enabled'
            OR (event = 'inquiry_submitted' AND properties.guest = false)) AS enrolled_at,
        ${at('reply_sms_delivered')} AS delivered_at,
        ${at('inquiry_answer_viewed')} AS viewed_at
    ${by('inquiry_key')})
SELECT count() AS submitted,
    ${rate('count()', "(SELECT count() " + where + " AND event = 'inquiry_started')")} AS submitted_to_starts_pct,
    ${rate('countIf(answered_at >= asked_at)', 'count()')} AS answered_pct,
    ${rate('countIf(answered_at > 0 AND enrolled_at > 0 AND delivered_at >= answered_at)', 'countIf(answered_at > 0 AND enrolled_at > 0)')} AS reply_delivery_pct,
    ${rate('countIf(answered_at > 0 AND viewed_at >= answered_at)', 'countIf(answered_at > 0)')} AS reply_read_pct,
    ${durations('reply', 'asked_at', 'answered_at')},
    ${durations('read', 'answered_at', 'viewed_at')}
FROM tickets WHERE asked_at > 0`),
    ],
};

export const dashboards = [ad, home, inapp, checkout, sharing, operations];

export function createPlan() {
    return dashboards.flatMap(({ id, name, description, insights }) => [
        { id, method: 'POST', path: '/api/projects/{project}/dashboards/', body: { name, description } },
        ...insights.map((insight, index) => ({
            id: id + '.' + (index + 1), method: 'POST', path: '/api/projects/{project}/insights/',
            body: { ...insight, dashboards: ['{' + id + '.id}'] },
        })),
    ]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    if (args.includes('--dry-run') && args.includes('--db-sql') && args.length === 2) {
        console.log(currentQueueSQL);
    } else if (!args.includes('--dry-run') || args.some(arg => !['--dry-run', '--json'].includes(arg))) {
        console.error('Usage: node scripts/analytics-dashboards.mjs --dry-run [--json | --db-sql]');
        process.exitCode = 2;
    } else {
        const plan = createPlan();
        if (args.includes('--json')) console.log(JSON.stringify(plan, null, 2));
        else {
            for (const board of dashboards) console.log(board.name + ' · ' + board.insights.length);
            console.log('Dry run · ' + dashboards.length + ' dashboards · ' + (plan.length - dashboards.length) + ' insights · 0 requests');
        }
    }
}
