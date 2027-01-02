const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const express = require('express');
const session = require('express-session');

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_SESSION_SECRET = process.env.SESSION_SECRET;
const ORIGINAL_SQLITE_PATH = process.env.SQLITE_DATABASE_PATH;

const TEST_DB_PATH = path.join(os.tmpdir(), `campuscompass-mock-oauth-sec-${process.pid}.sqlite`);

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret';
process.env.SQLITE_DATABASE_PATH = TEST_DB_PATH;

const { sequelize } = require('../config/db');
const User = require('../models/User');
const authController = require('../controllers/authController');

const loadAuthRouterForEnv = nodeEnv => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;
  const authRoutePath = require.resolve('../routes/auth');
  delete require.cache[authRoutePath];
  const authRouter = require('../routes/auth');
  process.env.NODE_ENV = prevEnv;
  return authRouter;
};

const createTestApp = nodeEnv => {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use(session({
    secret: 'test-session-secret',
    resave: false,
    saveUninitialized: false
  }));
  app.use((req, res, next) => {
    res.locals.csrfToken = 'test-csrf-token';
    res.locals.isLoggedIn = Boolean(req.session.userId);
    res.locals.currentPath = req.path;
    res.locals.isMockOAuthEnabled = ['development', 'test'].includes(nodeEnv);
    next();
  });
  app.use('/', loadAuthRouterForEnv(nodeEnv));
  return app;
};

