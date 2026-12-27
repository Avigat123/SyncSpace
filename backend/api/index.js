import server, { initializeServer } from "../src/server.js";

/**
 * Vercel Function entrypoint for SyncSpace (Express 5 + Socket.IO on one HTTP server).
 * - Uses native ESM top-level await ("type": "module" in backend/package.json).
 * - Initializes MongoDB, Redis (fail-closed in production), Socket.IO, and Pub/Sub
 *   exactly once per warm Function instance without binding a port or calling process.exit().
 * - Preserves local `node src/server.js` execution untouched.
 */
await initializeServer(server);

export default server;
