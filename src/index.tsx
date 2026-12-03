import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { cors } from "hono/cors";
import type { Env } from "./env";
import { base64url, fromBase64url, hashPassword, safeEqual, sha256, verifyPassword } from "./lib/crypto";
import {
  allow,
  banUser,
  blocked,
  consumeEmailToken,
  consumeRefreshToken,
  createEmailToken,
  createRefreshToken,
  createSession,
  createUser,
  deleteSession,
  liftSuspension,
  normalizeEmail,
  now,
  peekEmailToken,
  revokeRefreshToken,
  SESSION_TTL,
  sessionUser,
  signOutEverywhere,
  suspendUser,
  type User,
  userByEmail,
  userById,
} from "./lib/db";
import { appReturnUrls } from "./lib/apps";
import { ownNameApp, shortName, suggestedName } from "./lib/names";
import { ACCESS_TOKEN_TTL, signAccessToken, verifyAccessToken } from "./lib/jwt";
import { mailConfigured, sendNoticeMail, sendResetMail, sendVerifyMail } from "./lib/mail";
import { authorizationUrl, fetchProfile, type Provider, providerEnabled } from "./lib/oauth";
import { SCRIPT } from "./script";
import { STYLES } from "./styles";
import {
  AccountPage,
  CheckMailPage,
  ConfirmEmailPage,
  ContinuePage,
  CreatePage,
  EmailPage,
  MessagePage,
  NewPasswordPage,
  ResetRequestPage,
  SettingsPage,
  PasswordPage,
} from "./views/pages";

type C = Context<{ Bindings: Env }>;
const app = new Hono<{ Bindings: Env }>();

const SESSION_COOKIE = "pa_session";
const OAUTH_COOKIE = "pa_oauth";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BANNED = "This Planary account has been closed.";

/** What someone suspended sees when they try to sign in: until when, why, and whom to ask. */
function suspendedText(user: User) {
  const until = user.suspended_until
    ? ` until ${new Date(user.suspended_until).toLocaleDateString("de-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" })}`
    : "";
  const reason = user.suspend_reason ? ` Reason: ${user.suspend_reason}` : "";
  return `This Planary account is suspended${until}.${reason} Questions? Write to info@planary.ch.`;
}

/** The sign-in error for a blocked account, or null. */
function blockedText(user: User) {
  const b = blocked(user);
  return b === "banned" ? BANNED : b === "suspended" ? suspendedText(user) : null;
}

// ── Helpers ───────────────────────────────────────

function allowedOrigins(env: Env) {
  return env.ALLOWED_RETURN_TO_ORIGINS.split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

// Allowed return origins that aren't listed on the account page: the casino's games (casino.planary.ch
// stands for them), the admin tool, the customer portal and the old Vercel address of Nerve.
const UNLISTED_APPS = new Set([
  "21.planary.ch",
  "poker.planary.ch",
  "roulette.planary.ch",
  "slots.planary.ch",
  "admin.planary.ch",
  "portal.planary.ch",
  "planary-nerve.vercel.app",
]);

/** The apps the account page links to: the allowlist's https origins, minus the unlisted ones. */
function accountApps(env: Env) {
  return allowedOrigins(env).filter((o) => o.startsWith("https://") && !UNLISTED_APPS.has(new URL(o).host));
}

/** Only ever send tokens back to apps on the allowlist: websites by origin, native apps by their
 * exact return URL (a custom scheme has no origin, and nothing may be added to it). */
function resolveReturnTo(env: Env, raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return allowedOrigins(env).includes(url.origin) ? url.toString() : null;
    }
    return appReturnUrls(env).includes(raw) ? raw : null;
  } catch {
    return null;
  }
}

function providers(env: Env) {
  return { google: providerEnabled(env, "google"), github: providerEnabled(env, "github") };
}

function secureCookies(env: Env) {
  return env.PUBLIC_URL.startsWith("https://");
}

/** Forms must be posted from our own pages. */
function sameOrigin(c: C) {
  const origin = c.req.header("origin");
  if (!origin) return true;
  return origin === new URL(c.env.PUBLIC_URL).origin || origin === new URL(c.req.url).origin;
}

function clientIp(c: C) {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || c.req.header("cf-connecting-ip") || "unknown";
}

function cleanName(raw: unknown) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function form(c: C) {
  const body = await c.req.parseBody();
  const get = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : "");
  return get;
}

async function startSession(c: C, user: User) {
  const token = await createSession(c.env, user.id);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: secureCookies(c.env),
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL / 1000,
  });
}

