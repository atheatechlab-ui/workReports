import mongoose from "mongoose";
import { env } from "./env.js";

let connectPromise = null;

export async function connectDB(uri = env.mongodbUri) {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (connectPromise) {
    return connectPromise;
  }

  mongoose.set("strictQuery", true);

  connectPromise = mongoose
    .connect(uri, {
      maxPoolSize: env.mongoMaxPoolSize,
      minPoolSize: env.mongoMinPoolSize,
      serverSelectionTimeoutMS: 8000,
    })
    .then((conn) => {
      console.log(
        `[WorkReports DB] Connected to MongoDB database: ${conn.connection.name}`
      );
      return conn.connection;
    })
    .catch((err) => {
      connectPromise = null;
      throw err;
    });

  return connectPromise;
}

export function isDBConnected() {
  return mongoose.connection.readyState === 1;
}

export async function disconnectDB() {
  connectPromise = null;
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
