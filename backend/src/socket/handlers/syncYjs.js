import { enqueueDocumentUpdate } from "../yjsAccumulator.js";
import {
    ROLE_CACHE_TTL_MS,
    getAuthoritativeDocumentRole,
    getDocumentGeneration,
    setDocumentGenerationIfNewer,
} from "../store.js";
import { isRedisMandatory, isRedisOperational } from "../../config/redis.js";

function clearSocketAuthState(socket) {
    socket.documentId = null;
    socket.documentRole = null;
    socket.roleVerifiedForDoc = null;
    socket.roleVerifiedAt = 0;
}

export default function syncYjs(io, socket) {
    return async function ({ documentId, update, generation, updateId, clientTimings }) {
        const t_server_recv = process.hrtime.bigint();

        try {
            if (!documentId || (!Array.isArray(update) && !Buffer.isBuffer(update) && !(update instanceof Uint8Array) && !(update instanceof ArrayBuffer))) return;

            // 1. Validate authenticated socket
            if (!socket.user || !socket.user._id) {
                console.warn("[syncYjs] Rejected update: unauthenticated socket");
                socket.emit("error", "Unauthorized");
                return;
            }

            // 2. Validate room membership and document ID
            const isSocketInRoom = socket.rooms.has(documentId);
            if (socket.documentId !== documentId && !isSocketInRoom) {
                console.warn(
                    "[Diagnostic:Backend] sync-yjs REJECTED: socket outside room:",
                    { socketDocId: socket.documentId, documentId }
                );
                return;
            }

            // 3. Revalidate permission against MongoDB whenever:
            //    - cached role is missing or belongs to another document
            //    - short TTL (5s) has expired (bounds staleness if a control event was delayed/lost)
            //    - Redis is mandatory (distributed prod) but currently unavailable (cannot trust pub/sub revocation)
            const now = Date.now();
            const isCacheFresh =
                socket.documentRole &&
                socket.roleVerifiedForDoc === documentId &&
                now - (socket.roleVerifiedAt ?? 0) < ROLE_CACHE_TTL_MS;
            const mustRevalidateForRedis = isRedisMandatory() && !isRedisOperational();

            let role = socket.documentRole;
            let authoritativeGeneration = getDocumentGeneration(documentId);

            if (!isCacheFresh || mustRevalidateForRedis) {
                let authState;
                try {
                    authState = await getAuthoritativeDocumentRole(documentId, socket.user._id);
                } catch (authErr) {
                    console.error("[syncYjs] Permission verification failed; rejecting update (fail-closed):", authErr);
                    socket.emit("error", "Unable to verify document permissions");
                    return;
                }

                if (!authState.exists) {
                    clearSocketAuthState(socket);
                    await socket.leave(documentId);
                    socket.emit("document-deleted", {
                        documentId,
                        message: "This document has been moved to trash by its owner.",
                    });
                    socket.disconnect(true);
                    return;
                }

                if (!authState.role) {
                    clearSocketAuthState(socket);
                    await socket.leave(documentId);
                    socket.emit("access-revoked", {
                        documentId,
                        message: "Your access to this document has been removed.",
                    });
                    socket.disconnect(true);
                    return;
                }

                if (socket.documentRole && socket.documentRole !== authState.role) {
                    socket.emit("collaborator-role-updated", {
                        documentId,
                        role: authState.role,
                    });
                }

                role = authState.role;
                socket.documentRole = role;
                socket.roleVerifiedForDoc = documentId;
                socket.roleVerifiedAt = now;
                authoritativeGeneration = setDocumentGenerationIfNewer(
                    documentId,
                    authState.generation
                );
            }

            if (role !== "owner" && role !== "editor") {
                console.warn("[Diagnostic:Backend] sync-yjs REJECTED: Read-only access for user:", socket.user._id);
                socket.emit("error", "Read-only access");
                return;
            }

            // Rejoin room only after permission has been verified.
            if (!isSocketInRoom) {
                await socket.join(documentId);
            }
            if (socket.documentId !== documentId) {
                socket.documentId = documentId;
            }

            const currentGeneration = generation ?? 0;
            if (currentGeneration < authoritativeGeneration) {
                console.warn("[syncYjs] Rejected stale-generation update:", {
                    documentId,
                    receivedGeneration: currentGeneration,
                    authoritativeGeneration,
                });
                socket.emit("error", "Document has been restored to a newer version");
                return;
            }

            const binaryUpdate = Buffer.isBuffer(update)
                ? update
                : update instanceof Uint8Array
                ? Buffer.from(update.buffer, update.byteOffset, update.byteLength)
                : update instanceof ArrayBuffer
                ? Buffer.from(update)
                : Buffer.from(update);

            // 4. Enqueue into per-document accumulator for batched transactional persistence & broadcast
            await enqueueDocumentUpdate({
                io,
                socket,
                documentId,
                generation: currentGeneration,
                binaryUpdate,
                updateId,
                t_server_recv,
            });

        } catch (error) {
            console.error("[syncYjs] Unexpected error:", error);
            socket.emit("error", "An error occurred while synchronizing document updates");
        }
    };
}
