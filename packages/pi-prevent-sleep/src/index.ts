import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CAFFEINATE_PATH = "/usr/bin/caffeinate";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default function (pi: ExtensionAPI): void {
	let caffeinateProcess: ChildProcess | null = null;

	const startSleepAssertion = (): void => {
		if (caffeinateProcess !== null) {
			return;
		}

		let child: ChildProcess;
		try {
			child = spawn(CAFFEINATE_PATH, ["-i", "-w", String(process.pid)], {
				stdio: "ignore",
			});
		} catch (error) {
			console.error(`[prevent-sleep] failed to start caffeinate: ${errorMessage(error)}`);
			return;
		}

		caffeinateProcess = child;
		child.on("error", (error) => {
			if (caffeinateProcess === child) {
				caffeinateProcess = null;
			}
			console.error(`[prevent-sleep] caffeinate failed: ${errorMessage(error)}`);
		});
		child.on("exit", (code, signal) => {
			if (caffeinateProcess === child) {
				caffeinateProcess = null;
			}

			if (signal !== null) {
				if (signal !== "SIGTERM") {
					console.error(`[prevent-sleep] caffeinate exited via ${signal}`);
				}
				return;
			}

			if (code !== null && code !== 0) {
				console.error(`[prevent-sleep] caffeinate exited with code ${code}`);
			}
		});
		child.unref();
	};

	const stopSleepAssertion = (): void => {
		const child = caffeinateProcess;
		caffeinateProcess = null;
		if (child === null) {
			return;
		}

		try {
			if (!child.kill("SIGTERM")) {
				console.error("[prevent-sleep] failed to stop caffeinate");
			}
		} catch (error) {
			console.error(`[prevent-sleep] failed to stop caffeinate: ${errorMessage(error)}`);
		}
	};

	pi.on("agent_start", () => {
		startSleepAssertion();
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (ctx.isIdle()) {
			stopSleepAssertion();
		}
	});

	pi.on("session_shutdown", () => {
		stopSleepAssertion();
	});
}
