/** A request body (engine `HttpContent` from `Http.CreateJsonContent`). */
export class HttpContent {
  /** @param body The body text. @param contentType Its media type. */
  constructor(readonly body: string, readonly contentType: string) {}

  /** The body text (C# `HttpContent.ReadAsStringAsync`). */
  readAsStringAsync(): Promise<string> {
    return Promise.resolve(this.body);
  }
}

/** A response (C# `HttpResponseMessage`): status, body, and `dispose` for `using` blocks. */
export class HttpResponseMessage {
  /** @param statusCode HTTP status. @param text The body, already read. */
  constructor(readonly statusCode: number, private readonly text: string) {}

  /** A 2xx status (C# `IsSuccessStatusCode`). */
  get isSuccessStatusCode(): boolean {
    return this.statusCode >= 200 && this.statusCode < 300;
  }

  /** The body (C# `Content.ReadAsStringAsync()`). */
  get content(): HttpContent {
    return new HttpContent(this.text, "");
  }

  /** Nothing to release; kept for ported `using` blocks. */
  dispose(): void {}
}

/** Headers as C# passes them (a dictionary) or as a plain object. */
type HeaderSource = ReadonlyMap<string, string> | Record<string, string> | null | undefined;

/** Headers as a plain object. */
function headerObject(headers: HeaderSource): Record<string, string> {
  if (!headers)
    return {};

  return headers instanceof Map ? Object.fromEntries(headers) : { ...(headers as Record<string, string>) };
}

/**
 * Engine `Http`: web requests from game code, on the dedicated server and in the browser alike (both have `fetch`).
 * `requestAsync` resolves with the response whatever its status, and rejects only when the request could not be made.
 */
export const Http = {
  /** A JSON body for a value (engine `Http.CreateJsonContent`). */
  createJsonContent(value: unknown): HttpContent {
    return new HttpContent(JSON.stringify(value instanceof Map ? Object.fromEntries(value) : value), "application/json");
  },

  /** Send a request (engine `Http.RequestAsync`). */
  async requestAsync(url: string, method = "GET", content: HttpContent | null = null, headers?: HeaderSource): Promise<HttpResponseMessage> {
    const all = headerObject(headers);
    if (content && !Object.keys(all).some((k) => k.toLowerCase() === "content-type"))
      all["Content-Type"] = content.contentType;

    const response = await fetch(url, { method, headers: all, body: content?.body });
    return new HttpResponseMessage(response.status, await response.text());
  },

  /** Send a request and return the body text (engine `Http.RequestStringAsync`). */
  async requestStringAsync(url: string, method = "GET", content: HttpContent | null = null, headers?: HeaderSource): Promise<string> {
    const response = await Http.requestAsync(url, method, content, headers);
    return response.content.body;
  },

  /** Send a request and parse the body as JSON (engine `Http.RequestJsonAsync`). */
  async requestJsonAsync<T>(url: string, method = "GET", content: HttpContent | null = null, headers?: HeaderSource): Promise<T> {
    return JSON.parse(await Http.requestStringAsync(url, method, content, headers)) as T;
  },
};
