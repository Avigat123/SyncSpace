const IO_CACHE_KEY = "__syncspaceIO";

export function setIO(socketIO) {
    const existing = globalThis[IO_CACHE_KEY] ?? null;

    if (existing === socketIO) {
        return existing;
    }

    if (existing) {
        throw new Error("Socket.IO is already initialized.");
    }

    globalThis[IO_CACHE_KEY] = socketIO;
    return socketIO;
}

export function getIO() {
    const io = globalThis[IO_CACHE_KEY] ?? null;

    if (!io) {
        throw new Error("Socket.IO has not been initialized.");
    }

    return io;
}

export function hasIO() {
    return Boolean(globalThis[IO_CACHE_KEY]);
}