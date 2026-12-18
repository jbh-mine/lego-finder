import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import PublicPriceCard from './PublicPriceCard';

test('an arbitrary exact set outside saved examples gets its own official card and an always-available source', () => {
  const { rerender } = render(<PublicPriceCard setNum="10294-1" />);
  const first = screen.getByTitle('BrickDb 공식 가격 카드 · 10294-1');
  expect(first).toHaveAttribute('src', 'https://www.brickdb.eu/embed/sets/10294-1');
  expect(screen.getByRole('link', { name: '가격 이력·판매처 원문 보기' })).toHaveAttribute('href', 'https://www.brickdb.eu/sets/10294-1');
  expect(screen.getByText(/소매점 최저 판매가는 호가/)).toBeInTheDocument();
  expect(screen.getByText(/일별 장기 저장/)).toBeInTheDocument();
  rerender(<PublicPriceCard setNum="10182-2" />);
  expect(screen.getByTitle('BrickDb 공식 가격 카드 · 10182-2')).toHaveAttribute('src', 'https://www.brickdb.eu/embed/sets/10182-2');
  expect(first).not.toBeInTheDocument();
});

test('load events do not claim verified prices; reload remounts and keeps original-page fallback', () => {
  render(<PublicPriceCard setNum="10294-1" lang="en" />);
  const frame = screen.getByTitle('Official BrickDb price card · 10294-1');
  fireEvent.load(frame);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(screen.getByText(/If the card is blank/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'View original price history and shops' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Reload price card' }));
  expect(frame).not.toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

test.each(['10294', '10294-1?token=secret', '../10294-1', 'https://example.com'])('invalid identifier %s cannot form a third-party request', setNum => {
  const { container } = render(<PublicPriceCard setNum={setNum} />);
  expect(container).toBeEmptyDOMElement();
});
