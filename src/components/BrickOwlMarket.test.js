import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import BrickOwlMarket, { validateBrickOwlResponse, validateBrickOwlOperations, brickOwlOperationState } from './BrickOwlMarket';

const NOW = Date.parse('2026-07-02T12:00:00Z');
const originalFetch = global.fetch;
const point = (date, value = 100, condition = 'new') => ({ date, observedAt: date + 'T11:00:00Z', value,
  basis: 'rolling-6m-sales-average', source: 'Brick Owl', currency: 'GBP', condition });
function fixture(overrides = {}) {
  return { schemaVersion: 1, provider: 'brickowl', query: { setNum: '10294-1', condition: 'new', currency: 'GBP' },
    status: 'fresh', sourceUrl: 'https://www.brickowl.com/boid/123456', observedAt: '2026-07-02T11:00:00Z', expiresAt: '2026-07-03T11:00:00Z',
    current: { salesAverage6m: 100, salesMin6m: 90, salesMax6m: 110, salesAverage2y: 80, salesMin2y: 70, salesMax2y: 100,
      askingAverage: 120, askingMin: 115, askingMax: 130, askingLots: 2, askingUnits: 3 },
    history: [point('2026-07-02')], collector: { online: true, configured: true, lastSeenAt: '2026-07-02T11:59:00Z', lastSuccessAt: '2026-07-02T11:00:00Z' },
    errorCode: null, ...overrides };
}
const response = data => ({ ok: true, json: async () => data });
const props = { setNum: '10294-1', server: 'https://market.example.test' };
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
beforeEach(() => {
  jest.useFakeTimers(); jest.setSystemTime(NOW);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  global.fetch = jest.fn().mockResolvedValue(response(fixture()));
});
afterEach(() => { jest.useRealTimers(); global.fetch = originalFetch; });

test('any exact set gets GBP sales and asking values separately with a visible source and actual one-day history', async () => {
  render(<BrickOwlMarket {...props} />); await flush();
  expect(global.fetch).toHaveBeenCalledWith('https://market.example.test/v1/brickowl/market/10294-1?condition=new', expect.objectContaining({ credentials: 'omit', cache: 'no-store' }));
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£100.00');
  expect(screen.getByRole('group', { name: '현재 최저 판매 호가' })).toHaveTextContent('£115.00');
  expect(screen.getByRole('link', { name: '출처: Brick Owl에서 가격 확인' })).toHaveAttribute('href', 'https://www.brickowl.com/boid/123456');
  expect(screen.getByText(/일별 관측: 1/)).toHaveTextContent('월별 집계: 1');
  expect(screen.getByText(/거래별 날짜·거래 건수는 제공되지 않습니다/)).toBeInTheDocument();
  expect(screen.getByText(/추정에 필요한 관측 이력이 아직 부족/)).toBeInTheDocument();
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
});

test('configured=false is a setup requirement and cannot be mistaken for successful collection', async () => {
  global.fetch.mockResolvedValue(response(fixture({ status: 'pending', sourceUrl: null, observedAt: null, expiresAt: null, current: null, history: [],
    collector: { online: true, configured: false, lastSeenAt: '2026-07-02T11:59:00Z', lastSuccessAt: null }, errorCode: 'NOT_CONFIGURED' })));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByText(/Brick Owl API 키가 아직 연결되지 않았습니다/)).toBeInTheDocument();
  expect(screen.queryByText(/갱신 기한이 지났거나 재확인에 실패한 저장값/)).not.toBeInTheDocument();
  expect(screen.queryByText(/인증 키 설정이 확인됐습니다/)).not.toBeInTheDocument();
  expect(screen.getByText(/일별 관측: 0/)).toBeInTheDocument();
});

test('changing condition aborts old requests and ignores late responses even if fetch ignores cancellation', async () => {
  let resolveOld;
  global.fetch.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce(response(fixture({ query: { setNum: '10294-1', condition: 'used', currency: 'GBP' },
      current: { ...fixture().current, salesAverage6m: 222, salesMin6m: 200, salesMax6m: 230 }, history: [point('2026-07-02', 222, 'used')] })));
  render(<BrickOwlMarket {...props} />); await flush();
  const oldSignal = global.fetch.mock.calls[0][1].signal;
  fireEvent.change(screen.getByRole('combobox', { name: 'Brick Owl 상품 상태' }), { target: { value: 'used' } }); await flush();
  expect(oldSignal.aborted).toBe(true);
  expect(global.fetch.mock.calls[1][0]).toContain('?condition=used');
  await act(async () => resolveOld(response(fixture())));
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£222.00');
});

