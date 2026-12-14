import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { NOT_SIGNED_IN, accessToken, credentialsPath, startLogin } from "../src/auth.js";

// A stand-in token endpoint: records what was posted and answers what each test asks for.
const posted: URLSearchParams[] = [];
let answer: Record<string, unknown> = {};
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    posted.push(new URLSearchParams(body));
    res.writeHead(answer.error ? 400 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer));
  });
});
let api = "";
let home = "";

before(async () => {
  home = await mkdtemp(join(tmpdir(), "flux-auth-"));
  process.env.FLUX_CONFIG_DIR = home;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
after(async () => {
  server.close();
  await rm(home, { recursive: true, force: true });
});

test("sign-in takes the callback, proves the verifier and saves the tokens", async () => {
  answer = { access_token: "user_sk_a", refresh_token: "flux_rt_a", expires_in: 3600 };
  const { url, done } = await startLogin(api, () => {});
  const sent = new URL(url).searchParams;
  const callback = sent.get("redirect_uri")!;
  assert.match(callback, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

  // A request with the wrong state is ignored and the sign-in keeps waiting.
  assert.equal((await fetch(callback + "?code=evil&state=nope")).status, 404);
  assert.equal(posted.length, 0);

  assert.equal((await fetch(callback + "?code=c1&state=" + sent.get("state"))).status, 200);
  await done;
  const form = posted.at(-1)!;
  assert.equal(form.get("code"), "c1");
  assert.equal(form.get("redirect_uri"), callback);
  assert.equal(
    createHash("sha256").update(form.get("code_verifier")!).digest("base64url"),
    sent.get("code_challenge"),
  );
  assert.equal(await accessToken(api), "user_sk_a");
  // Tokens are not handed to another deployment.
  await assert.rejects(accessToken("https://other.example"), { message: NOT_SIGNED_IN });
});

test("a cancelled sign-in fails", async () => {
  const { url, done } = await startLogin(api, () => {});
  const sent = new URL(url).searchParams;
  const failed = assert.rejects(done, /cancelled/);
  await fetch(sent.get("redirect_uri") + "?error=access_denied&state=" + sent.get("state"));
  await failed;
});

const expired = () =>
  writeFile(
    credentialsPath(),
    JSON.stringify({ api_url: api, access_token: "old", refresh_token: "flux_rt_old", expires_at: 0 }),
  );

test("a lapsed token is refreshed once and the new pair saved", async () => {
  await expired();
  posted.length = 0;
  answer = { access_token: "user_sk_b", refresh_token: "flux_rt_b", expires_in: 3600 };
  assert.deepEqual(await Promise.all([accessToken(api), accessToken(api)]), ["user_sk_b", "user_sk_b"]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.get("refresh_token"), "flux_rt_old");
  assert.match(await readFile(credentialsPath(), "utf8"), /flux_rt_b/);
});

test("a revoked sign-in is forgotten", async () => {
  await expired();
  answer = { error: "invalid_grant" };
  await assert.rejects(accessToken(api), { message: NOT_SIGNED_IN });
  await assert.rejects(readFile(credentialsPath()), { code: "ENOENT" });
});
