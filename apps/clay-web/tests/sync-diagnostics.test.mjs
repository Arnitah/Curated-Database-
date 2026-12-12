import test from 'node:test';
import assert from 'node:assert/strict';
import { createClayPagesRecordsAdapter } from '../../clay-sync/pages-records.js';
import { createClayLegacyDocumentBridge } from '../../clay-sync/legacy-document-bridge.js';

const emptyProducts = {
  collection: 'products',
  generation: 1,
  revision: 0,
  records: []
};

test('authenticated initial bridge read obtains a token and performs GET only', async () => {
  const diagnostics = [];
  const requests = [];
  const records = createClayPagesRecordsAdapter({
    baseUrl: '/api/clay/sync',
    async getAccessToken() { return 'test-only-jwt'; },
    onDiagnostic(event) { diagnostics.push(event); },
    async fetchImpl(url, init) {
      requests.push({ url, method: init.method, authorization: init.headers.authorization });
      return new Response(JSON.stringify(emptyProducts), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const bridge = createClayLegacyDocumentBridge(records, {
    userId: 'user-test',
    pollIntervalMs: 0,
    onDiagnostic(event) { diagnostics.push(event); }
  });

  const snapshot = await bridge.collection('data/users/user-test').doc('clay-products').get();
  assert.equal(snapshot.exists, false);
  assert.equal(snapshot.generation, 1);
  assert.deepEqual(requests.map(({ url, method }) => ({ url, method })), [
    { url: '/api/clay/sync/products', method: 'GET' }
  ]);
  assert.equal(requests[0].authorization, 'Bearer test-only-jwt');
  assert.ok(diagnostics.some(event => event.phase === 'token_ready'));
  assert.ok(diagnostics.some(event => event.phase === 'request_succeeded' && event.status === 200));
  assert.ok(diagnostics.some(event => event.phase === 'snapshot_read_succeeded'));
  bridge.dispose();
});

test('initial read reports a safe 401 diagnostic and performs no mutation', async () => {
  const diagnostics = [];
  const requests = [];
  const records = createClayPagesRecordsAdapter({
    async getAccessToken() { return 'test-only-jwt'; },
    onDiagnostic(event) { diagnostics.push(event); },
    async fetchImpl(url, init) {
      requests.push({ url, method: init.method });
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const bridge = createClayLegacyDocumentBridge(records, {
    userId: 'user-test',
    pollIntervalMs: 0,
    onDiagnostic(event) { diagnostics.push(event); }
  });

  await assert.rejects(
    bridge.collection('data/users/user-test').doc('clay-products').get(),
    error => error.code === 'CLAY_SYNC_AUTH_REQUIRED' && error.status === 401
  );
  assert.deepEqual(requests.map(({ url, method }) => ({ url, method })), [
    { url: '/api/clay/sync/products', method: 'GET' }
  ]);
  assert.ok(diagnostics.some(event => event.phase === 'response_rejected' && event.status === 401));
  assert.ok(diagnostics.some(event => event.phase === 'snapshot_read_failed' && event.code === 'CLAY_SYNC_AUTH_REQUIRED'));
  assert.ok(diagnostics.every(event => !Object.hasOwn(event, 'token') && !Object.hasOwn(event, 'authorization')));
  bridge.dispose();
});
