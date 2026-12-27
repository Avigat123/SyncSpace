import "../config/env.js";
import { randomUUID } from "crypto";
import * as Y from "yjs";
import { getYDoc, removeYDoc } from "./yjsStore.js";
import {
    getSharedDocumentGeneration,
    saveTimers,
    setDocumentGenerationIfNewer,
    withDocumentWriteLock,
} from "./store.js";
import { clearAccumulator } from "./yjsAccumulator.js";
import { removeAwareness } from "./awarenessStore.js";
import { hasIO, getIO } from "./socketInstance.js";
import {
    isRedisOperational,
    isRedisMandatory,
    getRedisPublisher,
    createRedisSocketOptions,
    closeRedisClientSafely,
    formatRedisError,
} from "../config/redis.js";

const YJS_REDIS_CACHE_KEY = "__syncspaceYjsRedisCache";
const YJS_CHANNEL = "syncspace:yjs:updates";
const RESTORE_CHANNEL = "syncspace:yjs:restores";
const CONTROL_CHANNEL = "syncspace:doc:control";

function getYjsRedisCache() {
    if (!globalThis[YJS_REDIS_CACHE_KEY]) {
        globalThis[YJS_REDIS_CACHE_KEY] = {
            subscriber: null,
            subPromise: null,
            hasConnected: false,
            subscribedChannels: new Set(),
            subscribingChannels: new Map(),
            instanceId: randomUUID(),
        };
    } else if (!globalThis[YJS_REDIS_CACHE_KEY].subscribingChannels) {
        globalThis[YJS_REDIS_CACHE_KEY].subscribingChannels = new Map();
    }
    return globalThis[YJS_REDIS_CACHE_KEY];
}

export function getYjsPublisher() {
    return getRedisPublisher();
}

export function getYjsSubscriber() {
    return getYjsRedisCache().subscriber;
}

/**
 * Lazily connects and caches the dedicated Yjs Redis subscriber client.
 * Reuses the shared Redis publisher from config/redis.js instead of opening a second publisher.
 */
export async function connectYjsRedis() {
    const cache = getYjsRedisCache();

    if (!isRedisOperational()) {
        if (isRedisMandatory()) {
            throw new Error("[Yjs Redis] Required shared Redis publisher is unavailable");
        }
        console.log("[Yjs Redis] Skipped: Redis is disabled or offline (standalone mode)");
        return false;
    }

    if (cache.subscriber?.isReady) {
        return true;
    }

    if (cache.subPromise) {
        return cache.subPromise;
    }

    if (cache.subscriber?.isOpen && cache.hasConnected) {
        return true;
    }

    const publisher = getRedisPublisher();
    if (!publisher?.isOpen) {
        if (isRedisMandatory()) {
            throw new Error("[Yjs Redis] Shared Redis publisher is not open");
        }
        return false;
    }

    const connectPromise = (async () => {
        if (cache.subscriber) {
            const previous = cache.subscriber;
            cache.subscriber = null;
            cache.hasConnected = false;
            cache.subscribedChannels.clear();
            cache.subscribingChannels.clear();
            await closeRedisClientSafely(previous);
        }

        const subscriber = publisher.duplicate({
            socket: createRedisSocketOptions(() => cache.hasConnected),
        });

        // Always register error listener immediately to prevent unhandled error events.
        subscriber.on("error", (err) => {
            if (cache.subscriber !== subscriber) return;
            if (cache.hasConnected) {
                console.warn("[Yjs Redis Subscriber]", formatRedisError(err));
            }
        });

        subscriber.on("reconnecting", () => {
            if (cache.subscriber !== subscriber) return;
            console.log("[Yjs Redis Subscriber] Reconnecting...");
        });

        subscriber.on("ready", () => {
            if (cache.subscriber !== subscriber) return;
            cache.hasConnected = true;
        });

        cache.subscriber = subscriber;

        try {
            await subscriber.connect();
            cache.hasConnected = true;
            console.log("[Yjs Redis] Subscriber connected (reusing shared Redis publisher)");
            return true;
        } catch (err) {
            cache.hasConnected = false;
            cache.subscribedChannels.clear();
            cache.subscribingChannels.clear();
            if (cache.subscriber === subscriber) {
                cache.subscriber = null;
            }
            await closeRedisClientSafely(subscriber);

            if (isRedisMandatory()) {
                throw new Error(
                    `[Yjs Redis] Required subscriber connection failed: ${formatRedisError(err)}`,
                    { cause: err }
                );
            }

            console.warn("[Yjs Redis] Connection failed:", formatRedisError(err));
            return false;
        }
    })();

    cache.subPromise = connectPromise;

    try {
        return await connectPromise;
    } finally {
        if (cache.subPromise === connectPromise) {
            cache.subPromise = null;
        }
    }
}

