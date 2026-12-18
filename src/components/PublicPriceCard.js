import React, { useState } from 'react';

const copy = {
  ko: {
    title: '무료 해외 가격 · BrickDb',
    intro: '검색한 제품 번호로 공식 가격 카드를 불러옵니다. 7종 예시 목록과 관계없이 조회하며, 공급원에 가격이 없는 제품도 있습니다.',
    frame: 'BrickDb 공식 가격 카드',
    scope: '카드에 표시된 국가·통화 기준입니다. 소매점 최저 판매가는 호가이며 한국의 체결 시세가 아닙니다. 거래 중앙값이 제공되면 표본 수와 기간을 함께 확인하세요. 배송비·세금·상품 상태는 판매처에서 확인하세요.',
    update: '열거나 새로 불러올 때 BrickDb가 보유한 최신 자료를 표시합니다. 실제 관측 시각과 가격 이력은 원문에서 확인하세요.',
    history: '가격 이력·판매처 원문 보기', reload: '가격 카드 다시 불러오기',
    fallback: '빈 카드나 접속 확인 화면이 보이면 원문을 열어 확인하세요.',
    storage: '이 카드의 값은 LEGO Finder의 원화 시세·희소가치·미래 추정 계산에 섞지 않습니다. 일별 장기 저장·자체 추정 공개의 허용 범위가 확인되지 않아 별도 이력 DB에 복제하지 않습니다.',
  },
  en: {
    title: 'Free international prices · BrickDb',
    intro: 'Loads the official price card for the selected set, beyond the seven saved examples. Some sets may have no prices at the provider.',
    frame: 'Official BrickDb price card',
    scope: 'Use the country and currency shown in the card. The lowest retail offer is an asking price, not a completed Korean sale. If a sales median is available, check its sample count and window. Check shipping, taxes and condition with the shop.',
    update: 'Opening or reloading the card shows the latest data held by BrickDb. Check the original page for observation times and price history.',
    history: 'View original price history and shops', reload: 'Reload price card',
    fallback: 'If the card is blank or shows a connection check, open the original page.',
    storage: 'Card values are separate from LEGO Finder’s KRW prices, scarcity and forecasts. Permission for long-term daily storage and our own public forecasts has not been established, so these values are not copied into our history database.',
  },
};

export default function PublicPriceCard({ setNum, lang = 'ko' }) {
  const [revision, setRevision] = useState(0);
  const text = copy[lang] || copy.ko;
  // Keep exact catalog variants; never substitute another set for missing prices.
  const id = typeof setNum === 'string' && /^\d{1,12}-\d{1,6}$/.test(setNum) ? setNum : null;
  if (!id) return null;
  const sourceUrl = 'https://www.brickdb.eu/sets/' + id;
  const muted = { color: 'var(--color-text-secondary, #666)', fontSize: '0.85rem', lineHeight: 1.6 };
  return <section aria-label={text.title} style={{ background: 'var(--color-surface, #fff)', border: '1px solid var(--color-border, #ddd)', borderRadius: 8, padding: 18, marginBottom: 16 }}>
    <h2>{text.title}</h2>
    <p style={muted}>{text.intro}</p>
    <iframe key={id + ':' + revision} src={'https://www.brickdb.eu/embed/sets/' + id}
      title={text.frame + ' · ' + id} width="420" height="220" loading="lazy"
      style={{ border: 0, maxWidth: '100%', background: '#fff', borderRadius: 8 }} />
    <p><a href={sourceUrl} target="_blank" rel="noopener noreferrer">{text.history}</a></p>
    <button type="button" onClick={() => setRevision(value => value + 1)}
      style={{ padding: '8px 12px', border: '1px solid var(--color-border, #ccc)', borderRadius: 6, background: 'var(--color-surface, #fff)', color: 'var(--color-text, #222)', cursor: 'pointer' }}>{text.reload}</button>
    <p style={muted}>{text.update} {text.fallback}</p>
    <p style={muted}>{text.scope}</p>
    <p style={muted}>{text.storage}</p>
  </section>;
}