/** Hands the app a fresh token pair in the URL hash (same contract as the old planary-auth). */
async function finish(c: C, user: User, returnTo: string | null) {
  if (!returnTo) return c.redirect("/", 303);
  const accessToken = await signAccessToken(user, c.env.JWT_SECRET, c.env.PUBLIC_URL);
  const refreshToken = await createRefreshToken(c.env, user.id);
  const target = new URL(returnTo);
  target.hash = new URLSearchParams({
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: String(ACCESS_TOKEN_TTL),
    token_type: "bearer",
  }).toString();
  return c.redirect(target.toString(), 303);
}

function withReturn(path: string, returnTo: string | null) {
  return returnTo ? `${path}?returnTo=${encodeURIComponent(returnTo)}` : path;
}

// ── Pages ─────────────────────────────────────────

app.get("/styles.css", (c) =>
  c.body(STYLES, 200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable" }),
);

app.get("/auth.js", (c) =>
  c.body(SCRIPT, 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable" }),
);

app.get("/", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  const user = await sessionUser(c.env, getCookie(c, SESSION_COOKIE));
  // auto=silent asks without asking, for apps where signing in is optional: someone signed in
  // goes straight back with a token, someone who isn't goes straight back without one
  // (#sso=none) and never sees this page. returnTo is already checked against the allow list.
  if (returnTo && c.req.query("auto") === "silent") {
    if (user) return finish(c, user, returnTo);
    const back = new URL(returnTo);
    back.hash = "sso=none";
    return c.redirect(back.toString(), 303);
  }
  if (user) {
    // Apps pass auto=1 for single sign-on: an existing session goes straight back without a click.
    if (returnTo && c.req.query("auto") === "1") return finish(c, user, returnTo);
    if (returnTo) return c.html(<ContinuePage name={user.name} email={user.email} returnTo={returnTo} />);
    return c.html(<AccountPage name={user.name} email={user.email} apps={accountApps(c.env)} />);
  }
  const errorKind = c.req.query("error");
  const error = errorKind === "banned" ? BANNED : errorKind === "oauth" ? "That sign-in didn't go through. Please try again." : undefined;
  const email = normalizeEmail(c.req.query("email") ?? "");
  const then = c.req.query("then") === "account" ? "account" : undefined;
  return c.html(<EmailPage returnTo={returnTo} providers={providers(c.env)} error={error} email={email || undefined} then={then} />);
});

/** Step 1 → step 2: password for a known account, "Create account" for a new address. */
app.post("/email", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const then = c.req.query("then") === "account" ? "account" : undefined;
  const email = normalizeEmail((await form(c))("email"));
  const again = (error: string, status: 400 | 429 = 400) => c.html(<EmailPage returnTo={returnTo} providers={providers(c.env)} error={error} email={email} then={then} />, status);
  // The answer tells whether an address has an account (as with every email-first sign-in): limit the lookups.
  if (!(await allow(c.env, `lookup:ip:${clientIp(c)}`, 30, 15 * MINUTE))) return again("Too many attempts. Wait a few minutes and try again.", 429);
  if (!EMAIL.test(email) || email.length > 254) return again("That email address doesn't look right.");
  const user = await userByEmail(c.env, email);
  if (user) {
    const action = then ? `/login?then=account${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ""}` : undefined;
    return c.html(<PasswordPage returnTo={action ? null : returnTo} providers={providers(c.env)} email={email} hasPassword={Boolean(user.password_hash)} action={action} />);
  }
  const askName = !ownNameApp(c.env, returnTo);
  return c.html(<CreatePage returnTo={returnTo} email={email} name={askName ? suggestedName(email) : ""} askName={askName} />);
});

app.post("/login", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const get = await form(c);
  const email = normalizeEmail(get("email"));
  const password = get("password");
  // Signing in from /account goes back there, so a failed try keeps the form pointed at it.
  const action = c.req.query("then") === "account" ? `/login${new URL(c.req.url).search}` : undefined;
  const page = (error: string, status: 400 | 401 | 403 | 429 = 401) =>
    c.html(<PasswordPage returnTo={action ? null : returnTo} providers={providers(c.env)} email={email} hasPassword={true} error={error} action={action} />, status);

  if (!(await allow(c.env, `login:ip:${clientIp(c)}`, 30, 15 * MINUTE)) || !(await allow(c.env, `login:email:${email}`, 10, 15 * MINUTE))) {
    return page("Too many attempts. Wait a few minutes and try again.", 429);
  }
  const user = await userByEmail(c.env, email);
  const ok = await verifyPassword(password, user?.password_hash ?? null);
  if (!user) return c.html(<EmailPage returnTo={action ? null : returnTo} providers={providers(c.env)} error="There's no account with this email yet." email={email} then={action ? "account" : undefined} />, 401);
  if (!ok) {
    if (!user.password_hash) return c.html(<PasswordPage returnTo={action ? null : returnTo} providers={providers(c.env)} email={email} hasPassword={false} action={action} />, 401);
    return page("Wrong password.");
  }
  const no = blockedText(user);
  if (no) return page(no, 403);
  if (!user.email_verified && mailConfigured(c.env)) {
    const token = await createEmailToken(c.env, user.id, "verify", 24 * HOUR);
    await sendVerifyMail(c.env, user.email, user.name, `${c.env.PUBLIC_URL}${withReturn(`/verify/${token}`, returnTo)}`);
    return page("Confirm your email first. We just sent you a new link.", 401);
  }
  await startSession(c, user);
  if (c.req.query("then") === "account") return c.redirect(withReturn("/account", returnTo), 303);
  return finish(c, user, returnTo);
});

