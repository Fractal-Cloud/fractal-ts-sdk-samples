// A local stand-in for the Fractal Cloud API that answers EVERY request with
// 403. The body deliberately quotes back the Authorization header and the
// request body (which carries the client credentials), the way a misbehaving
// server could, so a test can prove the sample's failure output carries none
// of it.
'use strict';
const http = require('node:http');

function start() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        res.writeHead(403, {'content-type': 'application/json'});
        res.end(
          JSON.stringify({
            reasonCode: 'Forbidden',
            message: 'forbidden',
            echoedAuthorization: req.headers['authorization'] ?? null,
            echoedBody: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({server, url: `http://127.0.0.1:${server.address().port}`}),
    );
  });
}

module.exports = {start};
