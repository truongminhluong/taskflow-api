import jwt from "jsonwebtoken";
import User from "../models/user.model.js";

const verifiedSession = Symbol("verifiedSession");

export async function authMiddleware(req, res, next) {
  if (req[verifiedSession]) return next();

  const authorization = req.headers.authorization;

  if (!authorization?.startsWith("Bearer ")) {
    return res.status(401).json({
      message: "Bạn cần đăng nhập để thực hiện thao tác này.",
    });
  }

  const token = authorization.slice(7).trim();

  if (!token) {
    return res.status(401).json({
      message: "Token không hợp lệ.",
    });
  }

  const secret = process.env.JWT_SECRET;

  if (!secret || secret.length < 32) {
    return res.status(500).json({
      message: "Máy chủ chưa cấu hình xác thực.",
    });
  }

  try {
    const payload = jwt.verify(token, secret, {
      algorithms: ["HS256"],
    });

    if (
      !payload ||
      typeof payload !== "object" ||
      typeof payload.userId !== "string" ||
      !/^[a-fA-F0-9]{24}$/.test(payload.userId)
    ) {
      return res.status(401).json({
        message: "Token không hợp lệ.",
      });
    }

    // Previously issued tokens have an implicit version of zero. The first
    // password reset increments the stored version and invalidates them.
    const version = payload.sessionVersion === undefined ? 0 : payload.sessionVersion;
    if (!Number.isSafeInteger(version) || version < 0) {
      return res.status(401).json({ message: "Token không hợp lệ." });
    }
    const activeSession = await User.exists({
      _id: payload.userId,
      ...(version === 0
        ? { $or: [{ sessionVersion: 0 }, { sessionVersion: { $exists: false } }] }
        : { sessionVersion: version }),
    });
    if (!activeSession) {
      return res.status(401).json({ message: "Phiên đăng nhập đã hết hiệu lực." });
    }

    req.user = {
      userId: payload.userId,
    };
    req[verifiedSession] = true;

    return next();
  } catch (error) {
    if (
      error.name === "TokenExpiredError" ||
      error.name === "JsonWebTokenError" ||
      error.name === "NotBeforeError"
    ) {
      return res.status(401).json({
        message: "Token không hợp lệ hoặc đã hết hạn.",
      });
    }

    return next(error);
  }
}
