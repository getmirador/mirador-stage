const MASK = "•••";

const SECRET_WORDS =
  "passwords?|passwd|passphrase|passcode|pwd|secrets?|tokens?|jwt|csrf|xsrf|cookies?|credentials?|authorization|signature|totp|bearer|(?:api|access|private|secret|signing|encryption|session|subscription)[-_]?key|session[-_]?id|password[-_]?(?:confirm|confirmation|repeat|again|2)";
const SECRET_NAME = new RegExp(`(?:${SECRET_WORDS})$|(?:^|[-_.])(?:pass|sid|sig|otp|pin|cvv|cvc|auth|session)$|^otp[-_]?code$`, "i");
/** Names that end like a secret, but say where a list goes on, how much was used, or how something looks. */
const PLAIN_NAME = /(?:page|continuation|sync|design|max|min|total|input|output|prompt|completion|cached|reasoning)[-_]?tokens?$|^tokens$/i;
const SECRET_HEADER = new RegExp(`(?:^|[-_])auth(?:$|[-_])|${SECRET_WORDS}|session`, "i");
const HEADER_ABOUT_SIGN_IN = /^(?:www|proxy)-authenticate$/i;

const JWT = /\beyJ[\w-]{8,}(?:\.[\w-]{8,}(?:\.[\w-]*)?|\.?$)/g;
const KNOWN_KEY = /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)[-_][\w-]{8,}|\bgh[opsur]_\w{16,}|\bgithub_pat_\w{16,}|\bxox[abeoprs]-[\w-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;

const JSON_TEXT = String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)`;
const JSON_NUMBER = String.raw`-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?`;
const JSON_LIST = String.raw`\[(?:[^\[\]{}"]|"(?:[^"\\]|\\[\s\S])*(?:"|\\?$))*(?:\]|$)`;
const JSON_FIELD = new RegExp(String.raw`("([^"\\]+)"\s*:\s*)(${JSON_TEXT}|${JSON_NUMBER}|${JSON_LIST})`, "g");
/** A field of JSON kept as text inside other JSON, where each quote has a backslash. */
const JSON_FIELD_IN_TEXT = /(\\"([^"\\]+)\\"\s*:\s*)(\\"[^"\\]*(?:\\"|$)|-?\d[\d.]*)/g;
const FORM_FIELD = /(^|["?&#])([^=&?#\s"'<>\\]+)=([^&#\s"'<>\\]+)/g;
const MULTIPART_PART = /^(content-disposition:\s*form-data;[^\r\n]*?\bname="([^"\r\n]+)"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n){0,8}\r?\n)([\s\S]*?)(?=\r?\n--|$(?![\s\S]))/gim;

/** user[password] in a form is the password of a user. */
function innermostName(name: string): string {
  return /(?:\[|%5B)([^[\]%]+)(?:\]|%5D)$/i.exec(name)?.[1] ?? name;
}

function isSecretField(name: string): boolean {
  const innermost = innermostName(name);
  return SECRET_NAME.test(innermost) && !PLAIN_NAME.test(innermost);
}

/** Google and others take an API key as plain `key` in an address, where in a body it names any key and value pair. */
const isSecretParam = (name: string) => isSecretField(name) || name.toLowerCase() === "key";

const maskTokens = (text: string) => text.replace(JWT, MASK).replace(KNOWN_KEY, MASK);
const maskCookies = (value: string) => value.replace(/(^|;\s*)([^=;\s]+)=[^;]*/g, `$1$2=${MASK}`);
const maskSetCookie = (value: string) => value.replace(/^(\s*[^=;\s]+)=[^;]*/gm, `$1=${MASK}`);
const maskCredentials = (value: string) => value.replace(/^((?:Basic|Bearer|Digest|Token)\s+)?.*$/is, `$1${MASK}`);

function maskHeader(name: string, value: string): string {
  if (/^cookie$/i.test(name)) return maskCookies(value);
  if (/^set-cookie$/i.test(name)) return maskSetCookie(value);
  if (SECRET_HEADER.test(name) && !HEADER_ABOUT_SIGN_IN.test(name)) return maskCredentials(value);
  return maskUrl(value);
}

/** Headers with cookies, sign-ins and keys masked; cookie names and the kind of sign-in stay, for debugging. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, maskHeader(name, value)]));
}

export function maskUrl(url: string): string {
  const withoutSignIn = url.replace(/(\b[a-z][a-z0-9+.-]{0,30}:\/\/)(?:([^/?#@:\s]*):)?[^/?#@\s]+@/gi, (_, scheme: string, user?: string) => `${scheme}${user === undefined ? "" : `${user}:`}${MASK}@`);
  return maskTokens(withoutSignIn.replace(FORM_FIELD, (field, start: string, name: string) => (isSecretParam(name) ? `${start}${name}=${MASK}` : field)));
}

/** A route is labelled with its address, and a page without a title takes its address for one. */
const ADDRESS_FIELD = /^(?:url|baselineUrl|label|title)$/;

/** A copy with the secrets masked in every page address it holds, at any depth. */
export const maskAddresses = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value), (field, held) => (typeof held === "string" && ADDRESS_FIELD.test(field) ? maskUrl(held) : held));

export const withoutSecretHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name, value]) => maskHeader(name, value) === value));

/** A request or response body, whole or cut short, with the values of password, token and key fields masked. */
export function maskBody(body: string): string {
  const masked = body
    .replace(JSON_FIELD, (field, start: string, name: string) => (isSecretField(name) ? `${start}"${MASK}"` : field))
    .replace(JSON_FIELD_IN_TEXT, (field, start: string, name: string) => (isSecretField(name) ? `${start}\\"${MASK}\\"` : field))
    .replace(MULTIPART_PART, (part, start: string, name: string) => (isSecretField(name) ? `${start}${MASK}` : part))
    .replace(FORM_FIELD, (field, start: string, name: string) => (isSecretField(name) ? `${start}${name}=${MASK}` : field));
  return maskTokens(masked);
}
