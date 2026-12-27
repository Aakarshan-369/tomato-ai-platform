/** Errors shaped exactly like OpenAI's, so existing SDKs handle them. */
export class ApiError extends Error {
  status: number; code: string; type: string; headers: Record<string, string>;
  constructor(status: number, code: string, message: string, type = "invalid_request_error", headers: Record<string, string> = {}) {
    super(message); this.status = status; this.code = code; this.type = type; this.headers = headers;
  }
  body() { return { error: { message: this.message, type: this.type, param: null, code: this.code } }; }
}
