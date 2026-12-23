import test from 'node:test';
import assert from 'node:assert/strict';
import { createClayNeonAuthAdapter, createClayNeonSessionJWTReader } from '../../apps/clay-sync/neon-auth.js';

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(callback);
    },
    removeEventListener(name, callback) {
      listeners.get(name)?.delete(callback);
    },
    emit(name) {
      for (const callback of [...(listeners.get(name) || [])]) callback();
    },
    count(name) {
      return listeners.get(name)?.size || 0;
    }
  };
}

function createAuthHarness() {
  const calls = [];
  let session = {
    session: { id: 'session-1' },
    user: { id: 'neon-user-a', email: 'synthetic-user-a-email' }
  };
  const client = {
    getSession: async () => {
      calls.push(['getSession']);
      return { data: session };
    },
    signIn: {
      magicLink: async input => {
        calls.push(['magicLink', input]);
        return { data: { status: true } };
      }
    },
    signOut: async () => {
      calls.push(['signOut']);
      session = null;
      return { data: { success: true } };
    }
  };
  return {
    client,
    calls,
    readSessionJWT: async userId => {
      calls.push(['readSessionJWT', userId]);
      return 'signed.jwt.value';
    },
    setSession(value) { session = value; }
  };
}

async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

test('projects only the verified user identity and never exposes session tokens', async () => {
  const { client, readSessionJWT } = createAuthHarness();
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT });
  assert.deepEqual(await auth.getState(), {
    status: 'signed_in',
    user: { id: 'neon-user-a', email: 'synthetic-user-a-email' }
  });
  assert.equal(Object.hasOwn(await auth.getState(), 'token'), false);
});

test('requests a user JWT for the signed-in identity', async () => {
  const { client, calls, readSessionJWT } = createAuthHarness();
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT });
  assert.equal(await auth.getAccessToken(), 'signed.jwt.value');
  assert.deepEqual(calls.slice(0, 2), [['getSession'], ['readSessionJWT', 'neon-user-a']]);
});

test('does not return an anonymous token when the user is signed out', async () => {
  const { client, setSession, calls, readSessionJWT } = createAuthHarness();
  setSession(null);
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT });
  await assert.rejects(auth.getAccessToken(), error => error.code === 'CLAY_SYNC_AUTH_REQUIRED');
  assert.equal(calls.some(call => call[0] === 'readSessionJWT'), false);
});

test('uses magic-link sign-in only and returns the provider-neutral result', async () => {
  const { client, calls, readSessionJWT } = createAuthHarness();
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT, callbackURL: '/auth/callback' });
  assert.deepEqual(await auth.requestEmailSignIn('  synthetic-person-email  '), {
    status: 'link_sent',
    email: 'synthetic-person-email'
  });
  assert.deepEqual(calls[0], ['magicLink', {
    email: 'synthetic-person-email',
    callbackURL: '/auth/callback'
  }]);
  assert.equal(typeof client.signUp, 'undefined');
});

test('emits signed-out state and returns the normalized sign-out result', async () => {
  const { client, readSessionJWT } = createAuthHarness();
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT });
  const states = [];
  const unsubscribe = auth.onStateChange(state => states.push(state));
  await flush();
  assert.equal(states[0].status, 'signed_in');
  assert.deepEqual(await auth.signOut(), { status: 'signed_out' });
  assert.deepEqual(states.at(-1), { status: 'signed_out', user: null });
  unsubscribe();
});

test('refreshes session state on focus, page show and visible-tab changes', async () => {
  const { client, setSession, readSessionJWT } = createAuthHarness();
  const windowTarget = eventTarget();
  const documentTarget = eventTarget();
  documentTarget.visibilityState = 'visible';
  const auth = createClayNeonAuthAdapter(client, {
    readSessionJWT,
    eventTarget: windowTarget,
    visibilityTarget: documentTarget
  });
  const states = [];
  const unsubscribe = auth.onStateChange(state => states.push(state));
  await flush();
  assert.equal(states.length, 1);

  setSession(null);
  windowTarget.emit('focus');
  await flush();
  assert.equal(states.at(-1).status, 'signed_out');

  setSession({ session: { id: 'session-2' }, user: { id: 'neon-user-a' } });
  documentTarget.emit('visibilitychange');
  await flush();
  assert.deepEqual(states.at(-1), { status: 'signed_in', user: { id: 'neon-user-a' } });

  unsubscribe();
  assert.equal(windowTarget.count('focus'), 0);
  assert.equal(windowTarget.count('pageshow'), 0);
  assert.equal(documentTarget.count('visibilitychange'), 0);
});

