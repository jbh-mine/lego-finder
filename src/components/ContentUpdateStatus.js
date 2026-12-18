import React, { useEffect, useState } from 'react';
const BASE = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const ACTIONS = 'https://github.com/jbh-mine/lego-finder/actions';
const STATES = new Set(['idle', 'succeeded', 'failed', 'needs-action']);
const ERRORS = new Set(['SOURCE_UNAVAILABLE', 'SOURCE_BLOCKED', 'SOURCE_INVALID', 'TIMEOUT', 'UPDATE_FAILED']);
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
export function validContentUpdates(data, now = Date.now()) {
  return data?.schemaVersion === 1 && data.refreshHours === 24 && data.checkHours === 6 && timestamp(data.checkedAt) && Date.parse(data.checkedAt) <= now + 60000 &&
    ['catalog', 'funding'].every(name => {
      const row = data.sources?.[name];
      return row && STATES.has(row.state) && ['lastAttemptAt', 'lastSuccessAt', 'lastErrorAt', 'dataUpdatedAt'].every(key => row[key] === null || (timestamp(row[key]) && Date.parse(row[key]) <= now + 60000)) &&
        (row.nextRetryAt === null || timestamp(row.nextRetryAt)) && (row.lastErrorCode === null || ERRORS.has(row.lastErrorCode)) &&
        (row.lastErrorAt === null) === (row.lastErrorCode === null) && Number.isSafeInteger(row.consecutiveFailures) && row.consecutiveFailures >= 0 &&
        (row.itemCount === null || (Number.isSafeInteger(row.itemCount) && row.itemCount >= 0));
    });
}
const OVERDUE_MS = 36 * 3600000;
function validSuccess(value, row, checkedAt) {
  return timestamp(value) && Date.parse(value) <= Date.parse(row.lastSuccessAt) &&
    Date.parse(value) <= Date.parse(checkedAt) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}
