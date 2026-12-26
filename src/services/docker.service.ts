import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import Docker from "dockerode";

import {
  createSourceArchive,
  SourceFile,
} from "../utils/create-source-archive";
import {
  registerExecutionContainer,
  unregisterExecutionContainer,
} from "./execution-container.registry";

const docker = new Docker();

interface CreateSandboxOptions {
  image: string;
  executionId: string;
  memoryLimit?: number;
  cpuLimit?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  outputLimitExceeded: boolean;
  memoryUsed: number;
}

interface ExecuteCommandOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  stdin?: string;
  trackMemoryUsage?: boolean;
}

// --------------------------------------------------
// 1. Create isolated container
// --------------------------------------------------

export const createSandboxContainer = async ({
  image,
  executionId,
  memoryLimit = 256 * 1024 * 1024,
  cpuLimit = 500_000_000,
}: CreateSandboxOptions) => {
  const container = await docker.createContainer({
    // The name/tag of the Docker image to use (e.g., "node:20-alpine" or "python:3.11")
    Image: image,

    // Runs the container as a non-root user (UID 10001, GID 10001) for security
    User: "10001:10001",

    // Keeps the container alive indefinitely in the background so you can `docker exec` commands into it later
    Cmd: ["sh", "-c", "sleep infinity"],

    // Sets environment variables inside the container; tells compilers/programs where to put temporary files
    Env: ["TMPDIR=/tmp/compiler"],

    // Custom metadata tags used to identify, track, or clean up containers programmatically later
    Labels: {
      "compiler.managed": "true",
      "compiler.executionId": executionId,
    },

    // Host-level configuration for networking, security, and hardware limits
    HostConfig: {
      // Completely disables networking (no internet access and no communication with other containers)
      NetworkMode: "none",

      // Makes the container's main filesystem read-only so malicious code cannot modify system files
      ReadonlyRootfs: true,

      // Removes all special Linux kernel privileges (capabilities) from the container
      CapDrop: ["ALL"],

      // Prevents processes inside the container from gaining extra privileges (e.g., via setuid binaries)
      SecurityOpt: ["no-new-privileges:true"],

      // Runs a tiny init process (PID 1) inside the container to properly reap "zombie" processes and forward signals
      Init: true,

      // Hard limit on RAM usage in bytes
      Memory: memoryLimit,

      // Total memory + swap limit. Setting it equal to `Memory` completely disables disk swap
      MemorySwap: memoryLimit,

      // CPU quota in billionths of a CPU (e.g., 500_000_000 = 0.5 CPU cores)
      NanoCpus: cpuLimit,

      // Maximum number of processes/threads allowed at once (prevents fork bombs)
      PidsLimit: 64,

      // OS-level resource limits (ulimits) for processes inside the container
      Ulimits: [
        {
          // Limits the maximum number of open file descriptors (files/sockets) to 1,024
          Name: "nofile",
          Soft: 1024,
          Hard: 1024,
        },
        {
          // Prevents the container from generating core dump files when a program crashes (saves disk/memory)
          Name: "core",
          Soft: 0,
          Hard: 0,
        },
      ],

      // Sets the size of `/dev/shm` (shared memory) to 16 MB (16 * 1024 * 1024 bytes)
      ShmSize: 16 * 1024 * 1024,

      // Creates temporary, in-memory filesystems (RAM disks) since the root filesystem is read-only
      Tmpfs: {
        // 64MB writable workspace owned by user 10001; `noexec` blocks running compiled binaries directly from here
        "/workspace": "rw,noexec,nosuid,nodev,size=64m,uid=10001,gid=10001",

        // 32MB writable temp folder owned by user 10001; `exec` allows compiled binaries/scripts to execute here
        "/tmp/compiler": "rw,exec,nosuid,nodev,size=32m,uid=10001,gid=10001",
      },

      // Keeps the container after it stops so you can inspect logs/exit codes before manually removing it
      AutoRemove: false,
    },

    // Does not attach standard output stream upon creation (usually handled later during `exec`)
    AttachStdout: false,

    // Does not attach standard error stream upon creation
    AttachStderr: false,

    // Does not keep standard input (stdin) open
    OpenStdin: false,

    // Does not allocate a pseudo-TTY (terminal); keeps output raw without terminal formatting codes
    Tty: false,
  });

  try {
    await container.start();
    await registerExecutionContainer(executionId, container);
  } catch (error) {
    try {
      await container.remove({ force: true });
    } catch {
      // Best-effort cleanup.
    }

    throw error;
  }

  return container;
};

// --------------------------------------------------
// 2. Wait until Docker exec process exits
// --------------------------------------------------

const waitForExecCompletion = async (
  exec: Docker.Exec,
  timeoutMs: number,
): Promise<number> => {
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    const inspection = await exec.inspect();

    if (!inspection.Running) {
      return inspection.ExitCode ?? 1;
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error("Docker exec process did not finish in time");
};

const startMemoryMonitor = async (container: Docker.Container) => {
  let peakMemory = 0;
  let buffer = "";

  const statsStream = await container.stats({ stream: true });

  const processStats = (raw: string) => {
    try {
      const stats = JSON.parse(raw);
      const memoryStats = stats.memory_stats;

      if (typeof memoryStats?.usage !== "number") return;

      const cache =
        memoryStats.stats?.inactive_file ??
        memoryStats.stats?.total_inactive_file ??
        0;

      const currentMemory = Math.max(0, memoryStats.usage - cache);

      peakMemory = Math.max(peakMemory, currentMemory);
    } catch {
      // Ignore incomplete or malformed stats records.
    }
  };

  statsStream.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");

    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line.trim()) processStats(line);
    }
  });

  return {
    stop: async () => {
      if (buffer.trim()) processStats(buffer);

      (
        statsStream as NodeJS.ReadableStream & {
          destroy: () => void;
        }
      ).destroy();

      return peakMemory;
    },
  };
};

