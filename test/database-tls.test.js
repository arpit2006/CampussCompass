const assert = require('node:assert/strict');
const test = require('node:test');

const previousDatabaseUrl = process.env.DATABASE_URL;
const previousDatabaseSslCa = process.env.DATABASE_SSL_CA;
process.env.DATABASE_URL = 'postgres://user:password@localhost:5432/campusscompass';
process.env.DATABASE_SSL_CA = '-----BEGIN CERTIFICATE-----\\nexample\\n-----END CERTIFICATE-----';

const { sequelize, createPostgresSslOptions } = require('../config/db');

if (previousDatabaseUrl === undefined) {
  delete process.env.DATABASE_URL;
} else {
  process.env.DATABASE_URL = previousDatabaseUrl;
}

if (previousDatabaseSslCa === undefined) {
  delete process.env.DATABASE_SSL_CA;
} else {
  process.env.DATABASE_SSL_CA = previousDatabaseSslCa;
}

test('PostgreSQL connections configure verified TLS with the configured CA', () => {
  assert.deepEqual(sequelize.options.dialectOptions.ssl, {
    require: true,
    rejectUnauthorized: true,
    ca: '-----BEGIN CERTIFICATE-----\nexample\n-----END CERTIFICATE-----'
  });
});

test('PostgreSQL TLS always validates the server certificate', () => {
  assert.deepEqual(createPostgresSslOptions(), {
    require: true,
    rejectUnauthorized: true
  });
});

test('PostgreSQL TLS accepts a configured CA certificate', () => {
  const sslOptions = createPostgresSslOptions('-----BEGIN CERTIFICATE-----\\nexample\\n-----END CERTIFICATE-----');

  assert.equal(sslOptions.rejectUnauthorized, true);
  assert.equal(sslOptions.ca, '-----BEGIN CERTIFICATE-----\nexample\n-----END CERTIFICATE-----');
});