const validRunId = id => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id);
function RunLink({ id, label }) {
  if (!validRunId(id)) return null;
  return <> · <a href={ACTIONS + '/runs/' + id} target="_blank" rel="noopener noreferrer">{label}</a></>;
}
const copy = {
  ko: { title: '목록 자동 업데이트', catalog: '신제품·카탈로그', funding: '펀딩 발표·사진', policy: 'GitHub 수집은 매일 오후 4시 32분(한국 시간)에 시작해 6시간마다 다시 확인하도록 예약돼 있습니다. 30분 뒤부터 Supabase가 15분마다 갱신되지 않은 목록을 확인하고 필요할 때 보완 수집을 요청합니다. 실패한 목록은 마지막 정상 자료를 유지합니다.', lastSuccess: '마지막 성공', scheduled: 'GitHub 마지막 예약 수집 성공', recovery: '마지막 보완 수집 성공', recoveryDetails: '보완 수집 실행 상세', recovered: '자동 갱신 정상 · 보완 수집 성공', autoOverdue: '자동 수집 지연', details: '실행 상세', waiting: 'GitHub 예약 수집 성공 기록 없음', overdue: 'GitHub 예약 수집 지연', dataUpdated: '자료 버전', lastError: '최근 오류', resolved: '최근 오류 (해결됨)', nextRetry: '재시도 가능 시각', none: '기록 없음', items: '개', refresh: '상태 다시 확인', actions: '예약 실행 기록', allRuns: '전체 실행 기록', runNote: '목록별로 성공 여부를 표시합니다. 한 목록만 실패해도 GitHub에서는 전체 실행이 실패로 표시됩니다.', unavailable: '업데이트 상태를 확인할 수 없습니다. 기존 자료를 표시하며 자동으로 다시 확인합니다.', stale: '갱신 지연', states: { idle: '첫 갱신 대기', succeeded: '정상', failed: '갱신 실패 · 자동 재시도 대기', 'needs-action': '원본 확인 필요' } },
  en: { title: 'Automatic list updates', catalog: 'New products and catalog', funding: 'Funding announcements and photos', policy: 'GitHub is scheduled to collect data daily at 16:32 KST and check again every six hours. Starting 30 minutes later, Supabase checks every 15 minutes and requests recovery for lists that still need an update. Each list retains its last valid data if collection fails.', lastSuccess: 'Last success', scheduled: 'Last GitHub scheduled collection', recovery: 'Last successful recovery collection', recoveryDetails: 'Recovery run details', recovered: 'Automatic updates healthy · Recovery succeeded', autoOverdue: 'Automatic collection overdue', details: 'Run details', waiting: 'GitHub · No successful scheduled collection recorded', overdue: 'GitHub · Scheduled collection overdue', dataUpdated: 'Data version', lastError: 'Last error', resolved: 'Last error (resolved)', nextRetry: 'Eligible to retry after', none: 'No record', items: 'items', refresh: 'Check status', actions: 'Scheduled run history', allRuns: 'All runs', runNote: 'Each list has its own status. GitHub marks the whole run as failed if either list fails.', unavailable: 'Update status is unavailable. Showing saved data and checking again automatically.', stale: 'Update overdue', states: { idle: 'Awaiting first refresh', succeeded: 'Healthy', failed: 'Update failed; awaiting automatic retry', 'needs-action': 'Source needs attention' } },
};
export default function ContentUpdateStatus({ sources = ['catalog', 'funding'], lang = 'ko' }) {
  const text = copy[lang] || copy.ko;
  const [data, setData] = useState(null), [failed, setFailed] = useState(false), [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true, pending = false, controller;
    async function load() {
      if (!active || pending || document.visibilityState === 'hidden') return;
      pending = true; controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(BASE + '/data/content-updates.json', { cache: 'no-store', credentials: 'omit', signal: controller.signal });
        const body = await response.json();
        if (!response.ok || !validContentUpdates(body)) throw new Error('INVALID_STATUS');
        if (active) { setData(body); setFailed(false); }
      } catch { if (active) setFailed(true); }
      finally { clearTimeout(timer); pending = false; }
    }
    load(); const interval = setInterval(load, 5 * 60000);
    document.addEventListener('visibilitychange', load);
    return () => { active = false; controller?.abort(); clearInterval(interval); document.removeEventListener('visibilitychange', load); };
  }, [refresh]);
  const time = value => timestamp(value) ? new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) + ' KST' : text.none;
  return <section aria-label={text.title} style={{ margin: '12px 0', padding: 14, border: '1px solid var(--color-border, #ddd)', borderRadius: 8, lineHeight: 1.6 }}>
    <h3>{text.title}</h3><p>{text.policy}</p>
    {data && sources.filter(name => name === 'catalog' || name === 'funding').map(name => {
      const row = data.sources[name];
      const expired = value => Date.now() - Date.parse(value) > OVERDUE_MS;
      const stale = row.state === 'succeeded' && row.lastSuccessAt && expired(row.lastSuccessAt);
      const resolved = row.lastErrorAt && row.lastSuccessAt && Date.parse(row.lastSuccessAt) >= Date.parse(row.lastErrorAt);
      const scheduledAt = row.lastScheduledSuccessAt, recoveryAt = row.lastRecoverySuccessAt;
      const scheduled = validSuccess(scheduledAt, row, data.checkedAt);
      const recovery = validSuccess(recoveryAt, row, data.checkedAt) && validRunId(row.lastRecoveryRunId);
      const recovered = recovery && !expired(recoveryAt) && (!scheduled || Date.parse(recoveryAt) > Date.parse(scheduledAt));
      const status = recovered && row.state === 'succeeded' ? text.recovered : text.states[row.state];
      return <section key={name} aria-label={text[name]}>
        <strong>{text[name]}</strong> · <span role="status">{stale ? text.stale : status}</span>
        {row.itemCount !== null && <span> · {row.itemCount.toLocaleString()} {text.items}</span>}
        <p>{text.lastSuccess}: {time(row.lastSuccessAt)}<br />
          {scheduled ? <>{text.scheduled}: <time dateTime={scheduledAt}>{time(scheduledAt)}</time>
            {!recovered && expired(scheduledAt) && <> · {text.overdue}</>}
            <RunLink id={row.lastScheduledRunId} label={text.details} />
          </> : text.waiting}<br />
          {recovery && <>{text.recovery} · <time dateTime={recoveryAt}>{time(recoveryAt)}</time>
            {!scheduled && expired(recoveryAt) && <> · {text.autoOverdue}</>}
            <RunLink id={row.lastRecoveryRunId} label={text.recoveryDetails} /><br />
          </>}
          {text.dataUpdated}: {time(row.dataUpdatedAt)}</p>
        {row.lastErrorCode && <p>{resolved ? text.resolved : text.lastError}: {time(row.lastErrorAt)} · {row.lastErrorCode}</p>}
        {row.nextRetryAt && <p>{text.nextRetry}: {time(row.nextRetryAt)}</p>}
      </section>;
    })}
    {failed && <p role="status">{text.unavailable}</p>}
    <button type="button" onClick={() => setRefresh(value => value + 1)}>{text.refresh}</button>{' · '}
    <a href={ACTIONS + '/workflows/refresh-content.yml'} target="_blank" rel="noopener noreferrer">{text.allRuns}</a>{' · '}
    <a href={ACTIONS + '/workflows/refresh-content.yml?query=event%3Aschedule'} target="_blank" rel="noopener noreferrer">{text.actions}</a>
    <div><small>{text.runNote}</small></div>
  </section>;
}