test.each(['product', 'server'])('changing %s aborts and clears the previous selected result', async which => {
  const view = render(<BrickOwlMarket {...props} />); await flush();
  global.fetch.mockImplementation(() => new Promise(() => {}));
  view.rerender(<BrickOwlMarket {...props} {...(which === 'product' ? { setNum: '75192-1' } : { server: 'https://other.example.test' })} />); await flush();
  expect(screen.queryByText('6개월 판매가격 평균')).not.toBeInTheDocument();
  const signal = global.fetch.mock.calls[1][1].signal;
  view.unmount(); expect(signal.aborted).toBe(true);
});

test('pending results poll after a minute only when visible; fresh results use their expiry', async () => {
  const pending = fixture({ status: 'pending', observedAt: null, expiresAt: null, current: null, history: [], sourceUrl: null });
  global.fetch.mockResolvedValueOnce(response(pending)).mockResolvedValueOnce(response(fixture()));
  render(<BrickOwlMarket {...props} />); await flush();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => jest.advanceTimersByTime(120000)); await flush();
  expect(global.fetch).toHaveBeenCalledTimes(1);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  fireEvent(document, new Event('visibilitychange')); await flush();
  expect(global.fetch).toHaveBeenCalledTimes(2);
  act(() => jest.advanceTimersByTime(60000)); await flush();
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test('an expired price that fails to refresh stays explicitly stale and never produces a forecast', async () => {
  global.fetch.mockResolvedValueOnce(response(fixture())).mockRejectedValue(new Error('network failed'));
  render(<BrickOwlMarket {...props} />); await flush();
  act(() => jest.advanceTimersByTime(60000)); await flush();
  fireEvent.click(screen.getByRole('button', { name: '가격 이력 다시 확인' })); await flush();
  expect(screen.getByRole('alert')).toHaveTextContent('가격 API에 연결하지 못했습니다');
  expect(screen.getByText(/갱신 기한이 지났거나 재확인에 실패/)).toBeInTheDocument();
});

test.each([
  ['wrong product', { query: { setNum: '75192-1', condition: 'new', currency: 'GBP' } }],
  ['wrong scope', { query: { setNum: '10294-1', condition: 'used', currency: 'GBP' } }],
  ['wrong currency', { query: { setNum: '10294-1', condition: 'new', currency: 'KRW' } }],
  ['unsafe source', { sourceUrl: 'https://evil.example/boid/123' }],
  ['future timestamp', { observedAt: '2026-07-03T11:00:00Z' }],
  ['invalid price', { current: { ...fixture().current, salesAverage6m: 0 } }],
])('%s is rejected before any money or wrong source is displayed', async (name, override) => {
  global.fetch.mockResolvedValue(response(fixture(override)));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByRole('alert')).toHaveTextContent('일치하지 않아 표시하지 않았습니다');
  expect(screen.queryByText('6개월 판매가격 평균')).not.toBeInTheDocument();
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://www.brickowl.com/search/catalog?query=10294-1&cat=3');
});

test('malformed JSON is a response error, and missing or unsafe API addresses make no request', async () => {
  global.fetch.mockResolvedValue({ ok: true, json: async () => { throw new SyntaxError(); } });
  const view = render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByRole('alert')).toHaveTextContent('자료 형식이 일치하지 않아');
  view.unmount(); global.fetch.mockClear();
  render(<BrickOwlMarket {...props} server="https://secret:password@example.test" />); await flush();
  expect(global.fetch).not.toHaveBeenCalled();
  expect(screen.getByText(/기본 시세 API를 연결하세요/)).toBeInTheDocument();
});