const startServer = async app => {
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`
  };
};

const stopServer = async server => {
  if (server) {
    await new Promise(resolve => server.close(resolve));
  }
};

const extractSessionCookie = response => {
  const setCookie = response.headers.get('set-cookie');
  return setCookie ? setCookie.split(';')[0] : '';
};

test.beforeEach(async () => {
  await sequelize.sync({ force: true });
});

test.after(async () => {
  await sequelize.close();

  if (fs.existsSync(TEST_DB_PATH)) {
    fs.unlinkSync(TEST_DB_PATH);
  }

  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  process.env.SESSION_SECRET = ORIGINAL_SESSION_SECRET;
  process.env.SQLITE_DATABASE_PATH = ORIGINAL_SQLITE_PATH;
});

test('mock OAuth initiation and callback work in development', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  const app = createTestApp('development');
  const { server, baseUrl } = await startServer(app);

  try {
    const getRes = await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' });
    assert.equal(getRes.status, 200);
    const html = await getRes.text();
    assert.match(html, /Google/);
    assert.match(html, /Mock OAuth interface/);

    const email = `dev.mock.${Date.now()}@gmail.com`;
    const postRes = await fetch(`${baseUrl}/auth/google`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: extractSessionCookie(getRes)
      },
      body: new URLSearchParams({ username: email })
    });

    assert.equal(postRes.status, 302);
    assert.equal(postRes.headers.get('location'), '/profile/setup');
    const createdUser = await User.findOne({ email: email.toLowerCase() });
    assert.ok(createdUser);
  } finally {
    await stopServer(server);
    process.env.NODE_ENV = prevEnv;
  }
});

test('mock OAuth routes are unavailable in production', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const app = createTestApp('production');
  const { server, baseUrl } = await startServer(app);

  try {
    const getRes = await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' });
    assert.equal(getRes.status, 404);

    const postRes = await fetch(`${baseUrl}/auth/google`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'existing@gmail.com' })
    });
    assert.equal(postRes.status, 404);
  } finally {
    await stopServer(server);
    process.env.NODE_ENV = prevEnv;
  }
});

test('direct mock controller invocation cannot authenticate in production', async () => {
  const existingEmail = 'victim@gmail.com';
  await User.create({
    email: existingEmail,
    password: 'strong-password-123',
    isProfileComplete: true
  });

  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';

  try {
    const makeRes = () => {
      const result = { statusCode: null, body: null, redirectedTo: null, rendered: null };
      return {
        result,
        status(code) {
          result.statusCode = code;
          return this;
        },
        send(payload) {
          result.body = payload;
          return this;
        },
        redirect(target) {
          result.redirectedTo = target;
          return this;
        },
        render(view, data) {
          result.rendered = { view, data };
          return this;
        }
      };
    };

    const getReq = { params: { platform: 'google' }, session: {} };
    const getRes = makeRes();
    authController.getMockOAuth(getReq, getRes);
    assert.equal(getRes.result.statusCode, 403);
    assert.equal(getReq.session.userId, undefined);
    assert.equal(getRes.result.rendered, null);

    const postReq = {
      params: { platform: 'google' },
      body: { username: existingEmail },
      session: {}
    };
    const postRes = makeRes();
    await authController.postMockOAuth(postReq, postRes);
    assert.equal(postRes.result.statusCode, 403);
    assert.equal(postReq.session.userId, undefined);
    assert.equal(postRes.result.redirectedTo, null);
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

test('existing account email works in development mock flow but is blocked in production', async () => {
  const existingEmail = 'student.account@gmail.com';
  await User.create({
    email: existingEmail,
    password: 'password123',
    isProfileComplete: true
  });

  const prevEnv = process.env.NODE_ENV;

  // Development: existing mock behaviour still signs into existing account
  process.env.NODE_ENV = 'development';
  const devApp = createTestApp('development');
  const dev = await startServer(devApp);
  try {
    const devRes = await fetch(`${dev.baseUrl}/auth/google`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: existingEmail })
    });
    assert.equal(devRes.status, 302);
    assert.equal(devRes.headers.get('location'), '/dashboard');
  } finally {
    await stopServer(dev.server);
  }

  // Production: route is unavailable
  process.env.NODE_ENV = 'production';
  const prodApp = createTestApp('production');
  const prod = await startServer(prodApp);
  try {
    const prodRes = await fetch(`${prod.baseUrl}/auth/google`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: existingEmail })
    });
    assert.equal(prodRes.status, 404);
  } finally {
    await stopServer(prod.server);
    process.env.NODE_ENV = prevEnv;
  }
});

test('normal email/password registration and login continue to work', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const app = createTestApp('production');
  const { server, baseUrl } = await startServer(app);

  try {
    const email = `normal.${Date.now()}@example.com`;
    const password = 'securePassword123';

    const registerRes = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        email,
        password,
        confirmPassword: password
      })
    });
    assert.equal(registerRes.status, 302);
    assert.equal(registerRes.headers.get('location'), '/login');
    const createdUser = await User.findOne({ email });
    assert.ok(createdUser);

    const duplicateRegisterRes = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        email,
        password,
        confirmPassword: password
      })
    });
    assert.equal(duplicateRegisterRes.status, registerRes.status);
    assert.equal(duplicateRegisterRes.headers.get('location'), registerRes.headers.get('location'));

    const confirmationRes = await fetch(`${baseUrl}/login`, {
      headers: { cookie: extractSessionCookie(registerRes) }
    });
    const confirmationHtml = await confirmationRes.text();
    assert.match(confirmationHtml, /If registration is available for this email, you can now sign in/);

    const duplicateConfirmationRes = await fetch(`${baseUrl}/login`, {
      headers: { cookie: extractSessionCookie(duplicateRegisterRes) }
    });
    assert.equal(await duplicateConfirmationRes.text(), confirmationHtml);

    const loginRes = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        email,
        password
      })
    });
    assert.equal(loginRes.status, 302);
    assert.equal(loginRes.headers.get('location'), '/profile/setup');
  } finally {
    await stopServer(server);
    process.env.NODE_ENV = prevEnv;
  }
});

test('all three mock OAuth routes work in development and test but return 404 in production', async () => {
  const prevEnv = process.env.NODE_ENV;
  const platforms = ['google', 'github', 'leetcode'];

  for (const env of ['development', 'test']) {
    process.env.NODE_ENV = env;
    const app = createTestApp(env);
    const { server, baseUrl } = await startServer(app);
    try {
      for (const platform of platforms) {
        const getRes = await fetch(`${baseUrl}/auth/${platform}`, { redirect: 'manual' });
        assert.equal(getRes.status, 200, `GET /auth/${platform} should work in ${env}`);
      }
    } finally {
      await stopServer(server);
    }
  }

  process.env.NODE_ENV = 'production';
  const prodApp = createTestApp('production');
  const { server, baseUrl } = await startServer(prodApp);
  try {
    for (const platform of platforms) {
      const getRes = await fetch(`${baseUrl}/auth/${platform}`, { redirect: 'manual' });
      assert.equal(getRes.status, 404, `GET /auth/${platform} should be 404 in production`);

      const postRes = await fetch(`${baseUrl}/auth/${platform}`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'tester' })
      });
      assert.equal(postRes.status, 404, `POST /auth/${platform} should be 404 in production`);
    }
  } finally {
    await stopServer(server);
    process.env.NODE_ENV = prevEnv;
  }
});

test('login and register render disabled Coming soon social buttons in production and active links in development', async () => {
  const prevEnv = process.env.NODE_ENV;

  process.env.NODE_ENV = 'production';
  const prodApp = createTestApp('production');
  const prod = await startServer(prodApp);
  try {
    for (const page of ['/login', '/register']) {
      const res = await fetch(`${prod.baseUrl}${page}`);
      assert.equal(res.status, 200);
      const html = await res.text();

      assert.doesNotMatch(html, /href="\/auth\/(github|google|leetcode)"/);
      assert.match(html, /data-tooltip="Coming soon"/);
      assert.match(html, /aria-label="GitHub login \(Coming soon\)"/);
      assert.match(html, /aria-label="Google login \(Coming soon\)"/);
      assert.match(html, /aria-label="LeetCode login \(Coming soon\)"/);
      assert.match(html, /btn-social-disabled" disabled aria-disabled="true"/);
      assert.match(html, /fa-lock social-lock-icon/);
    }
  } finally {
    await stopServer(prod.server);
  }

  process.env.NODE_ENV = 'development';
  const devApp = createTestApp('development');
  const dev = await startServer(devApp);
  try {
    for (const page of ['/login', '/register']) {
      const res = await fetch(`${dev.baseUrl}${page}`);
      assert.equal(res.status, 200);
      const html = await res.text();

      assert.match(html, /href="\/auth\/github"/);
      assert.match(html, /href="\/auth\/google"/);
      assert.match(html, /href="\/auth\/leetcode"/);
      assert.doesNotMatch(html, /btn-social-disabled/);
      assert.doesNotMatch(html, /fa-lock social-lock-icon/);
      assert.doesNotMatch(html, /data-tooltip="Coming soon"/);
    }
  } finally {
    await stopServer(dev.server);
    process.env.NODE_ENV = prevEnv;
  }
});
