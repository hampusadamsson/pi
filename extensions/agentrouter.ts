/**
 * agentrouter: Okta device-flow login + provider for the GenAI gateway (Envoy AI Gateway "agent-router").
 *
 * Commands:
 *   /agentrouter login   Okta device flow (scope "openid offline_access"), tokens stored in the macOS keychain
 *   /agentrouter status  access-token minutes left, refresh token yes/no, reachability of the gateway
 *   /agentrouter refresh force a token refresh now (ignores the 60 s skew), reports minutes left + rotation
 *   /agentrouter budget  gateway rate-limit state (tokens left, window, reset) + this session's usage. Sends ONE 1-token
 *                        probe (~15 weighted tokens) for fresh numbers; `budget cached` skips the probe.
 *
 * Gateway: defaults to https://gw.genai.prod.lendo.io/v1 (prod, direct, VPN needed).
 *   Override with env AGENTROUTER_URL (e.g. http://localhost:8080/v1 together with the port-forward below).
 *
 * Provider: this extension registers provider "agentrouter" itself (pi.registerProvider with a native
 * pi-ai Provider). Its apiKey auth `resolve()` runs on EVERY request, so the token is never cached
 * stale in pi. (It must not also exist in models.json.)
 *
 * Refresh behaviour:
 *   - Keychain item (service "agentrouter", account $USER) holds "<access>:<refresh>:<exp>" (exp = epoch s).
 *   - On each request: if the access token expires within 60 s, POST
 *       grant_type=refresh_token&client_id&refresh_token  to $ISSUER/v1/token,
 *     store the new access token, exp and (if Okta rotated it) the new refresh token, and use the new token.
 *   - Concurrent requests share ONE in-flight refresh promise.
 *   - A legacy item holding a bare access token (no refresh token) is used until it expires.
 *
 * When is a browser approval needed (automatic device-flow login, URL + code shown via ui notify)?
 *   - no token in the keychain
 *   - access token expired and no refresh token stored
 *   - refresh fails with invalid_grant (session gone)
 *   One shared in-flight login for concurrent requests. If login fails or times out the request fails
 *   with a clear error (no loop). Network errors during refresh are NOT a login trigger (plain error).
 *   Needs a UI ctx captured from session_start or /agentrouter; without one the request fails and says
 *   to run /agentrouter login.
 *
 * When is the refresh silent (no browser)?
 *   - access token expired / within 60 s of expiry by clock (pre-refresh), or
 *   - the gateway answers 401 "Jwt is expired": force a refresh (shared in-flight) and retry the
 *     SAME request exactly ONCE (via a fetch wrapper around the pi-ai API). A second 401 is not retried.
 *
 * Decision ladder per request (first match wins):
 *   | situation                                                   | action                                   |
 *   |-------------------------------------------------------------|------------------------------------------|
 *   | no token in keychain                                        | device-flow login                        |
 *   | token expired (clock, or 401 "Jwt is expired")              | silent refresh (401: retry once)         |
 *   | expiry unreadable, refresh token exists                     | silent refresh (else login)              |
 *   | session gone (no refresh token, invalid_grant)              | device-flow login                        |
 *   | unfixable by us: 403, other 401 after ONE login + retry,    | ALERT (ui.notify error) + return error,  |
 *   |   gateway unreachable (connection refused / fetch failed)   |   no further retry, no login loop        |
 *
 * Gateway response codes:
 *   401 www-authenticate: Bearer ... error="invalid_token", body "Jwt is expired"   -> refresh + retry once
 *   401 other ("Jwt is missing", "Jwt is not in the form of ...")                   -> ONE login + retry once, then alert
 *   403 wrong group                                                                 -> alert + error naming the Okta groups
 *                                                                                      the model needs; NO login, NO retry
 *   fetch failed / ECONNREFUSED                                                     -> error with PORT_FORWARD_CMD (printed
 *                                                                                      only, never run); NO login, NO retry
 *
 * Every gateway request (chat, retry after 401, status check) carries the header `x-ai-client: pi`; never sent to Okta.
 *
 * Source of truth: vault notes genai/Curl with Okta agent router.md, genai/genai-gateway.md.
 *
 * Rules: tokens are never written to a file, argv, log, notification or status text,
 * and JWT claims are never printed (only the numeric `exp` is used locally).
 * This extension never runs kubectl; it only prints the port-forward command for a human
 * (only relevant when AGENTROUTER_URL points at a local port-forward).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProviderStreams } from "@earendil-works/pi-ai/compat";
import { createProvider, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { execFile, spawn } from "node:child_process";
import { userInfo, homedir } from "node:os";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_GATEWAY_URL = "https://gw.genai.prod.lendo.io/v1";
const GATEWAY_URL = (process.env.AGENTROUTER_URL || DEFAULT_GATEWAY_URL).replace(/\/+$/, "");

const CLIENT_HEADER = "x-ai-client";
const CLIENT_NAME = "pi";

const ISSUER = "https://clar.okta.com/oauth2/aus12dlyeh8TWXO6e418";
const CLIENT_ID = "0oa132yx64vt3l084418";
const SCOPE = "openid offline_access";
const SERVICE = "agentrouter";
const ACCOUNT = process.env.USER || userInfo().username;
const REFRESH_SKEW_MS = 60_000;
const LOGIN_HINT = "Run /agentrouter login.";

const PORT_FORWARD_CMD =
	"kubectl --context genai-dev port-forward -n default svc/$(kubectl --context genai-dev get svc -n default -l gateway.envoyproxy.io/owning-gateway-name=agent-router -o jsonpath='{.items[0].metadata.name}') 8080:80";

type Notify = (msg: string, level?: "info" | "warning" | "error") => void;
type FetchFn = typeof fetch;

/** The session is gone (no token / no refresh token / invalid_grant): a browser login is required. */
class SessionGoneError extends Error {}

