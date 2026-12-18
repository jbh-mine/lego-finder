#!/usr/bin/env node
// Retired: a funding date cannot prove retail release, a LEGO set number, or price.
const message = 'Date-based BDP promotion is disabled. Run node scripts/fetch-funding.js --apply to refresh official funding announcements. A catalog SKU and sourced price are required before adding a released product.';
console.log(message);
if (process.argv.includes('--apply')) process.exitCode = 1;
