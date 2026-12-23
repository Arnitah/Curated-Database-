import { createAuthClient } from '@neon/auth';
import { bootstrapClayStandalone } from '../../clay-sync/standalone-bootstrap.js';
import { createClayNeonSessionJWTReader } from '../../clay-sync/neon-auth.js';

const root = document.getElementById('clay-auth-root');
const workspace = document.getElementById('app');

function showMessage(message, isError = false) {
  const node = root.querySelector('[data-message]');
  if (node) {
    node.textContent = message;
    node.style.color = isError ? '#9b2c1c' : 'inherit';
  }
}

function installSignOutControl(auth) {
  const host = document.querySelector('.topbar') || document.querySelector('.side-foot') || document.body;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Sign out';
  button.setAttribute('aria-label', 'Sign out of Clay');
  button.style.cssText = 'min-height:40px;padding:8px 14px;border:1px solid var(--line,#e2d7c6);border-radius:999px;background:var(--surface,#fbf8f2);color:var(--muted,#6b5b4d);font:600 13px system-ui,sans-serif;cursor:pointer';
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Signing out…';
    try {
      await auth.signOut();
      window.location.reload();
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Sign out';
      window.alert(error?.message || 'Sign out could not be completed.');
    }
  });
  host.append(button);
}

function renderSignIn() {
  root.innerHTML = `
    <section style="width:min(100%,420px);padding:32px;border-radius:24px;background:var(--surface,#fbf8f2);border:1px solid var(--line,#e2d7c6);box-shadow:0 12px 40px #2b211a12">
      <p style="letter-spacing:.12em;text-transform:uppercase;font-size:12px;color:var(--accent,#94482b);font-weight:700">Clay · Your personal care space</p>
      <h1 style="font:500 38px/1.1 Georgia,serif;margin:14px 0">Welcome back</h1>
      <p style="margin:0 0 24px;color:var(--muted,#6b5b4d)">Enter your email and we’ll send you a secure sign-in link. Clay accounts are invitation-only for now.</p>
      <form data-sign-in>
        <label for="clay-email" style="display:block;font-weight:600;margin-bottom:8px">Email address</label>
        <input id="clay-email" name="email" type="email" autocomplete="email" required style="width:100%;padding:14px;border:1px solid var(--line,#e2d7c6);border-radius:12px;font:inherit;background:transparent;color:inherit">
        <button type="submit" style="width:100%;margin-top:16px;padding:14px;border:0;border-radius:999px;background:var(--accent,#94482b);color:white;font:inherit;font-weight:700">Email me a sign-in link</button>
      </form>
      <p data-message role="status" aria-live="polite" style="min-height:24px;margin-top:16px"></p>
      <p style="font-size:12px;color:var(--muted,#6b5b4d)">New account creation is disabled. If you need access, contact the Clay workspace owner.</p>
    </section>`;
}

async function start() {
  try {
    const configResponse = await fetch('/api/clay/config', { cache: 'no-store' });
    if (!configResponse.ok) throw new Error('Clay sign-in is not configured for this environment yet.');
    const config = await configResponse.json();
    const authClient = createAuthClient(config.authBaseUrl, { allowAnonymous: false });
    const fetchImpl = window.fetch.bind(window);
    const result = await bootstrapClayStandalone({
      authClient,
      readSessionJWT: createClayNeonSessionJWTReader({ authBaseUrl: config.authBaseUrl, fetchImpl }),
      storage: window.localStorage,
      fetchImpl,
      hostGlobal: window,
      callbackURL: window.location.origin + window.location.pathname,
      onDiagnostic: event => console.info('[Clay sync diagnostic]', event),
      loadApp: async () => {
        await import('./clay-app.js');
      }
    });

    if (result.status === 'ready') {
      installSignOutControl(result.auth);
      workspace.removeAttribute('inert');
      workspace.hidden = false;
      root.remove();
    }

    if (result.status === 'signed_out') {
      renderSignIn();
      root.querySelector('[data-sign-in]').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const submit = root.querySelector('button[type="submit"]');
        submit.disabled = true;
        showMessage('Sending your secure sign-in link…');
        try {
          const email = new FormData(form).get('email');
          await result.requestEmailSignIn(email);
          showMessage('If this email belongs to an existing Clay account, a sign-in link is on its way.');
          form.reset();
        } catch (error) {
          showMessage(error?.message || 'We could not send the link. Please try again.', true);
        } finally {
          submit.disabled = false;
        }
      });
    }
  } catch (error) {
    root.innerHTML = `<section style="max-width:460px;padding:28px;border-radius:20px;background:var(--surface,#fbf8f2)"><h1 style="font:500 30px Georgia,serif">Clay is not ready here yet</h1><p style="margin-top:12px" role="alert"></p></section>`;
    root.querySelector('[role="alert"]').textContent = error?.message || 'Please try again later.';
  }
}

void start();