/** Old "Create account" links land on step 1; the email decides the rest. */
app.get("/signup", (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  return c.html(<EmailPage returnTo={returnTo} providers={providers(c.env)} />);
});

app.post("/signup", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const get = await form(c);
  const email = normalizeEmail(get("email"));
  const askName = !ownNameApp(c.env, returnTo);
  // Apps with their own names skip the field: Planary keeps the short name from the address ("Mykyta P.")
  const name = askName ? cleanName(get("name")) : cleanName(shortName(email));
  const password = get("password");
  const page = (error: string, status: 400 | 409 | 429 = 400) =>
    c.html(<CreatePage returnTo={returnTo} email={email} name={askName ? name : ""} askName={askName} error={error} />, status);

  if (!(await allow(c.env, `signup:ip:${clientIp(c)}`, 10, HOUR))) return page("Too many new accounts from here. Try again later.", 429);
  if (name.length < 2) return page("Pick a display name with at least 2 characters.");
  if (!EMAIL.test(email) || email.length > 254) return page("That email address doesn't look right.");
  if (password.length < 8 || password.length > 200) return page("Use a password with at least 8 characters.");
  if (await userByEmail(c.env, email)) {
    return c.html(<PasswordPage returnTo={returnTo} providers={providers(c.env)} email={email} hasPassword={true} error="There's already an account with this email. Sign in instead." />, 409);
  }

  const needsMail = mailConfigured(c.env);
  const user = await createUser(c.env, { email, name, passwordHash: await hashPassword(password), verified: !needsMail });
  if (needsMail) {
    const token = await createEmailToken(c.env, user.id, "verify", 24 * HOUR);
    await sendVerifyMail(c.env, user.email, user.name, `${c.env.PUBLIC_URL}${withReturn(`/verify/${token}`, returnTo)}`);
    return c.html(<CheckMailPage email={user.email} kind="verify" returnTo={returnTo} />);
  }
  await startSession(c, user);
  return finish(c, user, returnTo);
});

/** The link from the mail: shows a button only. GET must not use up the link (mail scanners open it first). */
app.get("/verify/:token", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  const token = c.req.param("token");
  if (!(await peekEmailToken(c.env, token, "verify"))) return verifyGone(c, returnTo);
  return c.html(<ConfirmEmailPage token={token} returnTo={returnTo} />);
});

/** The button: confirms the address, signs in and goes back to the app. */
app.post("/verify", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const row = await consumeEmailToken(c.env, (await form(c))("token"), "verify");
  if (!row) return verifyGone(c, returnTo);
  await c.env.DB.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(row.user_id).run();
  const user = await userById(c.env, row.user_id);
  if (!user) return c.redirect("/", 303);
  const no = blockedText(user);
  if (no) return c.html(<MessagePage title={user.banned_at ? "Account closed" : "Account suspended"} body={no} />, 403);
  await startSession(c, user);
  return finish(c, user, returnTo);
});

function verifyGone(c: C, returnTo: string | null) {
  return c.html(
    <MessagePage
      title="Link used"
      body="This confirmation link was already used or is too old. If you confirmed your address, just sign in. Otherwise sign in and we'll send you a new link."
      action={{ href: withReturn("/", returnTo), label: "Go to sign in" }}
    />,
    400,
  );
}

app.get("/reset", (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  return c.html(<ResetRequestPage returnTo={returnTo} mailReady={mailConfigured(c.env)} />);
});

