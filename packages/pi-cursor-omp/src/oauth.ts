import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { isObject, parseJsonObject, stringValue } from "./json.js";

const LOGIN_URL = "https://cursor.com/loginDeepControl";
const POLL_URL = "https://api2.cursor.sh/auth/poll";
const REFRESH_URL = "https://api2.cursor.sh/auth/exchange_user_api_key";

function tokenExpiry(token: string): number {
	try {
		const payload = token.split(".")[1];
		if (!payload) return Date.now() + 3_600_000;
		const parsed = parseJsonObject(Buffer.from(payload, "base64url").toString("utf8"));
		const expires = parsed?.exp;
		return typeof expires === "number" ? expires * 1000 - 300_000 : Date.now() + 3_600_000;
	} catch {
		return Date.now() + 3_600_000;
	}
}

function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Cursor login was aborted"));
			return;
		}
		const timer = setTimeout(resolve, milliseconds);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(new Error("Cursor login was aborted"));
		}, { once: true });
	});
}

export async function loginCursor(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
	const verifier = Buffer.from(verifierBytes).toString("base64url");
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = Buffer.from(digest).toString("base64url");
	const uuid = crypto.randomUUID();
	const params = new URLSearchParams({ challenge, uuid, mode: "login", redirectTarget: "cli" });
	callbacks.onAuth({ url: `${LOGIN_URL}?${params.toString()}` });
	callbacks.onProgress?.("Waiting for browser authentication...");

	let delay = 1_000;
	for (let attempt = 0; attempt < 150; attempt++) {
		await abortableDelay(delay, callbacks.signal);
		const response = await fetch(`${POLL_URL}?uuid=${uuid}&verifier=${verifier}`, { signal: callbacks.signal });
		if (response.status === 404) {
			delay = Math.min(delay * 1.2, 10_000);
			continue;
		}
		if (!response.ok) throw new Error(`Cursor login failed with HTTP ${response.status}`);
		const data: unknown = await response.json();
		if (!isObject(data)) throw new Error("Cursor login returned invalid data");
		const access = stringValue(data, "accessToken");
		const refresh = stringValue(data, "refreshToken");
		if (!access || !refresh) throw new Error("Cursor login returned no tokens");
		return { access, refresh, expires: tokenExpiry(access) };
	}
	throw new Error("Cursor login timed out");
}

export async function refreshCursorToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	const response = await fetch(REFRESH_URL, {
		method: "POST",
		headers: { Authorization: `Bearer ${credentials.refresh}`, "Content-Type": "application/json" },
		body: "{}",
	});
	if (!response.ok) throw new Error(`Cursor token refresh failed with HTTP ${response.status}`);
	const data: unknown = await response.json();
	if (!isObject(data)) throw new Error("Cursor token refresh returned invalid data");
	const access = stringValue(data, "accessToken");
	if (!access) throw new Error("Cursor token refresh returned no access token");
	return {
		access,
		refresh: stringValue(data, "refreshToken") ?? credentials.refresh,
		expires: tokenExpiry(access),
	};
}
