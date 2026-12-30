/** Error type with a stable HTTP status and machine-readable code. */
export class BridgeError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function errorPayload(error) {
  if (error instanceof BridgeError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export function errorMessage(error) {
  if (error instanceof Error) {
    const cause = error.cause;
    if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ECONNREFUSED') {
      return `${error.message} (connection refused)`;
    }
    return error.message;
  }
  return String(error);
}
