import { spawn } from "node:child_process";
import { claudeCommand, getClaudeBinary } from "./binary.ts";
import type { RunClaude } from "./stream.ts";

export class ClaudeLaunchError extends Error {}

/** Injectable seams keep all verification offline; production uses the installed CLI. */
export function createClaudeLauncher({
	findBinary = getClaudeBinary,
	spawnProcess = spawn,
}: {
	findBinary?: () => string | null;
	spawnProcess?: typeof spawn;
} = {}): RunClaude {
	return (args, options) => {
		if (options.signal?.aborted) throw new ClaudeLaunchError("Request was aborted");
		const binary = findBinary();
		if (!binary) return null;
		const command = claudeCommand(binary, args);
		return spawnProcess(command.file, command.args, {
			cwd: options.cwd, env: options.env, stdio: "pipe",
			...(command.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
		});
	};
}
