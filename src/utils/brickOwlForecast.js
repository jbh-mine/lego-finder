export const BRICKOWL_HISTORY_BASIS = 'rolling-6m-sales-average';
export const BRICKOWL_MONTHLY_BASIS = 'monthly-median-of-rolling-6m-sales-average';
export const BRICKOWL_MIN_DAYS = 180;
export const BRICKOWL_MIN_MONTHS = 6;
export const BRICKOWL_DAMPING = 0.9;
export const BRICKOWL_PRICE_LIMIT = 1e9;
const DAY = 86400000;
const LOW_SLOPE = Math.log(0.5);
const HIGH_SLOPE = Math.log(1.5);
export const positiveOwlPrice = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= BRICKOWL_PRICE_LIMIT;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactFields = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const monthFields = ['month', 'value', 'observedDays', 'firstObservedAt', 'lastObservedAt', 'basis', 'source', 'currency', 'condition'];
const capacityFields = ['mode', 'databaseBytes', 'databaseBudgetBytes', 'legoBytes', 'legoBudgetBytes', 'dailyRows', 'dailyRowLimit', 'monthlyRows', 'monthlyRowLimit', 'dailyRetentionDays', 'monthlyRetentionMonths', 'historyWritesPaused', 'lastMaintenanceAt'];