/**
 * Gracefully closes the cached Yjs Redis subscriber client.
 * The shared publisher is closed by closeRedisClients().
 */
export async function closeYjsRedis() {
    const cache = getYjsRedisCache();
    const subscriber = cache.subscriber;

    cache.subscriber = null;
    cache.subPromise = null;
    cache.hasConnected = false;
    cache.subscribedChannels.clear();
    cache.subscribingChannels.clear();

    await closeRedisClientSafely(subscriber);
}

async function subscribeChannelOnce(channel, handler, label) {
    const cache = getYjsRedisCache();
    if (!isRedisOperational() || !cache.subscriber?.isOpen) {
        return false;
    }

    if (cache.subscribedChannels.has(channel)) {
        return true;
    }

    const inFlight = cache.subscribingChannels.get(channel);
    if (inFlight) {
        return inFlight;
    }

    const subscriber = cache.subscriber;
    const subscribePromise = (async () => {
        await subscriber.subscribe(channel, handler);
        if (cache.subscriber !== subscriber) {
            return false;
        }
        cache.subscribedChannels.add(channel);
        console.log(`[Yjs Redis] Subscribed to ${label}`);
        return true;
    })();

    cache.subscribingChannels.set(channel, subscribePromise);

    try {
        return await subscribePromise;
    } finally {
        if (cache.subscribingChannels.get(channel) === subscribePromise) {
            cache.subscribingChannels.delete(channel);
        }
    }
}

// Publish a local Yjs update to other backend instances.
export async function publishYjsUpdate(documentId, update, generation) {
    const publisher = getRedisPublisher();
    if (!isRedisOperational() || !publisher?.isOpen) {
        return false;
    }

    const payload = {
        origin: getYjsRedisCache().instanceId,
        documentId,
        generation,
        update: Buffer.from(update).toString("base64"),
    };

    try {
        await publisher.publish(
            YJS_CHANNEL,
            JSON.stringify(payload)
        );
        return true;
    } catch (err) {
        console.error("[Yjs Redis] Failed to publish update:", formatRedisError(err));
        return false;
    }
}

// Subscribe to updates from other backend instances.
export async function subscribeToYjsUpdates() {
    const cache = getYjsRedisCache();

    return subscribeChannelOnce(YJS_CHANNEL, async (message) => {
        try {
            const payload = JSON.parse(message);

            // Ignore updates published by this instance.
            if (payload.origin === cache.instanceId) return;

            const { documentId, generation, update } = payload;

            // Check the authoritative generation in MongoDB.
            const currentGeneration = await getSharedDocumentGeneration(documentId);

            if (currentGeneration === null) {
                return;
            }

            setDocumentGenerationIfNewer(documentId, currentGeneration);

            if (generation !== currentGeneration) {
                console.log("[Yjs Redis] Rejected stale update:", {
                    documentId,
                    receivedGeneration: generation,
                    currentGeneration,
                });

                return;
            }

            await withDocumentWriteLock(documentId, async () => {
                // Re-check after acquiring lock in case a restore invalidated the cache concurrently.
                const latestGeneration = await getSharedDocumentGeneration(documentId);
                if (latestGeneration === null) return;

                setDocumentGenerationIfNewer(documentId, latestGeneration);
                if (generation !== latestGeneration) return;

                const ydoc = await getYDoc(documentId);
                const binaryUpdate = Buffer.from(update, "base64");

                // Apply the update to this backend's local Y.Doc.
                Y.applyUpdate(ydoc, binaryUpdate, "redis");

                console.log(`[Yjs Redis] Applied remote update for ${documentId}`);
            });

        } catch (error) {
            console.error("[Yjs Redis] Update error:", error);
        }
    }, "update channel");
}