export interface Tokens {
	access: string;
	refresh?: string;
	/** epoch seconds */
	exp?: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(new Error("aborted"));
		});
	});

// ---------------------------------------------------------------- keychain

const TOKEN_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * Store tokens via `security -i` (commands read from stdin) so they are
 * NOT in process args (argv is visible to `ps`). `-U` updates an existing item.
 * Token charsets are [A-Za-z0-9._~-], so no quoting is needed; anything else is refused.
 * Item value: "<access>:<refresh>:<exp>" (":" is outside the token charset).
 */
function keychainStore(t: Tokens): Promise<void> {
	const parts = [t.access, t.refresh ?? "", t.exp === undefined ? "" : String(Math.floor(t.exp))];
	if (!TOKEN_RE.test(parts[0]) || (parts[1] && !TOKEN_RE.test(parts[1])) || (parts[2] && !/^\d+$/.test(parts[2])))
		return Promise.reject(new Error("token has unexpected characters"));
	if (!/^[A-Za-z0-9._@-]+$/.test(ACCOUNT)) return Promise.reject(new Error("unsupported $USER characters"));
	const value = parts.join(":");
	return new Promise((resolve, reject) => {
		const p = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
		let err = "";
		p.stderr.on("data", (d) => {
			err += String(d);
		});
		p.on("error", reject);
		p.on("close", (code) => {
			// Report only the status; never echo anything derived from the value.
			if (code === 0 && !/error|fail/i.test(err)) resolve();
			else reject(new Error(`security exited ${code}`));
		});
		p.stdin.end(`add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -w ${value}\n`);
	});
}

function keychainRead(): Promise<Tokens | undefined> {
	return new Promise((resolve) => {
		execFile(
			"/usr/bin/security",
			["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"],
			{ encoding: "utf-8", timeout: 15000 },
			(err, stdout) => {
				const raw = err ? "" : stdout.trim();
				if (!raw) return resolve(undefined);
				const [access, refresh, exp] = raw.split(":");
				const n = Number(exp);
				resolve({ access, refresh: refresh || undefined, exp: exp && Number.isFinite(n) ? n : jwtExp(access) });
			},
		);
	});
}

