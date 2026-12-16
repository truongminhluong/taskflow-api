import {
  diagnosticErrorCode,
  diagnosticErrorName,
  diagnosticHttpStatus,
  errorDiagnostics,
} from "../utils/error-diagnostics.js";
import { publicErrorMessage } from "../utils/http-error.js";

const knownOperations = new Set([
  "create-next-recurring-occurrence",
  "cloudinary-upload",
  "forgot-password.lookup-user",
  "forgot-password.save-otp",
  "verify-reset-otp.consume-otp",
  "verify-reset-otp.record-attempt",
  "reset-password.consume-token",
]);

export function notFoundHandler(_req, res) {
  return res.status(404).json({ message: "Không tìm thấy API." });
}

export function errorHandler(err, _req, res, next) {
  if (res.headersSent) {
    return next(new Error("Lỗi máy chủ."));
  }

  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "JSON request không hợp lệ." });
  }

  if (err.name === "ValidationError") {
    return res.status(400).json({ message: "Dữ liệu không hợp lệ." });
  }

  if (err.name === "CastError") {
    return res.status(400).json({ message: "ID hoặc dữ liệu không hợp lệ." });
  }

  if (err.code === 11000) {
    return res.status(409).json({ message: "Dữ liệu đã tồn tại." });
  }

  const statusCode = err.statusCode >= 400 ? diagnosticHttpStatus(err.statusCode) ?? 500 : 500;
  if (statusCode >= 500) {
    console.error("Request failed", {
      operation: knownOperations.has(err.operation) ? err.operation : "http-request",
      ...errorDiagnostics(err),
      httpStatus: statusCode,
      causeName: diagnosticErrorName(err.cause?.name),
      causeCode: diagnosticErrorCode(err.cause?.code),
      upstreamErrorName: diagnosticErrorName(err.upstreamErrorName),
      upstreamErrorCode: diagnosticErrorCode(err.upstreamErrorCode),
      upstreamErrorStatusCode: diagnosticHttpStatus(err.upstreamErrorStatusCode),
    });
  }

  return res.status(statusCode).json({
    message: statusCode >= 500
      ? "Lỗi máy chủ."
      : publicErrorMessage(err) ?? "Yêu cầu không hợp lệ.",
  });
}
