import React, { useEffect, useRef, useState } from 'react';
import { normalizeMarketServer } from '../utils/marketApi';
import { estimateBrickOwlGuide, isBrickOwlHistoryRow, isBrickOwlMonthlyHistoryRow, isBrickOwlCapacity, owlTimestamp, positiveOwlPrice } from '../utils/brickOwlForecast';

const MINUTE = 60000, DAY = 86400000;
const PRICE_FIELDS = ['salesAverage6m', 'salesMin6m', 'salesMax6m', 'salesAverage2y', 'salesMin2y', 'salesMax2y', 'askingAverage', 'askingMin', 'askingMax'];
const COUNT_FIELDS = ['askingLots', 'askingUnits'];
const copy = {
  ko: {
    title: 'Brick Owl · 자동 가격 이력', noServer: '가격 이력을 보려면 기본 시세 API를 연결하세요.',
    scope: '전 세계 Brick Owl 시장 · GBP 원본 통화. 한국 원화 실거래 시세와는 별도 자료입니다.',
    condition: 'Brick Owl 상품 상태', new: 'New · 새 상품', used: 'Used · 중고 상품', refresh: '가격 이력 다시 확인', loading: '가격 이력 확인 중…',
    pending: '첫 가격 수집을 기다리는 중입니다. 수집기가 처리하면 자동으로 다시 확인합니다.',
    noSales: '이 상품 상태의 판매 가격 집계가 없습니다. 판매 호가는 별도로 표시합니다.',
    stale: '갱신 기한이 지났거나 재확인에 실패한 저장값입니다. 자동 추정은 보류합니다.',
    configured: '수집기 인증 키 설정이 확인됐습니다. 실제 수집 시각과 가격 응답을 함께 확인하세요.',
    lastSeen: 'PC 마지막 연결', cloudLastSeen: '클라우드 수집기 마지막 실행', observed: '가격 집계 수집 시각', source: '출처: Brick Owl에서 가격 확인',
    tracked: '자동 갱신 등록 제품', due: '갱신 대기 제품', productUnit: '개',
    allProducts: '검색해 시세를 조회한 제품은 개수 제한 없이 자동 갱신 목록에 등록합니다. 제품마다 24시간 간격으로 순차 갱신합니다.',
    cloudSchedule: 'PC가 꺼져 있어도 클라우드가 매시간 갱신 대기열을 확인합니다. 무료 환경의 예약 실행 지연이나 공급원 호출 한도로 갱신이 늦어질 수 있습니다.',
    cloudOffline: '클라우드 수집기의 최근 실행을 확인하지 못했습니다. 예약 실행 상태와 마지막 가격 수집 시각을 확인하세요.',
    six: '6개월 판매가격 평균', two: '2년 판매가격 평균', ask: '현재 최저 판매 호가', range: '6개월 판매가격 범위', lots: '판매 중 lot 수',
    none: '자료 없음', history: '일별 가격 관측 이력', observations: '일별 관측', months: '월별 집계', days: '관측 기간', dayUnit: '일',
    historyNote: '실제 수집일부터 같은 상품 상태의 6개월 판매가격 평균을 하루 한 점 저장합니다. 거래별 날짜·거래 건수는 제공되지 않습니다. 같은 날 재조회는 한 점을 갱신합니다.',
    operationsTitle: '자동 수집·DB 정리 상태', collectorOperation: '자동 수집 실행', maintenanceOperation: 'DB 이력 정리',
    operationStates: { idle: '대기', running: '실행 중', succeeded: '정상', retrying: '재시도 대기', failed: '실패', 'needs-action': '설정 확인 필요', stalled: '실행 지연·중단 감지' },
    lastAttempt: '마지막 시도', lastSucceeded: '마지막 성공', lastOperationError: '최근 오류', resolvedOperationError: '최근 오류 (해결됨)',
    failures: '연속 실패', nextRetry: '다음 재시도 예정', operationErrorCode: '오류 코드',
    operationNote: '수집 실행 성공 시각과 개별 제품의 가격 저장 시각은 다릅니다. 일시 오류는 자동 재시도하며 인증·설정 오류는 운영자 확인이 필요합니다.',
    operationUnavailable: '수집·정리 상태 확인에 연결하지 못했습니다. 마지막 확인 상태를 표시하며 자동으로 다시 확인합니다.',
    capacityTitle: '저장 용량 관리', dbUsage: '공유 DB 사용량 / 보호 기준', legoUsage: 'LEGO 자료 사용량 / 예산',
    capacityNormal: '최신 가격 갱신과 이력 저장을 계속합니다.', capacityCompact: '오래된 일별 원자료를 월별 중앙값으로 정리해 용량을 보호합니다. 최신 가격 갱신은 계속합니다.',
    capacityPaused: '용량 보호를 위해 새 이력 행 추가를 보류합니다. 기존 이력 행과 최신 가격은 계속 갱신합니다.',
    dailyRowsLabel: 'LEGO 전체 일별 기록', monthlyRowsLabel: '월별 기록', rowUnit: '행', maintenance: '마지막 이력 정리',
    retention: '일별 원자료 보관 기준', monthlyRetention: '월별 중앙값 보관 기준', monthUnit: '개월',
    archivedDays: '월 집계에 보관된 추가 관측일', monthlyTable: '월별 가격 관측 중앙값', calendarMonth: '관측 월 (UTC)', observationDays: '실제 관측일 수',
    monthlyNote: '각 월의 실제 일별 관측값에서 계산한 정확한 중앙값입니다. 이번 달은 현재까지 관측한 날짜만 포함합니다. 월 집계를 가상의 일별 거래로 늘리지 않으며 같은 월의 원자료와 중복 계산하지 않습니다.',
    date: '관측일 (UTC)', value: '6개월 판매가격 평균 (GBP)', future: '판매가격 가이드 추세 추정',
    unavailable: '추정에 필요한 관측 이력이 아직 부족하거나 현재 자료가 유효하지 않습니다.', period: '추정 기간', yearUnit: '년',
    forecastNote: '추정 대상은 6개월 판매가격 평균 가이드입니다. 각 관측의 거래 기간이 겹치므로 일별 점을 독립 거래 표본으로 세지 않습니다. 아래 범위는 기울기를 달리한 조건부 시나리오이며 확률·신뢰구간이 아닙니다.',
    formula: '월별 관측 중앙값의 모든 쌍에서 연 단위 로그 기울기를 구해 중앙값 b를 사용합니다. b는 ln(0.5)~ln(1.5)로 제한합니다. h개월 뒤 참고값 = 현재 6개월 평균 × exp[b × (0.9 + 0.9² + … + 0.9ʰ) ÷ 12].',
    rules: '최소 180일·6개 월 구간이 필요하며 현재 집계와 최신 관측은 48시간 이내여야 합니다. 하단·상단 시나리오는 쌍별 기울기의 10·90 분위에 같은 제한·감쇠를 적용합니다. 실제 가격은 시나리오 밖으로 움직일 수 있습니다.',
    center: '기준 추세', lower: '낮은 기울기 시나리오', upper: '높은 기울기 시나리오',
    chart: '판매가격 가이드의 조건부 미래 시나리오', at: '예상 시점',
    errors: { NOT_CONFIGURED: 'Brick Owl API 키가 아직 연결되지 않았습니다. 수집기 설정이 필요합니다.', PROVIDER_AUTH: 'Brick Owl API 인증이 거부됐습니다. 운영자가 키와 조회 권한을 확인해야 합니다.', COLLECTOR_OFFLINE: 'PC 수집기가 연결되지 않았습니다. PC 로그인·네트워크·예약 작업을 확인해야 합니다.', INVALID_RESPONSE: '응답의 제품·상품 상태·통화 또는 자료 형식이 일치하지 않아 표시하지 않았습니다.', RATE_LIMITED: '조회 제한 중입니다. 잠시 후 자동으로 다시 확인합니다.', UPSTREAM_RATE_LIMITED: '공급원 요청 제한 중입니다. 잠시 후 다시 확인합니다.', CONNECTION_FAILED: '가격 API에 연결하지 못했습니다. 잠시 후 자동으로 다시 확인합니다.', NOT_FOUND: 'Brick Owl에서 정확히 일치하는 제품을 찾지 못했습니다.', COLLECTION_PENDING: '첫 가격 수집을 기다리고 있습니다.', TIMEOUT: '가격 API 응답 시간이 초과되었습니다.', STORAGE_CAPACITY: '저장 공간 보호 중이어서 새 제품 등록을 보류했습니다. 기존 제품의 가격 갱신은 계속됩니다. 공간 정리 후 다시 확인하세요.' },
  },
  en: {
    title: 'Brick Owl · automatic price history', noServer: 'Connect the default market API to view price history.',
    scope: 'Worldwide Brick Owl market · original GBP. Separate from Korean KRW transaction prices.',
    condition: 'Brick Owl item condition', new: 'New', used: 'Used', refresh: 'Check price history again', loading: 'Checking price history…',
    pending: 'Waiting for the first collection. This page checks again after the collector processes it.',
    noSales: 'No sales-price aggregate is available for this condition. Asking offers remain separate.',
    stale: 'A saved value whose validity expired or recheck failed. Automatic estimates are paused.',
    configured: 'Collector credentials are configured. Also check actual collection time and price responses.',
    lastSeen: 'PC last seen', cloudLastSeen: 'Cloud collector last run', observed: 'Price aggregate collected', source: 'Source: check prices on Brick Owl',
    tracked: 'Products registered for automatic updates', due: 'Products awaiting updates', productUnit: 'products',
    allProducts: 'Products whose prices you look up are registered for automatic updates without a product-count cap. Products are refreshed in sequence every 24 hours.',
    cloudSchedule: 'The cloud checks the update queue every hour, even while your PC is off. Free scheduled runs and provider quotas can delay updates.',
    cloudOffline: 'No recent cloud collector run was confirmed. Check its scheduled runs and the last price collection time.',
    six: 'Six-month average sold price', two: 'Two-year average sold price', ask: 'Lowest current asking price', range: 'Six-month sold-price range', lots: 'Current asking lots',
    none: 'Unavailable', history: 'Daily price observations', observations: 'Daily observations', months: 'Monthly summaries', days: 'Observed span', dayUnit: 'days',
    historyNote: 'One observation of the same condition’s six-month average sold price per actual collection day. Individual sale dates and trade counts are not supplied. A same-day recheck updates that day’s point.',
    operationsTitle: 'Collection and database maintenance', collectorOperation: 'Collection runs', maintenanceOperation: 'Database history maintenance',
    operationStates: { idle: 'Idle', running: 'Running', succeeded: 'Healthy', retrying: 'Waiting to retry', failed: 'Failed', 'needs-action': 'Configuration needs attention', stalled: 'Delayed or interrupted run detected' },
    lastAttempt: 'Last attempt', lastSucceeded: 'Last success', lastOperationError: 'Most recent error', resolvedOperationError: 'Most recent error (resolved)',
    failures: 'Consecutive failures', nextRetry: 'Next retry expected', operationErrorCode: 'Error code',
    operationNote: 'A successful collection run and an individual product price publication have different timestamps. Temporary failures are retried automatically; authentication and configuration errors need operator attention.',
    operationUnavailable: 'Could not refresh collection and maintenance status. Showing the last checked state and retrying automatically.',
    capacityTitle: 'Storage management', dbUsage: 'Shared DB usage / safety budget', legoUsage: 'LEGO data usage / budget',
    capacityNormal: 'Latest prices and history continue updating.', capacityCompact: 'Older daily records are compacted into monthly medians to protect storage. Latest prices continue updating.',
    capacityPaused: 'Adding new history rows is paused to protect storage. Existing history rows and latest prices continue updating.',
    dailyRowsLabel: 'All LEGO daily records', monthlyRowsLabel: 'Monthly records', rowUnit: 'rows', maintenance: 'History last maintained',
    retention: 'Daily record retention', monthlyRetention: 'Monthly median retention', monthUnit: 'months',
    archivedDays: 'Additional observed days preserved in monthly summaries', monthlyTable: 'Monthly price-observation medians', calendarMonth: 'Observation month (UTC)', observationDays: 'Actual observed days',
    monthlyNote: 'Exact medians of actual daily observations. The current month includes only days observed so far. Monthly summaries are not expanded into fictional daily trades or counted again alongside that month’s retained records.',
    date: 'Observation day (UTC)', value: 'Six-month average sold price (GBP)', future: 'Sales-guide trend estimate',
    unavailable: 'More observation history or a valid current guide is required before an estimate is available.', period: 'Estimate horizon', yearUnit: 'years',
    forecastNote: 'The target is the rolling six-month average sold-price guide. Its windows overlap, so daily points are not counted as independent transactions. Bounds are conditional slope scenarios, not probability or confidence intervals.',
    formula: 'Take the median b of all pairwise annual log slopes between monthly observation medians. Limit b to ln(0.5)…ln(1.5). Reference value after h months = current six-month average × exp[b × (0.9 + 0.9² + … + 0.9ʰ) ÷ 12].',
    rules: 'Requires at least 180 days and six calendar-month groups; the current guide and latest observation must be within 48 hours. Lower/upper scenarios use the 10th/90th percentiles of pair slopes with the same cap and damping. Actual prices can move outside these scenarios.',
    center: 'Central trend', lower: 'Lower-slope scenario', upper: 'Higher-slope scenario', chart: 'Conditional future scenarios for the sold-price guide', at: 'Horizon',
    errors: { NOT_CONFIGURED: 'The Brick Owl API key is not connected. Collector setup is required.', PROVIDER_AUTH: 'Brick Owl rejected API authentication. The operator must check the key and pricing permissions.', COLLECTOR_OFFLINE: 'The PC collector is offline. Check PC login, network and scheduled task.', INVALID_RESPONSE: 'The response did not match the product, condition, currency or data format and was not displayed.', RATE_LIMITED: 'Rate limited. This page will retry shortly.', UPSTREAM_RATE_LIMITED: 'Provider rate limited. This page will retry.', CONNECTION_FAILED: 'Could not connect to the price API. This page will retry.', NOT_FOUND: 'No exact matching product was found on Brick Owl.', COLLECTION_PENDING: 'Waiting for the first price collection.', TIMEOUT: 'The price API request timed out.', STORAGE_CAPACITY: 'New product registration is paused to protect storage. Existing products continue updating. Try again after storage maintenance.' },
  },
};
const nullablePrice = value => value === null || positiveOwlPrice(value);
const nullableCount = value => value === null || (Number.isSafeInteger(value) && value >= 0 && value <= 2147483647);
const nullableTimestamp = value => value === null || owlTimestamp(value);
const validCollection = value => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 5 && ['trackedProducts', 'dueProducts', 'productLimit', 'refreshHours', 'scheduleMinutes'].every(key => Object.hasOwn(value, key)) &&
  Number.isSafeInteger(value.trackedProducts) && value.trackedProducts >= 0 &&
  Number.isSafeInteger(value.dueProducts) && value.dueProducts >= 0 && value.dueProducts <= value.trackedProducts &&
  value.productLimit === null && value.refreshHours === 24 && value.scheduleMinutes === 60;
