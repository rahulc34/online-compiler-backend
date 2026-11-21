import dotenv from "dotenv";
// Load environment variables before importing config or database modules.
dotenv.config();

import connectDatabase from "./config/database";
import { config } from "./config";

import { startCancellationListener } from "./services/execution-cancellation.listener";
import { recoverStaleExecutions } from "./services/execution-recovery.service";
import { cleanupOrphanedContainers } from "./services/docker-cleanup.service";
import { recoverExecutionConcurrencySlots } from "./services/execution-concurrency-recovery.service";

/**
 * Bootstraps the execution worker in a strict sequential order to guarantee
 * state consistency across MongoDB, Docker, and Redis before processing new jobs.
 */
const startWorker = async () => {
  // 1. Establish MongoDB connection (source of truth for execution states).
  await connectDatabase(config.database.uri);

  // 2. Crash Recovery Pipeline (order-dependent):
  //    a) Mark executions with stale heartbeats (>60s) as failed in MongoDB.
  await recoverStaleExecutions();
  //    b) Remove any orphaned Docker containers left behind by crashed jobs.
  await cleanupOrphanedContainers();
  //    c) Reconcile Redis concurrency slots with the cleaned MongoDB state.
  await recoverExecutionConcurrencySlots();

  // 3. Subscribe to Redis Pub/Sub cancellation events before accepting jobs
  //    so early cancel requests aren't missed as containers spin up.
  await startCancellationListener();

  // 4. Dynamically import and start the queue consumer only after recovery
  //    and listeners are ready.
  await import("./workers/execution.worker.js");

  console.log("Execution worker started successfully");
};

startWorker().catch((error) => {
  console.error("Failed to start execution worker:", error);
  process.exit(1);
});
