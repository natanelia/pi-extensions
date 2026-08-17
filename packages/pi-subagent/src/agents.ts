import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const AGENT_NAMES = ["explore", "implement", "audit"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
export type AgentSource = "bundled" | "user" | "project";

const ROLE_TOOLS: Record<AgentName, readonly string[]> = {
	explore: ["read", "grep", "find", "ls"],
	implement: ["read", "grep", "find", "ls", "bash", "edit", "write"],
	audit: ["read", "grep", "find", "ls", "bash"],
};

export interface AgentConfig {
	name: AgentName;
	model: string;
	tools: string[];
	systemPrompt: string;
	source: AgentSource;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

function isAgentName(value: string): value is AgentName {
	return AGENT_NAMES.includes(value as AgentName);
}

function loadAgents(dir: string, source: AgentSource): AgentConfig[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const agents: AgentConfig[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;

		const filePath = path.join(dir, entry.name);
		try {
			const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(filePath, "utf8"));
			const { name, description, model } = frontmatter;
			if (
				typeof name !== "string" ||
				!isAgentName(name) ||
				typeof description !== "string" ||
				typeof model !== "string" ||
				!body.trim()
			) {
				continue;
			}

			const allowed = ROLE_TOOLS[name];
			const requested =
				typeof frontmatter.tools === "string"
					? frontmatter.tools
							.split(",")
							.map((tool) => tool.trim())
							.filter(Boolean)
					: undefined;
			const tools = requested
				? [...new Set(requested.filter((tool) => allowed.includes(tool)))]
				: [...allowed];
			if (!tools.includes("read")) continue;

			agents.push({
				name,
				model,
				tools,
				systemPrompt: body.trim(),
				source,
			});
		} catch {
			// Ignore malformed or unreadable definitions; the bundled role remains available.
		}
	}
	return agents;
}

function findProjectAgentsDir(cwd: string): string | null {
	let current = path.resolve(cwd);
	while (true) {
		const candidate = path.join(current, CONFIG_DIR_NAME, "agents");
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			// Continue toward the filesystem root.
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function discoverAgents(
	cwd: string,
	bundledAgentsDir: string,
	includeProjectAgents: boolean,
): AgentDiscoveryResult {
	const projectAgentsDir = includeProjectAgents ? findProjectAgentsDir(cwd) : null;
	const layers: Array<[string, AgentSource]> = [
		[bundledAgentsDir, "bundled"],
		[path.join(getAgentDir(), "agents"), "user"],
	];
	if (projectAgentsDir) layers.push([projectAgentsDir, "project"]);

	const byName = new Map<AgentName, AgentConfig>();
	for (const [dir, source] of layers) {
		for (const agent of loadAgents(dir, source)) byName.set(agent.name, agent);
	}

	return {
		agents: AGENT_NAMES.flatMap((name) => {
			const agent = byName.get(name);
			return agent ? [agent] : [];
		}),
		projectAgentsDir,
	};
}
