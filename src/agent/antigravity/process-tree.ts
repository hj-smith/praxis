import { execFile, type ChildProcess } from "node:child_process";
import { join } from "node:path";

export async function stopProcessTree(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
	if (process.platform === "win32") {
		const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
		await new Promise<void>((resolve) => {
			execFile(taskkill, ["/T", "/F", "/PID", String(child.pid)], {
				windowsHide: true, timeout: 5000,
			}, () => resolve());
		});
	} else {
		try { process.kill(-child.pid, "SIGKILL"); }
		catch { /* The child may already have exited. */ }
	}
	if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