const OPERATION_STATES = new Set(['idle', 'running', 'succeeded', 'retrying', 'failed', 'needs-action', 'stalled']);
const OPERATION_ERRORS = new Set(['NOT_FOUND', 'AMBIGUOUS_SET', 'PROVIDER_AUTH', 'UPSTREAM_INVALID', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RATE_LIMITED',
  'UPSTREAM_SCOPE_MISMATCH', 'COLLECTION_STOPPED', 'CACHE_INVALID', 'NOT_CONFIGURED', 'INVALID_CONFIGURATION', 'BRIDGE_UNAVAILABLE', 'BRIDGE_INVALID',
  'UNAUTHORIZED', 'LEASE_EXPIRED', 'QUOTA_EXCEEDED', 'RATE_LIMITED', 'RETRY_EXHAUSTED', 'DB_TRANSIENT', 'DB_TIMEOUT', 'DB_PERMISSION', 'DB_CAPACITY', 'DB_ERROR', 'MAINTENANCE_FAILED']);
const OPERATION_FIELDS = ['state', 'lastAttemptAt', 'lastSuccessAt', 'lastErrorAt', 'lastErrorCode', 'consecutiveFailures', 'nextRetryAt'];
const exactOperationFields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
export function validateBrickOwlOperations(value, now = Date.now()) {
  if (!exactOperationFields(value, ['collector', 'maintenance'])) return false;
  return ['collector', 'maintenance'].every(name => {
    const row = value[name];
    return exactOperationFields(row, OPERATION_FIELDS) && OPERATION_STATES.has(row.state) &&
      ['lastAttemptAt', 'lastSuccessAt', 'lastErrorAt'].every(key => row[key] === null || (owlTimestamp(row[key]) && Date.parse(row[key]) <= now + MINUTE)) &&
      nullableTimestamp(row.nextRetryAt) && Number.isSafeInteger(row.consecutiveFailures) && row.consecutiveFailures >= 0 && row.consecutiveFailures <= 2147483647 &&
      (row.lastErrorCode === null || OPERATION_ERRORS.has(row.lastErrorCode)) && (row.lastErrorCode === null) === (row.lastErrorAt === null) &&
      (row.state !== 'succeeded' || row.consecutiveFailures === 0);
  });
}
export function brickOwlOperationState(row, now = Date.now()) {
  if (row.state === 'running' && row.lastAttemptAt && now - Date.parse(row.lastAttemptAt) > 25 * MINUTE) return 'stalled';
  if (['succeeded', 'running', 'retrying'].includes(row.state) && row.lastAttemptAt && now - Date.parse(row.lastAttemptAt) > 2 * 60 * MINUTE &&
      !(row.state === 'retrying' && row.nextRetryAt && Date.parse(row.nextRetryAt) >= now)) return 'stalled';
  return row.state;
}
// Brick Owl rounds averages to two decimals while extrema retain three.
const PRICE_ROUNDING_TOLERANCE = 0.005 + 1e-9;
const ordered = (value, min, max) => (min === null || max === null || min <= max) &&
  (value === null || ((min === null || value >= min - PRICE_ROUNDING_TOLERANCE) && (max === null || value <= max + PRICE_ROUNDING_TOLERANCE)));
