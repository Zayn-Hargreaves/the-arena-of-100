import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const originalWindow = globalThis.window;

// Capture the initial presence + value of NEXT_PUBLIC_API_URL so the
// suite can restore it after the suite ends instead of unconditionally
// deleting it. Without this, a host that sets the env var (CI, dev
// shell, etc.) loses the value after the first test in the file.
const API_URL_ENV_KEY = "NEXT_PUBLIC_API_URL";
const originalApiUrlHadKey = Object.prototype.hasOwnProperty.call(
  process.env,
  API_URL_ENV_KEY,
);
const originalApiUrlValue = originalApiUrlHadKey
  ? process.env[API_URL_ENV_KEY]
  : undefined;

describe("api URL resolution", () => {
  beforeEach(() => {
    // Start each test from a clean no-override state so the
    // "no env override exists" case is deterministic.
    delete process.env[API_URL_ENV_KEY];
  });

  afterEach(() => {
    vi.resetModules();

    if (originalWindow) {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
      });
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  });

  it("falls back to localhost when no env override exists", async () => {
    // Sanity: with no env override and no host-derivation logic, the
    // module resolves to the dev fallback. (Host-derivation from
    // window.location is no longer implemented; if a future change
    // re-introduces it, add a dedicated assertion in a new test.)
    Object.defineProperty(globalThis, "window", {
      value: {
        location: {
          protocol: "http:",
          hostname: "192.168.1.106",
        },
      },
      configurable: true,
    });

    const apiModule = await import("./api");

    expect(apiModule.API_URL).toBe("http://localhost:3001");
  });

  it("respects NEXT_PUBLIC_API_URL when configured", async () => {
    process.env.NEXT_PUBLIC_API_URL = "https://api.example.com";

    const apiModule = await import("./api");

    expect(apiModule.API_URL).toBe("https://api.example.com");
  });
});

describe("apiFetch CSRF signal handling", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    document.cookie = "csrf_token=; Max-Age=0; path=/";
    vi.resetModules();
  });

  it("rejects promptly when caller signal aborts while waiting for CSRF token without aborting shared fetch", async () => {
    let csrfSignal: AbortSignal | undefined;
    let resolveCsrf!: (value: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/v1/auth/csrf-token")) {
        csrfSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveCsrf = resolve;
        });
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const { apiFetch } = await import("./api");
    const controller1 = new AbortController();
    const firstRequest = apiFetch("/api/v1/test", {
      method: "POST",
      signal: controller1.signal,
    });
    const secondRequest = apiFetch("/api/v1/test-2", {
      method: "POST",
    });

    controller1.abort();

    await expect(firstRequest).rejects.toMatchObject({ name: "AbortError" });
    expect(csrfSignal?.aborted).toBe(false);

    resolveCsrf(
      new Response(JSON.stringify({ csrfToken: "tok-123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const secondResponse = await secondRequest;
    expect(secondResponse.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("preserves signal.reason when aborted while waiting for CSRF token or when already aborted", async () => {
    let resolveCsrf!: (value: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/auth/csrf-token")) {
        return new Promise<Response>((resolve) => {
          resolveCsrf = resolve;
        });
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const { apiFetch } = await import("./api");

    const timeoutReason = new DOMException("Timed out", "TimeoutError");
    const waitingController = new AbortController();
    const waitingRequest = apiFetch("/api/v1/test-waiting", {
      method: "POST",
      signal: waitingController.signal,
    });
    waitingController.abort(timeoutReason);
    await expect(waitingRequest).rejects.toBe(timeoutReason);

    const preAbortedReason = new DOMException(
      "Already timed out",
      "TimeoutError",
    );
    const preAbortedController = new AbortController();
    preAbortedController.abort(preAbortedReason);
    const preAbortedRequest = apiFetch("/api/v1/test-pre-aborted", {
      method: "POST",
      signal: preAbortedController.signal,
    });
    await expect(preAbortedRequest).rejects.toBe(preAbortedReason);

    resolveCsrf(
      new Response(JSON.stringify({ csrfToken: "tok-456" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
});

describe("getCsrfToken cookie parsing", () => {
  afterEach(() => {
    document.cookie = "csrf_token=; Max-Age=0; path=/";
    document.cookie = "foo_csrf_token=; Max-Age=0; path=/";
  });

  it("matches only the exact csrf_token cookie name", async () => {
    document.cookie = "foo_csrf_token=wrong; path=/";
    const { getCsrfToken } = await import("./api");
    expect(getCsrfToken()).toBeNull();

    document.cookie = "csrf_token=right; path=/";
    expect(getCsrfToken()).toBe("right");
  });

  it("returns null instead of throwing on malformed percent-encoding", async () => {
    document.cookie = "csrf_token=%E0%A4%A; path=/";
    const { getCsrfToken } = await import("./api");
    expect(getCsrfToken()).toBeNull();
  });
});

// Restoration of NEXT_PUBLIC_API_URL must run AFTER the entire suite,
// not inside an `it` block (where beforeEach would already have deleted
// the env var). Putting it in afterAll guarantees the post-suite state
// is checked once, with no interference from per-test setup.
afterAll(() => {
  if (originalApiUrlHadKey) {
    process.env[API_URL_ENV_KEY] = originalApiUrlValue;
  } else {
    delete process.env[API_URL_ENV_KEY];
  }

  expect(
    Object.prototype.hasOwnProperty.call(process.env, API_URL_ENV_KEY),
  ).toBe(originalApiUrlHadKey);
  if (originalApiUrlHadKey) {
    expect(process.env[API_URL_ENV_KEY]).toBe(originalApiUrlValue);
  }
});
