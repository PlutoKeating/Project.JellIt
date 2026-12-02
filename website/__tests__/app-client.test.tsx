// @vitest-environment-options { "url": "http://localhost:5173/app/auth" }
import { StrictMode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../src/App';
import { LangProvider } from '../src/i18n';

const issuer = 'https://id.causally.xyz';
const read = 'jellit.items.read', write = 'jellit.items.write';
const jwt = (payload: object) => `fixture.${btoa(JSON.stringify(payload)).replace(/=/g, '')}.fixture`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const row = { id: 'sample-1', title: '归还图书', raw_text: '把借来的书还给图书馆', category: 'life', due_at: null, status: 'parked', reason_text: null };

// Only synthetic browser traffic. Actor, origin, grant, and response shape mirror
// the public SPA registration and backend/src/routes/items.ts.
function open(grants: string[], api: (path: string, init: RequestInit) => Response, state = 'expected') {
  const access = jwt({ scp: grants });
  const transport = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url === `${issuer}/.well-known/openid-configuration`) return json({ token_endpoint: issuer + '/oauth2/token' });
    if (url === issuer + '/oauth2/token') {
      const body = init.body as URLSearchParams;
      expect(body.get('client_id')).toBe('jellit-web');
      expect(body.get('code_verifier')).toBe('fixture-verifier');
      expect(body.get('redirect_uri')).toBe('http://localhost:5173/app/auth');
      return json({ access_token: access, expires_in: 300, token_type: 'bearer', scope: grants.join(' '),
        id_token: jwt({ iss: issuer, aud: 'jellit-web', nonce: 'fixture-nonce', exp: Date.now() / 1000 + 300 }) });
    }
    if (!url.startsWith('/v1/items')) throw new Error('unexpected destination');
    expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${access}`);
    expect(init.redirect).toBe('error');
    return api(url, init);
  });
  vi.stubGlobal('fetch', transport);
  history.replaceState(null, '', `/app/auth?code=one-use&state=${state}`);
  sessionStorage.setItem('jellit.app.pkce', JSON.stringify({ state: 'expected', scope: `openid ${read} ${write}`, nonce: 'fixture-nonce', codeVerifier: 'fixture-verifier', started: Date.now() }));
  render(<StrictMode><BrowserRouter><LangProvider><App /></LangProvider></BrowserRouter></StrictMode>);
  return transport;
}

afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

it('rejects an unrelated callback before discovery or token exchange', async () => {
  const requests = open([read], () => json([]), 'unrelated');
  await screen.findByText(/登录未完成/);
  expect(requests).not.toHaveBeenCalled();
  expect(location.search).toBe('');
  expect(sessionStorage.length).toBe(0);
});

it('opens real-shaped details with a narrowed read-only grant; deletion clears them', async () => {
  const user = userEvent.setup();
  let deleted = false;
  const requests = open([read], (_, init) => { expect(init.method).toBe('GET'); return deleted ? json({ detail: 'account deleted' }, 410) : json([row]); });
  await user.click(await screen.findByRole('button', { name: /归还图书/ }));
  expect(screen.getByText(row.raw_text)).toBeVisible();
  expect(screen.getByText(/只读：/)).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: '晚点' })).toBeNull();
  expect(requests.mock.calls.filter(([u]) => u === issuer + '/oauth2/token')).toHaveLength(1);
  deleted = true;
  await user.click(screen.getByRole('button', { name: '刷新事项' }));
  await screen.findByText(/账号已删除/);
  expect(screen.queryByText(row.raw_text)).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it('captures from empty, makes a decision, and re-reads authoritative state', async () => {
  const user = userEvent.setup();
  let rows: typeof row[] = [];
  open([read, write], (path, init) => {
    if (path === '/v1/items' && init.method === 'GET') return json(rows);
    if (path === '/v1/items/capture') {
      expect(JSON.parse(String(init.body))).toEqual({ raw_text: row.raw_text });
      rows = [row]; return json({ item: row, status: 'parked', message: '已收下' });
    }
    expect(path).toBe('/v1/items/sample-1/decision');
    expect(JSON.parse(String(init.body))).toEqual({ decision: 'now' });
    rows = [{ ...row, status: 'done' }]; return json({ id: row.id, status: 'done', message: '已记录决定' });
  });
  await screen.findByText('还没有事项。');
  await user.type(screen.getByRole('textbox'), row.raw_text);
  await user.click(screen.getByRole('button', { name: '交给 Jennifer' }));
  await user.click(await screen.findByRole('button', { name: '已完成' }));
  await screen.findByText('已记录决定');
  expect(await screen.findByRole('button', { name: /归还图书 · 已完成/ })).toBeVisible();
});

it('does not treat a successful Pages HTML fallback as an empty list; 401 ends session', async () => {
  let fallback = true;
  open([read], () => fallback ? new Response('<html></html>') : json({ detail: 'unauthorized' }, 401));
  expect(await screen.findByRole('alert')).toHaveTextContent('未能读取');
  expect(screen.queryByText('还没有事项。')).toBeNull();
  fallback = false;
  await userEvent.click(screen.getByRole('button', { name: '刷新事项' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '用 CausallyID 登录' })).toBeVisible());
});