export function validateBrickOwlResponse(data, expected, now = Date.now()) {
  const query = data && data.query;
  if (!data || data.schemaVersion !== 1 || data.provider !== 'brickowl' || !query || query.setNum !== expected.setNum ||
      query.condition !== expected.condition || query.currency !== 'GBP' || !['pending', 'fresh', 'stale', 'no-sales'].includes(data.status) ||
      !nullableTimestamp(data.observedAt) || !nullableTimestamp(data.expiresAt) ||
      (data.observedAt && Date.parse(data.observedAt) > now) || (data.expiresAt && data.observedAt && Date.parse(data.expiresAt) < Date.parse(data.observedAt)) ||
      !Array.isArray(data.history) || data.history.length > 4000 ||
      data.history.some(row => !isBrickOwlHistoryRow(row, expected.condition, now, data.observedAt ? Date.parse(data.observedAt) : now)) ||
      (Object.hasOwn(data, 'monthlyHistory') && (!Array.isArray(data.monthlyHistory) || data.monthlyHistory.length > 1200 ||
        data.monthlyHistory.some(row => !isBrickOwlMonthlyHistoryRow(row, expected.condition, now, data.observedAt ? Date.parse(data.observedAt) : now)))) ||
      (Object.hasOwn(data, 'capacity') && !isBrickOwlCapacity(data.capacity)) ||
      (Object.hasOwn(data, 'operations') && !validateBrickOwlOperations(data.operations, now)) ||
      !data.collector || typeof data.collector.online !== 'boolean' || typeof data.collector.configured !== 'boolean' ||
      !nullableTimestamp(data.collector.lastSeenAt) || !nullableTimestamp(data.collector.lastSuccessAt) ||
      (Object.hasOwn(data.collector, 'mode') && !['pc', 'github-actions'].includes(data.collector.mode)) ||
      (Object.hasOwn(data, 'collection') && !validCollection(data.collection)) ||
      !(data.errorCode === null || (typeof data.errorCode === 'string' && /^[A-Z_]{1,64}$/.test(data.errorCode)))) throw new Error('INVALID_RESPONSE');
  if (data.current !== null && (!data.current || PRICE_FIELDS.some(field => !nullablePrice(data.current[field])) ||
      COUNT_FIELDS.some(field => !nullableCount(data.current[field])))) throw new Error('INVALID_RESPONSE');
  if (data.current && (!ordered(data.current.salesAverage6m, data.current.salesMin6m, data.current.salesMax6m) ||
      !ordered(data.current.salesAverage2y, data.current.salesMin2y, data.current.salesMax2y) ||
      !ordered(data.current.askingAverage, data.current.askingMin, data.current.askingMax))) throw new Error('INVALID_RESPONSE');
  if (['fresh', 'no-sales'].includes(data.status) && (!data.current || !data.observedAt || !data.expiresAt || !data.sourceUrl)) throw new Error('INVALID_RESPONSE');
  if (data.status === 'fresh' && !positiveOwlPrice(data.current.salesAverage6m)) throw new Error('INVALID_RESPONSE');
  if (data.status === 'no-sales' && data.current.salesAverage6m !== null) throw new Error('INVALID_RESPONSE');
  if (data.sourceUrl !== null) {
    let source;
    try { source = new URL(data.sourceUrl); } catch { throw new Error('INVALID_RESPONSE'); }
    if (source.protocol !== 'https:' || source.hostname !== 'www.brickowl.com' || source.username || source.password || source.port || source.search || source.hash ||
        !/^\/boid\/[1-9]\d{0,19}(?:-\d{1,6})?$/.test(source.pathname)) throw new Error('INVALID_RESPONSE');
  }
  if (estimateBrickOwlGuide(data, 3, now).reasons.includes('invalid-history')) throw new Error('INVALID_RESPONSE');
  return { ...data, status: data.status === 'fresh' && Date.parse(data.expiresAt) <= now ? 'stale' : data.status };
}
function TrendChart({ series, text }) {
  const values = series.flatMap(row => [row.lower, row.value, row.upper]);
  const min = Math.min(...values), max = Math.max(...values), span = max - min || Math.max(max * 0.02, 1);
  const points = key => series.map(row => (20 + row.months / series[series.length - 1].months * 600) + ',' + (160 - (row[key] - min) / span * 140)).join(' ');
  return <><svg role="img" aria-label={text.chart} viewBox="0 0 640 180" style={{ width: '100%', maxWidth: 680, height: 'auto' }}>
    <polyline points={points('lower')} fill="none" stroke="#888" strokeWidth="2" strokeDasharray="4 4" />
    <polyline points={points('upper')} fill="none" stroke="#888" strokeWidth="2" strokeDasharray="4 4" />
    <polyline points={points('value')} fill="none" stroke="#0066cc" strokeWidth="3" />
    <text x="20" y="177" fill="currentColor" fontSize="11">+0m</text><text x="590" y="177" fill="currentColor" fontSize="11">+{series[series.length - 1].months}m</text>
  </svg><p>{text.center} · {text.lower} · {text.upper}</p></>;
}

