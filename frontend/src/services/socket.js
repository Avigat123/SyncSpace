import { io } from "socket.io-client";

const VALID_TRANSPORTS = new Set(["websocket", "polling"]);

function resolveSocketUrl() {
    const configured = import.meta.env.VITE_SOCKET_URL?.trim();

    if (configured) {
        if (configured === "/" && typeof window !== "undefined") {
            return window.location.origin;
        }
        return configured;
    }

    // Never fall back to localhost in production builds; default to same origin.
    if (import.meta.env.PROD && typeof window !== "undefined") {
        return window.location.origin;
    }

    return "http://localhost:5000";
}

function resolveSocketTransports() {
    const configured = import.meta.env.VITE_SOCKET_TRANSPORTS?.trim();

    if (configured) {
        const parsed = configured
            .split(",")
            .map((t) => t.trim().toLowerCase())
            .filter((t) => VALID_TRANSPORTS.has(t));

        if (parsed.length > 0) {
            return parsed;
        }
    }

    // Preserve existing local/Docker behavior unless explicitly overridden via env
    // (set VITE_SOCKET_TRANSPORTS=websocket in Vercel production).
    return ["polling", "websocket"];
}

const SOCKET_URL = resolveSocketUrl();
const SOCKET_TRANSPORTS = resolveSocketTransports();

const socket = io(SOCKET_URL, {
    path: "/socket.io",
    autoConnect: false,
    withCredentials: true,
    transports: SOCKET_TRANSPORTS,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    randomizationFactor: 0.5,
    timeout: 20000,
});

socket.on("connect", () => {
    console.log("🟢 SOCKET CONNECTED");
    console.log("Socket ID:", socket.id);
});

socket.on("connect_error", (error) => {
    console.error("🔴 SOCKET CONNECTION ERROR");
    console.error("Message:", error.message);
});

socket.on("disconnect", (reason) => {
    console.log("🟡 SOCKET DISCONNECTED");
    console.log("Reason:", reason);
});

socket.io.on("reconnect_attempt", (attempt) => {
    console.log(`🔄 SOCKET RECONNECT ATTEMPT #${attempt}`);
});

socket.io.on("reconnect", (attempt) => {
    console.log(`🟢 SOCKET RECONNECTED after ${attempt} attempt(s)`);
});

socket.io.on("reconnect_error", (error) => {
    console.error("🔴 SOCKET RECONNECT ERROR:", error.message);
});

export default socket;
