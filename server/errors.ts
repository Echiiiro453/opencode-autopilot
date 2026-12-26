export class HttpError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 413 | 500 | 502, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

/**
 * A task/configuration problem that retrying unchanged cannot fix
 * (for example an unknown model or agent). The scheduler fails the task
 * with this message instead of treating it as an unconfirmed delivery.
 */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}
