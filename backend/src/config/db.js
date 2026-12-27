import "./env.js";
import mongoose from "mongoose";

const CACHE_KEY = "__syncspaceMongooseCache";

function getMongooseCache() {
    if (!globalThis[CACHE_KEY]) {
        globalThis[CACHE_KEY] = {
            conn: null,
            promise: null,
        };
    }
    return globalThis[CACHE_KEY];
}

const CONNECTION_OPTIONS = {
    maxPoolSize: 5,
    serverSelectionTimeoutMS: 5000,
};

const connectDB = async () => {
    const cache = getMongooseCache();

    // Reuse active connection immediately without reconnecting.
    if (mongoose.connection.readyState === 1) {
        cache.conn = mongoose.connection;
        return cache.conn;
    }

    // Clear stale reference if the underlying connection is no longer open.
    if (cache.conn) {
        cache.conn = null;
    }

    // Share a single in-flight connection promise across concurrent cold-start calls.
    if (!cache.promise) {
        if (mongoose.connection.readyState === 2) {
            cache.promise = mongoose.connection.asPromise();
        } else {
            const mongoUri = process.env.MONGODB_URI;

            if (!mongoUri) {
                throw new Error("[MongoDB] MONGODB_URI environment variable is not set");
            }

            cache.promise = mongoose
                .connect(mongoUri, CONNECTION_OPTIONS)
                .then((mongooseInstance) => {
                    const conn = mongooseInstance.connection;
                    if (conn.readyState === 1) {
                        console.log(`✅ MongoDB Connected: ${conn.host}`);
                    }
                    return conn;
                });
        }
    }

    const inFlightPromise = cache.promise;

    try {
        const connection = await inFlightPromise;

        if (connection.readyState !== 1) {
            throw new Error(
                `[MongoDB] Connection resolved in unexpected state: ${connection.readyState}`
            );
        }

        cache.conn = connection;
        return connection;
    } catch (error) {
        cache.conn = null;
        const message = error?.message || String(error);
        console.error("❌ MongoDB Connection Failed:", message);
        throw new Error(`[MongoDB] Connection failed: ${message}`, { cause: error });
    } finally {
        // Clear settled promise so dropped connections can reconnect and failures are never cached.
        if (cache.promise === inFlightPromise) {
            cache.promise = null;
        }
    }
};

export default connectDB;