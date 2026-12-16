import multer from "multer";
import { publicErrorMessage, publicHttpError } from "../utils/http-error.js";

const allowedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

export const taskAttachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
    fields: 0,
    parts: 1,
  },
  fileFilter(req, file, callback) {
    if (!allowedMimeTypes.has(file.mimetype)) {
      callback(publicHttpError(400, "Chỉ chấp nhận ảnh JPEG, PNG hoặc WebP."));
      return;
    }
    callback(null, true);
  },
});

export function requireTaskAttachmentFile(req, res, next) {
  if (!req.file) {
    return res.status(400).json({
      message: "Cần gửi một tệp ảnh trong trường file.",
    });
  }
  return next();
}

export function taskAttachmentUploadError(err, req, res, next) {
  if (err instanceof multer.MulterError) {
    const statusCode = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(statusCode).json({
      message:
        statusCode === 413
          ? "Kích thước ảnh không được vượt quá 5 MB."
          : "Yêu cầu tải ảnh không hợp lệ.",
    });
  }
  const publicMessage = publicErrorMessage(err);
  if (err.statusCode === 400 && publicMessage) {
    return res.status(400).json({ message: publicMessage });
  }
  return next(err);
}
