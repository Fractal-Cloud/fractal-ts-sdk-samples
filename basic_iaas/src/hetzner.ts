// Bridge shim: the current evergreen tier3-sdk-ts.yml runs build/src/<provider>.js
// and picks the provider by file name, so this file forces its own provider.
// Remove it once evergreen's E1 to E3 change (run build/src/index.js with
// PROVIDER) lands.
// require, not import: an import is hoisted above the assignment.
process.env['PROVIDER'] = 'hetzner';
require('./index');