/** Numeric `exp` (seconds) from a JWT payload. Nothing else is read or returned. */
function jwtExp(token: string): number | undefined {
	try {
		const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf-8"));
		return typeof payload.exp === "number" ? payload.exp : undefined;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------- token manager (refresh)

export interface TokenDeps {
	read: () => Promise<Tokens | undefined>;
	store: (t: Tokens) => Promise<void>;
	fetch: FetchFn;
	now: () => number;
	issuer: string;
	/** Run the device flow; must throw a clear error if login fails or times out. */
	login?: () => Promise<void>;
}

async function postForm(url: string, body: Record<string, string>, f: FetchFn, signal?: AbortSignal) {
	const res = await f(url, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams(body),
		signal,
	});
	const json = (await res.json().catch(() => ({}))) as Record<string, any>;
	return { status: res.status, json };
}

/** Turn an Okta token response into Tokens; keeps the old refresh token if none was rotated in. */
function tokensFromResponse(json: Record<string, any>, now: number, oldRefresh?: string): Tokens {
	const access = String(json.access_token);
	const exp = jwtExp(access) ?? (Number(json.expires_in) ? Math.floor(now / 1000) + Number(json.expires_in) : undefined);
	return { access, refresh: json.refresh_token ? String(json.refresh_token) : oldRefresh, exp };
}

export function createTokenManager(deps: TokenDeps) {
	let inflight: Promise<string> | undefined;

	async function doRefresh(refresh: string): Promise<string> {
		let r;
		try {
			r = await postForm(`${deps.issuer}/v1/token`, { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: refresh }, deps.fetch, AbortSignal.timeout(15000));
		} catch {
			throw new Error(`agentrouter: token refresh failed (network error). ${LOGIN_HINT}`);
		}
		if (!r.json.access_token) {
			const e = r.json.error;
			if (e === "invalid_grant") throw new SessionGoneError(`agentrouter: session is no longer valid (invalid_grant). ${LOGIN_HINT}`);
			throw new Error(`agentrouter: token refresh failed (HTTP ${r.status}${e ? `, ${e}` : ""}); the session is no longer valid. ${LOGIN_HINT}`);
		}
		const t = tokensFromResponse(r.json, deps.now(), refresh);
		try {
			await deps.store(t);
		} catch {
			throw new Error(`agentrouter: refreshed token could not be saved to the keychain. ${LOGIN_HINT}`);
		}
		return t.access;
	}

	function startRefresh(refresh: string): Promise<string> {
		if (!inflight) {
			inflight = doRefresh(refresh).finally(() => {
				inflight = undefined;
			});
		}
		return inflight;
	}

	let loginInflight: Promise<void> | undefined;

	/** Device-flow login (one shared in-flight promise), then the new access token. */
	async function ensureLogin(): Promise<string> {
		if (!deps.login) throw new Error(`agentrouter: no session. ${LOGIN_HINT}`);
		if (!loginInflight) {
			loginInflight = deps.login().finally(() => {
				loginInflight = undefined;
			});
		}
		await loginInflight;
		const t = await deps.read();
		if (!t) throw new Error(`agentrouter: login did not store a token. ${LOGIN_HINT}`);
		return t.access;
	}

	/** Valid access token: refreshes (once, shared) when it expires within 60 s; logs in when there is no session. */
	async function getAccessToken(): Promise<string> {
		const t = await deps.read();
		if (!t) return ensureLogin();
		// Unreadable expiry is NOT fresh: refresh if we can (else login below).
		const fresh = t.exp !== undefined && t.exp * 1000 - deps.now() > REFRESH_SKEW_MS;
		if (fresh) return t.access;
		if (!t.refresh) return ensureLogin();
		try {
			return await startRefresh(t.refresh);
		} catch (e) {
			if (e instanceof SessionGoneError) return ensureLogin();
			throw e;
		}
	}

	/** After a gateway 401 "Jwt is expired": new token via forced refresh (or login if the session is gone). */
	let after401: Promise<string> | undefined;
	async function refreshAfter401(sent?: string): Promise<string> {
		if (after401) return after401; // concurrent 401s share one refresh/login
		after401 = (async () => {
			const cur = await deps.read();
			if (cur && sent && cur.access !== sent) return cur.access; // already refreshed by an earlier request
			try {
				await forceRefresh();
				const t = await deps.read();
				if (t) return t.access;
			} catch (e) {
				if (!(e instanceof SessionGoneError)) throw e;
			}
			return ensureLogin();
		})().finally(() => {
			after401 = undefined;
		});
		return after401;
	}

	/** After a gateway 401 that refresh cannot fix (malformed/unknown token): ONE shared login. */
	let loginAfter401Inflight: Promise<string> | undefined;
	async function loginAfter401(sent?: string): Promise<string> {
		if (!loginAfter401Inflight) {
			loginAfter401Inflight = (async () => {
				const cur = await deps.read();
				if (cur && sent && cur.access !== sent) return cur.access; // already replaced by an earlier request
				return ensureLogin();
			})().finally(() => {
				loginAfter401Inflight = undefined;
			});
		}
		return loginAfter401Inflight;
	}

	/** Refresh now regardless of expiry (shares the in-flight promise). Returns minutes left + rotation. */
	async function forceRefresh(): Promise<{ minsLeft?: number; rotated: boolean }> {
		const before = await deps.read();
		if (!before) throw new SessionGoneError(`agentrouter: no token in keychain. ${LOGIN_HINT}`);
		if (!before.refresh) throw new SessionGoneError(`agentrouter: no refresh token stored. ${LOGIN_HINT}`);
		await startRefresh(before.refresh);
		const after = await deps.read();
		return {
			minsLeft: after?.exp === undefined ? undefined : Math.floor((after.exp * 1000 - deps.now()) / 60000),
			rotated: !!after?.refresh && after.refresh !== before.refresh,
		};
	}

	return { getAccessToken, forceRefresh, refreshAfter401, loginAfter401 };
}

/** UI ctx captured from session_start / the command handler; used to show the login URL + code. */
let uiCtx: { ui: { notify: Notify; setStatus?: (key: string, text: string | undefined) => void }; hasUI?: boolean; signal?: AbortSignal } | undefined;

const manager = createTokenManager({
	read: keychainRead,
	store: keychainStore,
	fetch: (...a) => fetch(...a),
	now: () => Date.now(),
	issuer: ISSUER,
	login: async () => {
		const ctx = uiCtx;
		if (!ctx) throw new Error(`agentrouter: no session and no UI to show the login code. ${LOGIN_HINT}`);
		ctx.ui.notify("agentrouter: no valid session, starting login.", "warning");
		let ok = false;
		try {
			ok = await login(ctx);
		} catch (e) {
			throw new Error(`agentrouter: login failed (${e instanceof Error ? e.message : "error"}). ${LOGIN_HINT}`);
		}
		if (!ok) throw new Error(`agentrouter: login failed or timed out. ${LOGIN_HINT}`);
	},
});

// ---------------------------------------------------------------- rate limit / usage tracking

/**
 * The gateway reports limits only as response headers on chat requests (not on /models):
 *   x-ratelimit-limit: "25000000, 50000000;w=86400, 25000000;w=3600"  (overall, then policies with window seconds)
 *   x-ratelimit-remaining / x-ratelimit-reset (seconds)
 *   internal-input-tokens / internal-output-tokens / internal-weighted-total-tokens (Claude only; gemini omits them)
 * The quota is SHARED (remaining drops by more than this session sends), so remaining is the gateway's truth.
 */
export interface RateLimit {
	limit?: number;
	windows: { limit: number; seconds: number }[];
	remaining?: number;
	resetSec?: number;
	at: number;
	/** Per-request headers of the response these numbers came from (Claude only). */
	last?: { input?: number; output?: number; weighted?: number; contextLength?: number; requestId?: string };
}

const num = (v: string | null) => (v !== null && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

export function parseRateLimit(h: Headers, now = Date.now()): RateLimit | undefined {
	const raw = h.get("x-ratelimit-limit");
	const remaining = num(h.get("x-ratelimit-remaining"));
	if (raw === null && remaining === undefined) return undefined;
	const rl: RateLimit = { windows: [], remaining, resetSec: num(h.get("x-ratelimit-reset")), at: now };
	const last = {
		input: num(h.get("internal-input-tokens")),
		output: num(h.get("internal-output-tokens")),
		weighted: num(h.get("internal-weighted-total-tokens")),
		contextLength: num(h.get("internal-context-length")),
		requestId: h.get("request-id") ?? undefined,
	};
	if (Object.values(last).some((v) => v !== undefined)) rl.last = last;
	for (const part of (raw ?? "").split(",")) {
		const [n, ...params] = part.trim().split(";");
		const limit = num(n);
		if (limit === undefined) continue;
		const w = params.map((p) => /^w=(\d+)$/.exec(p.trim())?.[1]).find(Boolean);
		if (w) rl.windows.push({ limit, seconds: Number(w) });
		else rl.limit ??= limit;
	}
	return rl;
}

const usage = { requests: 0, rateLimited: 0, input: 0, output: 0, weighted: 0, since: Date.now() };
let lastRate: (RateLimit & { model?: string }) | undefined;
/** The gateway budgets per model, so keep the latest rate-limit state per model (all requests, incl. subagents via the shared file). */
const rates = new Map<string, RateLimit>();
const RATES_PATH = process.env.AGENTROUTER_RATES || join(homedir(), ".pi", "agent", "agentrouter-limits.json");

function readRates(now = Date.now(), path = RATES_PATH): Record<string, RateLimit> {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, RateLimit>;
		return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v?.at === "number" && v.at > now - 86400 * 1000 && Array.isArray(v.windows)));
	} catch {
		return {};
	}
}

