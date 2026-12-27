import Document from "../models/document.model.js";
/**
 * Stores debounced save timers for each document.
 * Key: documentId
 * Value: NodeJS Timeout
 */
export const saveTimers = new Map();

/**
 * Stores currently active users for each document.
 * Key: documentId
 * Value: [
 *   {
 *     socketId,
 *     userId,
 *     name
 *   }
 * ]
 */
export const activeUsers = new Map();


/**
 * Tracks the current generation of each document.
 * Incremented whenever a version is restored.
 * Key: documentId
 * Value: generation number
 */
export const documentGenerations = new Map();

export function getDocumentGeneration(documentId) {
    return documentGenerations.get(documentId) ?? 0;
}

export function setDocumentGenerationIfNewer(documentId, authoritativeGen) {
    const candidate = authoritativeGen ?? 0;
    const current = documentGenerations.get(documentId);
    if (current === undefined || candidate > current) {
        documentGenerations.set(documentId, candidate);
        return candidate;
    }
    return current;
}

export function incrementDocumentGeneration(documentId) {
    const nextGeneration = getDocumentGeneration(documentId) + 1;

    documentGenerations.set(documentId, nextGeneration);

    return nextGeneration;
}


/**
 * Serializes database writes per document.
 * Different documents can still be written concurrently.
 */
const documentWriteQueues = new Map();

export function withDocumentWriteLock(documentId, operation) {
    const previousWrite = documentWriteQueues.get(documentId) ?? Promise.resolve();

    const currentWrite = previousWrite
        .catch(() => { })
        .then(operation);

    documentWriteQueues.set(documentId, currentWrite);

    return currentWrite.finally(() => {
        // Remove only if this is still the latest queued write.
        if (documentWriteQueues.get(documentId) === currentWrite) {
            documentWriteQueues.delete(documentId);
        }
    });
}

/**
 * Serializes room join/leave transitions per socket to prevent
 * asynchronous race conditions during rapid document switching or back navigation.
 */
const socketRoomLocks = new WeakMap();

export function withSocketRoomLock(socket, operation) {
    const previous = socketRoomLocks.get(socket) || Promise.resolve();

    const current = previous
        .catch(() => { })
        .then(operation);

    socketRoomLocks.set(socket, current);

    return current.finally(() => {
        if (socketRoomLocks.get(socket) === current) {
            socketRoomLocks.delete(socket);
        }
    });
}

export function cleanupDocumentState(documentId) {
    // Cancel pending autosave
    const timer = saveTimers.get(documentId);

    if (timer) {
        clearTimeout(timer);
        saveTimers.delete(documentId);
    }

    // Remove active users
    activeUsers.delete(documentId);

    // Remove document generation
    documentGenerations.delete(documentId);
}

export const ROLE_CACHE_TTL_MS = 5000;

export async function getSharedDocumentGeneration(documentId) {
    const document = await Document.findById(documentId)
        .select("generation")
        .lean();

    if (!document) return null;

    return document.generation ?? 0;
}

/**
 * Queries MongoDB for the authoritative document existence, generation, and user role.
 * Never relies on client claims or socket-cached permissions.
 */
export async function getAuthoritativeDocumentRole(documentId, userId) {
    if (!documentId || !userId) {
        return { exists: false, role: null, generation: null };
    }

    const document = await Document.findById(documentId)
        .select("generation owner collaborators isDeleted")
        .lean();

    if (!document || document.isDeleted) {
        return { exists: false, role: null, generation: null };
    }

    const userIdStr = userId.toString();
    const ownerId = (document.owner?._id || document.owner)?.toString();

    if (ownerId === userIdStr) {
        return {
            exists: true,
            role: "owner",
            generation: document.generation ?? 0,
        };
    }

    const collaborator = document.collaborators?.find(
        (c) => (c.user?._id || c.user)?.toString() === userIdStr
    );

    return {
        exists: true,
        role: collaborator?.role ?? null,
        generation: document.generation ?? 0,
    };
}