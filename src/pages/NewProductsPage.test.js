import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import NewProductsPage from './NewProductsPage';
import { filterSets, getThemes } from '../utils/api';
import { getCatalogMetadata } from '../utils/staticCatalog';

jest.mock('../contexts/LanguageContext', function() {
  var t = function(key) { return key; };
  return { useLanguage: function() { return { lang: 'ko', t: t }; } };
});
jest.mock('../utils/api', function() { return { filterSets: jest.fn(), getThemes: jest.fn() }; });
jest.mock('../utils/staticCatalog', function() { return { getCatalogMetadata: jest.fn() }; });
jest.mock('../utils/translate', function() { return { getCachedTranslation: function() { return null; }, translateName: async function(name) { return name; } }; });
jest.mock('../components/ContentUpdateStatus', function() { return function() { return null; }; }, { virtual: true });
jest.mock('../components/SetCard', function() { return function(props) { return require('react').createElement('article', null, props.set.name); }; });

var year = new Date().getFullYear();
var row = function(id, name) { return { set_num: id, name: name, year: year, theme_id: 1, num_parts: 20 }; };
beforeEach(function() {
  jest.clearAllMocks();
  getCatalogMetadata.mockResolvedValue({ years: [year + 1, year, year - 1] });
  getThemes.mockResolvedValue({ results: [{ id: 1, name: 'Technic' }], next: null });
  global.IntersectionObserver = class { observe() {} disconnect() {} };
});

test('future catalog years are selectable without describing a release date', async function() {
  filterSets.mockImplementation(async function(options) { return { results: [row('1-1', options.minYear === String(year + 1) ? 'Future announced set' : 'Current catalog set')], count: 1, next: null }; });
  render(React.createElement(NewProductsPage));
  await screen.findByText('Current catalog set');
  fireEvent.click(await screen.findByRole('button', { name: String(year + 1) + 'yearSuffix newCatalogFuture' }));
  expect(await screen.findByText('Future announced set')).toBeInTheDocument();
  expect(filterSets).toHaveBeenLastCalledWith(expect.objectContaining({ minYear: String(year + 1), maxYear: String(year + 1) }));
});

test('a late response from an older year cannot overwrite the selected year', async function() {
  var oldResolve;
  filterSets.mockImplementation(function(options) {
    return options.minYear === String(year) ? new Promise(function(resolve) { oldResolve = resolve; }) : Promise.resolve({ results: [row('2-1', 'Selected year result')], count: 1, next: null });
  });
  render(React.createElement(NewProductsPage));
  fireEvent.click(await screen.findByRole('button', { name: String(year + 1) + 'yearSuffix newCatalogFuture' }));
  await screen.findByText('Selected year result');
  await act(async function() { oldResolve({ results: [row('1-1', 'Old year result')], count: 1, next: null }); });
  expect(screen.queryByText('Old year result')).not.toBeInTheDocument();
  expect(screen.getByText('Selected year result')).toBeInTheDocument();
});

test('manual pagination follows next metadata and removes repeated product rows', async function() {
  var secondResolve;
  filterSets.mockImplementation(function(options) { return options.page === 1
    ? Promise.resolve({ results: [row('1-1', 'First'), row('2-1', 'Second')], count: 3, next: 2 })
    : new Promise(function(resolve) { secondResolve = resolve; }); });
  render(React.createElement(NewProductsPage));
  await screen.findByText('First');
  var more = screen.getByRole('button', { name: 'loadMoreProducts' });
  fireEvent.click(more); fireEvent.click(more);
  await act(async function() { secondResolve({ results: [row('2-1', 'Second'), row('3-1', 'Third')], count: 3, next: null }); });
  await screen.findByText('Third');
  expect(screen.getAllByRole('article')).toHaveLength(3);
  expect(filterSets).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: 'loadMoreProducts' })).not.toBeInTheDocument();
});

test('a complete forty-row final page does not request an empty extra page', async function() {
  filterSets.mockResolvedValue({ results: Array.from({ length: 40 }, function(_, i) { return row(String(i) + '-1', 'Set ' + i); }), count: 40, next: null });
  render(React.createElement(NewProductsPage));
  await screen.findByText('Set 39');
  await waitFor(function() { expect(filterSets).toHaveBeenCalledTimes(1); });
  expect(screen.queryByRole('button', { name: 'loadMoreProducts' })).not.toBeInTheDocument();
});
