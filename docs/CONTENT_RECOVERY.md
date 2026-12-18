## 신제품과 펀딩의 보완 수집

기본 예약은 GitHub Actions가 한국 시간 매일 16시 32분에 실행합니다. 30분 뒤에도 공개 사이트에서 해당 일자의 자동 수집 성공을 확인할 수 없으면 기존 무료 Supabase 프로젝트의 Cron이 같은 수집기를 호출합니다. Supabase가 실행 시점을 결정하고, 실제 카탈로그·펀딩 사진 수집과 사이트 빌드는 GitHub의 표준 Ubuntu 실행기에서 진행합니다. PC를 켜 둘 필요가 없습니다. GitHub Actions 전체나 원본 제공처가 중단되면 자료 갱신도 지연될 수 있습니다.

### 설치와 토큰 교체

- 기존 프로젝트에서 `supabase/content-recovery.sql`을 소유자 권한으로 설치합니다. 이미 설치한 프로젝트에서는 토큰만 교체하면 됩니다. Cron과 Vault가 필요합니다. 전용 스키마에 설치하는 동기 HTTP 확장은 다른 서비스가 사용 중인 확장을 이동시키지 않습니다.
- [GitHub에서 fine-grained 토큰 생성](https://github.com/settings/personal-access-tokens/new?name=LEGO%20Finder%20Supabase%20Backup&target_name=jbh-mine&expires_in=90&actions=write) 화면에서 소유자를 `jbh-mine`으로 두고 **Only select repositories**에서 **lego-finder** 한 곳만 선택합니다. **Actions → Read and write**와 기본 Metadata 읽기만 허용합니다. 이 권한은 저장소의 다른 워크플로도 실행할 수 있습니다. 보완 수집 함수는 `refresh-content.yml`의 `main`만 요청합니다.
- Supabase Dashboard에서 해당 프로젝트의 **Integrations → Vault → Secrets**를 열어 `lego_content_dispatch_token`이라는 이름으로 값을 저장합니다. SQL 문장, 소스, 이슈, 대화나 빌드 로그에 토큰을 넣지 마세요. 예시 링크는 90일 만료를 사용합니다. 만료 전에 새 토큰을 같은 이름의 Vault 항목에 교체한 뒤 기존 토큰은 폐기하세요. GitHub의 [워크플로 실행 권한 안내](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)와 [Supabase Vault 안내](https://supabase.com/docs/guides/database/vault)를 참고하세요.

### 동작 확인

매시 02·17·32·47분에 `lego-content-recovery-v1`이 작동합니다. 매일 첫 보완 점검은 한국 시간 17시 02분입니다. 한 구간의 두 자료가 모두 최신이면 다음 구간까지 외부 요청을 생략합니다. 공개 상태 파일을 읽지 못하면 다음 점검에서 재확인합니다. 수집 중인 작업, 제공처 대기 시간, 수동 중지 상태를 확인합니다. 보완 실행은 구간당 최대 4회이며 기본 간격은 1시간입니다. 첫 요청에서 카탈로그만 갱신되고 펀딩 응답이 검증에 실패하면, GitHub에서 해당 작업의 실패를 확인하고 10분이 지난 뒤 다음 점검 때 펀딩만 한 번 다시 확인합니다. 원본의 대기 지시와 차단, 수동 중지는 그대로 지킵니다. 검증 실패가 반복되면 6시간 이상 기다립니다. 단일 상태 행만 보관하고 자체 Cron 실행 기록 중 7일이 지난 것만 지웁니다.

[공개 상태](https://jbh-mine.github.io/lego-finder/data/content-updates.json)의 원본별 `lastScheduledSuccessAt`과 `lastScheduledRunId`는 GitHub 자체 예약을 나타냅니다. `lastRecoverySuccessAt`과 `lastRecoveryRunId`는 보완 수집입니다. 두 경로가 겹치면 이미 갱신된 원본은 건너뜁니다. 보완 실행은 GitHub에서 `workflow_dispatch`로 표시됩니다. 수동 실행할 때는 `recovery_slot`을 비워 둡니다. 입력값만으로 요청 주체를 증명할 수 없으므로 Supabase가 보낸 실행 ID와 [GitHub 결과](https://github.com/jbh-mine/lego-finder/actions/workflows/refresh-content.yml), 공개 상태를 함께 대조합니다.

아래 조회는 토큰을 출력하지 않습니다.

```sql
select state, slot, checked_at, attempts, last_dispatch_at, last_http_status,
       last_run_id, next_dispatch_at, last_fresh_at,
       last_verified_recovery_at, last_verified_run_id
from lego_content.recovery;
select jobname, active, schedule from cron.job where jobname='lego-content-recovery-v1';
```

- `missing_token`, `invalid_token`, `check_access_or_workflow`는 Vault 이름, 토큰 만료와 권한, 워크플로 상태를 확인해야 합니다.
- `requested`는 요청 접수입니다. `verified_recovery`는 실제 요청 ID가 공개 자료의 보완 성공 기록 및 GitHub 최초 실행 성공과 일치한 상태입니다. `fresh`는 두 자료에 현재 구간의 자동 성공이 있는 상태입니다.
- `provider_hold`, `workflow_running`, `rate_limited`는 각각 원본 대기, 기존 실행, 호출 제한입니다. `daily_limit`은 다음 일일 구간까지 대기합니다.
- 소유자는 `update lego_content.recovery set paused=true where singleton;`으로 보완 호출만 멈출 수 있습니다. 재개할 때는 `false`로 바꿉니다. 기존 가격·쿠지 예약은 유지됩니다.