export function owlTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}
export function isBrickOwlHistoryRow(row, condition, now = Date.now(), latestAt = now) {
  if (!row || typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
      !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date ||
      !owlTimestamp(row.observedAt)) return false;
  const observed = Date.parse(row.observedAt);
  return row.observedAt.slice(0, 10) === row.date && observed <= now && observed <= latestAt &&
    row.basis === BRICKOWL_HISTORY_BASIS && row.source === 'Brick Owl' && row.currency === 'GBP' &&
    ['new', 'used'].includes(condition) && row.condition === condition && positiveOwlPrice(row.value);
}
export function isBrickOwlMonthlyHistoryRow(row, condition, now = Date.now(), latestAt = now) {
  if (!exactFields(row, monthFields) || typeof row.month !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(row.month) ||
      !owlTimestamp(row.firstObservedAt) || !owlTimestamp(row.lastObservedAt) ||
      row.firstObservedAt.slice(0, 7) !== row.month || row.lastObservedAt.slice(0, 7) !== row.month ||
      row.basis !== BRICKOWL_MONTHLY_BASIS || row.source !== 'Brick Owl' || row.currency !== 'GBP' ||
      !['new', 'used'].includes(condition) || row.condition !== condition || !positiveOwlPrice(row.value) ||
      !Number.isSafeInteger(row.observedDays) || row.observedDays < 1) return false;
  const first = Date.parse(row.firstObservedAt), last = Date.parse(row.lastObservedAt);
  const daySpan = (Date.parse(row.lastObservedAt.slice(0, 10)) - Date.parse(row.firstObservedAt.slice(0, 10))) / DAY;
  return first <= last && last <= now && last <= latestAt && row.observedDays >= (daySpan > 0 ? 2 : 1) && row.observedDays <= daySpan + 1;
}
export function isBrickOwlCapacity(value) {
  if (!exactFields(value, capacityFields) || !['normal', 'compact', 'latest-only'].includes(value.mode) ||
      typeof value.historyWritesPaused !== 'boolean' || value.historyWritesPaused !== (value.mode === 'latest-only') ||
      !(value.lastMaintenanceAt === null || owlTimestamp(value.lastMaintenanceAt))) return false;
  const zeroAllowed = ['databaseBytes', 'legoBytes', 'dailyRows', 'monthlyRows'];
  return [...zeroAllowed, 'databaseBudgetBytes', 'legoBudgetBytes', 'dailyRowLimit', 'monthlyRowLimit', 'dailyRetentionDays', 'monthlyRetentionMonths']
    .every(name => Number.isSafeInteger(value[name]) && value[name] >= (zeroAllowed.includes(name) ? 0 : 1));
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function quantile(sorted, q) {
  const position = (sorted.length - 1) * q, left = Math.floor(position), part = position - left;
  return sorted[left] + (sorted[Math.min(left + 1, sorted.length - 1)] - sorted[left]) * part;
}
const boundedSlope = value => Math.max(LOW_SLOPE, Math.min(HIGH_SLOPE, value));
export function dampedOwlValue(price, annualLogSlope, months) {
  if (!positiveOwlPrice(price) || !Number.isFinite(annualLogSlope) || !Number.isInteger(months) || months < 0 || months > 60) return null;
  const dampedMonths = BRICKOWL_DAMPING * (1 - BRICKOWL_DAMPING ** months) / (1 - BRICKOWL_DAMPING);
  return price * Math.exp(boundedSlope(annualLogSlope) * dampedMonths / 12);
}

// Retained daily points and exact monthly summaries are separate evidence.
// A monthly summary is never expanded into invented daily prices or trades.
export function estimateBrickOwlGuide(data, years = 3, now = Date.now()) {
  const reasons = [], history = [], monthlyHistory = [];
  const result = { available: false, reasons, history, monthlyHistory, count: 0, monthCount: 0, spanDays: 0,
    archivedObservationDays: 0, totalObservedDays: 0, series: [], annualRatePct: null, model: null };
  if (![3, 5].includes(years)) { reasons.push('invalid-period'); return result; }
  const condition = data && data.query && data.query.condition;
  const observedAt = Date.parse(data && data.observedAt), expiresAt = Date.parse(data && data.expiresAt);
  if (!data || data.provider !== 'brickowl' || !data.query || data.query.currency !== 'GBP' || !['new', 'used'].includes(condition)) reasons.push('invalid-scope');
  const input = data && Array.isArray(data.history) ? data.history : [];
  const valid = input.filter(row => isBrickOwlHistoryRow(row, condition, now, observedAt));
  if (!data || !Array.isArray(data.history) || valid.length !== input.length) reasons.push('invalid-history');
  const monthlyInput = data && Object.hasOwn(data, 'monthlyHistory') ? data.monthlyHistory : [];
  const validMonthly = Array.isArray(monthlyInput) ? monthlyInput.filter(row => isBrickOwlMonthlyHistoryRow(row, condition, now, observedAt)) : [];
  if (!Array.isArray(monthlyInput) || validMonthly.length !== monthlyInput.length || new Set(validMonthly.map(row => row.month)).size !== validMonthly.length) reasons.push('invalid-history');
  const daily = new Map();
  valid.forEach(row => {
    const existing = daily.get(row.date);
    if (!existing || Date.parse(row.observedAt) > Date.parse(existing.observedAt)) daily.set(row.date, row);
  });
  history.push(...[...daily.values()].sort((a, b) => a.date.localeCompare(b.date)));
  const grouped = new Map(), summaries = new Map(validMonthly.map(row => [row.month, row]));
  history.forEach(row => {
    const month = row.date.slice(0, 7);
    if (!grouped.has(month)) grouped.set(month, []);
    grouped.get(month).push(row);
  });
  summaries.forEach((row, month) => {
    const overlapping = grouped.get(month) || [];
    const coversDaily = row.observedDays >= overlapping.length && overlapping.every(point =>
      Date.parse(point.observedAt) >= Date.parse(row.firstObservedAt) && Date.parse(point.observedAt) <= Date.parse(row.lastObservedAt));
    const fullDailyMedian = overlapping.length && row.observedDays === overlapping.length ? median(overlapping.map(point => point.value)) : null;
    const tolerance = Math.max(1, row.value) * Number.EPSILON * 4;
    if (!coversDaily || (fullDailyMedian !== null && Math.abs(fullDailyMedian - row.value) > tolerance)) reasons.push('invalid-history');
    result.archivedObservationDays += Math.max(0, row.observedDays - overlapping.length);
  });
  const months = [...new Set([...grouped.keys(), ...summaries.keys()])].sort();
  months.forEach(month => {
    const summary = summaries.get(month), rows = grouped.get(month) || [];
    monthlyHistory.push({ month, value: summary ? summary.value : median(rows.map(row => row.value)),
      observations: summary ? summary.observedDays : rows.length, compacted: Boolean(summary),
      monthIndex: Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 });
  });
  result.count = history.length; result.monthCount = monthlyHistory.length;
  result.totalObservedDays = result.count + result.archivedObservationDays;
  const bounds = [...history.map(row => row.observedAt), ...validMonthly.flatMap(row => [row.firstObservedAt, row.lastObservedAt])].sort();
  result.spanDays = bounds.length > 1 ? Math.floor((Date.parse(bounds[bounds.length - 1].slice(0, 10)) - Date.parse(bounds[0].slice(0, 10))) / DAY) : 0;
  if (result.spanDays < BRICKOWL_MIN_DAYS) reasons.push('short-span');
  if (monthlyHistory.length < BRICKOWL_MIN_MONTHS) reasons.push('insufficient-months');
  if (!positiveOwlPrice(data && data.current && data.current.salesAverage6m)) reasons.push('missing-sales-guide');
  const latestAt = bounds.length ? Math.max(...bounds.map(value => Date.parse(value))) : NaN;
  if (!data || data.status !== 'fresh' || !owlTimestamp(data.observedAt) || !owlTimestamp(data.expiresAt) ||
      observedAt > now || expiresAt <= now || now - observedAt > 2 * DAY || !Number.isFinite(latestAt) || now - latestAt > 2 * DAY) reasons.push('stale-guide');
  if (reasons.length) return result;
  const slopes = [];
  monthlyHistory.forEach((point, i) => {
    for (let j = i + 1; j < monthlyHistory.length; j++) {
      const other = monthlyHistory[j];
      slopes.push(Math.log(other.value / point.value) / ((other.monthIndex - point.monthIndex) / 12));
    }
  });
  slopes.sort((a, b) => a - b);
  if (!slopes.length || slopes.some(slope => !Number.isFinite(slope))) { reasons.push('invalid-history'); return result; }
  const rawSlope = median(slopes), slope = boundedSlope(rawSlope);
  const lowerSlope = boundedSlope(quantile(slopes, 0.1)), upperSlope = boundedSlope(quantile(slopes, 0.9));
  const price = data.current.salesAverage6m;
  const series = Array.from({ length: years * 4 + 1 }, (_, i) => ({ months: i * 3,
    value: dampedOwlValue(price, slope, i * 3), lower: dampedOwlValue(price, lowerSlope, i * 3), upper: dampedOwlValue(price, upperSlope, i * 3) }));
  return { ...result, available: true, series, annualRatePct: (Math.exp(slope) - 1) * 100,
    model: { annualLogSlope: slope, rawAnnualLogSlope: rawSlope, lowerAnnualLogSlope: lowerSlope, upperAnnualLogSlope: upperSlope,
      damping: BRICKOWL_DAMPING, capped: slope !== rawSlope, slopeRange: [LOW_SLOPE, HIGH_SLOPE] } };
}