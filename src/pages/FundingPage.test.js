import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import FundingPage from './FundingPage';
import announcements from '../data/bdpUpcoming.json';
import { getFundingGallery } from '../utils/fundingImages';
import { filterSets, getThemes } from '../utils/api';

jest.mock('../contexts/LanguageContext', function() {
  var t = function(key) { return key; };
  return { useLanguage: function() { return { lang: 'ko', t: t }; } };
});
jest.mock('../utils/api', function() { return { getThemes: jest.fn(), filterSets: jest.fn() }; });
jest.mock('../utils/translate', function() { return { getCachedTranslation: function() { return null; }, translateName: async function(name) { return name; } }; });
jest.mock('../components/ContentUpdateStatus', function() { return function() { return null; }; }, { virtual: true });
jest.mock('../components/SetCard', function() { return function(props) { return require('react').createElement('article', null, props.set.name); }; });

beforeEach(function() {
  jest.clearAllMocks(); localStorage.clear();
  getThemes.mockResolvedValue({ results: [{ id: 1, name: 'BrickLink Designer Program', parent_id: null }], next: null });
  filterSets.mockResolvedValue({ results: [], count: 0, next: null });
  global.IntersectionObserver = class { observe() {} disconnect() {} };
});

test('official gallery thumbnails select the corresponding main photo within a filtered round', async function() {
  render(React.createElement(FundingPage));
  await screen.findByText('noFundingProducts');
  fireEvent.click(screen.getByRole('tab', { name: 'bdpTabUpcoming' }));
  var round = announcements.upcoming[0].round;
  fireEvent.change(screen.getByRole('combobox', { name: 'bdpRoundFilter' }), { target: { value: round } });
  var items = announcements.upcoming.filter(function(item) { return item.round === round; });
  items.filter(item => getFundingGallery(item).length > 1).forEach(function(item) {
    var gallery = getFundingGallery(item), name = item.nameKo || item.nameEn;
    gallery.forEach(function(photo, index) {
      fireEvent.click(screen.getByRole('button', { name: name + ' ' + (index + 1), exact: true }));
      expect(screen.getByAltText(name, { exact: true }).getAttribute('src')).toBe(photo.src);
    });
  });
  expect(screen.getAllByRole('link', { name: 'fundingImageSource' })).toHaveLength(items.length);
});

test('catalog search includes products beyond the first page before local filtering', async function() {
  var first = Array.from({ length: 40 }, function(_, i) { return { set_num: String(i) + '-1', name: 'First page ' + i, year: 2026, theme_id: 1 }; });
  filterSets.mockImplementation(async function(options) { return options.page === 1
    ? { results: first, count: 41, next: 2 }
    : { results: [{ set_num: '99-1', name: 'Hidden last-page product', year: 2027, theme_id: 1 }], count: 41, next: null }; });
  render(React.createElement(FundingPage));
  await screen.findByText('Hidden last-page product');
  expect(filterSets).toHaveBeenCalledTimes(2);
  fireEvent.change(screen.getByRole('textbox', { name: 'searchByName' }), { target: { value: 'Hidden' } });
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByText('Hidden last-page product')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox', { name: 'allYears' }), { target: { value: '2027' } });
  expect(screen.getByText('Hidden last-page product')).toBeInTheDocument();
});

test('late series responses cannot overwrite the selected series', async function() {
  var oldResolve;
  getThemes.mockResolvedValue({ results: [{ id: 1, name: 'BrickLink Designer Program', parent_id: null }, { id: 2, name: 'Series 2', parent_id: 1 }], next: null });
  filterSets.mockImplementation(function(options) { return options.themeId === 1
    ? new Promise(function(resolve) { oldResolve = resolve; })
    : Promise.resolve({ results: [{ set_num: '2-1', name: 'Selected series product', year: 2026, theme_id: 2 }], count: 1, next: null }); });
  render(React.createElement(FundingPage));
  fireEvent.click(await screen.findByRole('button', { name: 'Series 2' }));
  await screen.findByText('Selected series product');
  await act(async function() { oldResolve({ results: [{ set_num: '1-1', name: 'Old series product', year: 2026, theme_id: 1 }], count: 1, next: null }); });
  expect(screen.queryByText('Old series product')).not.toBeInTheDocument();
  expect(screen.getByText('Selected series product')).toBeInTheDocument();
});

test('partial catalog pagination fails visibly instead of advertising a truncated complete list', async function() {
  filterSets.mockResolvedValue({ results: [{ set_num: '1-1', name: 'Partial result', year: 2026, theme_id: 1 }], count: 2, next: null });
  render(React.createElement(FundingPage));
  expect(await screen.findByText('apiError')).toBeInTheDocument();
  expect(screen.queryByText('Partial result')).not.toBeInTheDocument();
});

test('official phase and round filters show only the selected projects and published prices', async () => {
  render(React.createElement(FundingPage));
  await screen.findByText('noFundingProducts');
  fireEvent.click(screen.getByRole('tab', { name: 'bdpTabUpcoming' }));
  const priced = announcements.upcoming.find(item => Object.keys(item.officialPrices || {}).length > 0);
  const phase = screen.getByRole('combobox', { name: 'bdpPhaseFilter' });
  fireEvent.change(phase, { target: { value: priced.stage } });
  fireEvent.change(screen.getByRole('combobox', { name: 'bdpRoundFilter' }), { target: { value: priced.round } });
  const visible = announcements.upcoming.filter(item => item.stage === priced.stage && item.round === priced.round);
  expect(screen.getAllByText('bdpOfficialFundingPrice')).toHaveLength(visible.filter(item => Object.keys(item.officialPrices || {}).length > 0).length);
  const price = Object.values(priced.officialPrices)[0];
  const formatted = new Intl.NumberFormat('ko-KR', { style: 'currency', currency: price.currency }).format(price.value);
  expect(screen.getAllByText(content => content.includes(formatted)).length).toBeGreaterThan(0);
  fireEvent.change(phase, { target: { value: priced.stage === 'closed' ? 'upcoming' : 'closed' } });
  expect(screen.queryByText('bdpOfficialFundingPrice')).not.toBeInTheDocument();
});
