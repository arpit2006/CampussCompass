const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'campus-compass-static-test-secret';
process.env.DATABASE_URL = '';
process.env.VERCEL = '';
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campuscompass-static-'));
process.env.SQLITE_DATABASE_PATH = path.join(tempDir, 'static-assets.sqlite');

const { sequelize } = require('../config/db');
let databaseConnectionAttempts = 0;
require('../config/db').connectDB = async () => {
  databaseConnectionAttempts += 1;
  throw new Error('Database is unavailable');
};

const app = require('../app');

const request = (baseUrl, pathname) => new Promise((resolve, reject) => {
  const req = http.get(`${baseUrl}${pathname}`, (res) => {
    res.resume();
    res.on('end', () => {
      resolve({
        statusCode: res.statusCode,
        cacheControl: res.headers['cache-control']
      });
    });
  });

  req.on('error', reject);
});

test('serves static assets without the database and sets a cache duration', async (t) => {
  const server = http.createServer(app);

  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    await sequelize.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const pathname of ['/css/style.css', '/js/main.js']) {
    const response = await request(baseUrl, pathname);

    assert.strictEqual(response.statusCode, 200, `${pathname} should respond with 200`);
    assert.match(response.cacheControl, /max-age=86400/);
  }

  assert.strictEqual(databaseConnectionAttempts, 0, 'static requests should not connect to the database');
});