function saveRate(model: string, rl: RateLimit, path = RATES_PATH) {
	try {
		const all = readRates(Date.now(), path);
		const { last: _last, ...slim } = rl;
		all[model] = slim as RateLimit;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(all));
	} catch {}
}

function noteRate(model: string | undefined, rl: RateLimit) {
	const m = model ?? "unknown";
	rates.set(m, rl);
	lastRate = { ...rl, model: m };
	saveRate(m, rl);
	updateStatus();
}

/**
 * Own weighted-token usage ledger (timestamp, weighted), shared by all pi sessions on this machine, pruned to 24h.
 * Holds numbers only, never tokens. Best effort: IO errors are ignored.
 */
const LEDGER_PATH = process.env.AGENTROUTER_LEDGER || join(homedir(), ".pi", "agent", "agentrouter-usage.json");
const LEDGER_MAX_AGE_MS = 86400 * 1000;
type LedgerEntry = { t: number; w: number; m?: string };

export function readLedger(now = Date.now(), path = LEDGER_PATH): LedgerEntry[] {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8"));
		if (!Array.isArray(raw)) return [];
		return raw.filter((e): e is LedgerEntry => typeof e?.t === "number" && typeof e?.w === "number" && e.t > now - LEDGER_MAX_AGE_MS);
	} catch {
		return [];
	}
}

function appendLedger(w: number | undefined, model?: string, now = Date.now(), path = LEDGER_PATH) {
	if (!w || w <= 0) return;
	try {
		const entries = readLedger(now, path);
		entries.push({ t: now, w, ...(model ? { m: model } : {}) });
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(entries));
	} catch {}
}

function recordUsage(res: Response, model?: string) {
	usage.requests++;
	if (res.status === 429) usage.rateLimited++;
	usage.input += num(res.headers.get("internal-input-tokens")) ?? 0;
	usage.output += num(res.headers.get("internal-output-tokens")) ?? 0;
	usage.weighted += num(res.headers.get("internal-weighted-total-tokens")) ?? 0;
	appendLedger(num(res.headers.get("internal-weighted-total-tokens")), model);
	const rl = parseRateLimit(res.headers);
	if (rl) noteRate(model, rl);
}

/** Footer status from the last response headers: left in the binding window + reset. No extra API calls. */
function updateStatus(clear = false) {
	const ui = uiCtx;
	if (!ui?.hasUI || !ui.ui.setStatus) return;
	try {
		const rl = lastRate;
		if (clear || !rl || rl.remaining === undefined) return ui.ui.setStatus("agentrouter", undefined);
		const win = [...rl.windows].sort((a, b) => a.seconds - b.seconds)[0];
		const cap = win?.limit ?? rl.limit;
		const reset = rl.resetSec !== undefined ? ` ↻${fmtDur(rl.resetSec).replace(/(m)0s$/, "$1")}` : "";
		if (!cap) return ui.ui.setStatus("agentrouter", `${usd(rl.remaining)} left${reset}`);
		const frac = Math.min(1, Math.max(0, (cap - rl.remaining) / cap));
		const N = 10;
		const filled = Math.round(frac * N);
		const bar = "▰".repeat(filled) + "▱".repeat(N - filled);
		const th = (ui.ui as { theme?: { fg: (c: string, t: string) => string } }).theme;
		const color = frac >= 0.9 ? "error" : frac >= 0.7 ? "warning" : "success";
		const label = lastRate?.model ? `${lastRate.model.replace(/^claude-/, "")} ` : "";
		const body = `${label}${bar} ${Math.round(frac * 100)}% ${usd(cap - rl.remaining)}/${usd(cap)}${win ? ` ${fmtWindow(win.seconds)}` : ""}${reset}`;
		ui.ui.setStatus("agentrouter", th ? th.fg(color, body) : body);
	} catch {}
}

