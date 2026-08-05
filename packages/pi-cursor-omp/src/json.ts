export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJsonValue);
	if (typeof value !== "object") return false;
	return Object.values(value).every(isJsonValue);
}

export function parseJsonObject(text: string): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function isObject(value: unknown): value is JsonObject {
	return isJsonValue(value) && typeof value === "object" && value !== null && !Array.isArray(value);
}

export function objectValue(value: JsonValue | undefined, key: string): JsonObject | undefined {
	if (!isObject(value)) return undefined;
	const nested = value[key];
	return isObject(nested) ? nested : undefined;
}

export function stringValue(value: JsonValue | undefined, key: string): string | undefined {
	if (!isObject(value)) return undefined;
	const nested = value[key];
	return typeof nested === "string" ? nested : undefined;
}

export function numberValue(value: JsonValue | undefined, key: string): number | undefined {
	if (!isObject(value)) return undefined;
	const nested = value[key];
	return typeof nested === "number" ? nested : undefined;
}
