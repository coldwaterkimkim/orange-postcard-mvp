// Standalone Google Apps Script (V8). One owner, one one-minute trigger.
// Only fixed Korean labels, increments and the public admin URL enter email.
const OPS_ADMIN = 'https://orangepostcard.vercel.app/admin/';
const OPS_STATE = 'POSTCARD_MONITOR_STATE_V2';
const OPS_FAULTS = {
  worker: '아이맥 문자 발송기 응답 없음 (3분)',
  otp: '인증번호 발송 대기 (30초)',
  regular: '일반 문자 발송 대기 (5분)',
  balance: '솔라피 잔액 부족 (1,000원 또는 대기 비용 미만)',
  account: '솔라피 잔액 또는 한도 조회 지연',
  quota: '오늘 발송 한도 부족',
  budget: '오늘 예상 문자 비용 한도 도달',
  failure: '문자 전달 실패',
  unknown: '문자 발송 결과 미확정',
  analytics: '분석 이벤트 전송 지연 (30분)',
  backup_failed: '백업 실패',
  backup_stale: '최근 26시간 내 백업 완료 기록 없음',
  production: '주소 등록 후 제작 지연 (48시간)',
  ship_late: '제작 후 우편 발송 지연 (24시간)',
  payment_review: '결제 결과 미확인 (15분)',
  'postal_missing': '준등기 접수 정보 미확인 (24시간)',
  'postal_late': '우편함 도착 미확인 (5영업일)',
  'postal_problem': '반송 등 배송 문제 확인 필요',
  'postal_outage': '우체국 배송 조회 지연',
  unreachable: '운영 현황 조회 실패'
};
const OPS_EVENTS = {paid: '결제 승인', address: '주소 등록', cancelled: '결제 취소', inquiry: '새 문의'};

const OPS_ROUTES = {
  paid: '#operations/today', address: '#operations/produce', cancelled: '', inquiry: '#inquiries',
  production: '#operations/produce', ship_late: '#operations/ship_late', payment_review: '#operations/payment_review'
};
const OPS_MENUS = {
  paid: '운영 현황 → 신규 결제', address: '운영 현황 → 제작할 엽서',
  cancelled: '주문 관리', inquiry: '문의 관리',
  production: '운영 현황 → 제작 대기 48시간 이상',
  ship_late: '운영 현황 → 발송 지연', payment_review: '운영 현황 → 결제 확인 필요'
};

function opsHash_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
      .map(b => ('0' + (b & 255).toString(16)).slice(-2)).join('');
}

function opsConfig_(props) {
  const url = props.getProperty('POSTCARD_SUPABASE_URL') || '';
  const key = props.getProperty('POSTCARD_SUPABASE_PUBLISHABLE_KEY') || '';
  const to = props.getProperty('POSTCARD_MONITOR_TO') || '';
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co\/?$/.test(url) ||
      !/^sb_publishable_[a-zA-Z0-9_-]+$/.test(key) || !/^[^@,;\s]+@[^@,;\s]+$/.test(to)) {
    throw new Error('감시용 Supabase 주소, 공개 키, 소유자 수신 주소를 확인하세요.');
  }
  return {url: url.replace(/\/$/, '') + '/rest/v1/rpc/postcard_sms_monitor', key, to};
}

function setup() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const props = PropertiesService.getScriptProperties();
    if (!props.getProperty('POSTCARD_MONITOR_TO')) {
      props.setProperty('POSTCARD_MONITOR_TO', Session.getEffectiveUser().getEmail());
    }
    opsConfig_(props);
    let token = props.getProperty('POSTCARD_MONITOR_TOKEN');
    if (!token) {
      token = opsHash_(Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid());
      props.setProperty('POSTCARD_MONITOR_TOKEN', token);
    }
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('감시 토큰 형식을 확인하세요.');
    const triggers = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'runMonitor');
    if (!triggers.length) ScriptApp.newTrigger('runMonitor').timeBased().everyMinutes(1).create();
    triggers.slice(1).forEach(t => ScriptApp.deleteTrigger(t));
    props.setProperty('POSTCARD_MONITOR_ENABLED', '1');
    Logger.log('sms_monitor_sha256=' + opsHash_(token));
  } finally {
    lock.releaseLock();
  }
}

