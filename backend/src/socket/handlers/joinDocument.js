import * as Y from "yjs";
import { encodeAwarenessUpdate } from "y-protocols/awareness";
import Document from "../../models/document.model.js";
import {
    activeUsers,
    withSocketRoomLock,
    setDocumentGenerationIfNewer,
    getAuthoritativeDocumentRole,
} from "../store.js";
import { getDocAuthEpoch } from "../documentAccessControl.js";
import { getYDoc } from "../yjsStore.js";
import { getAwareness } from "../awarenessStore.js";
import leaveDocument from "./leaveDocument.js";

export default function joinDocument(io, socket) {

    return async function (payload) {
        return withSocketRoomLock(socket, async () => {
            const documentId =
                typeof payload === "string"
                    ? payload
                    : payload?.documentId;

            if (!documentId) return;

            try {
                // If socket was previously in a different document, leave it cleanly first
                if (socket.documentId && socket.documentId !== documentId) {
                    await leaveDocument(io, socket)(socket.documentId);
                }

                const authEpochAtStart = getDocAuthEpoch(documentId);

                // 1. Find the document
                const document = await Document.findById(documentId);

                if (!document || document.isDeleted) {
                    return socket.emit("error", "Document not found or has been moved to trash");
                }

                // 2. Check ownership / collaborator access BEFORE initializing ydoc
                const isOwner =
                    (document.owner?._id || document.owner).toString() === socket.user._id.toString();

                let role = isOwner ? "owner" : "viewer";
                if (!isOwner) {
                    const collaborator = document.collaborators.find(
                        c => (c.user?._id || c.user).toString() === socket.user._id.toString()
                    );

                    if (!collaborator) {
                        return socket.emit("error", "Access denied");
                    }
                    role = collaborator.role;
                }

                // 3. Get (or create) the server-side Y.Doc
                const ydoc = await getYDoc(documentId);

                // Re-check permission BEFORE joining room if a revocation/role-change/delete
                // occurred while MongoDB/Y.Doc was loading.
                let authoritativeGen = document.generation ?? 0;
                if (getDocAuthEpoch(documentId) !== authEpochAtStart) {
                    const latestAuth = await getAuthoritativeDocumentRole(documentId, socket.user._id);
                    if (!latestAuth.exists) {
                        socket.emit("document-deleted", {
                            documentId,
                            message: "This document has been moved to trash by its owner.",
                        });
                        socket.disconnect(true);
                        return;
                    }
                    if (!latestAuth.role) {
                        socket.emit("access-revoked", {
                            documentId,
                            message: "Your access to this document has been removed.",
                        });
                        socket.disconnect(true);
                        return;
                    }
                    role = latestAuth.role;
                    authoritativeGen = latestAuth.generation ?? authoritativeGen;
                }

                // 4. Join the Socket.IO room
                await socket.join(documentId);

                socket.documentId = documentId;
                socket.documentRole = role;
                socket.roleVerifiedForDoc = documentId;
                socket.roleVerifiedAt = Date.now();

                // Authoritative generation from MongoDB document
                const activeGen = setDocumentGenerationIfNewer(documentId, authoritativeGen);

                socket.emit("document-generation", {
                    documentId,
                    generation: activeGen,
                });

                // 5. Awareness synchronization
                const awareness = await getAwareness(documentId);
                const roomSize = io.sockets.adapter.rooms.get(documentId)?.size ?? 0;

                // Request existing clients in the room to send their awareness to the newly joined client
                if (roomSize > 1) {
                    socket.to(documentId).emit("awareness-sync-request", {
                        documentId,
                        targetSocketId: socket.id,
                    });
                }

                // Send existing server-side awareness if any clients are recorded
                const serverClientIds = Array.from(awareness.getStates().keys());
                if (serverClientIds.length > 0) {
                    const awarenessUpdate = encodeAwarenessUpdate(awareness, serverClientIds);
                    socket.emit("awareness-update", {
                        documentId,
                        update: Array.from(awarenessUpdate),
                    });
                }

                // 6. Send current Y.Doc state to the joining client
                const update = Y.encodeStateAsUpdate(ydoc);
                socket.emit("sync-document", Buffer.from(update));

                // 7. Track active users
                if (!activeUsers.has(documentId)) {
                    activeUsers.set(documentId, []);
                }

                const users = activeUsers.get(documentId);

                const alreadyTracked = users.find(u => u.socketId === socket.id);

                if (!alreadyTracked) {
                    users.push({
                        socketId: socket.id,
                        userId: socket.user._id,
                        name: socket.user.name,
                    });
                }

                io.to(documentId).emit("users-online", users);

            } catch (err) {
                console.error("[joinDocument] Error:", err);
                socket.emit("error", "Something went wrong");
            }
        });
    };
}
