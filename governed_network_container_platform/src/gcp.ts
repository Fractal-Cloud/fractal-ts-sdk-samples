// Bridge shim: the current evergreen tier3-sdk-ts.yml runs build/src/<provider>.js.
// Remove this file once evergreen's E1 to E3 change (run build/src/index.js) lands.
// It forces its own provider first, so build/src/gcp.js can only ever run gcp.
process.env['PROVIDER'] = 'gcp';
require('./index');
