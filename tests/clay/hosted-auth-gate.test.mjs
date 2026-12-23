// Exercises the generated hosted HTML and real bootstrap with synthetic auth;
// no live provider, account data, external network, or personal storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const repo = resolve(import.meta.dirname, '../..');
const origin = 'http://clay.test';
const authBase = 'https://auth.example.test/clay/auth';
const identity = 'test-user-clay-auth';

async function makeHostedHTML() {
  const folder = await mkdtemp(join(tmpdir(), 'clay-hosted-'));
  try {
    await mkdir(join(folder, 'apps/clay-web/scripts'), { recursive: true });
    for (const path of ['apps/clay.html', 'apps/clay-web/scripts/build.mjs']) {
      await copyFile(join(repo, path), join(folder, path));
    }
    execFileSync(process.execPath, [join(folder, 'apps/clay-web/scripts/build.mjs')]);
    const generated = await readFile(join(folder, 'apps/clay-web/index.html'), 'utf8');
    return generated.replace('</head>', '<script type="importmap">{"imports":{"@neon/auth":"/mock-auth.js"}}</script></head>');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test('hosted auth gate shows usable sign-in and error states, then reveals only a ready signed-in workspace', async () => {
  const html = await makeHostedHTML();
  const browser = await chromium.launch();
  try {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
      for (const scenario of ['signed-out', 'error', 'signed-in']) {
        const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
        try {
          const page = await context.newPage();
          await page.addInitScript(({ scenario, authBase, identity }) => {
            const originalFetch = window.fetch.bind(window);
            const session = { session: { id: 'synthetic-session' }, user: { id: identity } };
            const jwt = 'eyJhbGciOiJFZERTQSJ9.' + btoa(JSON.stringify({ sub: identity })).replace(/=+$/, '') + '.test_signature';
            const json = (data, status = 200, headers = {}) =>
              new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
            window.__clayProbe = { scenario, reads: 0, providerReads: 0, loaded: false };
            window.fetch = async (url, options = {}) => {
              if (url === '/api/clay/config') return scenario === 'error'
                ? json({}, 503) : json({ authBaseUrl: authBase });
              if (url === authBase + '/get-session') {
                window.__clayProbe.providerReads += 1;
                if (sessionStorage.getItem('clay-test-signed-out') === 'yes') return json(null);
                if (options.credentials !== 'include' || options.cache !== 'no-store') return json({}, 401);
                return json(session, 200, { 'set-auth-jwt': jwt });
              }
              if (url === '/api/clay/sync/products') {
                const key = 'clay-test-sync-attempts';
                sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) || 0) + 1));
                if (sessionStorage.getItem('clay-test-signed-out') === 'yes') return json({}, 401);
                if (options.headers.authorization !== 'Bearer ' + jwt) return json({}, 401);
                window.__clayProbe.reads += 1;
                return json({ collection: 'products', generation: 1, revision: 0, records: [] });
              }
              return originalFetch(url, options);
            };
          }, { scenario, authBase, identity });
          await context.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) return route.abort();
            const path = url.pathname;
            if (path === '/') return route.fulfill({ contentType: 'text/html', body: html });
            if (path === '/mock-auth.js') return route.fulfill({ contentType: 'text/javascript', body: `
              export function createAuthClient() {
                return {
                  getSession: async () => ({ data: window.__clayProbe.scenario === 'signed-in'
                    && sessionStorage.getItem('clay-test-signed-out') !== 'yes'
                    ? { session: { id: 'synthetic-session' }, user: { id: '${identity}' } } : null }),
                  signIn: { magicLink: async () => ({ data: { sent: true } }) },
                  signOut: async () => {
                    const key = 'clay-test-signout-attempts';
                    const attempts = Number(sessionStorage.getItem(key) || 0) + 1;
                    sessionStorage.setItem(key, String(attempts));
                    if (attempts === 1) return { error: new Error('Synthetic sign-out failure') };
                    sessionStorage.setItem('clay-test-signed-out', 'yes');
                    return { data: { success: true } };
                  }
                };
              }` });
            if (path === '/src/clay-app.js') return route.fulfill({ contentType: 'text/javascript', body: `
              const db = await window.claude.use('db');
              await db.collection('data/users/test-user-clay-auth').doc('clay-products').get();
              window.__clayProbe.loaded = true;` });
            if (path === '/src/main.js' || /^\/clay-sync\/[a-z-]+\.js$/.test(path)) {
              const file = path === '/src/main.js' ? 'apps/clay-web/src/main.js' : 'apps' + path;
              return route.fulfill({ contentType: 'text/javascript', body: await readFile(join(repo, file), 'utf8') });
            }
            return route.abort();
          });
          await page.goto(origin);
          if (scenario === 'signed-in') {
            await page.waitForSelector('#app:not([hidden])');
            assert.equal(await page.locator('#clay-auth-root').count(), 0);
            assert.equal(await page.locator('#app').evaluate(el => el.inert), false);
            assert.equal(await page.getByRole('button', { name: 'Sign out of Clay' }).isVisible(), true);
            assert.deepEqual(await page.evaluate(() => window.__clayProbe), {
              scenario, reads: 1, providerReads: 1, loaded: true
            });

            const signOut = page.getByRole('button', { name: 'Sign out of Clay' });

            for (const size of [
              { width: 390, height: 844 },
              { width: 844, height: 390 },
              { width: 768, height: 1024 },
              { width: 1280, height: 900 },
              viewport
            ]) {
              await page.setViewportSize(size);
              assert.equal(await page.locator('[aria-label="Sign out of Clay"]').count(), 1);
              assert.equal(await signOut.isVisible(), true);
              await signOut.click({ trial: true });
            }

            const failure = page.waitForEvent('dialog', { timeout: 10000 }).then(async dialog => {
              const message = dialog.message();
              await dialog.accept();
              return message;
            });

            const [message] = await Promise.all([failure, signOut.click()]);
            assert.equal(message, 'Synthetic sign-out failure');
            assert.equal(await signOut.isEnabled(), true);
            assert.equal(await page.locator('#app').isVisible(), true);

            const attemptsBefore = await page.evaluate(() =>
              sessionStorage.getItem('clay-test-sync-attempts'));

            await signOut.click();

            const assertSignedOut = async () => {
              await page.waitForSelector('#clay-auth-root form');
              assert.equal(await page.locator('#app').evaluate(el =>
                el.hidden && el.inert && getComputedStyle(el).display === 'none'), true);
              assert.equal(await page.locator('[aria-label="Sign out of Clay"]').count(), 0);
              assert.deepEqual(await page.evaluate(() => window.__clayProbe), {
                scenario, reads: 0, providerReads: 0, loaded: false
              });
              assert.equal(await page.evaluate(() =>
                sessionStorage.getItem('clay-test-sync-attempts')), attemptsBefore);
              assert.equal(await page.evaluate(() =>
                sessionStorage.getItem('clay-test-signout-attempts')), '2');
            };

            await assertSignedOut();
            await page.reload();
            await assertSignedOut();
          } else {
            const state = scenario === 'signed-out' ? '#clay-auth-root form' : '#clay-auth-root [role=alert]';
            await page.waitForSelector(state);
            const box = await page.locator(state).boundingBox();
            assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height);
            assert.equal(await page.locator('#app').evaluate(el => el.hidden && el.inert && getComputedStyle(el).display === 'none'), true);
            assert.deepEqual(await page.evaluate(() => window.__clayProbe), {
              scenario, reads: 0, providerReads: 0, loaded: false
            });
          }
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
});
