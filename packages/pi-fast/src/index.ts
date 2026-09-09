import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type ModelIdentity = {
	provider: string;
	api: string;
};

const CODEX_PROVIDER = "openai-codex";
const CODEX_API = "openai-codex-responses";
const STATUS_KEY = "fast-mode";

export function supportsFast(model: ModelIdentity | undefined): boolean {
	return model?.provider === CODEX_PROVIDER && model.api === CODEX_API;
}

export function resolveFastMode(enabled: boolean, args: string): boolean | undefined {
	const mode = args.trim().toLowerCase();

	if (mode === "") return !enabled;
	if (mode === "on") return true;
	if (mode === "off") return false;
	return undefined;
}

function updateStatus(ctx: ExtensionContext, enabled: boolean, model = ctx.model): void {
	if (!ctx.hasUI) return;

	if (!supportsFast(model)) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		return;
	}

	const theme = ctx.ui.theme;
	const text = enabled ? "⚡ fast on" : "⚡ fast off";
	ctx.ui.setStatus(STATUS_KEY, theme.fg(enabled ? "success" : "dim", text), { placement: "inline" });
}

export default function (pi: ExtensionAPI): void {
	let enabled = false;

	pi.registerCommand("fast", {
		description: "Toggle priority service for OpenAI Codex models",
		getArgumentCompletions: (prefix) =>
			["on", "off"]
				.filter((option) => option.startsWith(prefix.trim().toLowerCase()))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const nextEnabled = resolveFastMode(enabled, args);

			if (nextEnabled === undefined) {
				ctx.ui.notify("Usage: /fast [on | off]", "warning");
				return;
			}

			enabled = nextEnabled;
			updateStatus(ctx, enabled);

			if (enabled && !supportsFast(ctx.model)) {
				ctx.ui.notify("Fast mode is on; it applies to OpenAI Codex models.", "warning");
				return;
			}

			ctx.ui.notify(`Fast mode turned ${enabled ? "on" : "off"}.`, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		updateStatus(ctx, enabled);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	pi.on("model_select", (event, ctx) => {
		updateStatus(ctx, enabled, event.model);
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!enabled || !supportsFast(ctx.model) || typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) {
			return;
		}

		return { ...event.payload, service_tier: "priority" };
	});
}
