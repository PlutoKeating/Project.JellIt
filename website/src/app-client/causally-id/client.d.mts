export const DEFAULT_ISSUER: string
export const DEFAULT_SCOPE: string
export function randomString(bytes?: number): string
export function pkce(): Promise<{ verifier: string; challenge: string; method: 'S256' }>
export class CausallyError extends Error {
  code: string
  description?: string
  status?: number
}
export interface TokenResponse {
  access_token: string
  id_token?: string
  refresh_token?: string
  expires_in: number
  scope?: string
  token_type: string
}
export function readIdToken(
  idToken: string,
  options: { issuer?: string; clientId: string; nonce: string; clockTolerance?: number; now?: number },
): Record<string, unknown>
export interface ClientOptions {
  issuer?: string
  clientId: string
  clientSecret?: string
  redirectUri: string
  scope?: string
  fetch?: typeof fetch
}
export interface AuthorizationRequest {
  url: string
  state: string
  nonce: string
  codeVerifier: string
}
export function createClient(options: ClientOptions): {
  clientId: string
  redirectUri: string
  discovery(): Promise<Record<string, unknown>>
  authorizationRequest(options?: {
    state?: string
    nonce?: string
    prompt?: 'registration' | 'login' | string
    uiLocales?: string
    loginHint?: string
    scope?: string
    extra?: Record<string, string>
  }): Promise<AuthorizationRequest>
  parseCallback(input: string | URLSearchParams): { code: string; state: string | null }
  exchangeCode(options: { code: string; codeVerifier: string; state?: string | null; expectedState: string }): Promise<TokenResponse>
  refresh(refreshToken: string): Promise<TokenResponse>
  revoke(token: string, tokenTypeHint?: 'refresh_token' | 'access_token'): Promise<void>
  userinfo(accessToken: string): Promise<Record<string, unknown>>
  logoutUrl(options?: { idTokenHint?: string; postLogoutRedirectUri?: string; state?: string }): Promise<string>
}
