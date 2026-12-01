import { spawn } from "node:child_process";
import fs from "node:fs";
import { pipeline } from "node:stream/promises";

/**
 * Runs a command with stdout written to a file and/or stdin read from a file, streaming both
 * (constant memory). Resolves when the command exits with one of `okCodes`.
 */
export function runStreaming(options: {
  command: string;
  args: string[];
  stdoutTo?: string | null;
  stdinFrom?: string | null;
  okCodes?: readonly number[];
}): Promise<number> {
  const okCodes = options.okCodes ?? [0];
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      stdio: [options.stdinFrom ? "pipe" : "ignore", options.stdoutTo ? "pipe" : "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    const written =
      options.stdoutTo && child.stdout ? pipeline(child.stdout, fs.createWriteStream(options.stdoutTo)) : Promise.resolve();
    const read =
      options.stdinFrom && child.stdin ? pipeline(fs.createReadStream(options.stdinFrom), child.stdin) : Promise.resolve();
    child.on("error", reject);
    child.on("close", (code) => {
      Promise.all([written, read]).then(
        () =>
          code !== null && okCodes.includes(code)
            ? resolve(code)
            : reject(new Error(`${options.command} exited ${code}: ${stderr.trim() || "no output"}`)),
        reject
      );
    });
  });
}

/** Runs a short command and returns its exit code and output (both capped, for small output). */
export function runCapture(
  command: string,
  args: string[]
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-4000);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