function stopMonitor() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    PropertiesService.getScriptProperties().setProperty('POSTCARD_MONITOR_ENABLED', '0');
    ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'runMonitor')
        .forEach(t => ScriptApp.deleteTrigger(t));
  } finally {
    lock.releaseLock();
  }
}

function opsValid_(data, local) {
  return data && Array.isArray(data.faults) && data.faults.every(code =>
      typeof code === 'string' && Object.prototype.hasOwnProperty.call(OPS_FAULTS, code) &&
      (local || code !== 'unreachable')) &&
      data.counts && Object.keys(OPS_EVENTS).every(k =>
          Number.isSafeInteger(data.counts[k]) && data.counts[k] >= 0);
}

function opsRead_(config, token, initial) {
  try {
    const response = UrlFetchApp.fetch(config.url, {
      method: 'post', contentType: 'application/json', headers: {apikey: config.key},
      payload: JSON.stringify({p_token: token}), muteHttpExceptions: true, followRedirects: false
    });
    const code = response.getResponseCode();
    // setup() may precede registration of the token hash. Do not send a false recovery.
    if (initial && (code === 401 || code === 403)) return 'unregistered';
    if (code !== 200) return null;
    const data = JSON.parse(response.getContentText());
    return opsValid_(data, false) ? data : null;
  } catch (_) {
    return null;
  }
}

function runMonitor() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty('POSTCARD_MONITOR_ENABLED') !== '1') return;
    const config = opsConfig_(props);
    const token = props.getProperty('POSTCARD_MONITOR_TOKEN') || '';
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('먼저 setup을 실행하세요.');
    const saved = props.getProperty(OPS_STATE);
    const prior = saved ? JSON.parse(saved) : {faults: [], counts: {paid: 0, address: 0, cancelled: 0, inquiry: 0}};
    if (!opsValid_(prior, true)) throw new Error('감시 상태를 복원하세요.');
    const data = opsRead_(config, token, !saved);
    if (data === 'unregistered') return;
    const active = new Set(data ? data.faults : prior.faults.concat('unreachable'));
    const counts = {};
    const lines = [];
    const menus = new Set();
    let route = '#operations';
    Object.keys(OPS_FAULTS).forEach(k => {
      if (active.has(k) !== prior.faults.includes(k)) {
        route = OPS_ROUTES[k] || '#operations';
        menus.add(OPS_MENUS[k] || '운영 현황');
        lines.push((active.has(k) ? '[발생] ' : '[복구] ') + OPS_FAULTS[k]);
      }
    });
    Object.keys(OPS_EVENTS).forEach(k => {
      counts[k] = data ? data.counts[k] : prior.counts[k];
      const delta = counts[k] - prior.counts[k];
      if (delta > 0) {
        route = OPS_ROUTES[k];
        menus.add(OPS_MENUS[k]);
        lines.push('[신규] ' + OPS_EVENTS[k] + ' ' + delta + '건');
      }
    });
    const next = JSON.stringify({faults: Array.from(active).sort(), counts});
    if (lines.length) {
      const link = OPS_ADMIN + (lines.length === 1 ? route : '#operations');
      try {
        MailApp.sendEmail(config.to, '[오렌지포스트카드] ' + (lines.length === 1 ? lines[0] : '운영 알림'),
            lines.join('\n') + '\n\n관리자에서 확인하기\n' + link + '\n' + Array.from(menus).join('\n'));
      } catch (_) {
        throw new Error('운영 메일 발송 실패. 다음 실행에서 다시 확인합니다.');
      }
    }
    if (saved !== next) props.setProperty(OPS_STATE, next);
  } finally {
    lock.releaseLock();
  }
}
