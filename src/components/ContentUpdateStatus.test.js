import React from 'react';
import { waitFor, fireEvent, render, screen, within } from '@testing-library/react';
import ContentUpdateStatus, { validContentUpdates } from './ContentUpdateStatus';
const now = new Date().toISOString();
const source = { state: 'succeeded', lastAttemptAt: now, lastSuccessAt: now, lastErrorAt: null, lastErrorCode: null, consecutiveFailures: 0, nextRetryAt: null, dataUpdatedAt: now, itemCount: 250 };
const statusDocument = () => ({ schemaVersion: 1, checkedAt: now, refreshHours: 24, checkHours: 6, sources: { catalog: { ...source }, funding: { ...source, itemCount: 55 } } });
afterEach(() => jest.useRealTimers());
test('shows actual source success times and a separate funding error', async () => {
  const data = statusDocument(); data.sources.funding = { ...source, state: 'failed', lastSuccessAt: null, lastErrorAt: now, lastErrorCode: 'SOURCE_UNAVAILABLE', consecutiveFailures: 3, nextRetryAt: new Date(Date.now() + 21600000).toISOString() };
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => data }));
  render(<ContentUpdateStatus />);
  expect(await screen.findByText('정상')).toBeInTheDocument();
  const funding = screen.getByRole('region', { name: '펀딩 발표·사진' });
  expect(within(funding).getByText(/SOURCE_UNAVAILABLE/)).toBeInTheDocument();
  expect(within(funding).getByText(/재시도 가능 시각/)).toBeInTheDocument();
  expect(global.fetch.mock.calls[0][1].cache).toBe('no-store');
});
test('recovers status fetch errors without discarding the displayed snapshot', async () => {
  let offline = false;
  global.fetch = jest.fn(async () => { if (offline) throw new Error('offline'); return { ok: true, json: async () => statusDocument() }; });
  render(<ContentUpdateStatus sources={['catalog']} />); await screen.findByText(/250 개/);
  offline = true; fireEvent.click(screen.getByRole('button', { name: '상태 다시 확인' }));
  expect(await screen.findByText(/업데이트 상태를 확인할 수 없습니다/)).toBeInTheDocument();
  expect(screen.getByText(/250 개/)).toBeInTheDocument();
  offline = false; fireEvent.click(screen.getByRole('button', { name: '상태 다시 확인' }));
  await waitFor(() => expect(screen.queryByText(/업데이트 상태를 확인할 수 없습니다/)).not.toBeInTheDocument());
});
test('rejects raw errors and impossible status timestamps', () => {
  expect(validContentUpdates(statusDocument())).toBe(true);
  const bad = statusDocument(); bad.sources.funding.lastErrorCode = 'raw secret from provider'; expect(validContentUpdates(bad)).toBe(false);
  bad.sources.funding = { ...source, lastSuccessAt: '2099-01-01T00:00:00Z' }; expect(validContentUpdates(bad)).toBe(false);
});

test('distinguishes scheduled collections from later manual success and legacy records', async () => {
  const data = statusDocument();
  const scheduledAt = new Date(Date.parse(now) - 3600000).toISOString();
  Object.assign(data.sources.catalog, { lastScheduledSuccessAt: scheduledAt, lastScheduledRunId: '50245429223' });
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => data }));
  render(<ContentUpdateStatus />);
  const catalog = within(await screen.findByRole('region', { name: '신제품·카탈로그' }));
  expect(catalog.getByText(/마지막 예약 수집 성공/)).toHaveTextContent('마지막 성공');
  expect(catalog.getByText(/KST/, { selector: 'time' })).toHaveAttribute('datetime', scheduledAt);
  expect(catalog.getByRole('link', { name: '실행 상세' })).toHaveAttribute('href', 'https://github.com/jbh-mine/lego-finder/actions/runs/50245429223');
  const funding = within(screen.getByRole('region', { name: '펀딩 발표·사진' }));
  expect(funding.getByText(/예약 수집 성공 기록 없음/)).toBeInTheDocument();
  expect(funding.queryByRole('link')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '예약 실행 기록' })).toHaveAttribute('href', 'https://github.com/jbh-mine/lego-finder/actions/workflows/refresh-content.yml?query=event%3Aschedule');
});
test('never links malformed or inconsistent scheduled records and warns about overdue automation', async () => {
  const data = statusDocument();
  Object.assign(data.sources.catalog, { lastScheduledSuccessAt: new Date(Date.parse(now) - 48 * 3600000).toISOString(), lastScheduledRunId: '123/../../other' });
  Object.assign(data.sources.funding, { lastScheduledSuccessAt: '2099-01-01T00:00:00Z', lastScheduledRunId: '123' });
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => data }));
  render(<ContentUpdateStatus lang="en" />);
  expect(await screen.findByText(/Scheduled collection overdue/)).toBeInTheDocument();
  expect(screen.getByText(/No successful scheduled collection recorded/)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Run details' })).not.toBeInTheDocument();
});

