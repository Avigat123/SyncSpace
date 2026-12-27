function normalizeOrigin(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed) return null;

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return null;
        }
        return parsed.origin;
    } catch {
        return null;
    }
}

function normalizeVercelHostnameOrigin(hostname) {
    if (typeof hostname !== "string") return null;
    const trimmed = hostname.trim();
    if (!trimmed) return null;

    // Vercel system URL vars are bare hostnames (no scheme, path, query, or userinfo).
    if (/[\s/?#@\\]/.test(trimmed)) {
        return null;
    }

    return normalizeOrigin(`https://${trimmed}`);
}

/**
 * Computes the exact set of allowed CORS origins at request time:
 * 1. Explicit exact origins from comma-separated CLIENT_URL (local dev, custom domains, etc.).
 * 2. When running on Vercel, this deployment's own exact HTTPS origin(s):
 *    - VERCEL_URL (the specific generated deployment hostname)
 *    - VERCEL_BRANCH_URL (the Git branch alias for this deployment, if set)
 *    - VERCEL_PROJECT_PRODUCTION_URL (only when VERCEL_ENV === "production")
 *
 * Never allows wildcards, arbitrary *.vercel.app hosts, or origin: true.
 */
export function getAllowedOrigins(env = process.env) {
    const allowed = new Set();

    const configuredOrigins = (env.CLIENT_URL || "").split(",");
    for (const entry of configuredOrigins) {
        const normalized = normalizeOrigin(entry);
        if (normalized) {
            allowed.add(normalized);
        }
    }

    const isVercel = env.VERCEL === "1" || Boolean(env.VERCEL_ENV);
    if (isVercel) {
        const deploymentOrigin = normalizeVercelHostnameOrigin(env.VERCEL_URL);
        if (deploymentOrigin) {
            allowed.add(deploymentOrigin);
        }

        const branchOrigin = normalizeVercelHostnameOrigin(env.VERCEL_BRANCH_URL);
        if (branchOrigin) {
            allowed.add(branchOrigin);
        }

        if (env.VERCEL_ENV === "production") {
            const productionOrigin = normalizeVercelHostnameOrigin(env.VERCEL_PROJECT_PRODUCTION_URL);
            if (productionOrigin) {
                allowed.add(productionOrigin);
            }
        }
    }

    return allowed;
}

export function isOriginAllowed(origin, env = process.env) {
    // Allow non-browser / server-to-server requests that omit the Origin header.
    if (!origin) {
        return true;
    }

    const normalizedOrigin = normalizeOrigin(origin);
    if (!normalizedOrigin) {
        return false;
    }

    return getAllowedOrigins(env).has(normalizedOrigin);
}

/**
 * Request-time CORS origin callback shared by Express and Socket.IO.
 * Reads process.env on each call (safe with hoisted ESM imports).
 */
export function corsOriginValidator(origin, callback) {
    if (isOriginAllowed(origin)) {
        callback(null, true);
    } else {
        callback(new Error(`CORS: origin ${origin} not allowed`));
    }
}