const fmtTokens = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n));
const fmtWindow = (s: number) => (s % 86400 === 0 ? `${s / 86400}d` : s % 3600 === 0 ? `${s / 3600}h` : `${s}s`);
const fmtDur = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`);

/**
 * Gateway rate-limit units are micro-USD (x-ratelimit-limit "25000000;w=3600" = $25 per hour), so no price
 * multiplier: dollars = units / 1e6. All limits and remaining values come straight from the x-ratelimit-* headers.
 */
const usd = (units: number) => `$${(units / 1e6).toFixed(2)}`;
const fmtClock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * Terse budget: per window (1h, 1d) used / left in USD and reset time.
 * The gateway reports `remaining` only for the binding (shortest) window, so that window is exact; longer windows
 * are bounds (used >=, left <=). Windows are fixed (epoch-aligned, Envoy ratelimit): verified by checking that
 * x-ratelimit-reset hits the next boundary of the binding window; if so the longer windows' reset and own usage
 * are computed from their boundary, otherwise they fall back to sliding.
 * `used` is the shared quota (all users); `you` is this machine's ledger.
 */
export function formatBudget(
	rl: RateLimit | undefined,
	u = usage,
	now = Date.now(),
	ledger: LedgerEntry[] = [],
): { text: string; level: "info" | "warning" } {
	if (!rl) return { text: "No rate-limit data yet (no gateway response seen).", level: "warning" };
	const lines: string[] = [];
	let level: "info" | "warning" = u.rateLimited ? "warning" : "info";
	const age = Math.max(0, Math.round((now - rl.at) / 1000));
	const sorted = [...rl.windows].sort((a, b) => a.seconds - b.seconds);
	const binding = sorted[0];
	const cap = binding?.limit ?? rl.limit;
	const boundUsed = rl.remaining !== undefined && cap ? Math.max(0, cap - rl.remaining) : undefined;

	// Fixed-window check on the binding window.
	let aligned = false;
	if (binding && rl.resetSec !== undefined) {
		const atSec = rl.at / 1000;
		const boundary = Math.ceil(atSec / binding.seconds) * binding.seconds;
		aligned = Math.abs(atSec + rl.resetSec - boundary) <= 2;
	}
	// Ledger holds weighted tokens (input x1, output x5), NOT gateway units (micro-USD), so "you" is shown in tokens.
	const ownSince = (from: number) => ledger.filter((e) => e.t >= from).reduce((s, e) => s + e.w, 0);

	for (const w of sorted) {
		const ms = w.seconds * 1000;
		const start = aligned ? Math.floor(now / ms) * ms : now - ms;
		const you = ownSince(start);
		let resetAt: number | undefined;
		if (w === binding) resetAt = rl.resetSec !== undefined ? rl.at + rl.resetSec * 1000 : undefined;
		else if (aligned) resetAt = start + ms;
		const reset = resetAt !== undefined ? `resets ${fmtClock(resetAt)} (${fmtDur(Math.max(0, Math.round((resetAt - now) / 1000)))})` : "reset ?";
		if (w === binding && rl.remaining !== undefined && boundUsed !== undefined) {
			lines.push(`${fmtWindow(w.seconds)}  used ${usd(boundUsed)} (you ${fmtTokens(you)} tok)  left ${usd(rl.remaining)}  ${reset}`);
			if (rl.remaining / w.limit < 0.1) level = "warning";
		} else {
			const usedMin = boundUsed ?? 0;
			lines.push(`${fmtWindow(w.seconds)}  used ≥${usd(usedMin)} (you ${fmtTokens(you)} tok)  left ≤${usd(Math.max(0, w.limit - usedMin))}  ${reset}`);
			if ((w.limit - usedMin) / w.limit < 0.1) level = "warning";
		}
	}
	if (!binding && rl.remaining !== undefined) {
		lines.push(`left ${usd(rl.remaining)}${rl.resetSec !== undefined ? `  resets in ${fmtDur(Math.max(0, rl.resetSec - age))}` : ""}`);
	}
	if (u.rateLimited) lines.push(`${u.rateLimited}x rate-limited (429) this session`);
	if (age > 300) lines.push(`(data ${fmtDur(age)} old)`);
	return { text: lines.join("\n"), level };
}

const PROBE_MODEL = "claude-sonnet-5-5";

async function budget(ctx: { ui: { notify: Notify }; signal?: AbortSignal }, arg = "") {
	const notify = ctx.ui.notify.bind(ctx.ui);
	const merged = (): Map<string, RateLimit> => {
		const m = new Map<string, RateLimit>(Object.entries(readRates()));
		for (const [k, v] of rates) if (!m.has(k) || v.at >= m.get(k)!.at) m.set(k, v);
		return m;
	};
	let note = "";
	if (arg !== "cached") {
		// Probe the model most recently used (any session), else the default.
		const recent = [...merged()].sort((a, b) => b[1].at - a[1].at)[0]?.[0];
		const probe = lastRate?.model ?? recent ?? PROBE_MODEL;
		try {
			const r = await fetch(`${GATEWAY_URL}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${await manager.getAccessToken()}`, "content-type": "application/json", [CLIENT_HEADER]: CLIENT_NAME },
				body: JSON.stringify({ model: probe, max_tokens: 1, messages: [{ role: "user", content: "." }] }),
				signal: AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(20000)]),
			});
			const rl = parseRateLimit(r.headers);
			if (rl) noteRate(probe, rl);
			appendLedger(rl?.last?.weighted, probe);
			if (r.status === 429) usage.rateLimited++;
			if (!rl) note = `\n(probe of ${probe} returned HTTP ${r.status} without rate-limit headers)`;
		} catch (e) {
			note = `\n(probe failed: ${e instanceof Error ? e.message : "error"}; showing cached data)`;
		}
	}
	const all = [...merged()].sort((a, b) => b[1].at - a[1].at);
	if (!all.length) return notify("No rate-limit data yet (no gateway response seen).", "warning");
	const ledger = readLedger();
	let level: "info" | "warning" = "info";
	const sections = all.map(([model, rl]) => {
		const f = formatBudget(rl, usage, Date.now(), ledger.filter((e) => e.m === model));
		if (f.level === "warning") level = "warning";
		return `${model}\n${f.text}`;
	});
	notify(sections.join("\n\n") + note, note ? "warning" : level);
}

// ---------------------------------------------------------------- 401 handling (fetch wrapper)

function errorResponse(status: number, message: string, headers?: HeadersInit): Response {
	return new Response(JSON.stringify({ error: { message, type: "agentrouter_error" } }), {
		status,
		headers: { ...Object.fromEntries(new Headers(headers)), "content-type": "application/json" },
	});
}

const GROUPS_BY_MODEL: Record<string, string> = {
	"claude-sonnet-5-5": "genai_gateway_dev_use + Lendo-Sweden",
	"claude-haiku-5-5": "genai_gateway_dev_use + Lendo-Sweden",
	"gemini-4-carbon": "genai_gateway_dev_use + dml_snowflake_dev_admin",
};

/** Model id from the request body, only if it is a known model. Nothing else from the body is read or logged. */
async function requestModel(input: Parameters<FetchFn>[0], init?: RequestInit): Promise<string | undefined> {
	try {
		let raw: unknown = init?.body;
		if (raw === undefined && input instanceof Request) raw = await input.clone().text();
		if (typeof raw !== "string") return undefined;
		const m = JSON.parse(raw)?.model;
		return typeof m === "string" && m in GROUPS_BY_MODEL ? m : undefined;
	} catch {
		return undefined;
	}
}

/** Model id from the request body (any model). Used only to attribute rate-limit state; nothing else is read. */
async function bodyModel(input: Parameters<FetchFn>[0], init?: RequestInit): Promise<string | undefined> {
	try {
		let raw: unknown = init?.body;
		if (raw === undefined && input instanceof Request) raw = await input.clone().text();
		if (typeof raw !== "string") return undefined;
		const m = JSON.parse(raw)?.model;
		return typeof m === "string" ? m : undefined;
	} catch {
		return undefined;
	}
}

function forbiddenMessage(model?: string): string {
	const needs = model
		? `Model ${model} needs Okta groups: ${GROUPS_BY_MODEL[model]}.`
		: Object.entries(GROUPS_BY_MODEL)
				.map(([k, v]) => `${k} needs ${v}`)
				.join("; ") + ".";
	return `agentrouter: access denied (403). ${needs} Ask SRE/IAM for the group; login cannot fix this.`;
}

const UNREACHABLE_MESSAGE = `agentrouter: gateway ${GATEWAY_URL} not reachable. Human: start the port-forward in a separate terminal (VPN on):\n  ${PORT_FORWARD_CMD}`;

/**
 * Wrap fetch for gateway requests. 401 "Jwt is expired" -> refresh, retry the same request ONCE.
 * Other 401 -> ONE login, retry once, then alert. 403 and unreachable gateway -> alert + error, no login, no retry.
 * Failures are returned as a Response, not thrown, with a status the OpenAI SDK does not retry (not 5xx).
 */
export function withAuthRetry(
	base: FetchFn,
	m: Pick<ReturnType<typeof createTokenManager>, "refreshAfter401" | "loginAfter401">,
	alert: Notify = (msg, level) => uiCtx?.ui.notify(msg, level),
): FetchFn {
	const fail = (status: number, message: string, headers?: HeadersInit) => {
		alert(message, "error");
		return errorResponse(status, message, headers);
	};
	return async (input, init) => {
		const retryInput = input instanceof Request ? input.clone() : input;
		let res: Response;
		try {
			res = await base(input, init);
		} catch (e) {
			if (e instanceof Error && e.name === "AbortError") throw e;
			return fail(400, UNREACHABLE_MESSAGE);
		}
		if (res.status !== 401 && res.status !== 403) return recordUsage(res, await bodyModel(retryInput, init)), res;
		const body = await res
			.clone()
			.text()
			.catch(() => "");
		if (res.status === 403) return fail(403, forbiddenMessage(await requestModel(retryInput, init)), res.headers);

		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const sent = headers.get("authorization")?.replace(/^Bearer\s+/i, "");
		const expired = /Jwt is expired/i.test(body);
		let token: string;
		try {
			token = await (expired ? m.refreshAfter401(sent) : m.loginAfter401(sent));
		} catch (e) {
			return errorResponse(401, e instanceof Error ? e.message : `agentrouter: refresh failed. ${LOGIN_HINT}`, res.headers);
		}
		headers.set("authorization", `Bearer ${token}`);
		let retry: Response;
		try {
			retry = await base(retryInput, { ...init, headers });
		} catch (e) {
			if (e instanceof Error && e.name === "AbortError") throw e;
			return fail(400, UNREACHABLE_MESSAGE);
		}
		if (retry.status === 403) return fail(403, forbiddenMessage(await requestModel(retryInput, init)), retry.headers);
		if (retry.status !== 401) return recordUsage(retry, await bodyModel(retryInput, init)), retry;
		return fail(
			401,
			expired
				? `agentrouter: token still rejected after refresh. ${LOGIN_HINT}`
				: `agentrouter: gateway still rejects the token after login (${body.slice(0, 200)}). Not fixable by login; check the gateway/JWT config with SRE.`,
			retry.headers,
		);
	};
}

/** Wrap ProviderStreams so every request goes through withAuthRetry. */
export function withAuthStreams(streams: ProviderStreams, m: Pick<ReturnType<typeof createTokenManager>, "refreshAfter401" | "loginAfter401">): ProviderStreams {
	const wrap = <O extends { fetch?: FetchFn } | undefined>(o: O) => ({ ...o, fetch: withAuthRetry(o?.fetch ?? ((...a) => fetch(...a)), m) }) as O;
	return {
		...streams,
		stream: (model, context, options) => streams.stream(model, context, wrap(options)),
		streamSimple: (model, context, options) => streams.streamSimple(model, context, wrap(options)),
	};
}

// ---------------------------------------------------------------- provider

const MODEL_DEFAULTS = {
	api: "openai-completions" as const,
	provider: "agentrouter",
	baseUrl: GATEWAY_URL,
	headers: { [CLIENT_HEADER]: CLIENT_NAME },
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	// TODO: confirm real contextWindow/maxTokens (pi defaults shown)
	contextWindow: 128000,
	maxTokens: 16384,
};

/**
 * Cost = gateway quota, not dollars. pi multiplies tokens by these per-1M rates, so the "cost" pi shows is
 * weighted tokens (same unit as x-ratelimit-remaining). Measured: 9 in + 1 out => weighted 14, i.e. input x1, output x5.
 * cacheRead/cacheWrite weights are ASSUMED (Anthropic ratios 0.1 / 1.25), unverified. Gemini sends no weighted header => 0.
 */
export function costFor(id: string) {
	if (!id.startsWith("claude")) return MODEL_DEFAULTS.cost;
	return { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
}

/** GET $GATEWAY/models (OpenAI-style {data:[{id}]}). Never starts a login: no token => throw, pi keeps the old list. */
async function fetchGatewayModels(ctx: { signal: AbortSignal }) {
	if (!(await keychainRead())) throw new Error(`agentrouter: no token, cannot list models. ${LOGIN_HINT}`);
	const token = await manager.getAccessToken();
	const r = await fetch(`${GATEWAY_URL}/models`, {
		headers: { authorization: `Bearer ${token}`, [CLIENT_HEADER]: CLIENT_NAME },
		signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10000)]),
	});
	if (!r.ok) throw new Error(`agentrouter: GET /models failed (HTTP ${r.status})`);
	const body = (await r.json().catch(() => ({}))) as { data?: { id?: unknown }[] };
	const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0);
	if (ids.length === 0) throw new Error("agentrouter: /models returned no models");
	return ids.map((id) => ({ ...MODEL_DEFAULTS, cost: costFor(id), id, name: id }));
}

function buildProvider() {
	return createProvider({
		id: "agentrouter",
		name: "Agent Router (GenAI gateway)",
		baseUrl: GATEWAY_URL,
		auth: {
			apiKey: {
				name: "Agent Router (Okta, /agentrouter login)",
				// Always available, so models stay selectable with an empty keychain (e.g. after logout).
				// resolve() starts the device login on first use when there is no token.
				async check() {
					return { type: "api_key" as const, source: (await keychainRead()) ? "keychain" : "login-on-demand" };
				},
				// Runs per request: refreshes when needed. Throws (clear message) if the session is gone.
				async resolve() {
					return { auth: { apiKey: await manager.getAccessToken() }, source: "keychain" };
				},
			},
		},
		// Static baseline (offline / not logged in); the gateway's /models list is overlaid on refresh.
		models: [
			{ ...MODEL_DEFAULTS, cost: costFor("claude-sonnet-5-5"), id: "claude-sonnet-5-5", name: "claude-sonnet-5-5" },
			{ ...MODEL_DEFAULTS, cost: costFor("claude-haiku-5-5"), id: "claude-haiku-5-5", name: "claude-haiku-5-5" },
			{ ...MODEL_DEFAULTS, id: "gemini-4-carbon", name: "gemini-4-carbon" },
		],
		fetchModels: fetchGatewayModels,
		api: withAuthStreams(openAICompletionsApi(), manager),
	});
}

// ---------------------------------------------------------------- device flow

function openBrowser(url: string) {
	execFile("/usr/bin/open", [url], () => {});
}

export interface LoginDeps {
	issuer: string;
	fetch: FetchFn;
	store: (t: Tokens) => Promise<void>;
	open: (url: string) => void;
}

const loginDeps: LoginDeps = { issuer: ISSUER, fetch: (...a) => fetch(...a), store: keychainStore, open: openBrowser };

/** Device flow. Returns true when tokens were stored; false (after notifying) on failure/timeout. */
export async function login(ctx: { ui: { notify: Notify }; signal?: AbortSignal }, d: LoginDeps = loginDeps): Promise<boolean> {
	const notify = ctx.ui.notify.bind(ctx.ui);
	const auth = await postForm(`${d.issuer}/v1/device/authorize`, { client_id: CLIENT_ID, scope: SCOPE }, d.fetch, ctx.signal);
	const a = auth.json;
	if (auth.status !== 200 || !a.device_code) {
		notify(`Device authorize failed (HTTP ${auth.status}${a.error ? `, ${a.error}` : ""})`, "error");
		return false;
	}
	const url: string = a.verification_uri_complete ?? a.verification_uri;
	notify(`Approve in the browser:\n  ${a.verification_uri ?? url}\n  code: ${a.user_code}\n(opening ${url})`, "info");
	d.open(url);

	let interval = (Number(a.interval) || 5) * 1000;
	const deadline = Date.now() + (Number(a.expires_in) || 600) * 1000;
	while (Date.now() < deadline) {
		await sleep(interval, ctx.signal);
		const r = await postForm(
			`${d.issuer}/v1/token`,
			{
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				client_id: CLIENT_ID,
				device_code: a.device_code,
			},
			d.fetch,
			ctx.signal,
		);
		if (r.json.access_token) {
			const t = tokensFromResponse(r.json, Date.now());
			await d.store(t);
			const mins = t.exp ? Math.floor((t.exp * 1000 - Date.now()) / 60000) : undefined;
			notify(
				`Logged in. Tokens saved to keychain (service ${SERVICE})${mins !== undefined ? `, ~${mins} min left` : ""}${t.refresh ? ", silent refresh on" : ", NO refresh token returned"}.`,
				t.refresh ? "info" : "warning",
			);
			return true;
		}
		const e = r.json.error;
		if (e === "authorization_pending") continue;
		if (e === "slow_down") {
			interval += 5000;
			continue;
		}
		if (e === "expired_token") {
			notify("Device code expired. Run /agentrouter login again.", "error");
			return false;
		}
		notify(`Token request failed (HTTP ${r.status}${e ? `, ${e}` : ""})`, "error");
		return false;
	}
	notify("Timed out waiting for approval. Run /agentrouter login again.", "error");
	return false;
}

async function status(ctx: { ui: { notify: Notify } }, read: () => Promise<Tokens | undefined> = keychainRead) {
	const notify = ctx.ui.notify.bind(ctx.ui);
	const lines: string[] = [];
	let level: "info" | "warning" = "info";

	const t = await read();
	if (!t) {
		lines.push(`Token: none in keychain (service ${SERVICE}). ${LOGIN_HINT}`);
		level = "warning";
	} else {
		if (t.exp === undefined) lines.push("Access token: present, expiry unreadable");
		else {
			const mins = Math.floor((t.exp * 1000 - Date.now()) / 60000);
			if (mins <= 0) lines.push(`Access token: expired ${-mins} min ago${t.refresh ? " (refreshes on next request)" : ""}`);
			else lines.push(`Access token: ${mins} min left`);
			if (mins <= 0 && !t.refresh) level = "warning";
		}
		lines.push(`Refresh token: ${t.refresh ? "yes" : "no"}`);
		if (!t.refresh) {
			level = "warning";
			lines.push(LOGIN_HINT);
		}
	}

	try {
		// Any HTTP response means the port-forward is up (401 without a token is fine).
		await fetch(`${GATEWAY_URL}/models`, { headers: { [CLIENT_HEADER]: CLIENT_NAME }, signal: AbortSignal.timeout(3000) });
		lines.push(`Gateway: ${GATEWAY_URL} reachable`);
	} catch {
		level = "warning";
		lines.push(`Gateway: ${GATEWAY_URL} NOT reachable. Human: run in a separate terminal (VPN on):\n  ${PORT_FORWARD_CMD}`);
	}
	notify(lines.join("\n"), level);
}

export async function refreshCommand(ctx: { ui: { notify: Notify } }, m: Pick<typeof manager, "forceRefresh"> = manager) {
	const notify = ctx.ui.notify.bind(ctx.ui);
	try {
		const r = await m.forceRefresh();
		notify(
			`Refreshed.${r.minsLeft !== undefined ? ` Access token ~${r.minsLeft} min left.` : ""} Refresh token rotated: ${r.rotated ? "yes" : "no"}.`,
			"info",
		);
	} catch (e) {
		notify(e instanceof Error ? e.message : `agentrouter: refresh failed. ${LOGIN_HINT}`, "error");
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(buildProvider());

	pi.on("session_start", async (_event, ctx) => {
		uiCtx = ctx;
	});
	pi.on("session_shutdown", async () => {
		updateStatus(true);
		uiCtx = undefined;
	});

	pi.registerCommand("agentrouter", {
		description: "GenAI gateway: /agentrouter login | status | refresh | budget [cached]",
		handler: async (args, ctx) => {
			const sub = (args ?? "").trim().split(/\s+/)[0] || "status";
			uiCtx = ctx;
			try {
				if (sub === "login") await login(ctx);
				else if (sub === "status") await status(ctx);
				else if (sub === "refresh") await refreshCommand(ctx);
				else if (sub === "budget") await budget(ctx, (args ?? "").trim().split(/\s+/)[1]);
				else ctx.ui.notify("Usage: /agentrouter login | status | refresh | budget [cached]", "warning");
			} catch (e) {
				ctx.ui.notify(`agentrouter ${sub} failed: ${e instanceof Error ? e.message : "error"}`, "error");
			}
		},
	});
}
