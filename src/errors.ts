export class HttpError extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;

  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.headers = headers;
  }
}

export class BadRequest extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

export class Unauthorized extends HttpError {
  constructor(message = 'Missing or invalid API token.') {
    super(401, message);
  }
}

export class Forbidden extends HttpError {
  constructor(message = 'The requested destination is not allowed.') {
    super(403, message);
  }
}

export class NotFound extends HttpError {
  constructor(message = 'Not found.') {
    super(404, message);
  }
}

export class RequestTimeout extends HttpError {
  constructor(message = 'The request took longer than the allowed time.') {
    super(408, message);
  }
}

export class Conflict extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

export class PayloadTooLarge extends HttpError {
  constructor(limitBytes: number) {
    super(413, `Request body exceeds the ${limitBytes} byte limit.`);
  }
}

export class TooManyRequests extends HttpError {
  constructor(message = 'Too many requests are being processed; the queue is full.') {
    super(429, message);
  }
}

export class ServerError extends HttpError {
  constructor(message = 'Internal server error.') {
    super(500, message);
  }
}

export class NotImplemented extends HttpError {
  constructor(message: string) {
    super(501, message);
  }
}

export class BadGateway extends HttpError {
  constructor(message: string) {
    super(502, message);
  }
}

export class ServiceUnavailable extends HttpError {
  constructor(message = 'The server is overloaded; try again shortly.') {
    super(503, message);
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown error';
}
