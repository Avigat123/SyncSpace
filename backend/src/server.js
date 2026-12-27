import "./config/env.js";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import app, { createApp } from "./app.js";
import initializeSocket from "./socket/index.js";
import connectDB from "./config/db.js";
import { connectMainRedis, closeRedisClients } from "./config/redis.js";
import {
    connectYjsRedis,
    closeYjsRedis,
    subscribeToYjsUpdates,
    subscribeToYjsRestores,
    subscribeToDocumentControl,
} from "./socket/yjsRedis.js";
import { handleDocumentControlEvent } from "./socket/documentAccessControl.js";
import { flushAllAccumulators } from "./socket/yjsAccumulator.js";

const PORT = process.env.PORT || 5000;
const INIT_STATE_KEY = "__syncspaceServerInitState";

function getInitStateMap() {
    if (!globalThis[INIT_STATE_KEY]) {
        globalThis[INIT_STATE_KEY] = new WeakMap();
    }
    return globalThis[INIT_STATE_KEY];
}

export function createHttpServer(expressApp = createApp()) {
    return http.createServer(expressApp);
}

// Reusable HTTP server instance exported without immediately binding a port.
export const server = createHttpServer(app);

let shutdownHandlersRegistered = false;

// Graceful shutdown: flush any pending Yjs document accumulators, then close Redis and HTTP server
export function registerShutdownHandlers(targetServer = server) {
    if (shutdownHandlersRegistered) return;
    shutdownHandlersRegistered = true;
    let isShuttingDown = false;

    const handleShutdown = async (signal) => {
        if (isShuttingDown) return;
        isShuttingDown = true;

        console.log(`\n[Server] Received ${signal}. Flushing pending Yjs accumulators to MongoDB...`);
        try {
            await flushAllAccumulators();
            console.log("[Server] All Yjs batches flushed successfully.");
        } catch (err) {
            console.error("[Server] Error during graceful Yjs flush:", err);
        }

        try {
            await closeYjsRedis();
            await closeRedisClients();
            console.log("[Server] Redis clients closed successfully.");
        } catch (err) {
            console.error("[Server] Error closing Redis clients:", err);
        }

        targetServer.close(() => {
            console.log("[Server] HTTP server closed.");
            process.exit(0);
        });
    };

    process.on("SIGTERM", () => handleShutdown("SIGTERM"));
    process.on("SIGINT", () => handleShutdown("SIGINT"));
}

/**
 * Initializes MongoDB, Redis (when enabled/required), Socket.IO on the shared HTTP server,
 * and Yjs Redis subscriptions. Idempotent per HTTP server and safe across concurrent calls.
 */
export async function initializeServer(targetServer = server) {
    const stateMap = getInitStateMap();
    const state = stateMap.get(targetServer) || {
        initialized: false,
        promise: null,
        redisAvailable: false,
        yjsConnected: false,
        yjsSubscribed: false,
        controlSubscribed: false,
        io: null,
    };

    if (state.initialized) {
        // O(1) readyState check when warm; reconnects automatically if MongoDB dropped.
        await connectDB();
        return {
            server: targetServer,
            io: state.io,
            redisAvailable: state.redisAvailable,
        };
    }

    if (state.promise) {
        return state.promise;
    }

    const initPromise = (async () => {
        // 1. Connect MongoDB (mandatory, cached globally)
        await connectDB();

        // 2. Connect Redis (mandatory in production or when REDIS_REQUIRED=true; optional in development)
        if (!state.redisAvailable) {
            state.redisAvailable = await connectMainRedis();
        }

        // 3. Connect Yjs Redis pub/sub clients if Redis is connected
        if (state.redisAvailable && !state.yjsConnected) {
            state.yjsConnected = await connectYjsRedis();
        }

        // 4. Initialize Socket.IO on the same HTTP server (idempotent per server)
        if (!state.io) {
            state.io = await initializeSocket(targetServer, {
                redisAvailable: state.redisAvailable,
            });
        }

        if (state.redisAvailable && state.yjsConnected && !state.yjsSubscribed) {
            await subscribeToYjsUpdates();
            await subscribeToYjsRestores();
            state.yjsSubscribed = true;
        }

        if (state.redisAvailable && state.yjsConnected && !state.controlSubscribed) {
            await subscribeToDocumentControl(handleDocumentControlEvent);
            state.controlSubscribed = true;
        }

        state.initialized = true;
        return {
            server: targetServer,
            io: state.io,
            redisAvailable: state.redisAvailable,
        };
    })();

    state.promise = initPromise;
    stateMap.set(targetServer, state);

    try {
        return await initPromise;
    } finally {
        if (state.promise === initPromise) {
            state.promise = null;
        }
    }
}

export const startServer = async (port = PORT) => {
    registerShutdownHandlers(server);

    const { redisAvailable } = await initializeServer(server);

    // 5. Start HTTP server only for standalone / Docker execution
    await new Promise((resolve, reject) => {
        const onError = (err) => {
            server.off("listening", onListening);
            reject(err);
        };
        const onListening = () => {
            server.off("error", onError);
            const mode = redisAvailable ? "Distributed (Redis active)" : "Standalone (In-memory adapter)";
            console.log(`🚀 Server running on port ${port} [Mode: ${mode}]`);
            resolve();
        };

        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port);
    });

    return server;
};

function isDirectExecution() {
    if (!process.argv[1]) return false;

    const currentFile = path.resolve(fileURLToPath(import.meta.url));
    const entryFile = path.resolve(process.argv[1]);

    if (process.platform === "win32") {
        return currentFile.toLowerCase() === entryFile.toLowerCase();
    }

    return currentFile === entryFile;
}

if (isDirectExecution()) {
    startServer().catch((error) => {
        console.error("[Server Startup Error]", error.message || error);
        process.exit(1);
    });
}

export { app, createApp };
export default server;
