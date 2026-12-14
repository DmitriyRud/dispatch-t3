// Only stable error codes reach diagnostics. Never persist response bodies or arbitrary fetch errors.
export class SourceError extends Error {
  retryAt?: number;
  constructor(message: string, retryAt?: number) {
    super(message);
    this.retryAt = retryAt;
  }
}

export const sourceError = (e: unknown) =>
  e instanceof SourceError
    ? e.message
    : e instanceof Error && ["TimeoutError", "AbortError"].includes(e.name)
      ? "timeout"
      : "invalid source data";

export async function publicGet(url: string, fetcher: typeof fetch, now: Date, timeout: number, etag?: string) {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { "User-Agent": "dispatch-t3", ...(etag ? { "If-None-Match": etag } : {}) },
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    if (e instanceof Error && ["TimeoutError", "AbortError"].includes(e.name)) throw e;
    throw new SourceError("network down");
  }
  if (!response.ok && response.status !== 304) {
    const header = response.headers.get("retry-after");
    const at = header && /^\d+$/.test(header) ? now.getTime() + Number(header) * 1000 : Date.parse(header ?? "");
    throw new SourceError("HTTP " + response.status, Number.isFinite(at) ? at : undefined);
  }
  return response;
}
