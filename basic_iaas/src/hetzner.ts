// Bridge shim, no longer needed: evergreen tier3-sdk-ts.yml now reads
// fractalSample.providers and runs build/src/index.js with PROVIDER. This file
// forces its own provider and goes in a later cleanup, together with the
// shim rule in scripts/check-structure.cjs.
// require, not import: an import is hoisted above the assignment.
process.env['PROVIDER'] = 'hetzner';
require('./index');
