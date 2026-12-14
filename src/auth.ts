/**
 * Browser sign-in: OAuth 2.1 authorization code with PKCE, the callback taken on this machine.
 * FLUX_API_KEY, when set, is used instead and nothing here runs.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const CLIENT_ID = "flux-mcp";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
export const NOT_SIGNED_IN =
  "Not signed in to Flux. Use the sign_in tool, or set FLUX_API_KEY.";

interface Stored {
  /** Which deployment issued these. Tokens are never sent to another one. */
  api_url: string;
  access_token: string;
  refresh_token: string;
  /** Epoch milliseconds. */
  expires_at: number;
}

const dir = () => process.env.FLUX_CONFIG_DIR ?? join(homedir(), ".config", "flux");
export const credentialsPath = () => join(dir(), "credentials.json");

async function read(apiUrl: string): Promise<Stored | null> {
  try {
    const stored = JSON.parse(await readFile(credentialsPath(), "utf8")) as Stored;
    return stored.api_url === apiUrl ? stored : null;
  } catch {
    return null;
  }
}

async function save(stored: Stored): Promise<void> {
  await mkdir(dir(), { recursive: true, mode: 0o700 });
  // Written aside and renamed, so another process never reads half a file.
  const temp = credentialsPath() + "." + process.pid;
  await writeFile(temp, JSON.stringify(stored), { mode: 0o600 });
  // Windows refuses to replace a file that a scanner or another client has open for a moment.
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(temp, credentialsPath());
    } catch (e) {
      if (attempt === 5) throw e;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
}

export const logout = () => rm(credentialsPath(), { force: true });

/** The token endpoint. Null when the server says the grant is spent or revoked. */
async function token(apiUrl: string, params: Record<string, string>): Promise<Stored | null> {
  const res = await fetch(apiUrl + "/api/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (json.error === "invalid_grant") return null;
  if (!res.ok || !json.access_token || !json.refresh_token) {
    throw new Error("Flux sign-in failed (HTTP " + res.status + "). Try again shortly.");
  }
  return {
    api_url: apiUrl,
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: Date.now() + Number(json.expires_in) * 1000,
  };
}

let refreshing: Promise<string> | null = null;

async function refresh(apiUrl: string, stale: Stored): Promise<string> {
  const next = await token(apiUrl, {
    grant_type: "refresh_token",
    refresh_token: stale.refresh_token,
  });
  if (next) {
    // The old refresh token is already spent, so a failed save must not also fail this call.
    await save(next).catch((e) => process.stderr.write("flux-mcp: could not save: " + e + "\n"));
    return next.access_token;
  }
  // Another client sharing this file may have just used that refresh token: take what it saved.
  await new Promise((r) => setTimeout(r, 1000));
  const current = await read(apiUrl);
  if (current && current.refresh_token !== stale.refresh_token) return current.access_token;
  // The file is left alone: deleting it could destroy tokens another client is saving right now.
  throw new Error(NOT_SIGNED_IN);
}

/** The token to send: the signed-in access token, refreshed when it is about to lapse. */
export async function accessToken(apiUrl: string): Promise<string> {
  const stored = await read(apiUrl);
  if (!stored) throw new Error(NOT_SIGNED_IN);
  if (stored.expires_at - Date.now() > 60_000) return stored.access_token;
  refreshing ??= refresh(apiUrl, stored).finally(() => (refreshing = null));
  return refreshing;
}

export function openBrowser(url: string): void {
  // No shell: cmd.exe would split the URL at each "&".
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  // The URL is printed as well, so a machine with no opener still works.
  spawn(command, args as string[], { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

const page = (text: string) =>
  "<!doctype html><meta charset=utf-8><title>Flux</title>" +
  "<body style='font:16px system-ui;margin:4rem auto;max-width:24rem'><p>" + text + "</p>";

/** Start a sign-in. Resolves once the callback server is listening, with the address to open and
 *  a promise that settles when the browser comes back. */
export async function startLogin(
  apiUrl: string,
  open: (url: string) => void = openBrowser,
  timeoutMs = LOGIN_TIMEOUT_MS,
): Promise<{ url: string; done: Promise<void> }> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  let redirectUri = "";
  let settle: (error?: Error) => void = () => {};

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // Anything without our state is not our browser coming back: ignore it and keep waiting.
    if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) {
      res.writeHead(404).end();
      return;
    }
    let failure: Error | undefined;
    try {
      const code = url.searchParams.get("code");
      if (!code) throw new Error("Sign-in was cancelled.");
      const tokens = await token(apiUrl, {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      });
      if (!tokens) throw new Error("The sign-in code expired. Start again.");
      await save(tokens);
    } catch (e) {
      failure = e instanceof Error ? e : new Error(String(e));
    }
    res
      .writeHead(failure ? 400 : 200, { "Content-Type": "text/html", Connection: "close" })
      .end(page(failure ? failure.message : "Signed in to Flux. You can close this tab."));
    settle(failure);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  redirectUri = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/callback";

  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => settle(new Error("Sign-in timed out.")), timeoutMs);
    settle = (error) => {
      clearTimeout(timer);
      server.close();
      if (error) reject(error);
      else resolve();
    };
  });

  const url =
    apiUrl + "/oauth/authorize?" +
    new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
  open(url);
  return { url, done };
}
