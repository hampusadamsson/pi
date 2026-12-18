/**
 * model-advisor — picks haiku / sonnet / opus per prompt and switches the session model
 * to the one you mapped to that tier.
 *
 * Scoring runs in a local HTTP server (~/program/laya/server.py, Laya + PyTorch MPS):
 *   POST {url}/pick {"prompt": "..."} -> {"model": "haiku|sonnet|opus", "score": n, ...}
 * Start it:  cd ~/program/laya && source .venv/bin/activate && python server.py
 *
 * Config: ~/.pi/agent/model-advisor.json  { enabled, url, tiers: { haiku, sonnet, opus } }
 * Commands: /model-advisor [setup|on|off|status]
 *
 * If the server is down the prompt goes through unchanged (one warning per outage).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Tier = "haiku" | "sonnet" | "opus";
const TIERS: Tier[] = ["haiku", "sonnet", "opus"];
const DEFAULT_URL = "http://127.0.0.1:8787";
const TIMEOUT_MS = 5000;

interface Config {
	enabled: boolean;
	url: string;
	tiers: Partial<Record<Tier, string>>; // "provider/id"
}

const configPath = () => join(getAgentDir(), "model-advisor.json");

function loadConfig(): Config {
	try {
		if (existsSync(configPath())) {
			const c = JSON.parse(readFileSync(configPath(), "utf8"));
			return { enabled: c.enabled !== false, url: c.url || DEFAULT_URL, tiers: c.tiers ?? {} };
		}
	} catch {}
	return { enabled: true, url: DEFAULT_URL, tiers: {} };
}

const saveConfig = (c: Config) => writeFileSync(configPath(), JSON.stringify(c, null, 2) + "\n");

async function pick(url: string, prompt: string): Promise<{ model: Tier; score: number }> {
	const res = await fetch(`${url}/pick`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ prompt }),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`server returned ${res.status}`);
	const j: any = await res.json();
	if (!TIERS.includes(j.model)) throw new Error(`unexpected reply: ${JSON.stringify(j)}`);
	return j;
}

export default function (pi: ExtensionAPI) {
	let config = loadConfig();
	let warnedSetup = false;
	let warnedDown = false;

	const configured = () => TIERS.every((t) => config.tiers[t]);

	pi.on("session_start", async () => {
		config = loadConfig();
	});

	pi.on("input", async (event, ctx) => {
		if (!config.enabled || event.source === "extension" || event.streamingBehavior || !event.text.trim())
			return { action: "continue" };
		if (!configured()) {
			if (!warnedSetup && ctx.hasUI) {
				warnedSetup = true;
				ctx.ui.notify("model-advisor: no tiers set. Run /model-advisor setup", "warning");
			}
			return { action: "continue" };
		}

		let tier: Tier, score: number;
		try {
			({ model: tier, score } = await pick(config.url, event.text));
			warnedDown = false;
		} catch (err) {
			if (!warnedDown && ctx.hasUI) {
				warnedDown = true;
				ctx.ui.notify(`model-advisor: ${config.url} unreachable (${(err as Error).message}). Prompt left as is.`, "warning");
			}
			return { action: "continue" };
		}

		try {
			const spec = config.tiers[tier]!;
			const cur = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
			if (spec !== cur) {
				const slash = spec.indexOf("/");
				const model = ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
				if (!model) throw new Error(`${spec} not found`);
				if (!(await pi.setModel(model))) throw new Error(`no auth for ${spec}`);
			}
			if (ctx.hasUI) ctx.ui.notify(`model-advisor: ${tier} (${score}) → ${spec}`, "info");
		} catch (err) {
			if (ctx.hasUI) ctx.ui.notify(`model-advisor: ${(err as Error).message}`, "warning");
		}
		return { action: "continue" };
	});

	pi.registerCommand("model-advisor", {
		description: "Model advisor: setup | on | off | status",
		getArgumentCompletions: (prefix: string) => {
			const items = ["setup", "on", "off", "status"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const cmd = args.trim() || "status";
			if (cmd === "on" || cmd === "off") {
				config.enabled = cmd === "on";
				saveConfig(config);
				ctx.ui.notify(`model-advisor ${cmd}`, "info");
			} else if (cmd === "setup") {
				const available = ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
				if (!available.length) return ctx.ui.notify("No models with auth available", "error");
				const next: Config = { ...config, tiers: { ...config.tiers } };
				for (const t of TIERS) {
					const cur = config.tiers[t];
					const choice = await ctx.ui.select(`Model for ${t}${cur ? ` (now ${cur})` : ""}:`, available);
					if (!choice) return ctx.ui.notify("Setup cancelled", "info");
					next.tiers[t] = choice;
				}
				config = next;
				saveConfig(config);
				ctx.ui.notify(`model-advisor: ${TIERS.map((t) => `${t}=${config.tiers[t]}`).join(", ")}`, "info");
			} else if (cmd === "status") {
				let server = "down";
				try {
					const r = await fetch(`${config.url}/health`, { signal: AbortSignal.timeout(2000) });
					if (r.ok) server = "up";
				} catch {}
				const tiers = TIERS.map((t) => `${t}=${config.tiers[t] ?? "unset"}`).join(", ");
				ctx.ui.notify(`model-advisor ${config.enabled ? "on" : "off"}, ${config.url} ${server}. ${tiers}`, "info");
			} else {
				ctx.ui.notify("Usage: /model-advisor [setup|on|off|status]", "warning");
			}
		},
	});
}
