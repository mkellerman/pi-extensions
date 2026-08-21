/**
 * types.ts — shared types for the web-access extension.
 */

/** How the request authenticates against the Responses API. */
export type AuthMode = "api-key" | "chatgpt";

/** Everything needed to make one authenticated Responses API request. */
export interface ResolvedAuth {
	mode: AuthMode;
	bearer: string;
	/** Present only in chatgpt mode — sent as the chatgpt-account-id header. */
	accountId?: string;
	/** Additional headers resolved by pi's provider registry. */
	headers?: Record<string, string | null>;
	/** Full endpoint URL to POST to. */
	endpoint: string;
	/** Model slug to request. */
	model: string;
}

/** Reason resolution failed, for a clear user-facing message. */
export interface AuthError {
	error: string;
	/** True when the fix is to log in with the upstream CLI. */
	needsLogin?: boolean;
}

export type AuthResult = ResolvedAuth | AuthError;

export function isAuthError(r: AuthResult): r is AuthError {
	return (r as AuthError).error !== undefined;
}

/** One source cited by a web result. */
export interface Citation {
	title?: string;
	url: string;
}

/** Normalized result of a web_search / web_fetch call. */
export interface WebResult {
	text: string;
	citations: Citation[];
}

/** Injectable environment access so request overrides remain testable. */
export interface FsReader {
	env(name: string): string | undefined;
}

/** Minimal fetch shape (a subset of the global fetch) for injection. */
export type FetchLike = (
	url: string,
	init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
