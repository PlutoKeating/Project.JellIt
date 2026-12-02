import { CausallyError, createClient, readIdToken } from './causally-id/client.mjs';

const issuer = 'https://id.causally.xyz';
const clientId = 'jellit-web';
const pendingKey = 'jellit.app.pkce';
export const readScope = 'jellit.items.read';
export const writeScope = 'jellit.items.write';
export type Session = { access: string; idToken: string; scopes: string[]; expires: number };

function issuerUrl(value: string) {
  const url = new URL(value);
  if (url.origin !== issuer) throw new Error('issuer endpoint mismatch');
  return url.href;
}

function client() {
  if (!['https://jellit.plutokeating.beer', 'http://localhost:5173'].includes(location.origin)) {
    throw new Error('unregistered origin');
  }
  return createClient({ issuer, clientId, redirectUri: location.origin + '/app/auth',
    fetch: (input, init) => fetch(issuerUrl(String(input)), { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }),
  });
}

export async function login(readOnly: boolean) {
  const scope = ['openid', readScope, ...(readOnly ? [] : [writeScope])].join(' ');
  const { url, state, nonce, codeVerifier } = await client().authorizationRequest({ scope });
  sessionStorage.setItem(pendingKey, JSON.stringify({ state, nonce, codeVerifier, scope, started: Date.now() }));
  location.assign(issuerUrl(url));
}

export async function callback(): Promise<Session | null> {
  const params = new URLSearchParams(location.search);
  history.replaceState(history.state, '', '/app');
  const saved = sessionStorage.getItem(pendingKey);
  sessionStorage.removeItem(pendingKey);
  if (!params.has('code') && !params.has('error') && !params.has('state')) return null;
  const p = JSON.parse(saved || 'null');
  if (!p || !p.state || p.state !== params.get('state') || !(Date.now() - p.started < 600000)) throw new Error('invalid transaction');
  const oidc = client();
  const { code, state } = oidc.parseCallback(params);
  const tokens = await oidc.exchangeCode({ code, state, expectedState: p.state, codeVerifier: p.codeVerifier });
  if (!tokens.id_token || !tokens.access_token || tokens.token_type?.toLowerCase() !== 'bearer' || !(tokens.expires_in > 0)) throw new Error('invalid token response');
  readIdToken(tokens.id_token, { issuer, clientId, nonce: p.nonce });
  // Worker verifies this JWT. Here we only narrow the UI to its explicit grants,
  // intersected with the requested scope and the token response (if supplied).
  const part = tokens.access_token.split('.')[1];
  const claims = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
  const grants = Array.isArray(claims.scp) ? claims.scp : String(claims.scope || '').split(' ');
  const scopes = (p.scope as string).split(' ').filter(s => grants.includes(s) && (tokens.scope === undefined || tokens.scope.split(' ').includes(s)));
  return { access: tokens.access_token, idToken: tokens.id_token, scopes, expires: Date.now() + tokens.expires_in * 1000 };
}

export function loginMessage(e: unknown) {
  return e instanceof CausallyError && e.code === 'access_denied' ? '你取消了授权。' : '登录未完成。请从已登记的入口重新登录，也可以选择只读登录。';
}

export async function logout(session: Session) {
  const oidc = client();
  await oidc.revoke(session.access, 'access_token');
  location.assign(issuerUrl(await oidc.logoutUrl({ idTokenHint: session.idToken, postLogoutRedirectUri: oidc.redirectUri })));
}
