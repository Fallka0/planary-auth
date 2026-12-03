/** Native apps that sign in through ASWebAuthenticationSession (or the Android equivalent) and get
 * their tokens back on a custom URL scheme rather than a website. */
const APP_NAMES: Record<string, string> = {
  "ch.mykyta.apex:": "the Apex app",
};

/** Exact return URLs of native apps, from ALLOWED_APP_RETURN_URLS. */
export function appReturnUrls(env: { ALLOWED_APP_RETURN_URLS?: string }): string[] {
  return (env.ALLOWED_APP_RETURN_URLS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
}

/** Where the person goes back to, in words: the website's host or the app's name. */
export function returnLabel(returnTo: string): string {
  const url = new URL(returnTo);
  if (url.protocol === "https:" || url.protocol === "http:") return url.host;
  return APP_NAMES[url.protocol] ?? "the app";
}