app.post("/reset", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  if (!mailConfigured(c.env)) return c.html(<ResetRequestPage returnTo={returnTo} mailReady={false} />);
  const email = normalizeEmail((await form(c))("email"));
  if (!(await allow(c.env, `reset:ip:${clientIp(c)}`, 10, HOUR)) || !(await allow(c.env, `reset:email:${email}`, 3, HOUR))) {
    return c.html(<ResetRequestPage returnTo={returnTo} mailReady error="Too many reset requests. Try again in an hour." />, 429);
  }
  const user = await userByEmail(c.env, email);
  if (user && !user.banned_at) {
    const token = await createEmailToken(c.env, user.id, "reset", HOUR);
    await sendResetMail(c.env, user.email, `${c.env.PUBLIC_URL}/reset/${token}`);
  }
  // Same answer either way, so the form can't be used to find out who has an account.
  return c.html(<CheckMailPage email={email} kind="reset" returnTo={returnTo} />);
});

app.get("/reset/:token", async (c) => {
  const token = c.req.param("token");
  if (!(await peekEmailToken(c.env, token, "reset"))) {
    return c.html(
      <MessagePage title="Link expired" body="This reset link is no longer valid. Ask for a new one." action={{ href: "/reset", label: "Reset password" }} />,
      400,
    );
  }
  return c.html(<NewPasswordPage token={token} />);
});

app.post("/reset/confirm", async (c) => {
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const get = await form(c);
  const token = get("token");
  const password = get("password");
  if (password.length < 8 || password.length > 200) {
    return c.html(<NewPasswordPage token={token} error="Use a password with at least 8 characters." />, 400);
  }
  const row = await consumeEmailToken(c.env, token, "reset");
  if (!row) return c.html(<MessagePage title="Link expired" body="This reset link is no longer valid. Ask for a new one." action={{ href: "/reset", label: "Reset password" }} />, 400);
  if ((await userById(c.env, row.user_id))?.banned_at) return c.html(<MessagePage title="Account closed" body={BANNED} />, 403);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash = ?, email_verified = 1 WHERE id = ?").bind(await hashPassword(password), row.user_id),
    // A new password signs out every existing session and app token.
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(row.user_id),
    c.env.DB.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").bind(row.user_id),
  ]);
  const user = await userById(c.env, row.user_id);
  // The new password is saved either way; a suspended account just can't sign in with it yet.
  if (user && blocked(user)) return c.html(<MessagePage title="Password changed" body={blockedText(user)!} />, 403);
  if (user) await startSession(c, user);
  return c.redirect("/", 303);
});

// ── Account settings ──────────────────────────────

function accountLogin(c: C, returnTo: string | null) {
  return c.html(<EmailPage returnTo={returnTo} providers={providers(c.env)} info="Sign in to change your name or password." then="account" />);
}

app.get("/account", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  const user = await sessionUser(c.env, getCookie(c, SESSION_COOKIE));
  if (!user) return accountLogin(c, returnTo);
  const saved = c.req.query("saved");
  return c.html(
    <SettingsPage
      name={user.name}
      email={user.email}
      hasPassword={Boolean(user.password_hash)}
      returnTo={returnTo}
      saved={saved === "name" || saved === "password" ? saved : undefined}
    />,
  );
});

app.post("/account/name", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const user = await sessionUser(c.env, getCookie(c, SESSION_COOKIE));
  if (!user) return accountLogin(c, returnTo);
  const name = cleanName((await form(c))("name"));
  const page = (message: string, status: 400 | 429) =>
    c.html(
      <SettingsPage name={user.name} email={user.email} hasPassword={Boolean(user.password_hash)} returnTo={returnTo} error={{ form: "name", message }} nameValue={name} />,
      status,
    );
  if (!(await allow(c.env, `name:user:${user.id}`, 10, HOUR))) return page("You changed your name a lot just now. Try again in an hour.", 429);
  if (name.length < 2) return page("Pick a display name with at least 2 characters.", 400);
  if (name !== user.name) await c.env.DB.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, user.id).run();
  return c.redirect(`${withReturn("/account", returnTo)}${returnTo ? "&" : "?"}saved=name`, 303);
});

app.post("/account/password", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const sessionToken = getCookie(c, SESSION_COOKIE);
  const user = await sessionUser(c.env, sessionToken);
  if (!user || !sessionToken) return accountLogin(c, returnTo);
  const get = await form(c);
  const password = get("password");
  const page = (message: string, status: 400 | 401 | 429) =>
    c.html(<SettingsPage name={user.name} email={user.email} hasPassword={Boolean(user.password_hash)} returnTo={returnTo} error={{ form: "password", message }} />, status);

  if (!(await allow(c.env, `password:user:${user.id}`, 10, 15 * MINUTE))) return page("Too many attempts. Wait a few minutes and try again.", 429);
  // Accounts that only use Google or GitHub have no password to confirm yet.
  if (user.password_hash && !(await verifyPassword(get("current"), user.password_hash))) return page("Your current password isn't right.", 401);
  if (password.length < 8 || password.length > 200) return page("Use a password with at least 8 characters.", 400);
  if (password !== get("confirm")) return page("The two new passwords don't match.", 400);

  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(password), user.id),
    // A new password signs out every other session and every app token; this browser stays signed in.
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash <> ?").bind(user.id, await sha256(sessionToken)),
    c.env.DB.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").bind(user.id),
  ]);
  return c.redirect(`${withReturn("/account", returnTo)}${returnTo ? "&" : "?"}saved=password`, 303);
});

