#!/usr/bin/env node
/**
 * Proves the retired buylist answers with HTTP 308 before any database work.
 * Does not read or require DATABASE_URL.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EXPECTED_LOCATION = 'https://www.ibuy-games.com/';
const REQUEST_TIMEOUT_MS = 2500;

const CASES = [
  { method: 'GET', path: '/' },
  { method: 'GET', path: '/seller.html' },
  { method: 'GET', path: '/admin.html' },
  { method: 'GET', path: '/api/games' },
  { method: 'GET', path: '/api/games?includeInactive=true' },
  {
    method: 'POST',
    path: '/api/submissions',
    body: JSON.stringify({
      customerName: 'redirect-check',
      items: [{ gameId: 1, quantity: 1 }],
    }),
  },
  { method: 'PUT', path: '/api/admin/games/1' },
  { method: 'DELETE', path: '/api/admin/submissions/1' },
];

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exitCode = 1;
}

function assertCheck(condition, message) {
  if (!condition) {
    fail(message);
    return false;
  }
  console.log(`ok   ${message}`);
  return true;
}

function baseEnv(extra) {
  return {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || '',
    NODE_PATH: process.env.NODE_PATH || '',
    ...extra,
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function requestOnce({ port, method, requestPath, body }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: requestPath,
        method,
        headers,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            location: res.headers.location || '',
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`timed out after ${REQUEST_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function waitForServer(port) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get({ hostname: '127.0.0.1', port, path: '/', timeout: 500 }, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - started > 5000) {
          reject(new Error('server did not accept connections'));
          return;
        }
        setTimeout(attempt, 50);
      });
    };
    attempt();
  });
}

function startServer(port, extraEnv) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: baseEnv({ PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });
  return { child, getLogs: () => logs };
}

async function stopServer(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 1000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function verifyVercelConfig() {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const routes = Array.isArray(config.routes) ? config.routes : [];
  const redirects = Array.isArray(config.redirects) ? config.redirects : [];
  const catchAllRoute = routes.find((route) => route.src === '/(.*)');
  const catchAllRedirect = redirects.find((route) => route.source === '/(.*)');
  const routesToServer = routes.filter((route) => String(route.dest || '').includes('server.js'));

  assertCheck(Boolean(catchAllRoute), 'vercel.json has a catch-all route');
  assertCheck(catchAllRoute && catchAllRoute.status === 308, 'vercel.json catch-all route status is 308');
  assertCheck(
    catchAllRoute && catchAllRoute.headers && catchAllRoute.headers.Location === EXPECTED_LOCATION,
    `vercel.json route Location is ${EXPECTED_LOCATION}`
  );
  assertCheck(!catchAllRoute || !catchAllRoute.methods, 'vercel.json catch-all route matches every HTTP method');
  assertCheck(routesToServer.length === 0, 'vercel.json does not route requests to server.js');
  assertCheck(Boolean(catchAllRedirect), 'vercel.json has a catch-all redirect');
  assertCheck(
    catchAllRedirect && catchAllRedirect.destination === EXPECTED_LOCATION,
    `vercel.json redirect destination is ${EXPECTED_LOCATION}`
  );
  assertCheck(catchAllRedirect && catchAllRedirect.statusCode === 308, 'vercel.json redirect statusCode is 308');

  for (const scriptName of ['db-init-postgres.js', 'migrate-sqlite-to-postgres.js']) {
    assertCheck(fs.existsSync(path.join(ROOT, 'scripts', scriptName)), `archival script still present: scripts/${scriptName}`);
  }
}

function moduleLoadCheck() {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `process.env.VERCEL='1';
         delete process.env.DATABASE_URL;
         delete process.env.DB_PROVIDER;
         const app = require('./server.js');
         const loaded = Object.keys(require.cache).map((id) => id.split('node_modules/').pop());
         const usesPg = loaded.some((id) => id === 'pg/lib/index.js' || id.startsWith('pg/'));
         const usesSqlite = loaded.some((id) => id.includes('better-sqlite3'));
         if (typeof app !== 'function') {
           console.error('export is not an express app');
           process.exit(2);
         }
         if (usesPg || usesSqlite) {
           console.error('database driver loaded');
           process.exit(3);
         }
         console.log('database drivers not loaded');`,
      ],
      {
        cwd: ROOT,
        env: baseEnv({ VERCEL: '1' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function verifyHttp(label, extraEnv) {
  const port = await freePort();
  const { child, getLogs } = startServer(port, extraEnv);
  try {
    await waitForServer(port);
    for (const testCase of CASES) {
      const started = Date.now();
      const result = await requestOnce({
        port,
        method: testCase.method,
        requestPath: testCase.path,
        body: testCase.body,
      });
      const elapsed = Date.now() - started;
      const name = `${label} ${testCase.method} ${testCase.path}`;
      assertCheck(result.status === 308, `${name} -> 308 (got ${result.status})`);
      assertCheck(
        result.location === EXPECTED_LOCATION,
        `${name} Location is ${EXPECTED_LOCATION} (got ${result.location || '(missing)'})`
      );
      assertCheck(elapsed < REQUEST_TIMEOUT_MS, `${name} responded in ${elapsed}ms`);
    }
  } catch (error) {
    fail(`${label} ${error.message}`);
    const logs = getLogs().trim();
    if (logs) console.error(logs);
  } finally {
    await stopServer(child);
  }
}

async function main() {
  verifyVercelConfig();
  const loaded = await moduleLoadCheck();
  assertCheck(
    loaded.code === 0,
    `server boots without DATABASE_URL and does not load pg or better-sqlite3${
      loaded.code === 0 ? '' : ` (exit ${loaded.code}: ${(loaded.stderr || loaded.stdout).trim()})`
    }`
  );
  await verifyHttp('no-database-env', {});
  await verifyHttp('database-url-set-but-unused', {
    DB_PROVIDER: 'postgres',
    DATABASE_URL: 'postgres://retired:retired@203.0.113.1:5432/retired',
    PGSSLMODE: 'require',
  });

  if (process.exitCode) {
    console.error('Retirement redirect verification failed.');
    process.exit(process.exitCode);
  }
  console.log('Retirement redirect verification passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