// Publish a version restoration to other backend instances.
export async function publishDocumentRestore(documentId, generation) {
    const publisher = getRedisPublisher();
    if (!isRedisOperational() || !publisher?.isOpen) {
        return false;
    }

    const payload = {
        origin: getYjsRedisCache().instanceId,
        documentId,
        generation,
    };

    try {
        await publisher.publish(
            RESTORE_CHANNEL,
            JSON.stringify(payload)
        );

        console.log(
            `[Yjs Redis] Published restore notification for ${documentId}`
        );
        return true;
    } catch (err) {
        console.error("[Yjs Redis] Failed to publish restore notification:", formatRedisError(err));
        return false;
    }
}

// Listen for version restorations from other backend instances.
export async function subscribeToYjsRestores() {
    const cache = getYjsRedisCache();

    return subscribeChannelOnce(RESTORE_CHANNEL, async (message) => {
        try {
            const payload = JSON.parse(message);

            // Ignore restorations initiated by this instance.
            if (payload.origin === cache.instanceId) return;

            const { documentId, generation } = payload;

            // Confirm that this notification matches MongoDB and serialize invalidation with local writes.
            await withDocumentWriteLock(documentId, async () => {
                const currentGeneration =
                    await getSharedDocumentGeneration(documentId);

                if (currentGeneration === null) {
                    return;
                }

                // Always keep local generation tracking synced with the authoritative DB generation.
                setDocumentGenerationIfNewer(documentId, currentGeneration);

                if (generation !== currentGeneration) {
                    return;
                }

                // Cancel pending persistence from the old document state.
                const timer = saveTimers.get(documentId);
                if (timer) {
                    clearTimeout(timer);
                    saveTimers.delete(documentId);
                }

                // Abort and clear stale buffered accumulator updates from the old generation.
                await clearAccumulator(documentId, "Document version restored");

                // Remove old awareness state.
                removeAwareness(documentId);

                // Invalidate the old cached Y.Doc so next access reloads the restored snapshot.
                const oldYDoc = removeYDoc(documentId);
                if (oldYDoc) {
                    oldYDoc.destroy();
                }

                console.log(
                    `[Yjs Redis] Invalidated cached document, accumulator, timers, and generation after restore: ${documentId} (gen=${generation})`
                );
            });

        } catch (error) {
            console.error("[Yjs Redis] Restore notification error:", error);
        }
    }, "restore channel");
}

/**
 * Publishes a cross-instance document authorization/lifecycle control event over Redis Pub/Sub.
 * Reuses the shared publisher client (no extra Redis connections).
 */
export async function publishDocumentControlEvent(event) {
    const publisher = getRedisPublisher();
    if (!isRedisOperational() || !publisher?.isOpen) {
        return false;
    }

    const payload = {
        origin: getYjsRedisCache().instanceId,
        ...event,
        timestamp: Date.now(),
    };

    try {
        await publisher.publish(
            CONTROL_CHANNEL,
            JSON.stringify(payload)
        );
        return true;
    } catch (err) {
        console.error("[Doc Control Redis] Failed to publish control event:", formatRedisError(err));
        return false;
    }
}

/**
 * Subscribes to cross-instance document control events (collaborator removal, role change, delete).
 * Reuses the dedicated Yjs subscriber client (no extra Redis connections).
 */
export async function subscribeToDocumentControl(onControlEvent) {
    const cache = getYjsRedisCache();
    let handlerFn = onControlEvent;

    if (!handlerFn) {
        const mod = await import("./documentAccessControl.js");
        handlerFn = mod.handleDocumentControlEvent;
    }

    return subscribeChannelOnce(CONTROL_CHANNEL, async (message) => {
        try {
            const payload = JSON.parse(message);

            // Origin instance already applied the control event locally before/during publishing.
            if (payload.origin === cache.instanceId) return;

            if (!hasIO()) {
                console.warn("[Doc Control Redis] Skipped event because Socket.IO is not initialized:", payload?.type);
                return;
            }

            await handlerFn(getIO(), payload);
        } catch (error) {
            console.error("[Doc Control Redis] Control event error:", error);
        }
    }, "document control channel");
}
