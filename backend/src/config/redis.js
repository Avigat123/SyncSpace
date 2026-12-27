import "./env.js";
import { createClient } from "redis";

const REDIS_CACHE_KEY = "__syncspaceRedisCache";
const CONNECT_TIMEOUT_MS = 5000;
const KEEPALIVE_INITIAL_DELAY_MS = 30000;
const CLOSE_TIMEOUT_MS = 2000;

function getRedisCache() {
    if (!globalThis[REDIS_CACHE_KEY]) {
        globalThis[REDIS_CACHE_KEY] = {
            url: null,
            pubClient: null,
            pubPromise: null,
            adapterSubClient: null,
            adapterSubPromise: null,
            status: "uninitialized", // 'uninitialized' | 'connecting' | 'connected' | 'disconnected' | 'disabled_standalone'
            isConnected: false,
            hasConnected: false,
            adapterSubHasConnected: false,
        };
    }
    return globalThis[REDIS_CACHE_KEY];
}

function getRedisUrl() {
    return process.env.REDIS_URL || "redis://localhost:6379";
}

/**
 * Redacts credentials from Redis URLs before logging or throwing errors.
 */
export function sanitizeRedisUrl(url) {
    if (!url) return "<unset>";
    try {
        const parsed = new URL(url);
        const port = parsed.port ? `:${parsed.port}` : "";
        return `${parsed.protocol}//${parsed.hostname}${port}`;
    } catch {
        return "<invalid-redis-url>";
    }
}

/**
 * Formats Redis and socket errors cleanly, unpacking AggregateErrors
 * (such as multi-address ECONNREFUSED/EACCES) to provide readable log output.
 */
export function formatRedisError(err) {
    if (!err) return "Unknown error";
    if (err.errors && Array.isArray(err.errors) && err.errors.length > 0) {
        return err.errors.map((e) => e.message || e.code).join(", ");
    }
    return err.message || err.code || String(err);
}

/**
 * Returns true if Redis is strictly required for application startup.
 * Defaults to true in production unless explicitly set to 'false'.
 * Defaults to false in development unless explicitly set to 'true'.
 */
export const isRedisMandatory = () => {
    if (process.env.REDIS_REQUIRED !== undefined) {
        return process.env.REDIS_REQUIRED === "true";
    }
    return process.env.NODE_ENV === "production";
};

/**
 * Shared TCP/TLS socket options compatible with node-redis v6 and Upstash (rediss://).
 * Do not override socket.tls so node-redis enables TLS automatically for rediss:// URLs.
 */
export function createRedisSocketOptions(hasConnectedFn) {
    return {
        connectTimeout: CONNECT_TIMEOUT_MS,
        keepAlive: true,
        keepAliveInitialDelay: KEEPALIVE_INITIAL_DELAY_MS,
        reconnectStrategy: (retries) => {
            // During initial startup before first successful connection:
            // Stop immediately if connection fails so callers can decide
            // whether to fail closed (REDIS_REQUIRED=true) or enter standalone fallback.
            if (!hasConnectedFn()) {
                return false;
            }
            // Once connected, attempt reconnection with bounded linear backoff.
            return Math.min(retries * 500, 3000);
        },
    };
}

/**
 * Safely closes a node-redis client, falling back to destroy() if quit() hangs or fails.
 */
export async function closeRedisClientSafely(client) {
    if (!client) return;

    let timer;
    try {
        if (client.isOpen) {
            await Promise.race([
                client.quit(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("Redis quit timeout")), CLOSE_TIMEOUT_MS);
                    timer.unref?.();
                }),
            ]);
        }
    } catch {
        try {
            client.destroy();
        } catch {
            // Ignore errors while tearing down a broken socket.
        }
    } finally {
        if (timer) clearTimeout(timer);
        try {
            if (client.isOpen) {
                client.destroy();
            }
        } catch {
            // Ignore destroy errors during cleanup.
        }
    }
}

function createManagedPublisherClient(redisUrl) {
    const cache = getRedisCache();

    const client = createClient({
        url: redisUrl,
        socket: createRedisSocketOptions(() => cache.hasConnected),
    });

    // Always register the error listener immediately to prevent unhandled error events.
    client.on("error", (err) => {
        if (cache.pubClient !== client) return;
        cache.isConnected = false;
        // Suppress connection noise when running in standalone mode where Redis is intentionally disabled.
        if (cache.status !== "disabled_standalone" && cache.hasConnected) {
            console.warn("[Redis] Connection error:", formatRedisError(err));
            cache.status = "disconnected";
        }
    });

    client.on("connect", () => {
        if (cache.pubClient !== client) return;
        cache.status = "connecting";
        console.log("[Redis] Connecting...");
    });

    client.on("reconnecting", () => {
        if (cache.pubClient !== client) return;
        cache.isConnected = false;
        cache.status = "connecting";
        console.log("[Redis] Reconnecting...");
    });

    client.on("ready", () => {
        if (cache.pubClient !== client) return;
        cache.status = "connected";
        cache.isConnected = true;
        cache.hasConnected = true;
        console.log("[Redis] Connected successfully");
    });

    client.on("end", () => {
        if (cache.pubClient !== client) return;
        cache.isConnected = false;
        if (cache.status !== "disabled_standalone") {
            cache.status = "disconnected";
        }
    });

    return client;
}

/**
 * Returns the globally cached shared publisher client (connected via connectMainRedis).
 * Reused by both Socket.IO Redis adapter and Yjs Redis Pub/Sub publishers.
 */
export function getRedisPublisher() {
    return getRedisCache().pubClient;
}

/**
 * Lazily connects and caches the shared Redis publisher client.
 * Fails closed when Redis is mandatory (production or REDIS_REQUIRED=true).
 */
