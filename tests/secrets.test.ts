import { describe, expect, test } from "bun:test";
import { attachDiagnostics } from "../stage/cdp-helpers.ts";
import type { ManagedPage } from "../stage/cdp.ts";
import { maskBody, maskHeaders, maskUrl } from "../stage/secrets.ts";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl";

describe("masking what a request carries", () => {
  test("headers keep their names, cookie names and the kind of sign-in", () => {
    expect(
      maskHeaders({
        Authorization: "Bearer abc.def",
        "Proxy-Authorization": "secret-with-no-kind",
        Cookie: "session=s3cret; theme=dark",
        "set-cookie": "session=s3cret; Path=/; HttpOnly\ncsrf=t0ken; Secure",
        "X-Api-Key": "k-123",
        "X-CSRF-Token": "t-123",
        Referer: "http://localhost:3000/?access_token=abc&page=2",
        "Content-Type": "application/json",
      }),
    ).toEqual({
      Authorization: "Bearer •••",
      "Proxy-Authorization": "•••",
      Cookie: "session=•••; theme=•••",
      "set-cookie": "session=•••; Path=/; HttpOnly\ncsrf=•••; Secure",
      "X-Api-Key": "•••",
      "X-CSRF-Token": "•••",
      Referer: "http://localhost:3000/?access_token=•••&page=2",
      "Content-Type": "application/json",
    });
  });

  test("addresses keep everything but the secret parameters", () => {
    expect(maskUrl("https://ana:hunter2@api.test/v1/orders?key=AIza1&page=2&X-Amz-Signature=ff00#id_token=abc")).toBe(
      "https://ana:•••@api.test/v1/orders?key=•••&page=2&X-Amz-Signature=•••#id_token=•••",
    );
    expect(maskUrl("http://localhost:3000/orders?monkey=1&tokens=5")).toBe("http://localhost:3000/orders?monkey=1&tokens=5");
  });

  test("JSON bodies mask secret fields, also when the body was cut short", () => {
    const body = JSON.stringify({ email: "ana@test.io", password: 'hunt"er2', accessToken: "abc", otp: 123456, max_tokens: 100, token_type: "bearer", key: "color" });
    expect(JSON.parse(maskBody(body))).toEqual({
      email: "ana@test.io",
      password: "•••",
      accessToken: "•••",
      otp: "•••",
      max_tokens: 100,
      token_type: "bearer",
      key: "color",
    });
    expect(maskBody('{"id":1,"refresh_token":"abcdef')).toBe('{"id":1,"refresh_token":"•••"');
    expect(maskBody(`{"jws":"${JWT}"}`)).toBe('{"jws":"•••"}');
  });

  test("form bodies mask secret fields", () => {
    expect(maskBody("user=ana&password=hunter2&remember=1")).toBe("user=ana&password=•••&remember=1");
    expect(maskBody('--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--b--')).toBe(
      '--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n•••\r\n--b--',
    );
  });

  test("ordinary text stays as it is", () => {
    const html = '<a href="/orders?page=2&sort=date">Orders</a><script>const a = b === "x=1";</script>';
    const signInForm = '<form>\n<input type="password" name="password">\n\n<button type="submit">Sign in</button>\n</form>';
    const cursors = '{"cursor":"eyJwYWdlIjoyLCJsaW1pdCI6MjB9","nextPageToken":"page_2","input_tokens":120}';
    for (const text of [html, signInForm, cursors]) expect(maskBody(text)).toBe(text);
  });

  test("the names secrets go by in forms, keys and confirmations", () => {
    for (const name of ["secret_key", "secretKey", "signing_key", "password_confirmation", "passwordConfirm", "password2", "_csrf", "session", "cookie", "auth", "totp", "otp_code", "card_cvv", "user_pin", "passcode", "connect.sid", "client-secret"]) {
      expect(maskBody(JSON.stringify({ [name]: "s3cret" })), name).not.toContain("s3cret");
      expect(maskBody(`${name}=s3cret&page=2`), name).toBe(`${name}=•••&page=2`);
    }
    expect(maskBody("user[password]=hunter2&user%5Bpassword%5D=hunter2&user[name]=ana")).toBe("user[password]=•••&user%5Bpassword%5D=•••&user[name]=ana");
  });

  test("a masked JSON body is still JSON", () => {
    const bodies = ['{"html":"<a href=\\"/reset?token=abc\\">Reset</a>"}', '{"pin":1e5,"otp":1.5e+5}', '{"tokens":["a"],"secrets":["tok_a","tok_b"],"otp":[1,2,3]}', '{"payload":"{\\"password\\":\\"hunter2\\",\\"id\\":1}"}', '{"body":"password=hunter2&user=ana"}'];
    expect(bodies.map((body) => JSON.parse(maskBody(body)))).toEqual([
      { html: '<a href="/reset?token=•••">Reset</a>' },
      { pin: "•••", otp: "•••" },
      { tokens: ["a"], secrets: "•••", otp: "•••" },
      { payload: '{"password":"•••","id":1}' },
      { body: "password=•••&user=ana" },
    ]);
  });

  test("a multipart secret of several lines is masked to the next part, also when cut short", () => {
    const part = '--b\r\nContent-Disposition: form-data; name="private_key"; filename="k.pem"\r\nContent-Type: text/plain\r\n\r\n';
    const key = "-----BEGIN PRIVATE KEY-----\r\nMIIEvQ\r\nIBADAN";
    expect(maskBody(`${part}${key}`)).toBe(`${part}•••`);
    expect(maskBody(`${part}MIIEvQ\r\nIBADAN\r\n--b\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--b--`)).toBe(
      `${part}•••\r\n--b\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--b--`,
    );
    expect(maskBody(`${part}${key}\r\n-----END PRIVATE KEY-----\r\n--b--`)).not.toContain("MIIEvQ");
  });

  test("a sign-in in an address is masked with or without a user name, in any scheme and header", () => {
    expect(maskUrl("https://ghp_secret123@api.github.com/user")).toBe("https://•••@api.github.com/user");
    expect(maskUrl("my-app://ana:hunter2@api.test/v1")).toBe("my-app://ana:•••@api.test/v1");
    expect(maskUrl("https://api.test/@ana?mail=ana@test.io")).toBe("https://api.test/@ana?mail=ana@test.io");
    expect(maskHeaders({ Link: '<https://ana:hunter2@api.test/v1>; rel="next"', "Set-Cookie": " session=s3cret; Path=/", "X-API_KEY": "k", "X-Private-Key": "k", "X-Passphrase": "k" })).toEqual({
      Link: '<https://ana:•••@api.test/v1>; rel="next"',
      "Set-Cookie": " session=•••; Path=/",
      "X-API_KEY": "•••",
      "X-Private-Key": "•••",
      "X-Passphrase": "•••",
    });
  });

  test("headers that say why a sign-in failed stay readable", () => {
    const headers = { "WWW-Authenticate": 'Bearer realm="api", error="invalid_token"', "X-Author": "Ana" };
    expect(maskHeaders(headers)).toEqual(headers);
  });

  test("known kinds of keys are masked wherever they are", () => {
    expect(maskBody(`{"key":"sk_live_abcdef123456","note":"use ghp_${"a".repeat(36)}"}`)).toBe('{"key":"•••","note":"use •••"}');
  });

  test("a large body is masked in a moment, whatever is in it", () => {
    const pieces = ['<a name="x">', 'name="', 'name="a"\n', '<input name="password">', 'Content-Disposition: form-data; name="a"\n', "eyJ", '\\"a', '"a":', '"a":[', "a=1&", "a://", "http://a", "eyJaaaaaaaaa.", "-", "a.", "[", "%5B"];
    for (const piece of pieces) {
      const body = piece.repeat(Math.ceil(32_000 / piece.length));
      const start = performance.now();
      maskBody(body);
      maskUrl(body);
      expect(performance.now() - start, piece).toBeLessThan(150);
    }
  });
});

test("Stage keeps no secret of a request it records", async () => {
  const handlers = new Map<string, (params: Record<string, unknown>) => void>();
  const page = {
    on: (method: string, handler: (params: Record<string, unknown>) => void) => {
      handlers.set(method, handler);
      return () => {};
    },
    send: async () => ({ body: '{"access_token":"s3cret-response"}' }),
  } as unknown as ManagedPage;
  const diagnostics = attachDiagnostics(page);
  const url = "http://localhost:3000/login?token=s3cret-url";

  handlers.get("Network.requestWillBeSent")!({
    requestId: "1",
    type: "Fetch",
    request: { url, method: "POST", headers: { Cookie: "session=s3cret-cookie" }, postData: '{"password":"s3cret-body"}' },
  });
  handlers.get("Network.responseReceived")!({ requestId: "1", response: { url, status: 500, headers: { "Set-Cookie": "session=s3cret-set" } } });
  handlers.get("Network.loadingFinished")!({ requestId: "1" });

  expect(await diagnostics.getResponseBody("1")).toBe('{"access_token":"•••"}');
  expect(JSON.stringify([diagnostics.networkEntries, diagnostics.networkFailures()])).not.toContain("s3cret");
});