test('a sufficient valid observed history exposes damped conditional scenarios and the formula in English', async () => {
  const dates = ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01', '2026-06-01', '2026-07-02'];
  global.fetch.mockResolvedValue(response(fixture({ history: dates.map((date, i) => point(date, 80 + i * 3)) })));
  render(<BrickOwlMarket {...props} lang="en" />); await flush();
  expect(screen.getByRole('img', { name: 'Conditional future scenarios for the sold-price guide' })).toBeInTheDocument();
  expect(screen.getByText(/not probability or confidence intervals/)).toBeInTheDocument();
  expect(screen.getByText(/ln\(0.5\)…ln\(1.5\)/)).toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox', { name: 'Estimate horizon' }), { target: { value: '5' } });
  const table = screen.getAllByRole('table')[1];
  expect(within(table).getByText('+5 years')).toBeInTheDocument();
});

test('validator rejects impossible ranges and history from a different source', () => {
  const expected = { setNum: '10294-1', condition: 'new' };
  expect(() => validateBrickOwlResponse(fixture({ current: { ...fixture().current, salesMin6m: 150 } }), expected, NOW)).toThrow('INVALID_RESPONSE');
  expect(() => validateBrickOwlResponse(fixture({ history: [{ ...point('2026-07-02'), source: 'KREAM' }] }), expected, NOW)).toThrow('INVALID_RESPONSE');
});


test('provider rounding differences remain valid and display the supplied sales averages unchanged', async () => {
  const current = { ...fixture().current, salesAverage6m: 659.76, salesMin6m: 659.762, salesMax6m: 659.762,
    salesAverage2y: 458.14, salesMin2y: 458.136, salesMax2y: 458.136,
    askingAverage: 731.24, askingMin: 465, askingMax: 1176.165 };
  const data = fixture({ current, history: [point('2026-07-02', 659.76)] });
  expect(validateBrickOwlResponse(data, { setNum: '10294-1', condition: 'new' }, NOW).current).toEqual(current);
  global.fetch.mockResolvedValue(response(data));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£659.76');
  expect(screen.getByRole('group', { name: '2년 판매가격 평균' })).toHaveTextContent('£458.14');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test.each([
  ['salesAverage6m', 'salesMin6m', 'salesMax6m'],
  ['salesAverage2y', 'salesMin2y', 'salesMax2y'],
  ['askingAverage', 'askingMin', 'askingMax'],
])('rounding allowance for %s keeps material range errors and inverted extrema invalid', (average, minimum, maximum) => {
  const expected = { setNum: '10294-1', condition: 'new' };
  for (const [value, min, max] of [[659.76, 659.766, 660], [458.14, 458, 458.134], [100, 100.001, 100]]) {
    const current = { ...fixture().current, [average]: value, [minimum]: min, [maximum]: max };
    expect(() => validateBrickOwlResponse(fixture({ current }), expected, NOW)).toThrow('INVALID_RESPONSE');
  }
  for (const [value, min, max] of [[659.76, 659.765, 660], [458.14, 458, 458.135]]) {
    const current = { ...fixture().current, [average]: value, [minimum]: min, [maximum]: max };
    expect(() => validateBrickOwlResponse(fixture({ current }), expected, NOW)).not.toThrow();
  }
});

test('cloud collection shows uncapped registration and queue counts without a PC connection label', async () => {
  global.fetch.mockResolvedValue(response(fixture({ collector: { ...fixture().collector, mode: 'github-actions' },
    collection: { trackedProducts: 77, dueProducts: 26, productLimit: null, refreshHours: 24, scheduleMinutes: 60 } })));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByText(/클라우드 수집기 마지막 실행/)).toBeInTheDocument();
  expect(screen.queryByText(/PC 마지막 연결/)).not.toBeInTheDocument();
  expect(screen.getByText(/자동 갱신 등록 제품: 77 개/)).toHaveTextContent('갱신 대기 제품: 26 개');
  expect(screen.getByText(/개수 제한 없이 자동 갱신 목록에 등록/)).toBeInTheDocument();
  expect(screen.getByText(/PC가 꺼져 있어도 클라우드가 매시간/)).toHaveTextContent('예약 실행 지연이나 공급원 호출 한도');
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£100.00');
  expect(screen.getByText(/추정에 필요한 관측 이력이 아직 부족/)).toBeInTheDocument();
});

test('missing cloud runs are reported as cloud scheduling status and never as a PC login requirement', async () => {
  global.fetch.mockResolvedValue(response(fixture({ status: 'pending', sourceUrl: null, observedAt: null, expiresAt: null, current: null, history: [],
    collector: { online: false, configured: true, mode: 'github-actions', lastSeenAt: null, lastSuccessAt: null }, errorCode: 'COLLECTOR_OFFLINE',
    collection: { trackedProducts: 77, dueProducts: 77, productLimit: null, refreshHours: 24, scheduleMinutes: 60 } })));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByText(/클라우드 수집기의 최근 실행을 확인하지 못했습니다/)).toBeInTheDocument();
  expect(screen.queryByText(/PC 로그인·네트워크/)).not.toBeInTheDocument();
  expect(screen.queryByText(/PC 마지막 연결/)).not.toBeInTheDocument();
  expect(screen.queryByRole('group', { name: '6개월 판매가격 평균' })).not.toBeInTheDocument();
  expect(screen.getByText(/일별 관측: 0/)).toBeInTheDocument();
});