export async function connectMainRedis() {
    const cache = getRedisCache();
    const redisUrl = getRedisUrl();
    const safeUrl = sanitizeRedisUrl(redisUrl);

    if (cache.pubClient?.isReady && cache.url === redisUrl) {
        cache.status = "connected";
        cache.isConnected = true;
        cache.hasConnected = true;
        return true;
    }

    if (cache.pubPromise) {
        return cache.pubPromise;
    }

    // Wait-free check: if client is open and currently reconnecting, do not spawn a duplicate client.
    if (cache.pubClient?.isOpen && cache.url === redisUrl && cache.hasConnected) {
        return true;
    }

    const connectPromise = (async () => {
        // Dispose any stale or terminated client before creating a fresh one.
        if (cache.pubClient) {
            const previous = cache.pubClient;
            cache.pubClient = null;
            await closeRedisClientSafely(previous);
        }

        if (cache.adapterSubClient) {
            const previousSub = cache.adapterSubClient;
            cache.adapterSubClient = null;
            cache.adapterSubHasConnected = false;
            await closeRedisClientSafely(previousSub);
        }

        cache.url = redisUrl;
        cache.isConnected = false;
        cache.hasConnected = false;
        cache.status = "connecting";

        const client = createManagedPublisherClient(redisUrl);
        cache.pubClient = client;

        try {
            await client.connect();
            cache.status = "connected";
            cache.isConnected = true;
            cache.hasConnected = true;
            return true;
        } catch (err) {
            cache.isConnected = false;
            cache.hasConnected = false;
            const formatted = formatRedisError(err);

            if (cache.pubClient === client) {
                cache.pubClient = null;
            }
            await closeRedisClientSafely(client);

            if (isRedisMandatory()) {
                cache.status = "disconnected";
                throw new Error(`[Redis] Required connection to ${safeUrl} failed: ${formatted}`, {
                    cause: err,
                });
            }

            cache.status = "disabled_standalone";
            console.warn(
                `⚠️ [Redis] Redis is unavailable at ${safeUrl} (${formatted}). Starting in standalone single-instance mode (in-memory Socket.IO adapter). Cross-instance sync is disabled.`
            );
            return false;
        }
    })();

    cache.pubPromise = connectPromise;

    try {
        return await connectPromise;
    } finally {
        if (cache.pubPromise === connectPromise) {
            cache.pubPromise = null;
        }
    }
}

/**
 * Lazily creates, connects, and caches the dedicated subscriber client
 * required by @socket.io/redis-adapter (bufferMode subscriptions).
 */
export async function connectAdapterSubscriber() {
    const cache = getRedisCache();

    if (cache.adapterSubClient?.isReady) {
        return cache.adapterSubClient;
    }

    if (cache.adapterSubPromise) {
        return cache.adapterSubPromise;
    }

    if (cache.adapterSubClient?.isOpen && cache.adapterSubHasConnected) {
        return cache.adapterSubClient;
    }

    if (!cache.pubClient?.isOpen) {
        throw new Error("[Redis Adapter] Shared Redis publisher must be connected before creating subscriber");
    }

    const connectPromise = (async () => {
        if (cache.adapterSubClient) {
            const previous = cache.adapterSubClient;
            cache.adapterSubClient = null;
            cache.adapterSubHasConnected = false;
            await closeRedisClientSafely(previous);
        }

        const subClient = cache.pubClient.duplicate({
            socket: createRedisSocketOptions(() => cache.adapterSubHasConnected),
        });

        subClient.on("error", (err) => {
            if (cache.adapterSubClient !== subClient) return;
            if (cache.adapterSubHasConnected) {
                console.warn("[Redis Adapter Subscriber Error]", formatRedisError(err));
            }
        });

        subClient.on("reconnecting", () => {
            if (cache.adapterSubClient !== subClient) return;
            console.log("[Redis Adapter Subscriber] Reconnecting...");
        });

        subClient.on("ready", () => {
            if (cache.adapterSubClient !== subClient) return;
            cache.adapterSubHasConnected = true;
        });

        cache.adapterSubClient = subClient;

        try {
            await subClient.connect();
            cache.adapterSubHasConnected = true;
            return subClient;
        } catch (err) {
            cache.adapterSubHasConnected = false;
            if (cache.adapterSubClient === subClient) {
                cache.adapterSubClient = null;
            }
            await closeRedisClientSafely(subClient);
            throw new Error(
                `[Redis Adapter] Subscriber connection failed: ${formatRedisError(err)}`,
                { cause: err }
            );
        }
    })();

    cache.adapterSubPromise = connectPromise;

    try {
        return await connectPromise;
    } finally {
        if (cache.adapterSubPromise === connectPromise) {
            cache.adapterSubPromise = null;
        }
    }
}

/**
 * Gracefully closes the cached shared publisher and adapter subscriber clients.
 */
export async function closeRedisClients() {
    const cache = getRedisCache();
    const adapterSub = cache.adapterSubClient;
    const pubClient = cache.pubClient;

    cache.adapterSubClient = null;
    cache.pubClient = null;
    cache.adapterSubPromise = null;
    cache.pubPromise = null;
    cache.adapterSubHasConnected = false;
    cache.hasConnected = false;
    cache.isConnected = false;
    cache.status = "disconnected";

    await Promise.allSettled([
        closeRedisClientSafely(adapterSub),
        closeRedisClientSafely(pubClient),
    ]);
}

export function getRedisHealth() {
    const cache = getRedisCache();
    return {
        status: cache.status,
        connected: cache.isConnected,
        required: isRedisMandatory(),
    };
}

export function isRedisOperational() {
    const cache = getRedisCache();
    return cache.isConnected && cache.status === "connected" && Boolean(cache.pubClient?.isReady);
}