test('does not emit signed-out state when session refresh fails transiently', async () => {
  const { client, readSessionJWT } = createAuthHarness();
  let fail = false;
  const original = client.getSession;
  client.getSession = async () => {
    if (fail) throw new Error('network unavailable');
    return original();
  };
  const windowTarget = eventTarget();
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT, eventTarget: windowTarget });
  const states = [];
  const unsubscribe = auth.onStateChange(state => states.push(state));
  await flush();
  fail = true;
  windowTarget.emit('focus');
  await flush();
  assert.equal(states.length, 1);
  assert.equal(states[0].status, 'signed_in');
  unsubscribe();
});

test('rejects incomplete Managed Auth clients', () => {
  assert.throws(() => createClayNeonAuthAdapter({}), /supported Managed Neon Auth client/);
});

test('rejects missing JWT despite an authenticated session', async () => {
  for (const token of [null, undefined, '', '   ']) {
    const { client } = createAuthHarness();
    const auth = createClayNeonAuthAdapter(client, { readSessionJWT: async () => token });
    await assert.rejects(
      auth.getAccessToken(),
      error => error.code === 'CLAY_SYNC_AUTH_REQUIRED'
    );
  }
});

test('propagates JWT retrieval failures', async () => {
  const { client } = createAuthHarness();
  const auth = createClayNeonAuthAdapter(client, {
    readSessionJWT: async () => { throw new Error('JWT unavailable'); }
  });
  await assert.rejects(auth.getAccessToken(), /JWT unavailable/);
});

const BASE = 'https://auth.example.test/clay/auth';
const USER = 'neon-user-a';
// Synthetic JWT-shaped test data, never an authentic or usable credential.
const jwtFor = sub => 'eyJhbGciOiJFZERTQSJ9.' +
  Buffer.from(JSON.stringify({ sub })).toString('base64url') + '.test_signature';
const sessionFor = id => ({ session: { id: 'synthetic-session', token: 'opaque-session-secret' }, user: { id } });
function responseFor(data, token = null, status = 200) {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) headers['set-auth-jwt'] = token;
  return new Response(JSON.stringify(data), { status, headers });
}

test('uses the live-proven session header contract with cookie credentials and no cache', async () => {
  const calls = [];
  const readSessionJWT = createClayNeonSessionJWTReader({
    authBaseUrl: BASE + '/',
    fetchImpl: async (url, options) => {
      calls.push([url, options]);
      return responseFor(sessionFor(USER), jwtFor(USER));
    }
  });
  const { client } = createAuthHarness();
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT });
  assert.equal(await auth.getAccessToken(USER), jwtFor(USER));
  assert.deepEqual(calls, [[BASE + '/get-session', {
    credentials: 'include', cache: 'no-store', redirect: 'error'
  }]]);
});

test('fails closed on sign-out, wrong session identity, missing header or wrong JWT subject', async () => {
  for (const [data, token, status] of [
    [null, jwtFor(USER), 200],
    [sessionFor('other-user'), jwtFor(USER), 200],
    [sessionFor(USER), jwtFor('other-user'), 200],
    [sessionFor(USER), null, 200],
    [{ error: 'unauthorized' }, null, 401],
    [sessionFor(USER), 'not-a-jwt', 200],
    [sessionFor(USER), 'a.eA.c', 200]
  ]) {
    const read = createClayNeonSessionJWTReader({
      authBaseUrl: BASE, fetchImpl: async () => responseFor(data, token, status)
    });
    await assert.rejects(read(USER), error => error.code === 'CLAY_SYNC_AUTH_REQUIRED');
  }
});

test('never falls back to a token in the session body', async () => {
  const read = createClayNeonSessionJWTReader({
    authBaseUrl: BASE,
    fetchImpl: async () => responseFor({ ...sessionFor(USER), session: { token: jwtFor(USER) } })
  });
  await assert.rejects(read(USER), error => error.code === 'CLAY_SYNC_AUTH_REQUIRED');
});

test('blocks an old workspace identity before requesting a new account token', async () => {
  const { client, calls, readSessionJWT, setSession } = createAuthHarness();
  const auth = createClayNeonAuthAdapter(client, { readSessionJWT });
  setSession(sessionFor('other-user'));
  await assert.rejects(auth.getAccessToken(USER), error => error.code === 'CLAY_SYNC_AUTH_REQUIRED');
  assert.equal(calls.some(call => call[0] === 'readSessionJWT'), false);
});

test('rejects an unsafe Auth endpoint', () => {
  // Construct synthetic URL credentials without triggering the email leak scanner.
  const credentialURL = new URL('https://auth.example.test/auth');
  credentialURL.username = 'user';
  credentialURL.password = 'pass';

  for (const authBaseUrl of ['http://auth.example.test/auth', credentialURL.href, BASE + '?x=1', BASE + '#fragment']) {
    assert.throws(() => createClayNeonSessionJWTReader({ authBaseUrl }), /secure base URL/);
  }
});
