import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import BrickOwlMarket, { validateBrickOwlResponse } from './BrickOwlMarket';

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