// --------------------------------------------------
// 3. Copy source files into container
// --------------------------------------------------

export const copySourceFiles = async (
  container: Docker.Container,
  files: SourceFile[],
): Promise<void> => {
  const archive = await createSourceArchive(files);

  const exec = await container.exec({
    Cmd: ["tar", "-x", "-C", "/workspace"],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
  });

  const stream = await exec.start({
    hijack: true,
    stdin: true,
  });

  const stdout = new PassThrough();
  const stderrStream = new PassThrough();

  let stderr = "";

  stderrStream.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const streamEnded = new Promise<void>((resolve, reject) => {
    stream.once("end", resolve);
    stream.once("error", reject);
  });

  docker.modem.demuxStream(stream, stdout, stderrStream);

  stdout.resume();
  stderrStream.resume();

  stream.end(archive);

  try {
    await streamEnded;

    const exitCode = await waitForExecCompletion(exec, 5000);

    if (exitCode !== 0) {
      throw new Error(
        `Source extraction failed (exit code: ${exitCode}): ${stderr}`,
      );
    }
  } finally {
    stdout.destroy();
    stderrStream.destroy();
    stream.destroy();
  }
};
// --------------------------------------------------
// 4. Execute command
// --------------------------------------------------

export const executeCommand = async (
  container: Docker.Container,
  command: string[],
  {
    timeoutMs = 5000,
    maxOutputBytes = 1024 * 1024,
    stdin = "",
    trackMemoryUsage = false,
  }: ExecuteCommandOptions = {},
): Promise<CommandResult> => {
  let commandToRun = command;

  // Store stdin in a temporary file instead of
  // attaching it to the Docker exec input stream.

  if (stdin.length > 0) {
    const inputFileName = `.compiler-stdin-${randomUUID()}`;
    const inputFilePath = `/workspace/${inputFileName}`;

    await copySourceFiles(container, [
      {
        name: inputFileName,
        content: stdin,
      },
    ]);

    commandToRun = [
      "sh",
      "-c",
      'input_file=$1; shift; "$@" < "$input_file"; status=$?; rm -f -- "$input_file"; exit "$status"',
      "sh",
      inputFilePath,
      ...command,
    ];
  }

  const exec = await container.exec({
    Cmd: commandToRun,
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: false,
    Tty: false,
  });

  const memoryMonitor = trackMemoryUsage
    ? await startMemoryMonitor(container).catch((error) => {
        console.error("Docker memory monitoring failed:", error);
        return null;
      })
    : null;

  const stream = await exec.start({
    hijack: true,
    stdin: false,
  });

  return new Promise<CommandResult>((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    let outputBytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let settled = false;
    let terminationRequested = false;

    const stdout = new PassThrough();
    const stderr = new PassThrough();

    const cleanup = () => {
      clearTimeout(timer);
      stdout.destroy();
      stderr.destroy();
    };

    const terminateContainer = async () => {
      if (terminationRequested) return;

      terminationRequested = true;

      try {
        await container.kill();
      } catch {
        // Container may already have stopped.
      }
    };

    const finish = async (error?: Error, exitCode = 1) => {
      if (settled) return;

      settled = true;
      cleanup();

      let memoryUsed = 0;

      try {
        memoryUsed = (await memoryMonitor?.stop()) ?? 0;
      } catch (monitorError) {
        console.error("Failed to stop Docker memory monitor:", monitorError);
      }

      if (error) {
        reject(error);
        return;
      }

      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        timedOut,
        outputLimitExceeded,
        memoryUsed,
      });
    };

    const collect = (target: Buffer[], chunk: Buffer) => {
      if (settled || outputLimitExceeded) return;

      const remaining = maxOutputBytes - outputBytes;

      if (remaining <= 0) {
        outputLimitExceeded = true;
        void terminateContainer();
        return;
      }

      const accepted = chunk.subarray(0, remaining);

      target.push(accepted);
      outputBytes += accepted.length;

      if (accepted.length < chunk.length) {
        outputLimitExceeded = true;
        void terminateContainer();
      }
    };

    stdout.on("data", (chunk: Buffer) => {
      collect(stdoutChunks, chunk);
    });

    stderr.on("data", (chunk: Buffer) => {
      collect(stderrChunks, chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateContainer();
    }, timeoutMs);

    stream.on("error", (error: Error) => {
      if (!terminationRequested) {
        finish(error);
      }
    });

    stream.on("end", async () => {
      if (settled) return;

      if (timedOut || outputLimitExceeded) {
        finish();
        return;
      }

      try {
        const exitCode = await waitForExecCompletion(exec, 2000);

        finish(undefined, exitCode);
      } catch (error) {
        finish(
          error instanceof Error
            ? error
            : new Error("Unable to inspect Docker execution"),
        );
      }
    });

    docker.modem.demuxStream(stream, stdout, stderr);

    stream.resume();
  });
};

// --------------------------------------------------
// 5. Remove container
// --------------------------------------------------

export const removeSandboxContainer = async (
  container: Docker.Container,
  executionId: string,
): Promise<void> => {
  try {
    try {
      await container.stop({ t: 1 });
    } catch {
      // Container may already be stopped.
    }

    try {
      await container.remove({ force: true });
    } catch (error) {
      console.error("Failed to remove Docker container:", error);
    }
  } finally {
    unregisterExecutionContainer(executionId);
  }
};