test('legacy responses without collection metadata retain the PC status during rollout', async () => {
  const data = fixture();
  expect(validateBrickOwlResponse(data, { setNum: '10294-1', condition: 'new' }, NOW)).toEqual(data);
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByText(/PC 마지막 연결/)).toBeInTheDocument();
  expect(screen.queryByText(/클라우드 수집기 마지막 실행/)).not.toBeInTheDocument();
  expect(screen.queryByText(/자동 갱신 등록 제품/)).not.toBeInTheDocument();
});

test('optional cloud mode and queue metadata must match the exact published contract', () => {
  const expected = { setNum: '10294-1', condition: 'new' };
  const collection = { trackedProducts: 1000, dueProducts: 234, productLimit: null, refreshHours: 24, scheduleMinutes: 60 };
  const cloud = fixture({ collector: { ...fixture().collector, mode: 'github-actions' }, collection });
  expect(validateBrickOwlResponse(cloud, expected, NOW)).toEqual(cloud);
  for (const mode of [null, '', 'untrusted-host', 1]) {
    expect(() => validateBrickOwlResponse(fixture({ collector: { ...fixture().collector, mode } }), expected, NOW)).toThrow('INVALID_RESPONSE');
  }
  for (const invalid of [null, [], {}, { ...collection, trackedProducts: -1 }, { ...collection, trackedProducts: Number.MAX_SAFE_INTEGER + 1 },
    { ...collection, dueProducts: 1001 }, { ...collection, dueProducts: 0.5 }, { ...collection, productLimit: 50 },
    { ...collection, refreshHours: '24' }, { ...collection, refreshHours: 25 }, { ...collection, scheduleMinutes: 0 },
    { ...collection, nextRun: 'guaranteed' }]) {
    expect(() => validateBrickOwlResponse(fixture({ collection: invalid }), expected, NOW)).toThrow('INVALID_RESPONSE');
  }
});

test('cloud collection schedule and queue are also explained in English', async () => {
  global.fetch.mockResolvedValue(response(fixture({ collector: { ...fixture().collector, mode: 'github-actions' },
    collection: { trackedProducts: 1024, dueProducts: 512, productLimit: null, refreshHours: 24, scheduleMinutes: 60 } })));
  render(<BrickOwlMarket {...props} lang="en" />); await flush();
  expect(screen.getByText(/Cloud collector last run/)).toBeInTheDocument();
  expect(screen.getByText(/Products registered for automatic updates: 1,024 products/)).toHaveTextContent('Products awaiting updates: 512 products');
  expect(screen.getByText(/without a product-count cap/)).toBeInTheDocument();
  expect(screen.getByText(/even while your PC is off/)).toHaveTextContent('provider quotas can delay updates');
  expect(screen.queryByText(/PC last seen/)).not.toBeInTheDocument();
});

