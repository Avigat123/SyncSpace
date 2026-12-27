import asyncHandler from "../utils/asyncHandler.js";
import * as documentService from "../services/document.service.js";
import User from "../models/user.model.js";
import Document from "../models/document.model.js";
import Version from "../models/version.model.js";
import ApiError from "../utils/ApiError.js";
import { getIO, hasIO } from "../socket/socketInstance.js";
import { publishDocumentRestore, publishDocumentControlEvent } from "../socket/yjsRedis.js";
import {
    CONTROL_EVENT_TYPES,
    applyCollaboratorRemoved,
    applyCollaboratorRoleUpdated,
    applyDocumentDeleted,
} from "../socket/documentAccessControl.js";
import { isRedisMandatory } from "../config/redis.js";
import { createVersion } from "../services/version.service.js";
import { getYDoc } from "../socket/yjsStore.js";
import { restoreVersionState } from "../services/versionRestore.service.js";

export const createDocument = asyncHandler(async (req, res) => {

    const document = await documentService.createDocument(
        req.body.title,
        req.user._id
    );

    res.status(201).json({
        success: true,
        document,
    });
});

export const getDocuments = asyncHandler(async (req, res) => {

    const documents = await documentService.getUserDocuments(
        req.user._id
    );

    res.json({
        success: true,
        documents,
    });
});

export const getDocument = asyncHandler(async (req, res) => {

    const document = await documentService.getDocumentById(
        req.params.id
    );

    res.json({
        success: true,
        document,
    });
});

const PROTECTED_DOCUMENT_FIELDS = new Set([
    "_id",
    "id",
    "owner",
    "collaborators",
    "role",
    "yjsState",
    "generation",
    "updateSequence",
    "snapshotSequence",
    "isDeleted",
    "deletedAt",
    "deletedBy",
    "createdAt",
    "updatedAt",
    "__v",
]);

function sanitizeDocumentUpdate(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new ApiError(400, "Invalid request body");
    }

    for (const key of Object.keys(body)) {
        if (key.startsWith("$") || key.includes(".") || PROTECTED_DOCUMENT_FIELDS.has(key)) {
            throw new ApiError(400, `Field '${key}' cannot be modified via this endpoint`);
        }
    }

    const sanitized = {};

    if (Object.prototype.hasOwnProperty.call(body, "title")) {
        if (typeof body.title !== "string") {
            throw new ApiError(400, "Title must be a string");
        }
        const trimmedTitle = body.title.trim();
        if (!trimmedTitle) {
            throw new ApiError(400, "Title cannot be empty");
        }
        sanitized.title = trimmedTitle;
    }

    if (Object.prototype.hasOwnProperty.call(body, "content")) {
        if (typeof body.content !== "string") {
            throw new ApiError(400, "Content must be a string");
        }
        sanitized.content = body.content;
    }

    if (Object.keys(sanitized).length === 0) {
        throw new ApiError(400, "No valid editable fields provided");
    }

    return sanitized;
}

export const updateDocument = asyncHandler(async (req, res) => {
    const updates = sanitizeDocumentUpdate(req.body);

    const document = await documentService.updateDocument(
        req.params.id,
        updates
    );

    // Notify everyone currently viewing this document when title changes.
    if (updates.title !== undefined && hasIO()) {
        const io = getIO();

        io.to(req.params.id).emit("document-title-updated", {
            documentId: req.params.id,
            title: document.title,
        });
    }

    res.json({
        success: true,
        document,
    });
});

export const deleteDocument = asyncHandler(async (req, res) => {
    const documentId = req.params.id;
    const message = "This document has been moved to trash by its owner.";

    // Delete the document (soft delete / move to trash)
    await documentService.deleteDocument(documentId, req.user._id);

    const io = hasIO() ? getIO() : null;

    // Clean up local caches/rooms and disconnect local sessions.
    await applyDocumentDeleted(io, documentId, message);

    // Propagate deletion across all other backend instances via Redis control channel.
    const propagated = await publishDocumentControlEvent({
        type: CONTROL_EVENT_TYPES.DOCUMENT_DELETED,
        documentId,
        message,
    });

    if (!propagated && isRedisMandatory()) {
        console.warn("[deleteDocument] Failed to publish cross-instance delete event; remote instances will reject on DB revalidation.");
    }

    res.status(200).json({
        success: true,
        message: "Document moved to trash",
        crossInstancePropagated: propagated,
    });
});

export const getTrashDocuments = asyncHandler(async (req, res) => {
    const documents = await documentService.getTrashDocuments(req.user._id);
    res.json({
        success: true,
        documents,
    });
});

export const restoreDocument = asyncHandler(async (req, res) => {
    const document = await documentService.restoreDocument(req.params.id, req.user._id);
    res.json({
        success: true,
        message: "Document restored successfully",
        document,
    });
});

export const permanentDeleteDocument = asyncHandler(async (req, res) => {
    const documentId = req.params.id;
    await documentService.permanentDeleteDocument(documentId, req.user._id);
    const io = hasIO() ? getIO() : null;
    await applyDocumentDeleted(io, documentId, "This document has been permanently deleted.");
    await publishDocumentControlEvent({
        type: CONTROL_EVENT_TYPES.DOCUMENT_DELETED,
        documentId,
        message: "This document has been permanently deleted.",
    });
    res.json({
        success: true,
        message: "Document permanently deleted",
    });
});

