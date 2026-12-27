import jwt from "jsonwebtoken";
import { parse as parseCookie } from "cookie";
import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";

function extractTokenFromCookieHeader(cookieHeader) {
    if (typeof cookieHeader !== "string" || cookieHeader.length === 0) {
        return null;
    }

    try {
        const parsed = parseCookie(cookieHeader);
        const token = parsed?.token;
        if (typeof token !== "string") {
            return null;
        }
        const trimmed = token.trim();
        return trimmed.length > 0 ? trimmed : null;
    } catch {
        return null;
    }
}

const socketAuth = async (socket, next) => {
    const token = extractTokenFromCookieHeader(socket.handshake?.headers?.cookie);

    if (!token) {
        return next(new ApiError(401, "Authentication required"));
    }

    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
        return next(new ApiError(401, "Invalid token"));
    }

    const userId = decoded?.userId ?? decoded?.id;
    if (!userId) {
        return next(new ApiError(401, "Invalid token"));
    }

    try {
        // Fetch the real User document so socket.user._id (Mongoose ObjectId)
        // is available — mirrors auth.middleware.js for HTTP routes.
        const user = await User.findById(userId).select("-password");

        if (!user) {
            return next(new ApiError(401, "User not found"));
        }

        socket.user = user;
        return next();
    } catch (error) {
        console.error("[socketAuth] Failed to verify user:", error?.message || error);
        return next(new ApiError(503, "Service temporarily unavailable"));
    }
};

export default socketAuth;