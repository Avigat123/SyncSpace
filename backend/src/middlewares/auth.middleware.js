import jwt from "jsonwebtoken";
import User from "../models/user.model.js";

const authMiddleware = async (req, res, next) => {
    const token = req.cookies?.token;

    if (!token || typeof token !== "string") {
        return res.status(401).json({
            success: false,
            message: "Unauthorized",
        });
    }

    let decoded;
    try {
        decoded = jwt.verify(
            token,
            process.env.JWT_SECRET
        );
    } catch {
        return res.status(401).json({
            success: false,
            message: "Unauthorized",
        });
    }

    const userId = decoded?.userId ?? decoded?.id;
    if (!userId) {
        return res.status(401).json({
            success: false,
            message: "Unauthorized",
        });
    }

    try {
        const user = await User.findById(userId).select("-password");

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        req.user = user;
        return next();
    } catch (error) {
        console.error("[authMiddleware] Failed to verify user:", error?.message || error);
        return res.status(503).json({
            success: false,
            message: "Service temporarily unavailable",
        });
    }
};

export default authMiddleware;