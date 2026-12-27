import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import {
    formatRedisError,
    isRedisMandatory,
    getRedisPublisher,
    connectAdapterSubscriber,
} from "../config/redis.js";

import registerDocumentHandlers from "./document.socket.js";
import socketAuth from "./socketAuth.js";
import { setIO, hasIO, getIO } from "./socketInstance.js";
import { corsOriginValidator } from "../config/cors.js";

const SOCKET_SERVER_STATE_KEY = "__syncspaceSocketServerState";

function getSocketServerState() {
    if (!globalThis[SOCKET_SERVER_STATE_KEY]) {
        globalThis[SOCKET_SERVER_STATE_KEY] = new WeakMap();
    }
    return globalThis[SOCKET_SERVER_STATE_KEY];
}

export default async function initializeSocket(server, options = {}) {
    const { redisAvailable = false } = options;
    const redisRequired = isRedisMandatory();
    const stateMap = getSocketServerState();
    const existing = stateMap.get(server);

    if (existing?.io) {
        return existing.io;
    }

    if (existing?.promise) {
        return existing.promise;
    }

    if (hasIO()) {
        const activeIO = getIO();
        if (activeIO.httpServer === server) {
            stateMap.set(server, { io: activeIO, promise: null });
            return activeIO;
        }
        throw new Error("Socket.IO is already initialized for a different HTTP server.");
    }

    const initPromise = (async () => {
        if (!redisAvailable && redisRequired) {
            throw new Error(
                "[Socket.IO] Redis is required (production or REDIS_REQUIRED=true); refusing to fall back to in-memory adapter."
            );
        }

        let pubClient = null;
        let subClient = null;

        if (redisAvailable) {
            try {
                pubClient = getRedisPublisher();
                if (!pubClient?.isOpen) {
                    throw new Error("Shared Redis publisher client is not connected");
                }

                subClient = await connectAdapterSubscriber();
            } catch (err) {
                const formatted = formatRedisError(err);
                if (redisRequired) {
                    throw new Error(
                        `[Socket.IO] Required Redis adapter initialization failed: ${formatted}`,
                        { cause: err }
                    );
                }
                console.warn(
                    `[Socket.IO] Could not connect Redis adapter subscriber: ${formatted}. Falling back to in-memory adapter (REDIS_REQUIRED=false).`
                );
                pubClient = null;
                subClient = null;
            }
        }

        const configuredTransports = (process.env.SOCKET_TRANSPORTS || "")
            .split(",")
            .map((t) => t.trim().toLowerCase())
            .filter((t) => t === "websocket" || t === "polling");

        const io = new Server(server, {
            ...(configuredTransports.length > 0 ? { transports: configuredTransports } : {}),
            cors: {
                origin: corsOriginValidator,
                credentials: true,
            },
        });

        if (pubClient && subClient) {
            try {
                io.adapter(createAdapter(pubClient, subClient));
                console.log("[Socket.IO] Redis adapter connected (distributed mode, reusing shared publisher)");
            } catch (err) {
                const formatted = formatRedisError(err);
                if (redisRequired) {
                    io.engine?.close();
                    throw new Error(
                        `[Socket.IO] Required Redis adapter attachment failed: ${formatted}`,
                        { cause: err }
                    );
                }
                console.warn(
                    `[Socket.IO] Could not attach Redis adapter: ${formatted}. Falling back to in-memory adapter (REDIS_REQUIRED=false).`
                );
            }
        } else if (!redisAvailable) {
            console.log("[Socket.IO] Running with in-memory adapter (standalone mode)");
        }

        setIO(io);

        io.use(socketAuth);

        io.on("connection", (socket) => {
            console.log(
                `[socket] connected id=${socket.id} user=${socket.user?.name ?? "unknown"}`
            );
            registerDocumentHandlers(io, socket);
        });

        stateMap.set(server, { io, promise: null });
        return io;
    })().catch((error) => {
        stateMap.delete(server);
        throw error;
    });

    stateMap.set(server, { io: null, promise: initPromise });
    return initPromise;
}