app.post("/continue", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  if (!sameOrigin(c)) return c.text("Forbidden", 403);
  const user = await sessionUser(c.env, getCookie(c, SESSION_COOKIE));
  if (!user) return c.redirect(withReturn("/", returnTo), 303);
  return finish(c, user, returnTo);
});

app.get("/logout", async (c) => {
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  await deleteSession(c.env, getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.redirect(withReturn("/", returnTo), 303);
});

// ── Google / GitHub ───────────────────────────────

app.get("/oauth/:provider", async (c) => {
  const provider = c.req.param("provider") as Provider;
  if ((provider !== "google" && provider !== "github") || !providerEnabled(c.env, provider)) return c.notFound();
  const returnTo = resolveReturnTo(c.env, c.req.query("returnTo"));
  const { url, state, verifier } = await authorizationUrl(c.env, provider);
  setCookie(c, OAUTH_COOKIE, base64url(new TextEncoder().encode(JSON.stringify({ state, verifier, provider, returnTo }))), {
    httpOnly: true,
    secure: secureCookies(c.env),
    sameSite: "Lax",
    path: "/oauth",
    maxAge: 600,
  });
  return c.redirect(url, 302);
});

app.get("/oauth/:provider/callback", async (c) => {
  const provider = c.req.param("provider") as Provider;
  const raw = getCookie(c, OAUTH_COOKIE);
  deleteCookie(c, OAUTH_COOKIE, { path: "/oauth" });
  let saved: { state: string; verifier: string; provider: Provider; returnTo: string | null } | null = null;
  try {
    saved = raw ? JSON.parse(new TextDecoder().decode(fromBase64url(raw))) : null;
  } catch {
    saved = null;
  }
  const code = c.req.query("code");
  if (!saved || saved.provider !== provider || saved.state !== c.req.query("state") || !code) {
    return c.redirect("/?error=oauth", 303);
  }
  const returnTo = resolveReturnTo(c.env, saved.returnTo);

  try {
    const profile = await fetchProfile(c.env, provider, code, saved.verifier);
    const linked = await c.env.DB.prepare("SELECT user_id FROM oauth_accounts WHERE provider = ? AND provider_user_id = ?")
      .bind(provider, profile.providerUserId)
      .first<{ user_id: string }>();

    let user = linked ? await userById(c.env, linked.user_id) : null;
    if (!user) {
      if (!profile.emailVerified) return c.redirect(withReturn("/?error=oauth", returnTo), 303);
      // Same verified email as an existing account: link them instead of creating a duplicate.
      user =
        (await userByEmail(c.env, profile.email)) ??
        (await createUser(c.env, { email: profile.email, name: cleanName(profile.name) || "Player", passwordHash: null, verified: true }));
      if (user.banned_at) return c.redirect(withReturn("/?error=banned", returnTo), 303);
      await c.env.DB.batch([
        c.env.DB.prepare("INSERT OR IGNORE INTO oauth_accounts (provider, provider_user_id, user_id, created_at) VALUES (?, ?, ?, ?)").bind(
          provider,
          profile.providerUserId,
          user.id,
          now(),
        ),
        c.env.DB.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(user.id),
      ]);
    }
    if (user.banned_at) return c.redirect(withReturn("/?error=banned", returnTo), 303);
    if (blocked(user)) return c.html(<EmailPage returnTo={returnTo} providers={providers(c.env)} error={suspendedText(user)} />, 403);
    await startSession(c, user);
    return finish(c, user, returnTo);
  } catch (error) {
    console.error("oauth callback failed", provider, error);
    return c.redirect(withReturn("/?error=oauth", returnTo), 303);
  }
});

// ── API for Planary apps ──────────────────────────

app.use(
  "/api/*",
  cors({
    origin: (origin, c) => (allowedOrigins(c.env).includes(origin) ? origin : null),
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Authorization", "Content-Type"],
    // planary.ch asks /api/session with the session cookie (same site, so the Lax cookie goes along).
    credentials: true,
    maxAge: 86400,
  }),
);

app.get("/api/health", (c) => c.json({ status: "ok" }));

app.get("/api/config", (c) => c.json({ appOrigins: allowedOrigins(c.env) }));

/**
 * Who is signed in on auth.planary.ch, read from the session cookie. For pages without their own
 * token, like planary.ch, to show a profile menu instead of "Sign in". CORS keeps the answer to
 * the allowed Planary origins.
 */
app.get("/api/session", async (c) => {
  c.header("Cache-Control", "no-store");
  const user = await sessionUser(c.env, getCookie(c, SESSION_COOKIE));
  if (!user) return c.json({ signedIn: false });
  return c.json({ signedIn: true, user: { name: user.name, email: user.email } });
});

app.get("/api/auth/me", async (c) => {
  const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
  const claims = token ? await verifyAccessToken(token, c.env.JWT_SECRET) : null;
  const user = claims ? await userById(c.env, claims.sub) : null;
  // A ban or suspension ends access tokens already handed out, not just new ones.
  if (!user || blocked(user)) return c.json({ error: "not authenticated" }, 401);
  return c.json({ user: { id: user.id, email: user.email, name: user.name, createdAt: new Date(user.created_at).toISOString() } });
});

/** Swaps a refresh token for a new pair (rotation: every refresh token works once). */
app.post("/api/auth/refresh", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { refresh_token?: string };
  if (!body.refresh_token) return c.json({ error: "missing refresh_token" }, 400);
  const user = await consumeRefreshToken(c.env, body.refresh_token);
  if (!user) return c.json({ error: "invalid refresh token" }, 401);
  return c.json({
    access_token: await signAccessToken(user, c.env.JWT_SECRET, c.env.PUBLIC_URL),
    refresh_token: await createRefreshToken(c.env, user.id),
    expires_in: ACCESS_TOKEN_TTL,
    token_type: "bearer",
  });
});

