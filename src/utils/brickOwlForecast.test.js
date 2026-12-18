import { estimateBrickOwlGuide, dampedOwlValue, isBrickOwlHistoryRow } from './brickOwlForecast';

const NOW = Date.parse('2026-07-02T12:00:00Z');
const point = (date, value = 100, condition = 'new') => ({ date, observedAt: date + 'T11:00:00Z', value,
  basis: 'rolling-6m-sales-average', source: 'Brick Owl', currency: 'GBP', condition });
function data(overrides = {}) {
  return { provider: 'brickowl', query: { setNum: '10294-1', condition: 'new', currency: 'GBP' }, status: 'fresh',
    observedAt: '2026-07-02T11:00:00Z', expiresAt: '2026-07-03T11:00:00Z', current: { salesAverage6m: 120 },
    history: [point('2026-01-01', 100), point('2026-02-01', 103), point('2026-03-01', 101), point('2026-04-01', 109), point('2026-05-01', 112), point('2026-06-01', 115), point('2026-07-02', 120)], ...overrides };
}

test('first-day aggregate cannot create fictional historical points or a forecast', () => {
  const result = estimateBrickOwlGuide(data({ history: [point('2026-07-02', 120)] }), 3, NOW);
  expect(result.available).toBe(false);
  expect(result.count).toBe(1); expect(result.monthCount).toBe(1); expect(result.spanDays).toBe(0);
  expect(result.series).toEqual([]);
  expect(result.reasons).toEqual(expect.arrayContaining(['short-span', 'insufficient-months']));
});

test('monthly medians, bounded pair slopes and damping produce conditional guide scenarios', () => {
  const result = estimateBrickOwlGuide(data(), 3, NOW);
  expect(result.available).toBe(true); expect(result.count).toBe(7); expect(result.monthCount).toBe(7);
  expect(result.spanDays).toBe(182);
  expect(result.series[0]).toEqual({ months: 0, value: 120, lower: 120, upper: 120 });
  expect(result.series).toHaveLength(13);
  expect(result.series.every(row => row.lower <= row.value && row.value <= row.upper)).toBe(true);
  expect(result.model.damping).toBe(0.9);
  expect(result.model.annualLogSlope).toBeLessThanOrEqual(Math.log(1.5));
  expect(result).not.toHaveProperty('confidence'); expect(result).not.toHaveProperty('sampleCount');
});

test('six-month guide windows stay observations, and same-day repeats do not increase the count', () => {
  const repeated = point('2026-07-02', 999);
  const result = estimateBrickOwlGuide(data({ history: [...data().history, { ...repeated, observedAt: '2026-07-02T10:00:00Z' }] }), 3, NOW);
  expect(result.count).toBe(7); expect(result.history[6].value).toBe(120);
  expect(result.monthlyHistory[6]).toMatchObject({ month: '2026-07', observations: 1, value: 120 });
});

test.each([
  ['wrong source', { source: 'BrickLink' }], ['wrong basis', { basis: 'asking-price' }],
  ['wrong currency', { currency: 'KRW' }], ['wrong condition', { condition: 'used' }],
  ['future date', { date: '2026-08-01', observedAt: '2026-08-01T11:00:00Z' }],
  ['invalid calendar day', { date: '2026-02-30', observedAt: '2026-02-30T11:00:00Z' }],
  ['negative price', { value: -1 }], ['zero unavailable', { value: 0 }],
])('%s history is excluded and blocks automatic calculation', (name, change) => {
  const bad = { ...point('2026-05-01', 112), ...change };
  const result = estimateBrickOwlGuide(data({ history: [...data().history, bad] }), 3, NOW);
  expect(result.available).toBe(false); expect(result.reasons).toContain('invalid-history');
});

test.each([
  ['stale status', { status: 'stale' }],
  ['expired response', { expiresAt: '2026-07-02T11:30:00Z' }],
  ['old capture', { observedAt: '2026-06-29T11:00:00Z' }],
  ['future capture', { observedAt: '2026-07-03T11:00:00Z' }],
])('%s blocks the estimate despite a long history', (name, change) => {
  const result = estimateBrickOwlGuide(data(change), 3, NOW);
  expect(result.available).toBe(false); expect(result.reasons).toContain('stale-guide');
});

test('current and previous windows are not made into dated observations', () => {
  const result = estimateBrickOwlGuide(data({ current: { salesAverage6m: 120, salesAverage2y: 100 }, history: [] }), 5, NOW);
  expect(result.count).toBe(0); expect(result.available).toBe(false);
});

test('a constant observed guide can produce a flat descriptive trend without false precision', () => {
  const result = estimateBrickOwlGuide(data({ current: { salesAverage6m: 100 }, history: data().history.map(row => ({ ...row, value: 100 })) }), 5, NOW);
  expect(result.available).toBe(true);
  expect(result.series.every(row => row.value === 100 && row.lower === 100 && row.upper === 100)).toBe(true);
});

test('slope caps and monthly damping prevent extreme compounding; unsupported horizons fail closed', () => {
  expect(dampedOwlValue(100, 100, 60)).toBeLessThan(136);
  expect(dampedOwlValue(100, -100, 60)).toBeGreaterThan(59);
  expect(dampedOwlValue(100, 0.1, 61)).toBeNull();
  expect(estimateBrickOwlGuide(data(), 4, NOW).reasons).toContain('invalid-period');
  expect(isBrickOwlHistoryRow(point('2026-07-02'), 'new', NOW, Date.parse('2026-07-01'))).toBe(false);
});
