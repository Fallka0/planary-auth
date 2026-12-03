export interface Env {
  DB: D1Database;
  /** Public origin users see, e.g. https://auth.planary.ch (the worker is reached through Vercel). */
  PUBLIC_URL: string;
  /** Comma-separated origins apps may be sent back to after sign-in. */
  ALLOWED_RETURN_TO_ORIGINS: string;
  /** Comma-separated exact return URLs of native apps on a custom scheme, e.g. ch.mykyta.apex://auth. */
  ALLOWED_APP_RETURN_URLS?: string;
  MAIL_FROM: string;
  /** Apps that keep their own names; sign-up from them skips the display name (see lib/names.ts). */
  OWN_NAME_ORIGINS?: string;

  // Secrets (wrangler secret put …)
  JWT_SECRET: string;
  RESEND_API_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Lets the casino API (for admin.planary.ch) make password reset links. Same value as AUTH_ADMIN_KEY there. */
  ADMIN_API_KEY?: string;

  /** Service binding to planary-vault-api. A ban deletes the account's Vault through it. */
  VAULT?: Fetcher;
  /** Shared with planary-vault-api (secret, same value as its INTERNAL_KEY). */
  VAULT_INTERNAL_KEY?: string;
  /** Lets planary-org (the Console's overview) read account totals. Same value as INTERNAL_KEY there. */
  INTERNAL_KEY?: string;
}
