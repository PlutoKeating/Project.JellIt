/* global TextEncoder, TextDecoder, btoa, atob, crypto, URLSearchParams, URL */
// Causally 账号的登录流程（OIDC 授权码 + PKCE）。只用 fetch 和 Web Crypto，浏览器、Node、Cloudflare Worker 都能运行，没有依赖。
// 校验令牌（需要 jose）在 server.mjs。

export const DEFAULT_ISSUER = 'https://id.causally.xyz'
export const DEFAULT_SCOPE = 'openid profile email offline_access'

const utf8 = new TextEncoder()

function base64url(bytes) {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// 随机字符串，用于 state、nonce、code_verifier
export function randomString(bytes = 32) {
  const array = new Uint8Array(bytes)
  crypto.getRandomValues(array)
  return base64url(array)
}

// PKCE：verifier 留在你这一侧（会话里），challenge 放进授权请求
export async function pkce() {
  const verifier = randomString(48)
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(verifier))))
  return { verifier, challenge, method: 'S256' }
}

export class CausallyError extends Error {
  constructor(code, description, status) {
    super(description ? `${code}: ${description}` : code)
    this.name = 'CausallyError'
    this.code = code // OAuth 错误码，如 invalid_grant、access_denied
    this.description = description
    this.status = status
  }
}

async function readJson(res) {
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // 非 JSON 响应按错误处理
  }
  if (!res.ok) {
    throw new CausallyError(body?.error ?? 'server_error', body?.error_description ?? text.slice(0, 200), res.status)
  }
  return body
}

const decodeBase64url = (value) => {
  const text = atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='))
  return new TextDecoder().decode(Uint8Array.from(text, (c) => c.charCodeAt(0)))
}

/**
 * 读取并检查直接从令牌端点拿到的 ID 令牌（给没有后端的浏览器页面用，不需要 jose）。
 * 按 OIDC Core 3.1.3.7，令牌是经 TLS 直接从令牌端点收到的，可以不验签；但 iss、aud、exp、nonce 必须检查，这里都检查了。
 * 不要用它处理从别处（URL、cookie、别的服务）收到的令牌：那种情况必须验签，用 server.mjs 的 createVerifier。
 */
