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

function monthlySummary(month, rows, condition = 'new') {
  const values = rows.map(row => row.value).sort((a, b) => a - b), middle = Math.floor(values.length / 2);
  const times = rows.map(row => row.observedAt).sort();
  return { month, value: values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2,
    observedDays: rows.length, firstObservedAt: times[0], lastObservedAt: times[times.length - 1],
    basis: 'monthly-median-of-rolling-6m-sales-average', source: 'Brick Owl', currency: 'GBP', condition };
}
function summarize(rows) {
  const months = new Map();
  rows.forEach(row => { const month = row.date.slice(0, 7); if (!months.has(month)) months.set(month, []); months.get(month).push(row); });
  return [...months].map(([month, points]) => monthlySummary(month, points));
}

test.each([3, 5])('exact monthly compaction preserves the %s-year model without inventing daily records', years => {
  const original = Array.from({ length: 183 }, (_, index) => point(new Date(Date.parse('2026-01-01') + index * 86400000).toISOString().slice(0, 10), 100 + (index % 30) * 0.5));
  const current = { salesAverage6m: original[original.length - 1].value };
  const before = estimateBrickOwlGuide(data({ history: original, current }), years, NOW);
  const after = estimateBrickOwlGuide(data({ history: original.slice(-45), monthlyHistory: summarize(original), current }), years, NOW);
  expect(before.available).toBe(true); expect(after.available).toBe(true);
  expect(after.count).toBe(45); expect(after.archivedObservationDays).toBe(138); expect(after.totalObservedDays).toBe(183);
  expect(after.history).toEqual(original.slice(-45)); expect(after.spanDays).toBe(before.spanDays); expect(after.monthCount).toBe(before.monthCount);
  expect(after.model.annualLogSlope).toBeCloseTo(before.model.annualLogSlope, 12);
  expect(after.annualRatePct).toBeCloseTo(before.annualRatePct, 12);
  after.series.forEach((row, index) => { for (const field of ['value', 'lower', 'upper']) expect(row[field]).toBeCloseTo(before.series[index][field], 12); });
});

test('a month-to-date summary can retain an exact median after daily records are pruned', () => {
  const original = [point('2026-07-01', 50), point('2026-07-02', 120)];
  const result = estimateBrickOwlGuide(data({ history: [original[1]], monthlyHistory: summarize(original) }), 3, NOW);
  expect(result.monthlyHistory).toHaveLength(1); expect(result.monthlyHistory[0]).toMatchObject({ value: 85, observations: 2 });
  expect(result.count).toBe(1); expect(result.archivedObservationDays).toBe(1); expect(result.totalObservedDays).toBe(2);
  expect(result.available).toBe(false); expect(result.history).toEqual([original[1]]);
});

test('complete monthly summaries can support the same model when only summaries remain', () => {
  const result = estimateBrickOwlGuide(data({ history: [], monthlyHistory: summarize(data().history) }), 3, NOW);
  expect(result.available).toBe(true); expect(result.count).toBe(0); expect(result.archivedObservationDays).toBe(7);
  expect(result.spanDays).toBe(182); expect(result.history).toEqual([]); expect(result.monthlyHistory).toHaveLength(7);
});

test.each([
  ['wrong source', row => ({ ...row, source: 'BrickLink' })],
  ['wrong scope', row => ({ ...row, condition: 'used' })],
  ['wrong basis', row => ({ ...row, basis: 'rolling-6m-sales-average' })],
  ['wrong currency', row => ({ ...row, currency: 'KRW' })],
  ['invented observed-day count', row => ({ ...row, observedDays: 32 })],
  ['inverted observed timestamps', row => ({ ...row, firstObservedAt: '2026-01-02T11:00:00Z' })],
  ['wrong calendar month', row => ({ ...row, month: '2026-13' })],
  ['extra field', row => ({ ...row, latestTradeAt: row.lastObservedAt })],
])('%s in a monthly summary blocks automatic forecasts', (name, change) => {
  const rows = summarize(data().history); rows[0] = change(rows[0]);
  expect(estimateBrickOwlGuide(data({ monthlyHistory: rows }), 3, NOW).reasons).toContain('invalid-history');
});

test('duplicate summaries, incomplete overlap coverage and a wrong exact median cannot enter the model', () => {
  const rows = summarize(data().history);
  for (const monthlyHistory of [[...rows, rows[0]], rows.map((row, i) => i === 0 ? { ...row, firstObservedAt: '2026-01-01T12:00:00Z' } : row),
    rows.map((row, i) => i === 0 ? { ...row, value: row.value + 1 } : row)]) {
    expect(estimateBrickOwlGuide(data({ monthlyHistory }), 3, NOW).reasons).toContain('invalid-history');
  }
});

test('old monthly summaries do not bypass current-guide or latest-observation freshness', () => {
  const monthlyHistory = summarize(data().history.slice(0, -1));
  const result = estimateBrickOwlGuide(data({ history: [], monthlyHistory }), 3, NOW);
  expect(result.available).toBe(false); expect(result.reasons).toContain('stale-guide');
});