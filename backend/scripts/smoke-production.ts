// 默认打当前线上主机（仓库根 site.json 的 publicSiteUrl）；切流时只改那一个值。
// jellit 是切流目标，不要在 DNS/Worker Route 就绪前设为默认。
import { PUBLIC_SITE_URL } from '../src/lib/site';

const backendBaseUrl = (process.env.BACKEND_BASE_URL ?? PUBLIC_SITE_URL).replace(/\/$/, '');
const websiteBaseUrl = (process.env.WEBSITE_BASE_URL ?? PUBLIC_SITE_URL).replace(/\/$/, '');
const requireAdmin = process.env.SMOKE_REQUIRE_ADMIN === '1';

async function expectOk(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response;
}

/** 线上返回的官网 bundle 必须真的包含当前对外地址（页脚/关于链接的来源）。 */
async function assertSiteLinkServed(): Promise<void> {
  const home = await expectOk(`${websiteBaseUrl}/`);
  const html = await home.text();
  if (html.includes(PUBLIC_SITE_URL)) return;
  const scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)].map((m) => m[1]);
  for (const src of scripts) {
    const url = new URL(src, websiteBaseUrl);
    if (url.origin !== new URL(websiteBaseUrl).origin) continue;
    const js = await expectOk(url.toString());
    if ((await js.text()).includes(PUBLIC_SITE_URL)) return;
  }
  throw new Error(`website bundle does not contain the official site URL ${PUBLIC_SITE_URL}`);
}

async function smokePublic(): Promise<void> {
  const health = await expectOk(`${backendBaseUrl}/health`);
  const body = (await health.json()) as { status?: string };
  if (body.status !== 'ok') throw new Error('backend health response is not ok');

  for (const path of ['/', '/features', '/download', '/privacy']) {
    const response = await expectOk(`${websiteBaseUrl}${path}`);
    if (!(response.headers.get('content-type') ?? '').includes('text/html')) {
      throw new Error(`${websiteBaseUrl}${path} did not return HTML`);
    }
  }
  await assertSiteLinkServed();
  await expectOk(`${backendBaseUrl}/admin`);
  console.log('public production smoke passed');
}

async function smokeAdmin(): Promise<void> {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) {
    if (requireAdmin) throw new Error('ADMIN_USERNAME and ADMIN_PASSWORD are required');
    console.log('admin smoke skipped: credentials are not available');
    return;
  }

  const login = await expectOk(`${backendBaseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
  if (!cookie) throw new Error('admin login did not return a session cookie');
  const headers = { cookie };

  const session = await expectOk(`${backendBaseUrl}/admin/api/session`, { headers });
  const sessionBody = (await session.json()) as { authenticated?: boolean };
  if (sessionBody.authenticated !== true) throw new Error('admin session is not authenticated');

  await expectOk(`${backendBaseUrl}/admin/api/docs`, { headers });
  await expectOk(`${backendBaseUrl}/admin/api/meta`, { headers });
  console.log('read-only admin production smoke passed');
}

await smokePublic();
await smokeAdmin();

export {};