function capacity(overrides = {}) {
  return { mode: 'normal', databaseBytes: 13000000, databaseBudgetBytes: 400000000, legoBytes: 200000,
    legoBudgetBytes: 128000000, dailyRows: 1, dailyRowLimit: 100000, monthlyRows: 1, monthlyRowLimit: 500000,
    dailyRetentionDays: 45, monthlyRetentionMonths: 36, historyWritesPaused: false, lastMaintenanceAt: '2026-07-02T11:00:00Z', ...overrides };
}
function monthRow(overrides = {}) {
  return { month: '2026-07', value: 90, observedDays: 2, firstObservedAt: '2026-07-01T11:00:00Z', lastObservedAt: '2026-07-02T11:00:00Z',
    basis: 'monthly-median-of-rolling-6m-sales-average', source: 'Brick Owl', currency: 'GBP', condition: 'new', ...overrides };
}

test('storage metadata and exact month-to-date summaries are displayed separately from retained daily records', async () => {
  global.fetch.mockResolvedValue(response(fixture({ capacity: capacity(), monthlyHistory: [monthRow()] })));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByRole('region', { name: '저장 용량 관리' })).toHaveTextContent('13.0 / 400.0 MB');
  expect(screen.getByLabelText('공유 DB 사용량 / 보호 기준')).toHaveAttribute('value', '13000000');
  expect(screen.getByText(/LEGO 전체 일별 기록: 1/)).toHaveTextContent('월별 기록: 1');
  expect(screen.getByText(/마지막 이력 정리:/)).toHaveTextContent('2026');
  expect(screen.getByText(/일별 원자료 보관 기준: 45 일/)).toHaveTextContent('월별 중앙값 보관 기준: 36 개월');
  expect(screen.getByText(/일별 관측: 1/)).toHaveTextContent('월별 집계: 1');
  expect(screen.getByText(/월 집계에 보관된 추가 관측일: 1/)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '월별 가격 관측 중앙값' })).toBeInTheDocument();
  expect(screen.getByText('2026-07', { exact: true })).toBeInTheDocument();
  expect(screen.getByText('£90.00', { exact: true })).toBeInTheDocument();
  expect(screen.getByText(/이번 달은 현재까지 관측한 날짜만 포함/)).toBeInTheDocument();
});

