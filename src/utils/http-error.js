class PublicHttpError extends Error {}

export function publicHttpError(statusCode, message) {
  const error = new PublicHttpError(message);
  error.statusCode = statusCode;
  return error;
}

export function publicErrorMessage(error) {
  return error instanceof PublicHttpError ? error.message : undefined;
}
