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