export function readIdToken(idToken, { issuer = DEFAULT_ISSUER, clientId, nonce, clockTolerance = 5, now = Date.now() } = {}) {
  let claims
  try {
    claims = JSON.parse(decodeBase64url(String(idToken).split('.')[1] ?? ''))
  } catch {
    throw new CausallyError('invalid_token', '不是有效的 ID 令牌', 400)
  }
  const base = issuer.replace(/\/+$/, '')
  if (![base, `${base}/`].includes(claims.iss)) throw new CausallyError('invalid_token', 'iss 不匹配', 400)
  if (!(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(clientId)) throw new CausallyError('invalid_token', 'aud 不是本应用', 400)
  if (!claims.exp || claims.exp * 1000 < now - clockTolerance * 1000) throw new CausallyError('invalid_token', '令牌已过期', 400)
  if (!nonce || claims.nonce !== nonce) throw new CausallyError('invalid_token', 'nonce 不一致', 400)
  return claims
}

/**
 * 创建一个客户端。
 * - 公共客户端（浏览器单页应用、手机和桌面应用）：不传 clientSecret，只靠 PKCE。
 * - 机密客户端（有服务端的网页应用、Worker）：传 clientSecret，换令牌时用 client_secret_basic。
 */
export function createClient({ issuer = DEFAULT_ISSUER, clientId, clientSecret, redirectUri, scope = DEFAULT_SCOPE, fetch: fetchImpl = globalThis.fetch } = {}) {
  if (!clientId) throw new TypeError('需要 clientId')
  if (!redirectUri) throw new TypeError('需要 redirectUri')
  const base = issuer.replace(/\/+$/, '')
  let metadata

  const discovery = async () => (metadata ??= await readJson(await fetchImpl(`${base}/.well-known/openid-configuration`, { headers: { accept: 'application/json' } })))

  async function tokenRequest(params) {
    const meta = await discovery()
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }
    const body = new URLSearchParams(params)
    if (clientSecret) {
      headers.authorization = `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`
    } else {
      body.set('client_id', clientId)
    }
    return readJson(await fetchImpl(meta.token_endpoint, { method: 'POST', headers, body }))
  }

  return {
    clientId,
    redirectUri,
    discovery,

    /**
     * 生成授权地址。返回 { url, state, nonce, codeVerifier }：把后三项存进用户的会话，回调时要用。
     * prompt: 'registration' 直接进入注册页；'login' 强制重新登录。uiLocales 如 'zh-CN'、'en'、'zh-TW'、'ja'、'ko'。
     * loginHint：预填登录框（或注册页的邮箱）的邮箱或用户 ID，只是提示，用户可以改。
     */
    async authorizationRequest({ state = randomString(16), nonce = randomString(16), prompt, uiLocales, loginHint, scope: requestScope = scope, extra = {} } = {}) {
      const meta = await discovery()
      const { verifier, challenge, method } = await pkce()
      const url = new URL(meta.authorization_endpoint)
      const params = {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: requestScope,
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: method,
        ...(prompt ? { prompt } : {}),
        ...(uiLocales ? { ui_locales: uiLocales } : {}),
        ...(loginHint ? { login_hint: loginHint } : {}),
        ...extra,
      }
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
      return { url: url.toString(), state, nonce, codeVerifier: verifier }
    },

    /** 解析回调地址（或查询串）。用户拒绝授权或出错时抛出 CausallyError（如 access_denied）。返回 { code, state } */
    parseCallback(input) {
      const params = input instanceof URLSearchParams ? input : new URL(String(input), redirectUri).searchParams
      if (params.get('error')) throw new CausallyError(params.get('error'), params.get('error_description') ?? '', 400)
      const code = params.get('code')
      if (!code) throw new CausallyError('invalid_request', '回调里没有授权码', 400)
      return { code, state: params.get('state') }
    },

    /** 用授权码换令牌。必须传 expectedState（登录前保存的 state），会先与回调里的 state 核对，缺少或不一致都会失败。返回 { access_token, id_token, refresh_token?, expires_in, scope, token_type } */
    async exchangeCode({ code, codeVerifier, state, expectedState }) {
      if (!expectedState || state !== expectedState) throw new CausallyError('invalid_state', 'state 不一致，可能是跨站请求', 400)
      return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier })
    },

    /** 刷新令牌（scope 含 offline_access 才有 refresh_token）。刷新令牌不可重复使用，请保存返回的新值 */
    refresh(refreshToken) {
      return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })
    },

    /** 吊销刷新令牌或访问令牌（退出登录时调用） */
    async revoke(token, tokenTypeHint = 'refresh_token') {
      const meta = await discovery()
      const headers = { 'content-type': 'application/x-www-form-urlencoded' }
      const body = new URLSearchParams({ token, token_type_hint: tokenTypeHint })
      if (clientSecret) headers.authorization = `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`
      else body.set('client_id', clientId)
      const res = await fetchImpl(meta.revocation_endpoint, { method: 'POST', headers, body })
      if (!res.ok) await readJson(res)
    },

    /** 在线读取用户信息。令牌已被吊销或过期会抛出 CausallyError（401），可作为敏感操作前的在线检查 */
    async userinfo(accessToken) {
      const meta = await discovery()
      return readJson(await fetchImpl(meta.userinfo_endpoint, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } }))
    },

    /** 退出登录的跳转地址：结束用户在 Causally 的登录。postLogoutRedirectUri 必须已在客户端登记 */
    async logoutUrl({ idTokenHint, postLogoutRedirectUri, state } = {}) {
      const meta = await discovery()
      const url = new URL(meta.end_session_endpoint)
      if (idTokenHint) url.searchParams.set('id_token_hint', idTokenHint)
      if (postLogoutRedirectUri) url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri)
      if (state) url.searchParams.set('state', state)
      return url.toString()
    },
  }
}