export default function BrickOwlMarket({ setNum, server, lang = 'ko' }) {
  const text = copy[lang] || copy.ko;
  const [condition, setCondition] = useState('new'), [years, setYears] = useState(3);
  const [result, setResult] = useState(null), [failure, setFailure] = useState(null), [loading, setLoading] = useState(false);
  const [operationHealth, setOperationHealth] = useState(null);
  const [clock, setClock] = useState(Date.now), [refreshAt, setRefreshAt] = useState(0);
  const refresh = useRef(null);
  let base = '';
  try { base = normalizeMarketServer(server); } catch (error) {}
  const validSet = typeof setNum === 'string' && /^[a-z0-9][a-z0-9-]{0,38}-\d+$/i.test(setNum) && setNum.length <= 40;
  const key = [base, setNum, condition].join('|');
  useEffect(() => {
    let active = true, pending = false, controller = null, next = 0, last = -Infinity;
    setResult(null); setFailure(null); setLoading(false); setRefreshAt(0);
    if (!base || !validSet) { refresh.current = null; return undefined; }
    async function load(manual = false) {
      const now = Date.now();
      if (!active || pending || now - last < MINUTE || (!manual && now < next) || document.visibilityState === 'hidden') return;
      pending = true; last = now; setLoading(true); setRefreshAt(now + MINUTE);
      controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 20000);
      try {
        const response = await fetch(base + '/v1/brickowl/market/' + encodeURIComponent(setNum) + '?condition=' + condition,
          { method: 'GET', credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' }, signal: controller.signal });
        let data;
        try { data = await response.json(); } catch (error) { throw new Error('INVALID_RESPONSE'); }
        if (!response.ok) {
          const error = new Error((data.error && data.error.code) || 'CONNECTION_FAILED');
          error.retryAfter = Math.max(MINUTE, Math.min(3600000, Number(data.retryAfterSeconds || 0) * 1000));
          throw error;
        }
        const checked = validateBrickOwlResponse(data, { setNum, condition }, Date.now());
        if (!active || controller.signal.aborted) return;
        setResult({ key, data: checked }); setFailure(null); setClock(Date.now());
        next = ['fresh', 'no-sales'].includes(checked.status) ? Date.now() + Math.max(MINUTE, Math.min(DAY, Date.parse(checked.expiresAt) - Date.now())) : Date.now() + MINUTE;
      } catch (error) {
        if (!active || (controller.signal.aborted && !timedOut)) return;
        const code = timedOut ? 'TIMEOUT' : error.message === 'INVALID_RESPONSE' ? 'INVALID_RESPONSE' : text.errors[error.message] ? error.message : 'CONNECTION_FAILED';
        setFailure({ key, code }); next = Date.now() + (error.retryAfter || MINUTE);
      } finally {
        clearTimeout(timer);
        if (active) { pending = false; setLoading(false); }
      }
    }
    function tick() { if (active) setClock(Date.now()); load(); }
    refresh.current = () => load(true);
    tick();
    const interval = setInterval(tick, MINUTE);
    document.addEventListener('visibilitychange', tick);
    return () => { active = false; controller?.abort(); clearInterval(interval); document.removeEventListener('visibilitychange', tick); refresh.current = null; };
    // Language changes only presentation; keep the current request alive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, setNum, condition, key, validSet]);
  const data = result && result.key === key ? result.data : null;
  const operationsEnabled = Boolean(base && validSet && data && data.operations);
  useEffect(() => {
    let active = true, pending = false, controller = null, next = Date.now() + MINUTE;
    setOperationHealth(null);
    if (!operationsEnabled) return undefined;
    async function tick() {
      if (!active || pending || Date.now() < next || document.visibilityState === 'hidden') return;
      pending = true; next = Date.now() + MINUTE; controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(base + '/v1/brickowl/health', { signal: controller.signal, credentials: 'omit', cache: 'no-store' });
        const body = await response.json();
        if (!response.ok || body.schemaVersion !== 1 || body.provider !== 'brickowl' || body.ok !== true || !validateBrickOwlOperations(body.operations)) throw new Error('INVALID_RESPONSE');
        if (active) setOperationHealth({ base, operations: body.operations, failed: false });
      } catch (error) {
        if (active) setOperationHealth(previous => ({ base, operations: previous && previous.base === base ? previous.operations : null, failed: true }));
      } finally { clearTimeout(timer); pending = false; }
    }
    const interval = setInterval(tick, MINUTE);
    document.addEventListener('visibilitychange', tick);
    return () => { active = false; controller?.abort(); clearInterval(interval); document.removeEventListener('visibilitychange', tick); };
  }, [base, operationsEnabled]);
  if (!validSet) return null;
  const operations = (operationHealth && operationHealth.base === base && operationHealth.operations) || (data && data.operations);

  const error = failure && failure.key === key ? failure.code : null;
  const cloud = data && data.collector.mode === 'github-actions';
  const errorText = code => code === 'COLLECTOR_OFFLINE' && cloud ? text.cloudOffline : text.errors[code] || text.errors.CONNECTION_FAILED;
  const current = data && data.current;
  const stale = Boolean(data && data.current && data.observedAt && (error || data.errorCode || data.status === 'stale' || (data.expiresAt && Date.parse(data.expiresAt) <= clock)));
  const forecast = estimateBrickOwlGuide(data ? { ...data, status: stale ? 'stale' : data.status } : null, years, clock);
  const money = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER ? new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'ko-KR', { style: 'currency', currency: 'GBP' }).format(value) : text.none;
  const time = value => owlTimestamp(value) ? new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) + ' KST' : text.none;
  const muted = { color: 'var(--color-text-secondary, #666)', fontSize: '0.85rem', lineHeight: 1.6 };
  const field = { padding: '8px 12px', border: '1px solid var(--color-border, #ccc)', borderRadius: 6, background: 'var(--color-surface, #fff)', color: 'var(--color-text, #222)' };
  const source = (data && data.sourceUrl) || 'https://www.brickowl.com/search/catalog?query=' + encodeURIComponent(setNum) + '&cat=3';
  return <section aria-label={text.title} style={{ padding: 18, border: '1px solid var(--color-border, #ddd)', borderRadius: 8, background: 'var(--color-surface, #fff)', marginBottom: 16 }}>
    <h2>{text.title}</h2><p style={muted}>{text.scope}</p>
    <label>{text.condition} <select aria-label={text.condition} style={field} value={condition} onChange={event => setCondition(event.target.value)}>
      <option value="new">{text.new}</option><option value="used">{text.used}</option></select></label>{' '}
    <button type="button" style={field} disabled={!base || loading || clock < refreshAt} onClick={() => refresh.current?.()}>{loading ? text.loading : text.refresh}</button>
    {!base && <p role="status">{text.noServer}</p>}
    {error && <p role="alert">{errorText(error)}</p>}
    {data && data.errorCode && <p role="status">{errorText(data.errorCode)}</p>}
    {data && data.status === 'pending' && !data.errorCode && <p role="status">{text.pending}</p>}
    {data && data.status === 'no-sales' && <p role="status">{text.noSales}</p>}
    {stale && <p role="status">{text.stale}</p>}
    {data && data.collector.configured && <p style={muted}>{text.configured}</p>}
    {data && <p style={muted}>{cloud ? text.cloudLastSeen : text.lastSeen}: {time(data.collector.lastSeenAt)}<br />{text.observed}: {time(data.observedAt)}</p>}
    {data && data.collection && <>
      <p role="status">{text.tracked}: {data.collection.trackedProducts.toLocaleString()} {text.productUnit} · {text.due}: {data.collection.dueProducts.toLocaleString()} {text.productUnit}</p>
      <p style={muted}>{text.allProducts}</p>{cloud && <p style={muted}>{text.cloudSchedule}</p>}
    </>}
    {operations && <section aria-label={text.operationsTitle}>
      <h3>{text.operationsTitle}</h3>
      {['collector', 'maintenance'].map(name => {
        const operation = operations[name], state = brickOwlOperationState(operation, clock);
        const resolved = operation.lastErrorAt && operation.lastSuccessAt && Date.parse(operation.lastSuccessAt) >= Date.parse(operation.lastErrorAt);
        return <section key={name} aria-label={name === 'collector' ? text.collectorOperation : text.maintenanceOperation}>
          <h4>{name === 'collector' ? text.collectorOperation : text.maintenanceOperation}</h4>
          <p role="status">{text.operationStates[state]}</p>
          <p>{text.lastAttempt}: {time(operation.lastAttemptAt)}<br />{text.lastSucceeded}: {time(operation.lastSuccessAt)}</p>
          {operation.lastErrorCode && <p>{resolved ? text.resolvedOperationError : text.lastOperationError}: {time(operation.lastErrorAt)} · {text.operationErrorCode}: {operation.lastErrorCode}</p>}
          <p>{text.failures}: {operation.consecutiveFailures}</p>
          {operation.nextRetryAt && <p>{text.nextRetry}: {time(operation.nextRetryAt)}</p>}
        </section>;
      })}
      <p style={muted}>{text.operationNote}</p>
      {operationHealth && operationHealth.base === base && operationHealth.failed && <p role="status">{text.operationUnavailable}</p>}
    </section>}
    {data && data.capacity && <section aria-label={text.capacityTitle}>
      <h3>{text.capacityTitle}</h3>
      <p>{text.dbUsage}: {(data.capacity.databaseBytes / 1000000).toFixed(1)} / {(data.capacity.databaseBudgetBytes / 1000000).toFixed(1)} MB</p>
      <meter aria-label={text.dbUsage} min="0" max={data.capacity.databaseBudgetBytes} value={Math.min(data.capacity.databaseBytes, data.capacity.databaseBudgetBytes)} />
      <p>{text.legoUsage}: {(data.capacity.legoBytes / 1000000).toFixed(1)} / {(data.capacity.legoBudgetBytes / 1000000).toFixed(1)} MB</p>
      <p>{text.dailyRowsLabel}: {data.capacity.dailyRows.toLocaleString()} / {data.capacity.dailyRowLimit.toLocaleString()} {text.rowUnit} · {text.monthlyRowsLabel}: {data.capacity.monthlyRows.toLocaleString()} / {data.capacity.monthlyRowLimit.toLocaleString()} {text.rowUnit}</p>
      <p style={muted}>{text.maintenance}: {time(data.capacity.lastMaintenanceAt)}</p>
      <p role="status">{data.capacity.mode === 'latest-only' ? text.capacityPaused : data.capacity.mode === 'compact' ? text.capacityCompact : text.capacityNormal}</p>
      <p style={muted}>{text.retention}: {data.capacity.dailyRetentionDays} {text.dayUnit} · {text.monthlyRetention}: {data.capacity.monthlyRetentionMonths} {text.monthUnit}</p>
    </section>}
    <p><a href={source} target="_blank" rel="noopener noreferrer">{text.source}</a></p>
    {current && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 14 }}>
      {[['six', money(current.salesAverage6m)], ['two', money(current.salesAverage2y)], ['ask', money(current.askingMin)],
        ['range', money(current.salesMin6m) + ' – ' + money(current.salesMax6m)], ['lots', current.askingLots === null ? text.none : current.askingLots.toLocaleString()]].map(([label, value]) =>
        <div key={label} role="group" aria-label={text[label]}><div style={muted}>{text[label]}</div><strong>{value}</strong></div>)}
    </div>}
    <h3>{text.history}</h3><p>{text.observations}: {forecast.count} · {text.months}: {forecast.monthCount} · {text.days}: {forecast.spanDays} {text.dayUnit}</p>
    <p style={muted}>{text.historyNote}</p>
    {forecast.archivedObservationDays > 0 && <p>{text.archivedDays}: {forecast.archivedObservationDays}</p>}
    {forecast.history.length > 0 && <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', textAlign: 'left' }}><thead><tr><th>{text.date}</th><th>{text.value}</th></tr></thead>
      <tbody>{forecast.history.slice(-10).reverse().map(row => <tr key={row.date}><td>{row.date}</td><td>{money(row.value)}</td></tr>)}</tbody></table></div>}
    {data && data.monthlyHistory && data.monthlyHistory.length > 0 && <>
      <h3>{text.monthlyTable}</h3><p style={muted}>{text.monthlyNote}</p>
      <table style={{ width: '100%', textAlign: 'left' }}><thead><tr><th>{text.calendarMonth}</th><th>{text.value}</th><th>{text.observationDays}</th></tr></thead>
        <tbody>{[...data.monthlyHistory].sort((a, b) => b.month.localeCompare(a.month)).slice(0, 10).map(row =>
          <tr key={row.month}><td>{row.month}</td><td>{money(row.value)}</td><td>{row.observedDays}</td></tr>)}</tbody></table>
    </>}
    <h3>{text.future}</h3><label>{text.period} <select aria-label={text.period} value={years} style={field} onChange={event => setYears(Number(event.target.value))}>
      <option value="3">3 {text.yearUnit}</option><option value="5">5 {text.yearUnit}</option></select></label>
    {!forecast.available ? <p role="status">{text.unavailable}</p> : <>
      <TrendChart series={forecast.series} text={text} />
      <table style={{ width: '100%', textAlign: 'left' }}><thead><tr><th>{text.at}</th><th>{text.lower}</th><th>{text.center}</th><th>{text.upper}</th></tr></thead>
        <tbody><tr><td>+{years} {text.yearUnit}</td><td>{money(forecast.series[forecast.series.length - 1].lower)}</td><td>{money(forecast.series[forecast.series.length - 1].value)}</td><td>{money(forecast.series[forecast.series.length - 1].upper)}</td></tr></tbody></table>
    </>}
    <p style={muted}>{text.forecastNote}</p><p style={muted}>{text.formula}</p><p style={muted}>{text.rules}</p>
  </section>;
}