test.each([
  ['compact', false, /오래된 일별 원자료를 월별 중앙값으로 정리/],
  ['latest-only', true, /새 이력 행 추가를 보류/],
])('%s capacity mode preserves fresh current prices and explains history management', async (mode, historyWritesPaused, message) => {
  global.fetch.mockResolvedValue(response(fixture({ capacity: capacity({ mode, historyWritesPaused }) })));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£100.00');
  expect(screen.queryByText(/갱신 기한이 지났거나 재확인에 실패/)).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('invalid capacity and monthly provenance never reach the displayed price response', () => {
  const expected = { setNum: '10294-1', condition: 'new' };
  for (const invalid of [capacity({ databaseBytes: -1 }), capacity({ databaseBudgetBytes: 0 }), capacity({ mode: 'latest-only' }),
    capacity({ historyWritesPaused: true }), capacity({ monthlyRows: 1.2 }), { ...capacity(), token: 'forbidden-extra' }]) {
    expect(() => validateBrickOwlResponse(fixture({ capacity: invalid }), expected, NOW)).toThrow('INVALID_RESPONSE');
  }
  for (const monthlyHistory of [[monthRow({ observedDays: 1 })], [monthRow({ currency: 'KRW' })], [monthRow(), monthRow()],
    [monthRow({ lastObservedAt: '2026-07-01T11:00:00Z' })], [monthRow({ observedDays: 1, value: 90, firstObservedAt: '2026-07-02T11:00:00Z' })]]) {
    expect(() => validateBrickOwlResponse(fixture({ monthlyHistory }), expected, NOW)).toThrow('INVALID_RESPONSE');
  }
  expect(() => validateBrickOwlResponse(fixture({ capacity: capacity({ databaseBudgetBytes: 100000000, legoBudgetBytes: 5000000 }) }), expected, NOW)).not.toThrow();
});

test('storage-protected new registration has a specific message while existing products can continue', async () => {
  global.fetch.mockResolvedValue({ ok: false, json: async () => ({ error: { code: 'STORAGE_CAPACITY' }, retryAfterSeconds: 60 }) });
  render(<BrickOwlMarket {...props} />); await flush();
  expect(screen.getByRole('alert')).toHaveTextContent('새 제품 등록을 보류');
  expect(screen.getByRole('alert')).toHaveTextContent('기존 제품의 가격 갱신은 계속됩니다');
});
function operationFixture(overrides = {}) {
  return { state: 'succeeded', lastAttemptAt: new Date(NOW - 60000).toISOString(), lastSuccessAt: new Date(NOW - 30000).toISOString(),
    lastErrorAt: null, lastErrorCode: null, consecutiveFailures: 0, nextRetryAt: null, ...overrides };
}
function operationsFixture(collector = {}, maintenance = {}) {
  return { collector: operationFixture(collector), maintenance: operationFixture(maintenance) };
}

test('collection and maintenance show their own successful runs without implying a new product price', async () => {
  const operations = operationsFixture({}, { state: 'retrying', lastAttemptAt: new Date(NOW - 10000).toISOString(),
    lastErrorAt: new Date(NOW - 5000).toISOString(), lastErrorCode: 'DB_TIMEOUT', consecutiveFailures: 2, nextRetryAt: new Date(NOW + 60000).toISOString() });
  global.fetch.mockResolvedValue(response(fixture({ operations })));
  render(<BrickOwlMarket {...props} />); await flush();
  const collection = screen.getByRole('region', { name: '자동 수집 실행' }), maintenance = screen.getByRole('region', { name: 'DB 이력 정리' });
  expect(collection).toHaveTextContent('정상'); expect(collection).toHaveTextContent('마지막 성공:');
  expect(maintenance).toHaveTextContent('재시도 대기'); expect(maintenance).toHaveTextContent('오류 코드: DB_TIMEOUT');
  expect(maintenance).toHaveTextContent('연속 실패: 2'); expect(maintenance).toHaveTextContent('다음 재시도 예정:');
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£100.00');
  expect(screen.queryByText(/갱신 기한이 지났거나 재확인에 실패한 저장값/)).not.toBeInTheDocument();
  expect(screen.getByText(/수집 실행 성공 시각과 개별 제품의 가격 저장 시각은 다릅니다/)).toBeInTheDocument();
});

test('operation health refreshes each visible minute independently of the fresh price TTL and shows recovery', async () => {
  const failed = operationsFixture({ state: 'retrying', lastErrorAt: new Date(NOW - 1000).toISOString(), lastErrorCode: 'UPSTREAM_UNAVAILABLE',
    consecutiveFailures: 1, nextRetryAt: new Date(NOW + 10000).toISOString() });
  const recovered = operationsFixture({ lastAttemptAt: new Date(NOW + 30000).toISOString(), lastSuccessAt: new Date(NOW + 40000).toISOString(),
    lastErrorAt: failed.collector.lastErrorAt, lastErrorCode: failed.collector.lastErrorCode });
  global.fetch.mockResolvedValueOnce(response(fixture({ operations: failed })))
    .mockResolvedValueOnce(response({ schemaVersion: 1, provider: 'brickowl', ok: true, operations: recovered }));
  render(<BrickOwlMarket {...props} />); await flush();
  expect(within(screen.getByRole('region', { name: '자동 수집 실행' })).getByRole('status')).toHaveTextContent('재시도 대기');
  await act(async () => jest.advanceTimersByTime(60000)); await flush();
  expect(global.fetch).toHaveBeenCalledTimes(2);
  expect(global.fetch.mock.calls[1][0]).toBe('https://market.example.test/v1/brickowl/health');
  const collection = screen.getByRole('region', { name: '자동 수집 실행' });
  expect(within(collection).getByRole('status')).toHaveTextContent('정상');
  expect(collection).toHaveTextContent('최근 오류 (해결됨)'); expect(collection).toHaveTextContent('연속 실패: 0');
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£100.00');
});

test('a failed operations refresh retains real price and last-known status and retries without exposing its exception', async () => {
  global.fetch.mockResolvedValueOnce(response(fixture({ operations: operationsFixture() }))).mockRejectedValueOnce(new Error('private upstream token'))
    .mockResolvedValueOnce(response({ schemaVersion: 1, provider: 'brickowl', ok: true, operations: operationsFixture() }));
  render(<BrickOwlMarket {...props} />); await flush();
  await act(async () => jest.advanceTimersByTime(60000)); await flush();
  expect(screen.getByText(/수집·정리 상태 확인에 연결하지 못했습니다/)).toBeInTheDocument();
  expect(screen.queryByText(/private upstream token/)).not.toBeInTheDocument();
  expect(screen.getByRole('group', { name: '6개월 판매가격 평균' })).toHaveTextContent('£100.00');
  expect(screen.queryByText(/갱신 기한이 지났거나 재확인에 실패한 저장값/)).not.toBeInTheDocument();
  await act(async () => jest.advanceTimersByTime(60000)); await flush();
  expect(global.fetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByText(/수집·정리 상태 확인에 연결하지 못했습니다/)).not.toBeInTheDocument();
});

test('operation polling pauses while hidden and cleans up its in-flight request on a server change', async () => {
  let resolveHealth;
  global.fetch.mockResolvedValueOnce(response(fixture({ operations: operationsFixture() })))
    .mockImplementationOnce(() => new Promise(resolve => { resolveHealth = resolve; }))
    .mockResolvedValueOnce(response(fixture()));
  const view = render(<BrickOwlMarket {...props} />); await flush();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await act(async () => jest.advanceTimersByTime(60000)); await flush(); expect(global.fetch).toHaveBeenCalledTimes(1);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  fireEvent(document, new Event('visibilitychange')); await flush();
  expect(global.fetch.mock.calls[1][0]).toContain('/health'); const signal = global.fetch.mock.calls[1][1].signal;
  view.rerender(<BrickOwlMarket {...props} server="https://different.example.test" />); await flush(); expect(signal.aborted).toBe(true);
  await act(async () => resolveHealth(response({ schemaVersion: 1, provider: 'brickowl', ok: true,
    operations: operationsFixture({ state: 'failed', lastErrorAt: new Date(NOW).toISOString(), lastErrorCode: 'PROVIDER_AUTH', consecutiveFailures: 3 }) })));
  expect(screen.queryByRole('region', { name: '자동 수집 실행' })).not.toBeInTheDocument();
});

test('interrupted or silent runs become stalled while deliberate quota waits and configuration errors remain distinct', () => {
  expect(brickOwlOperationState(operationFixture({ state: 'running', lastAttemptAt: new Date(NOW - 26 * 60000).toISOString() }), NOW)).toBe('stalled');
  expect(brickOwlOperationState(operationFixture({ lastAttemptAt: new Date(NOW - 121 * 60000).toISOString() }), NOW)).toBe('stalled');
  expect(brickOwlOperationState(operationFixture({ state: 'retrying', lastAttemptAt: new Date(NOW - 3 * 3600000).toISOString(), nextRetryAt: new Date(NOW + 3600000).toISOString() }), NOW)).toBe('retrying');
  expect(brickOwlOperationState(operationFixture({ state: 'needs-action', lastAttemptAt: new Date(NOW - 3 * 3600000).toISOString() }), NOW)).toBe('needs-action');
});

test('operation metadata rejects unsafe errors, unknown fields and invalid times but remains optional', () => {
  expect(validateBrickOwlOperations(operationsFixture(), NOW)).toBe(true);
  expect(() => validateBrickOwlResponse(fixture(), { setNum: '10294-1', condition: 'new' }, NOW)).not.toThrow();
  for (const mutate of [value => value.collector.token = 'private', value => value.collector.state = 'pretend-success',
    value => value.collector.lastErrorCode = 'PRIVATE_TOKEN', value => value.collector.lastErrorAt = new Date(NOW).toISOString(),
    value => value.collector.lastAttemptAt = new Date(NOW + 61000).toISOString(), value => value.collector.consecutiveFailures = -1,
    value => value.maintenance = null, value => value.collector.nextRetryAt = 'soon']) {
    const operations = operationsFixture(); mutate(operations);
    expect(validateBrickOwlOperations(operations, NOW)).toBe(false);
    expect(() => validateBrickOwlResponse(fixture({ operations }), { setNum: '10294-1', condition: 'new' }, NOW)).toThrow('INVALID_RESPONSE');
  }
});
