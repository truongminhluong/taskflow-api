const recognizedNames = new Set([
  "Error", "TypeError", "ValidationError", "CastError", "MongoError",
  "MongoServerError", "MongoNetworkError", "MongoServerSelectionError",
  "CloudinaryError", "MulterError", "TokenExpiredError", "JsonWebTokenError",
]);
const recognizedCodes = new Set([
  "AUTH_FAILED", "EAUTH", "ECONNECTION", "ECONNREFUSED", "ECONNRESET",
  "EENVELOPE", "ENOTFOUND", "ESOCKET", "ETIMEDOUT", "ETLS", "LIMIT_FILE_SIZE",
  6, 7, 18, 50, 66, 89, 91, 112, 121, 189, 251, 9001, 11000,
]);

export function diagnosticErrorName(value) {
  return recognizedNames.has(value) ? value : undefined;
}

export function diagnosticErrorCode(value) {
  return recognizedCodes.has(value) ? value : undefined;
}

export function diagnosticHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

export function errorDiagnostics(error) {
  return {
    errorName: diagnosticErrorName(error?.name),
    errorCode: diagnosticErrorCode(error?.code),
  };
}
