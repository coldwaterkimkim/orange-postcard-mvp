# 일일 백업을 운영 현황에 연결하기

운영 현황에서 백업 중단과 최근 실패를 구분한다. 백업 작업은 기존 `postcard_backup.py daily`가 담당한다. 새 실행 도구는 이 작업 앞뒤에 상태 시각만 보고한다. 암호화 보관과 복구 절차는 [백업 문서](backup.md)를 따른다.

## 기본 상태와 권한

- 상태 보고는 기본적으로 꺼져 있다. 기존 백업 스크립트와 예약은 그대로 작동한다.
- `operational_status` 다음에 `backup_health` 마이그레이션을 적용한다. 활성화하려면 별도의 무작위 32바이트 토큰을 소문자 16진수 64자리로 준비한다. 공통 비공개 `credentials.env`에 `POSTCARD_BACKUP_HEALTH_TOKEN`으로 보관하고, 서버의 `postcard.settings`에는 이 문자열의 SHA-256 해시만 `backup_health_sha256`으로 등록한다. 비공개 폴더는 0700, 파일은 0600을 사용한다. 원문을 명령행, plist, 로그에 넣지 않는다.
- 백업 DB 역할은 읽기 전용으로 유지한다. 상태 보고에는 Supabase 공개 키와 상태 전용 토큰을 사용한다. 문자 발송, 감시, 관리자, 브리지 토큰을 재사용하지 않는다. 상태 보고 RPC는 시각만 기록하며 주문, 문자, 설정 조회 권한을 부여하지 않는다.
- 상태 저장 경로는 `POST /rest/v1/rpc/postcard_backup_health`이다. `p_token`과 `p_times`를 보낸다. 시도 시각 `backup_attempted_ms`는 필수다. 결과를 알면 `backup_completed_ms` 또는 `backup_failed_ms` 하나를 더한다. 모든 시각은 UTC 기준 Unix 밀리초 정수다. 파일명, 경로, 체크섬, 고객 정보, 오류 본문은 전송하지 않는다.

## 예약 연결 예시

운영 승인을 받은 후 기존 LaunchAgent 예시의 `ProgramArguments`에서 실행 파일 이름만 `postcard_backup_health.py`로 바꾼다. 같은 시간에 두 작업을 중복 예약하지 않는다. `EnvironmentVariables`에는 기존 PATH와 다음 공개 설정을 둔다.

| 변수 | 값 |
|---|---|
| `POSTCARD_BACKUP_HEALTH_ENABLED` | 사용 시 `1`, 그 외는 보고하지 않음 |
| `POSTCARD_SUPABASE_URL` | 해당 프로젝트의 HTTPS 기본 주소 |
| `POSTCARD_SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_`로 시작하는 공개 키 |

```sh
python3 -B scripts/postcard_backup_health.py daily --folder "$B/archives" --recipient "$B/recipient.txt" --notify
```

보고 설정이 잘못되어도 일일 백업은 실행한다. 전용 토큰이 없으면 전송하지 않는다. 종료 코드 1은 백업 실패 또는 중단, 2는 백업 결과 파일이나 상태 보고의 확인 실패다. `--notify`는 기존 백업 프로그램의 로컬 알림 옵션이다.

## 상태 판정과 대응

시작 보고가 도착하면 결과가 올 때까지 미확정이다. 성공 시에는 새로 교체된 `backup-status.json`의 `ok`, `state`, `attemptedAt`, `lastSuccessAt`과 `backup_completed_ms`가 일치하는지 확인한다. 실패 시각은 실행 도구가 자식 프로세스의 실패를 확인한 시각이다. 종료 신호, 누락, 이전 파일 재사용, 모순된 시각은 성공으로 처리하지 않는다. 마지막 성공 시각은 실패해도 보존한다.

관리자 운영 현황의 `system`에 `backupAt`(마지막 성공), `backupAttemptedAt`(마지막 시작), `backupFailedAt`(마지막 실패)이 ISO 시각 또는 null로 제공된다.

| `backupStatus` | `system.alerts`에 추가할 코드 | 확인할 내용 |
|---|---|---|
| `off` | 없음 | 상태 토큰 해시 미설정 또는 다른 역할과 중복 |
| `unknown` | `backup_unknown` | 보고 이력 없음, 진행 중이거나 결과 미확정 |
| `failed` | `backup_failed` | 최근 백업 실패. 아이맥의 상태 파일과 작업 종료 코드 확인 |
| `stale` | `backup_stale` | 마지막 성공 후 26시간 초과. 전원, 로그인, 예약, 네트워크 확인 |
| `ok` | 없음 | 최근 백업 완료 |

26시간을 넘긴 경우 실패나 미확정 경보와 지연 경보가 함께 표시될 수 있다. 통신이 전혀 되지 않으면 서버는 새 시도나 실패를 즉시 알 수 없다. 기존 성공 시각을 기준으로 지연을 판정한다. 문자 전용 감시기의 경보 코드는 바뀌지 않는다.

보고를 중지하려면 실행 환경의 활성화 값을 해제하고 서버의 `backup_health_sha256` 설정을 제거한다. 기존 백업 예약과 마지막 상태 시각은 보존한다.
