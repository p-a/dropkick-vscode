export type U64DeployMode = "run" | "load";

export interface U64DeployOptions {
  host: string;
  prg: Uint8Array;
  mode: U64DeployMode;
  password?: string;
  timeoutMs?: number;
}

export interface U64ResetOptions {
  host: string;
  password?: string;
  timeoutMs?: number;
}

export interface U64Response {
  status: number;
  message: string;
}

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_PRG_BYTES = 65538;

/**
 * Validate and normalize an Ultimate 64 host into an `http://host[:port]` base URL.
 * Accepts `192.168.1.64`, `192.168.1.64:80`, `http://192.168.1.64/`, or `[::1]:80`.
 */
export function normalizeU64BaseUrl(rawHost: string): string {
  let trimmed = rawHost.trim();
  if (trimmed.startsWith("http://")) {
    trimmed = trimmed.slice("http://".length);
  }
  trimmed = trimmed.replace(/\/+$/, "");

  if (trimmed.length === 0) {
    throw new Error("Ultimate 64 host cannot be empty.");
  }

  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (
      code <= 0x20 ||
      code === 0x7f ||
      trimmed[i] === "/" ||
      trimmed[i] === "?" ||
      trimmed[i] === "#" ||
      trimmed[i] === "@"
    ) {
      throw new Error(`Invalid Ultimate 64 host '${rawHost}'.`);
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    throw new Error(`Invalid Ultimate 64 host '${rawHost}'.`);
  }

  if (!parsed.hostname) {
    throw new Error(`Invalid Ultimate 64 host '${rawHost}'.`);
  }

  return parsed.origin;
}

export function validateU64Password(password?: string): void {
  if (!password) {
    return;
  }
  if (/[\r\n\0]/.test(password)) {
    throw new Error("Ultimate 64 password cannot contain CR, LF, or NUL characters.");
  }
}

function buildHeaders(password: string | undefined, hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "dropkick-vscode",
  };
  if (hasBody) {
    headers["Content-Type"] = "application/octet-stream";
  }
  if (password && password.length > 0) {
    headers["X-Password"] = password;
  }
  return headers;
}

/** `fetch` that says why it could not reach the device, instead of only "fetch failed". */
async function u64Fetch(
  baseUrl: string,
  endpoint: string,
  timeoutMs: number,
  init: RequestInit,
): Promise<Response> {
  try {
    return await fetch(`${baseUrl}${endpoint}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const { name, message, cause } = err as Error & { cause?: Error & { code?: string } };
    const reason =
      name === "TimeoutError"
        ? `no answer within ${timeoutMs} ms`
        : cause?.message || cause?.code || message;
    throw new Error(`Could not reach Ultimate 64 (${baseUrl}): ${reason}`, { cause: err });
  }
}

/**
 * Upload and run (`POST /v1/runners:run_prg`) or DMA-load (`POST /v1/runners:load_prg`)
 * a C64 PRG buffer on an Ultimate 64 / 1541 Ultimate-II+.
 */
export async function deployPrgToU64(opts: U64DeployOptions): Promise<U64Response> {
  if (opts.prg.byteLength < 2) {
    throw new Error("Cannot deploy empty PRG (missing 2-byte C64 load address header).");
  }
  if (opts.prg.byteLength > MAX_PRG_BYTES) {
    throw new Error(
      `PRG payload (${opts.prg.byteLength} bytes) exceeds 64 KiB C64 RAM limit (${MAX_PRG_BYTES} bytes).`,
    );
  }

  const baseUrl = normalizeU64BaseUrl(opts.host);
  validateU64Password(opts.password);

  const action = opts.mode === "load" ? "load_prg" : "run_prg";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const res = await u64Fetch(baseUrl, `/v1/runners:${action}`, timeoutMs, {
    method: "POST",
    headers: buildHeaders(opts.password, true),
    body: Buffer.from(opts.prg),
  });

  if (res.ok) {
    return {
      status: res.status,
      message: `Sent ${opts.prg.byteLength} bytes to Ultimate 64 (${baseUrl}) via ${action}.`,
    };
  }

  if (res.status === 403) {
    throw new Error(
      `Ultimate 64 (${baseUrl}) returned 403 Forbidden — run "Dropkick: Set Ultimate 64 Password" to configure X-Password.`,
    );
  }

  const bodyText = (await res.text().catch(() => "")).trim();
  throw new Error(
    `Ultimate 64 (${baseUrl}) ${action} failed with HTTP ${res.status}${bodyText ? `: ${bodyText}` : ""}`,
  );
}

/**
 * Reset the Ultimate 64 via `PUT /v1/machine:reset`.
 */
export async function resetU64(opts: U64ResetOptions): Promise<U64Response> {
  const baseUrl = normalizeU64BaseUrl(opts.host);
  validateU64Password(opts.password);

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const res = await u64Fetch(baseUrl, "/v1/machine:reset", timeoutMs, {
    method: "PUT",
    headers: buildHeaders(opts.password, false),
  });

  if (res.ok) {
    return {
      status: res.status,
      message: `Sent machine:reset to Ultimate 64 (${baseUrl}).`,
    };
  }

  if (res.status === 403) {
    throw new Error(
      `Ultimate 64 (${baseUrl}) returned 403 Forbidden — run "Dropkick: Set Ultimate 64 Password" to configure X-Password.`,
    );
  }

  const bodyText = (await res.text().catch(() => "")).trim();
  throw new Error(
    `Ultimate 64 (${baseUrl}) reset failed with HTTP ${res.status}${bodyText ? `: ${bodyText}` : ""}`,
  );
}
