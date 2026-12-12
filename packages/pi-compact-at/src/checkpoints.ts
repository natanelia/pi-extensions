export const brief = "Use at most 3,500 characters. Include the goal, evidence and checks, failed attempts, 3 to 8 relevant paths if available, and the next step.";

export function checkpoints() {
	let turns = 0;
	let level = 0;
	return {
		newPrompt() { turns = 0; },
		advance(tokens: number | null) {
			turns++;
			const notices: string[] = [];
			if (tokens !== null && tokens >= 110_000 && level < 2) {
				level = 2;
				notices.push("If substantial work remains, suggest /handoff at the next phase boundary. Skip this near completion or during stateful debugging. " + brief);
			} else if (tokens !== null && tokens >= 80_000 && level < 1) {
				level = 1;
				notices.push("If substantial work remains, keep a checkpoint at a safe boundary. Do not interrupt debugging. " + brief);
			}
			if ([15, 30, 50].includes(turns)) {
				notices.push("Turn " + turns + ": check progress against the goal. If stuck, change approach or report the blocker. No status reply needed.");
			}
			return notices.length ? notices.join("\n") : undefined;
		},
	};
}