app.post("/api/auth/logout", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { refresh_token?: string };
  if (body.refresh_token) await revokeRefreshToken(c.env, body.refresh_token);
  return c.json({ ok: true });
});

// ── Staff API (called by the casino API for admin.planary.ch) ─

/** Only callers holding ADMIN_API_KEY. Off entirely while it isn't set. */
function staffKeyOk(c: C) {
  const expected = c.env.ADMIN_API_KEY;
  const given = c.req.header("x-admin-key");
  if (!expected || !given) return false;
  const encoder = new TextEncoder();
  return safeEqual(encoder.encode(given), encoder.encode(expected));
}

/**
 * A link that lets the player choose a new password. Staff hand it over (and
 * it's mailed too when mail is set up); the password itself never passes
 * through anyone but the player.
 */
app.post("/api/admin/users/:id/reset-link", async (c) => {
  if (!staffKeyOk(c)) return c.json({ error: "forbidden" }, 403);
  const user = await userById(c.env, c.req.param("id"));
  if (!user) return c.json({ error: "No Planary account with that id." }, 404);
  const ttl = 24 * HOUR;
  const token = await createEmailToken(c.env, user.id, "reset", ttl);
  const link = `${c.env.PUBLIC_URL}/reset/${token}`;
  let mailed = false;
  if (mailConfigured(c.env)) {
    try {
      await sendResetMail(c.env, user.email, link, "24 hours");
      mailed = true;
    } catch (error) {
      console.error("reset mail failed", error);
    }
  }
  return c.json({ link, expiresAt: now() + ttl, mailed });
});

/** Deletes everything the account has in Planary Vault. Safe to repeat. */
async function deleteVault(env: Env, userId: string): Promise<"deleted" | "not_configured" | "failed"> {
  if (!env.VAULT || !env.VAULT_INTERNAL_KEY) return "not_configured";
  try {
    const res = await env.VAULT.fetch(
      new Request(`https://vault.internal/internal/users/${encodeURIComponent(userId)}`, {
        method: "DELETE",
        headers: { "x-internal-key": env.VAULT_INTERNAL_KEY },
      }),
    );
    if (res.ok) return "deleted";
    console.error("vault delete failed", res.status, await res.text().catch(() => ""));
  } catch (error) {
    console.error("vault delete failed", error);
  }
  return "failed";
}

/**
 * Closes an account for good: no more sign-ins on any Planary app, every
 * session and token ends, and its Vault is deleted. Repeating it retries the
 * Vault deletion.
 */
app.post("/api/admin/users/:id/ban", async (c) => {
  if (!staffKeyOk(c)) return c.json({ error: "forbidden" }, 403);
  const user = await userById(c.env, c.req.param("id"));
  if (!user) return c.json({ error: "No Planary account with that id." }, 404);
  await banUser(c.env, user.id);
  const vault = await deleteVault(c.env, user.id);
  return c.json({ banned: true, bannedAt: user.banned_at ?? now(), vault });
});

// ── People (the Planary Console, through planary-org) ─

