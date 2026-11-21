import redisConnection from "../config/redis";
import Execution from "../models/execution.model";
import { cancelExecutionContainer } from "./execution-container.registry";
import { releaseExecutionSlot } from "./execution-concurrency.service";

const EXECUTION_CANCEL_CHANNEL = "execution:cancel";

// Dedicated Redis connection required for Pub/Sub subscriber mode.
const subscriber = redisConnection.duplicate();

/**
 * Subscribes to real-time execution cancellation events via Redis Pub/Sub.
 * Starts after startup recovery completes so it only handles live containers
 * managed by this active worker instance.
 */
export const startCancellationListener = async () => {
  await subscriber.subscribe(EXECUTION_CANCEL_CHANNEL);

  subscriber.on("message", async (channel, message) => {
    if (channel !== EXECUTION_CANCEL_CHANNEL) return;

    try {
      const payload: unknown = JSON.parse(message);

      if (
        typeof payload !== "object" ||
        payload === null ||
        !("executionId" in payload) ||
        typeof payload.executionId !== "string"
      ) {
        console.error("Invalid execution cancellation event");
        return;
      }

      const { executionId } = payload;

      // Find and terminate the execution's Docker container.
      const terminated = await cancelExecutionContainer(executionId);

      if (!terminated) {
        console.warn(`No active container found for execution ${executionId}`);
        return;
      }

      // Mark cancelled only after container termination succeeds.
      const cancelledExecution = await Execution.findOneAndUpdate(
        {
          _id: executionId,
          status: "cancelling",
        },
        {
          $set: { status: "cancelled", stderr: "" },
        },
        { new: true },
      ).select("userId");

      if (cancelledExecution) {
        await releaseExecutionSlot(
          cancelledExecution.userId.toString(),
          executionId,
        );

        console.log(`Execution ${executionId} cancelled successfully`);
      }
    } catch (error) {
      console.error("Execution cancellation event failed:", error);
    }
  });

  console.log("Execution cancellation listener started");
};
