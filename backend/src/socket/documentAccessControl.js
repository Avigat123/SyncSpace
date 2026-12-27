import { removeAwarenessStates, encodeAwarenessUpdate } from "y-protocols/awareness";
import { activeUsers, saveTimers, documentGenerations } from "./store.js";
import { clearAccumulator } from "./yjsAccumulator.js";
import { getAwareness, hasAwareness, removeAwareness } from "./awarenessStore.js";
import { removeYDoc } from "./yjsStore.js";

export const CONTROL_EVENT_TYPES = {
    COLLABORATOR_REMOVED: "collaborator-removed",
    COLLABORATOR_ROLE_UPDATED: "collaborator-role-updated",
    DOCUMENT_DELETED: "document-deleted",
};

const docAuthEpochs = new Map();

export function getDocAuthEpoch(documentId) {
    return docAuthEpochs.get(documentId) ?? 0;
}

function bumpDocAuthEpoch(documentId) {
    docAuthEpochs.set(documentId, getDocAuthEpoch(documentId) + 1);
}

function clearSocketDocumentState(socket) {
    socket.documentId = null;
    socket.documentRole = null;
    socket.roleVerifiedForDoc = null;
    socket.roleVerifiedAt = 0;
}

function removeSocketFromActiveUsers(io, documentId, socketId) {
    const users = activeUsers.get(documentId);
    if (!users) return;

    const updatedUsers = users.filter((u) => u.socketId !== socketId);
    if (updatedUsers.length === 0) {
        activeUsers.delete(documentId);
    } else {
        activeUsers.set(documentId, updatedUsers);
    }

    if (io) {
        io.to(documentId).emit("users-online", updatedUsers);
    }
}

async function removeSocketAwareness(io, documentId, socket) {
    if (
        !socket.awarenessClientIds ||
        socket.awarenessClientIds.size === 0 ||
        !hasAwareness(documentId)
    ) {
        return;
    }

    try {
        const awareness = await getAwareness(documentId);
        const clientIds = Array.from(socket.awarenessClientIds);
        removeAwarenessStates(awareness, clientIds, "access-revoked");
        const removalUpdate = encodeAwarenessUpdate(awareness, clientIds);

        io.to(documentId).emit("awareness-update", {
            documentId,
            update: Array.from(removalUpdate),
        });

        socket.awarenessClientIds.clear();
    } catch (err) {
        console.warn("[DocumentControl] Failed to remove revoked socket awareness:", err?.message || err);
    }
}

/**
 * Revokes all local sockets belonging to collaboratorId on documentId.
 * Safe to invoke on both the originating instance and remote instances via Redis Pub/Sub.
 */
export async function applyCollaboratorRemoved(
    io,
    documentId,
    collaboratorId,
    message = "Your access to this document has been removed."
) {
    if (!io || !documentId || !collaboratorId) return 0;

    bumpDocAuthEpoch(documentId);

    const targetUserId = collaboratorId.toString();
    let affectedCount = 0;

    for (const activeSocket of io.sockets.sockets.values()) {
        const socketUserId = activeSocket.user?._id?.toString();
        const inTargetDoc =
            activeSocket.documentId === documentId ||
            activeSocket.rooms.has(documentId);

        if (socketUserId === targetUserId && inTargetDoc) {
            affectedCount++;
            clearSocketDocumentState(activeSocket);

            try {
                await activeSocket.leave(documentId);
            } catch {
                // Ignore leave errors during revocation teardown.
            }

            await removeSocketAwareness(io, documentId, activeSocket);
            removeSocketFromActiveUsers(io, documentId, activeSocket.id);

            activeSocket.emit("access-revoked", {
                documentId,
                message,
            });

            activeSocket.disconnect(true);
        }
    }

    return affectedCount;
}

/**
 * Updates cached role and notifies all local sockets belonging to collaboratorId on documentId.
 * Safe to invoke on both the originating instance and remote instances via Redis Pub/Sub.
 */
export function applyCollaboratorRoleUpdated(io, documentId, collaboratorId, role) {
    if (!io || !documentId || !collaboratorId || !["viewer", "editor"].includes(role)) {
        return 0;
    }

    bumpDocAuthEpoch(documentId);

    const targetUserId = collaboratorId.toString();
    const now = Date.now();
    let affectedCount = 0;

    for (const activeSocket of io.sockets.sockets.values()) {
        const socketUserId = activeSocket.user?._id?.toString();
        const inTargetDoc =
            activeSocket.documentId === documentId ||
            activeSocket.rooms.has(documentId);

        if (socketUserId === targetUserId && inTargetDoc) {
            affectedCount++;
            activeSocket.documentRole = role;
            activeSocket.roleVerifiedForDoc = documentId;
            activeSocket.roleVerifiedAt = now;
            activeSocket.emit("collaborator-role-updated", {
                documentId,
                role,
            });
        }
    }

    return affectedCount;
}

/**
 * Cleans up local document state (timers, accumulator, awareness, cached Y.Doc, activeUsers)
 * and disconnects all local sockets attached to documentId.
 */
export async function applyDocumentDeleted(
    io,
    documentId,
    message = "This document has been moved to trash by its owner."
) {
    if (!documentId) return 0;

    bumpDocAuthEpoch(documentId);

    // Abort buffered edits first, then clear local cache without inflating generation
    // (soft-delete preserves MongoDB's generation so restoring from Trash keeps exact parity).
    await clearAccumulator(documentId, "Document has been deleted");

    const timer = saveTimers.get(documentId);
    if (timer) {
        clearTimeout(timer);
        saveTimers.delete(documentId);
    }

    removeAwareness(documentId);

    const oldYDoc = removeYDoc(documentId);
    if (oldYDoc) {
        oldYDoc.destroy();
    }

    documentGenerations.delete(documentId);
    activeUsers.delete(documentId);

    if (!io) return 0;

    let affectedCount = 0;

    for (const activeSocket of io.sockets.sockets.values()) {
        const inTargetDoc =
            activeSocket.documentId === documentId ||
            activeSocket.rooms.has(documentId);

        if (inTargetDoc) {
            affectedCount++;
            clearSocketDocumentState(activeSocket);

            try {
                await activeSocket.leave(documentId);
            } catch {
                // Ignore leave errors during deletion teardown.
            }

            if (activeSocket.awarenessClientIds) {
                activeSocket.awarenessClientIds.clear();
            }

            activeSocket.emit("document-deleted", {
                documentId,
                message,
            });

            activeSocket.disconnect(true);
        }
    }

    return affectedCount;
}

/**
 * Dispatches incoming remote document-control Pub/Sub payloads.
 */
export async function handleDocumentControlEvent(io, payload) {
    if (!payload || !payload.type || !payload.documentId) return 0;

    switch (payload.type) {
        case CONTROL_EVENT_TYPES.COLLABORATOR_REMOVED:
            return applyCollaboratorRemoved(
                io,
                payload.documentId,
                payload.collaboratorId,
                payload.message
            );
        case CONTROL_EVENT_TYPES.COLLABORATOR_ROLE_UPDATED:
            return applyCollaboratorRoleUpdated(
                io,
                payload.documentId,
                payload.collaboratorId,
                payload.role
            );
        case CONTROL_EVENT_TYPES.DOCUMENT_DELETED:
            return applyDocumentDeleted(
                io,
                payload.documentId,
                payload.message
            );
        default:
            return 0;
    }
}
