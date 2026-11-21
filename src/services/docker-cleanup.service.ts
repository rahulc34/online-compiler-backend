import Docker from "dockerode";

import Execution from "../models/execution.model";

const docker = new Docker();

const ACTIVE_EXECUTION_STATUSES = ["running", "cancelling"];

const ACTIVE_HEARTBEAT_THRESHOLD_MS = 60_000;

/**
 * Reconciles managed Docker containers against MongoDB execution states.
 *
 * - PRESERVE: Execution exists, status is "running" | "cancelling", and lastHeartbeatAt < 60s ago.
 * - REMOVE: Missing executionId label, no matching DB record, inactive status, or stale heartbeat (> 60s).
 */

export const cleanupOrphanedContainers = async (): Promise<void> => {
  console.log("[DOCKER CLEANUP] Starting orphaned container cleanup");

  // Queries the Docker daemon via dockerode for all containers (all: true includes both running and stopped containers).
  const containers = await docker.listContainers({
    all: true,
    filters: {
      // it only touches containers created by your app, leaving unrelated containers (like MongoDB, Redis, or Nginx) completely safe.
      label: ["compiler.managed=true"],
    },
  });

  let removedCount = 0;
  let preservedCount = 0;

  for (const containerInfo of containers) {
    const executionId = containerInfo.Labels?.["compiler.executionId"];

    if (!executionId) {
      console.warn(
        `[DOCKER CLEANUP] Container ${containerInfo.Id} has no execution ID`,
      );
    } else {
      const execution = await Execution.findById(executionId).select(
        "status lastHeartbeatAt",
      );

      // Preserve executions that are genuinely active.
      if (
        execution &&
        ACTIVE_EXECUTION_STATUSES.includes(execution.status) &&
        execution.lastHeartbeatAt &&
        Date.now() - execution.lastHeartbeatAt.getTime() <
          ACTIVE_HEARTBEAT_THRESHOLD_MS
      ) {
        preservedCount++;
        continue;
      }
    }

    // No execution, or execution is no longer active.
    const container = docker.getContainer(containerInfo.Id);

    try {
      //If the container is still running, Docker sends a stop signal
      // and gives it 1 second to shut down gracefully before forcefully killing it.
      if (containerInfo.State === "running") {
        await container.stop({ t: 1 });
      }

      //• Deletes the container (and any anonymous volumes) from disk
      // so it doesn't leak storage over time.
      await container.remove({ force: true });

      removedCount++;

      console.log(`[DOCKER CLEANUP] Removed container ${containerInfo.Id}`);
    } catch (error) {
      console.error(
        `[DOCKER CLEANUP] Failed to remove container ${containerInfo.Id}:`,
        error,
      );
    }
  }

  console.log(
    `[DOCKER CLEANUP] Finished. Removed: ${removedCount}, Preserved: ${preservedCount}`,
  );
};