/** Only planary-org, with INTERNAL_KEY. Answers 404 without it, like /api/internal/stats. */
function internalKeyOk(c: C) {
  const expected = c.env.INTERNAL_KEY;
  const given = c.req.header("x-internal-key");
  const encoder = new TextEncoder();
  return Boolean(expected && given && safeEqual(encoder.encode(given), encoder.encode(expected)));
}

type PersonRow = User & { last_seen: number | null; providers: string | null };

/** What the Console sees of an account: no password hash, no tokens. */
function person(u: PersonRow, t = now()) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    verified: Boolean(u.email_verified),
    createdAt: u.created_at,
    lastSeen: u.last_seen,
    signIn: [...(u.password_hash ? ["password"] : []), ...(u.providers ? u.providers.split(",") : [])],
    status: blocked(u, t) ?? "active",
    bannedAt: u.banned_at,
    suspension:
      blocked(u, t) === "suspended" ? { since: u.suspended_at!, until: u.suspended_until, reason: u.suspend_reason ?? "" } : null,
  };
}

// Last seen: the newest session here or app token (refresh tokens rotate on every use).
const PERSON_SQL = `SELECT users.*,
  (SELECT MAX(x) FROM (SELECT MAX(created_at) AS x FROM sessions WHERE user_id = users.id UNION ALL SELECT MAX(created_at) FROM refresh_tokens WHERE user_id = users.id)) AS last_seen,
  (SELECT GROUP_CONCAT(provider) FROM oauth_accounts WHERE user_id = users.id) AS providers
  FROM users`;

const PAGE = 50;