export const emptyTrash = asyncHandler(async (req, res) => {
    const result = await documentService.emptyTrash(req.user._id);
    res.json({
        success: true,
        message: "Trash emptied successfully",
        deletedCount: result.deletedCount,
    });
});

export const shareDocument = asyncHandler(async (req, res) => {

    const { id } = req.params;
    const { email, role } = req.body;

    const document = req.document;

    if (!document) {
        throw new ApiError(404, "Document not found");
    }

    const ownerId = (document.owner?._id || document.owner).toString();

    if (ownerId !== req.user._id.toString()) {
        throw new ApiError(403, "Only the owner can share this document");
    }

    if (!email) {
        throw new ApiError(400, "Email is required");
    }

    const user = await User.findOne({ email: email.trim().toLowerCase() });

    if (!user) {
        throw new ApiError(404, "User not found");
    }

    if (user._id.toString() === ownerId) {
        throw new ApiError(400, "Owner already has access");
    }

    if (!["editor", "viewer"].includes(role)) {
        throw new ApiError(400, "Invalid role");
    }

    const alreadyCollaborator = document.collaborators.find(
        collaborator => (collaborator.user?._id || collaborator.user).toString() === user._id.toString()
    );

    if (alreadyCollaborator) {
        throw new ApiError(400, "User already has access");
    }

    document.collaborators.push({
        user: user._id,
        role,
    });

    await document.save();

    await document.populate(
        "collaborators.user",
        "name email"
    );

    res.status(200).json({
        success: true,
        message: "Document shared successfully",
        document,
    });

});


export const getDocumentVersions = asyncHandler(async (req, res) => {

    const versions = await Version.find({
        document: req.params.id,
    })
        .populate("editedBy", "name email")
        .sort({ createdAt: -1 });

    res.status(200).json({
        success: true,
        versions,
    });

});



export const restoreVersion = asyncHandler(async (req, res) => {
    const documentId = req.params.documentId || req.params.id;
    const { versionId } = req.params;

    const { document, generation } = await restoreVersionState(
        documentId,
        versionId
    );

    // Notify other backend instances through Redis.
    const propagated = await publishDocumentRestore(documentId, generation);

    if (!propagated && isRedisMandatory()) {
        console.warn("[restoreVersion] Failed to publish cross-instance restore notification; MongoDB generation guard will still reject stale updates.");
    }

    // Notify connected clients through Socket.IO.
    const io = getIO();

    io.to(documentId).emit("document-restored", {
        documentId,
        title: document.title,
        generation,
    });

    res.status(200).json({
        success: true,
        message: "Document restored successfully",
        crossInstancePropagated: propagated,
        document: {
            _id: document._id,
            title: document.title,
        },
    });
});


export const createDocumentVersion = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { title } = req.body || {};

    const ydoc = await getYDoc(id);

    const version = await createVersion(
        id,
        ydoc,
        req.user._id,
        title
    );

    await version.populate("editedBy", "name email");

    res.status(201).json({
        success: true,
        version,
    });
});


export const removeCollaborator = asyncHandler(async (req, res) => {
    const { id, collaboratorId } = req.params;
    const message = "Your access to this document has been removed.";

    // 1. Remove access from the database first.
    await documentService.removeCollaborator(id, collaboratorId);

    // 2. Revoke and disconnect matching sockets on this instance immediately.
    const io = hasIO() ? getIO() : null;
    await applyCollaboratorRemoved(io, id, collaboratorId, message);

    // 3. Propagate revocation to all other backend instances via Redis control channel.
    const propagated = await publishDocumentControlEvent({
        type: CONTROL_EVENT_TYPES.COLLABORATOR_REMOVED,
        documentId: id,
        collaboratorId,
        message,
    });

    if (!propagated && isRedisMandatory()) {
        console.warn("[removeCollaborator] Failed to publish cross-instance revocation event; remote instances will revoke on DB revalidation.");
    }

    res.status(200).json({
        success: true,
        message: "Collaborator access removed",
        crossInstancePropagated: propagated,
    });
});


export const updateCollaboratorRole = asyncHandler(async (req, res) => {
    const { id, collaboratorId } = req.params;
    const { role } = req.body;
    // Only Viewer and Editor roles are allowed.
    if (!["viewer", "editor"].includes(role)) {
        throw new ApiError(400, "Invalid role");
    }
    // 1. Update the collaborator's role in the database.
    await documentService.updateCollaboratorRole(id, collaboratorId, role);

    // 2. Update cached role and notify matching sockets on this instance immediately.
    const io = hasIO() ? getIO() : null;
    applyCollaboratorRoleUpdated(io, id, collaboratorId, role);

    // 3. Propagate role change to all other backend instances via Redis control channel.
    const propagated = await publishDocumentControlEvent({
        type: CONTROL_EVENT_TYPES.COLLABORATOR_ROLE_UPDATED,
        documentId: id,
        collaboratorId,
        role,
    });

    if (!propagated && isRedisMandatory()) {
        console.warn("[updateCollaboratorRole] Failed to publish cross-instance role update event; remote instances will revalidate against MongoDB.");
    }

    res.status(200).json({
        success: true,
        message: `Collaborator role updated to ${role}`,
        crossInstancePropagated: propagated,
    });
});