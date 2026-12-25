// ============================================================
// API Configuration & Client
// ============================================================

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001";

export function getCsrfToken(): string | null {
  if (typeof document === "undefined") return null;
  const match = /(?:^|;\s*)csrf_token=([^;]+)/.exec(document.cookie);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

let csrfTokenPromise: Promise<string | null> | null = null;

export async function ensureCsrfToken(): Promise<string | null> {
  const existing = getCsrfToken();
  if (existing) return existing;
  if (typeof window === "undefined") return null;

  csrfTokenPromise ??= (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${API_URL}/api/v1/auth/csrf-token`, {
        credentials: "include",
        signal: controller.signal,
        cache: "no-store",
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          csrfToken?: string;
          data?: { csrfToken?: string };
        };
        return raw.data?.csrfToken || raw.csrfToken || getCsrfToken();
      }
    } catch {
      // ignore fetch failures / timeout aborts
    } finally {
      clearTimeout(timer);
      csrfTokenPromise = null;
    }
    return getCsrfToken();
  })();

  return csrfTokenPromise;
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function apiFetch(
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const url = path.startsWith("http") ? path : `${API_URL}${path}`;
  const method = options.method?.toUpperCase() ?? "GET";
  const isMutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);

  const headers = new Headers(options.headers);

  if (isMutating) {
    // Mutating requests must include the csrf_token cookie AND the
    // matching X-CSRF-Token header so the server-side CsrfGuard can
    // validate the double-submit pattern on cross-origin requests.
    let csrfToken = getCsrfToken();
    if (!csrfToken && typeof window !== "undefined") {
      csrfToken = await awaitWithSignal(ensureCsrfToken(), options.signal);
    }
    if (csrfToken) {
      headers.set("X-CSRF-Token", csrfToken);
    }
  }

  return fetch(url, {
    ...options,
    headers,
    credentials: isMutating ? "include" : options.credentials,
  });
}
