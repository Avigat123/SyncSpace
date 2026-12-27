import * as Y from "yjs";
import { getYDoc } from "../yjsStore.js";
import { getAuthoritativeDocumentRole, setDocumentGenerationIfNewer } from "../store.js";

export default function requestDocumentSync(io, socket) {
    return async function ({ documentId }) {
        try {
            if (!documentId || !socket.user?._id || socket.documentId !== documentId) {
                return;
            }

            const authState = await getAuthoritativeDocumentRole(documentId, socket.user._id);
            if (!authState.exists) {
                socket.documentId = null;
                socket.documentRole = null;
                socket.roleVerifiedForDoc = null;
                socket.roleVerifiedAt = 0;
                await socket.leave(documentId);
                socket.emit("document-deleted", {
                    documentId,
                    message: "This document has been moved to trash by its owner.",
                });
                socket.disconnect(true);
                return;
            }

            if (!authState.role) {
                socket.documentId = null;
                socket.documentRole = null;
                socket.roleVerifiedForDoc = null;
                socket.roleVerifiedAt = 0;
                await socket.leave(documentId);
                socket.emit("access-revoked", {
                    documentId,
                    message: "Your access to this document has been removed.",
                });
                socket.disconnect(true);
                return;
            }

            socket.documentRole = authState.role;
            socket.roleVerifiedForDoc = documentId;
            socket.roleVerifiedAt = Date.now();
            setDocumentGenerationIfNewer(documentId, authState.generation);

            const ydoc = await getYDoc(documentId);
            const state = Y.encodeStateAsUpdate(ydoc);

            socket.emit("sync-document", Buffer.from(state));
        } catch (error) {
            console.error("[requestDocumentSync] Failed:", error);
            socket.emit("error", "Unable to synchronize document");
        }
    };
}