/** Every Planary account, newest first; `q` searches name and email, `status` narrows it. */
app.get("/api/internal/people", async (c) => {
  if (!internalKeyOk(c)) return c.json({ error: "not found" }, 404);
  const t = now();
  const q = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 100);
  const status = c.req.query("status");
  const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);
  const where: string[] = [];
  const bind: unknown[] = [];
  if (q) {
    where.push("(instr(lower(users.name), ?) > 0 OR instr(users.email, ?) > 0)");
    bind.push(q, q);
  }
  if (status === "banned") where.push("users.banned_at IS NOT NULL");
  if (status === "suspended") {
    where.push("users.banned_at IS NULL AND users.suspended_at IS NOT NULL AND (users.suspended_until IS NULL OR users.suspended_until > ?)");
    bind.push(t);
  }
  const sql = `${PERSON_SQL}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY users.created_at DESC LIMIT ${PAGE + 1} OFFSET ${offset}`;
  const { results } = await c.env.DB.prepare(sql).bind(...bind).all<PersonRow>();
  const counts = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN banned_at IS NOT NULL THEN 1 ELSE 0 END) AS banned,
       SUM(CASE WHEN banned_at IS NULL AND suspended_at IS NOT NULL AND (suspended_until IS NULL OR suspended_until > ?) THEN 1 ELSE 0 END) AS suspended
     FROM users`,
  )
    .bind(t)
    .first<{ total: number; banned: number | null; suspended: number | null }>();
  return c.json({
    people: results.slice(0, PAGE).map((u) => person(u, t)),
    more: results.length > PAGE,
    counts: { all: counts?.total ?? 0, suspended: counts?.suspended ?? 0, banned: counts?.banned ?? 0 },
  });
});

async function personById(env: Env, id: string) {
  return env.DB.prepare(`${PERSON_SQL} WHERE users.id = ?`).bind(id).first<PersonRow>();
}

app.get("/api/internal/people/:id", async (c) => {
  if (!internalKeyOk(c)) return c.json({ error: "not found" }, 404);
  const u = await personById(c.env, c.req.param("id"));
  if (!u) return c.json({ error: "No Planary account with that id." }, 404);
  return c.json({ person: person(u) });
});

/** Suspends until `until` (ms, in the future) or until lifted (`null`), with a reason the person sees. */
app.post("/api/internal/people/:id/suspend", async (c) => {
  if (!internalKeyOk(c)) return c.json({ error: "not found" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { until?: unknown; reason?: unknown };
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
  const until = typeof body.until === "number" && Number.isFinite(body.until) ? body.until : null;
  if (!reason) return c.json({ error: "Give a reason; the person sees it." }, 400);
  if (until !== null && until <= now()) return c.json({ error: "The end has to be in the future." }, 400);
  const u = await personById(c.env, c.req.param("id"));
  if (!u) return c.json({ error: "No Planary account with that id." }, 404);
  if (u.banned_at) return c.json({ error: "This account is banned; a suspension changes nothing." }, 409);
  await suspendUser(c.env, u.id, until, reason);
  return c.json({ person: person((await personById(c.env, u.id))!) });
});

app.post("/api/internal/people/:id/unsuspend", async (c) => {
  if (!internalKeyOk(c)) return c.json({ error: "not found" }, 404);
  const u = await personById(c.env, c.req.param("id"));
  if (!u) return c.json({ error: "No Planary account with that id." }, 404);
  await liftSuspension(c.env, u.id);
  return c.json({ person: person((await personById(c.env, u.id))!) });
});

/** Signs the account out on every device. It can sign in again (unless blocked). */
app.post("/api/internal/people/:id/sign-out", async (c) => {
  if (!internalKeyOk(c)) return c.json({ error: "not found" }, 404);
  const u = await personById(c.env, c.req.param("id"));
  if (!u) return c.json({ error: "No Planary account with that id." }, 404);
  await signOutEverywhere(c.env, u.id);
  return c.json({ person: person((await personById(c.env, u.id))!) });
});

/** The same permanent ban as /api/admin/users/:id/ban: closed everywhere, Vault deleted. Repeating retries the Vault. */
app.post("/api/internal/people/:id/ban", async (c) => {
  if (!internalKeyOk(c)) return c.json({ error: "not found" }, 404);
  const u = await personById(c.env, c.req.param("id"));
  if (!u) return c.json({ error: "No Planary account with that id." }, 404);
  await banUser(c.env, u.id);
  const vault = await deleteVault(c.env, u.id);
  return c.json({ person: person((await personById(c.env, u.id))!), vault });
});

/** Mails the person a notice planary-org wrote (suspended, restricted, lifted). */
app.post("/api/internal/people/:id/notice", async (c) => {
  if (!internalKeyOk(c)) return c.json({ error: "not found" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { subject?: unknown; heading?: unknown; body?: unknown };
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const notice = { subject: text(body.subject, 120), heading: text(body.heading, 120), body: text(body.body, 2000) };
  if (!notice.subject || !notice.heading || !notice.body) return c.json({ error: "subject, heading and body are needed" }, 400);
  const u = await userById(c.env, c.req.param("id"));
  if (!u) return c.json({ error: "No Planary account with that id." }, 404);
  if (!mailConfigured(c.env)) return c.json({ mailed: false });
  try {
    await sendNoticeMail(c.env, u.email, notice);
    return c.json({ mailed: true });
  } catch (error) {
    console.error("notice mail failed", error);
    return c.json({ mailed: false });
  }
});

/**
 * Account totals for the Planary Console's overview, asked for by planary-org.
 * Counts only: no account is listed. Answers 404 without the internal key.
 */
app.get("/api/internal/stats", async (c) => {
  const expected = c.env.INTERNAL_KEY;
  const given = c.req.header("x-internal-key");
  const encoder = new TextEncoder();
  if (!expected || !given || !safeEqual(encoder.encode(given), encoder.encode(expected))) return c.json({ error: "not found" }, 404);
  const days = Math.min(Math.max(Number.parseInt(c.req.query("days") ?? "30", 10) || 30, 1), 365);
  const DAY = 24 * HOUR;
  const end = Math.floor(now() / DAY) * DAY + DAY;
  const start = end - days * DAY;
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>();
  const { results } = await c.env.DB.prepare(
    "SELECT CAST((created_at - ?1) / ?2 AS INTEGER) AS d, COUNT(*) AS n FROM users WHERE created_at >= ?1 AND created_at < ?3 GROUP BY d",
  )
    .bind(start, DAY, end)
    .all<{ d: number; n: number }>();
  const signups = Array.from({ length: days }, () => 0);
  for (const r of results) if (r.d >= 0 && r.d < days) signups[r.d] = r.n;
  // Active today (UTC): signed in here, or an app refreshed its token (refresh tokens rotate on every use).
  const active = await c.env.DB.prepare(
    "SELECT COUNT(DISTINCT user_id) AS n FROM (SELECT user_id FROM sessions WHERE created_at >= ?1 UNION ALL SELECT user_id FROM refresh_tokens WHERE created_at >= ?1)",
  )
    .bind(end - DAY)
    .first<{ n: number }>();
  return c.json({ accounts: total?.n ?? 0, accountsNew: signups.reduce((a, b) => a + b, 0), signups, activeToday: active?.n ?? 0 });
});

app.notFound((c) => c.html(<MessagePage title="Not found" body="There's nothing at this address." action={{ href: "/", label: "Go to sign in" }} />, 404));

app.onError((error, c) => {
  console.error(error);
  return c.html(<MessagePage title="Something went wrong" body="That didn't work on our side. Please try again in a moment." action={{ href: "/", label: "Back to sign in" }} />, 500);
});

export default app;