test('a recent recovery keeps automatic updates healthy with a late or missing GitHub run', async () => {
  const data = statusDocument();
  const scheduledAt = new Date(Date.parse(now) - 48 * 3600000).toISOString();
  Object.assign(data.sources.catalog, { lastScheduledSuccessAt: scheduledAt, lastScheduledRunId: '101',
    lastRecoverySuccessAt: now, lastRecoveryRunId: '102' });
  Object.assign(data.sources.funding, { lastRecoverySuccessAt: now, lastRecoveryRunId: '103' });
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => data }));
  render(<ContentUpdateStatus />);
  const catalog = within(await screen.findByRole('region', { name: '신제품·카탈로그' }));
  const funding = within(screen.getByRole('region', { name: '펀딩 발표·사진' }));
  expect(screen.getAllByText('자동 갱신 정상 · 보완 수집 성공')).toHaveLength(2);
  expect(screen.getAllByText(/마지막 보완 수집 성공/)).toHaveLength(2);
  expect(screen.queryByText(/수집 지연/)).not.toBeInTheDocument();
  expect(catalog.getByRole('link', { name: '실행 상세' })).toHaveAttribute('href', 'https://github.com/jbh-mine/lego-finder/actions/runs/101');
  expect(catalog.getByRole('link', { name: '보완 수집 실행 상세' })).toHaveAttribute('href', 'https://github.com/jbh-mine/lego-finder/actions/runs/102');
  expect(funding.getByRole('link', { name: '보완 수집 실행 상세' })).toHaveAttribute('href', 'https://github.com/jbh-mine/lego-finder/actions/runs/103');
  expect(funding.queryByRole('link', { name: '실행 상세' })).not.toBeInTheDocument();
});

test('a newer schedule or a subsequent failure takes precedence over a prior recovery', async () => {
  const data = statusDocument();
  const lastRecoverySuccessAt = new Date(Date.parse(now) - 3600000).toISOString();
  Object.assign(data.sources.catalog, { lastScheduledSuccessAt: now, lastScheduledRunId: '304', lastRecoverySuccessAt, lastRecoveryRunId: '302' });
  Object.assign(data.sources.funding, { state: 'failed', lastErrorAt: now, lastErrorCode: 'TIMEOUT', lastSuccessAt: lastRecoverySuccessAt,
    lastRecoverySuccessAt, lastRecoveryRunId: '303' });
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => data }));
  render(<ContentUpdateStatus lang="en" />);
  const catalog = within(await screen.findByRole('region', { name: 'New products and catalog' }));
  const funding = within(screen.getByRole('region', { name: 'Funding announcements and photos' }));
  expect(catalog.getByRole('status')).toHaveTextContent('Healthy');
  expect(funding.getByRole('status')).toHaveTextContent('Update failed');
  expect(screen.queryByText(/Recovery succeeded/)).not.toBeInTheDocument();
  expect(screen.getAllByRole('link', { name: 'Recovery run details' })).toHaveLength(2);
});

test('inconsistent recovery metadata cannot link to a run or suppress overdue warnings', async () => {
  const data = statusDocument();
  const lastScheduledSuccessAt = new Date(Date.parse(now) - 48 * 3600000).toISOString();
  Object.assign(data.sources.catalog, { lastScheduledSuccessAt, lastScheduledRunId: '401', lastRecoverySuccessAt: now, lastRecoveryRunId: '4/../2' });
  Object.assign(data.sources.funding, { lastScheduledSuccessAt, lastScheduledRunId: '402', lastRecoverySuccessAt: '2099-01-01T00:00:00Z', lastRecoveryRunId: '403' });
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => data }));
  render(<ContentUpdateStatus lang="en" />);
  expect(await screen.findAllByText(/Scheduled collection overdue/)).toHaveLength(2);
  expect(screen.queryByRole('link', { name: 'Recovery run details' })).not.toBeInTheDocument();
  expect(screen.queryByText(/Recovery succeeded/)).not.toBeInTheDocument();
});

test('offers full workflow history alongside the scheduled filter in both languages', () => {
  global.fetch = jest.fn(() => new Promise(() => {}));
  const { rerender } = render(<ContentUpdateStatus />);
  const history = 'https://github.com/jbh-mine/lego-finder/actions/workflows/refresh-content.yml';
  expect(screen.getByRole('link', { name: '전체 실행 기록' })).toHaveAttribute('href', history);
  expect(screen.getByRole('link', { name: '예약 실행 기록' })).toHaveAttribute('href', history + '?query=event%3Aschedule');
  expect(screen.getByText(/Supabase가 15분마다/)).toBeInTheDocument();
  rerender(<ContentUpdateStatus lang="en" />);
  expect(screen.getByRole('link', { name: 'All runs' })).toHaveAttribute('href', history);
  expect(screen.getByText(/Supabase checks every 15 minutes/)).toBeInTheDocument();
});
