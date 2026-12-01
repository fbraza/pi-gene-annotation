/**
 * HTTP layer: per-source rate limiting shared by every run in the process, bounded retries with
 * backoff and Retry-After, per-request timeouts that cover the whole response (headers and body),
 * stop-aware aborts, malformed-response detection, and transparent response caching.
 *
 * Only successful responses are cached. Failures and malformed bodies are retried up to the
 * attempt limit and then reported as `failed`, never as an empty result.
 */

import { type CacheEntry, ResponseCache } from './cache.ts'

export type SourceName = 'ensembl' | 'ncbi' | 'uniprot' | 'biomart'

/**
 * Evidence from one source. `ok` may legitimately carry an empty value (the source answered and
 * has nothing); a failed request is never evidence of absence.
 */
export type SourceResult<T> = { state: 'ok'; value: T } | { state: 'failed'; reason: string }

/** Service origins. Tests point them at a local mock server. */
export interface Endpoints {
	ensembl: string
	/** Origin only; the E-utilities path is part of the contract */
	ncbi: string
	uniprot: string
	/** BioMart hosts for the current release, tried in order */
	biomartHosts: readonly string[]
	/** Pinned Ensembl releases mapped to the archive host verified to serve them */
	biomartArchives: Readonly<Record<string, string>>
}

export const DEFAULT_ENDPOINTS: Endpoints = {
	ensembl: 'https://rest.ensembl.org',
	ncbi: 'https://eutils.ncbi.nlm.nih.gov',
	uniprot: 'https://rest.uniprot.org',
	biomartHosts: ['https://useast.ensembl.org', 'https://www.ensembl.org'],
	biomartArchives: { '116': 'https://jun2026.archive.ensembl.org' },
}

export interface RetryPolicy {
	attempts: number
	/** First backoff interval; doubles per attempt (capped at 60 s), with jitter */
	backoffBaseMs: number
	/** Budget for one request, response body included */
	timeoutMs: number
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 6, backoffBaseMs: 1_000, timeoutMs: 30_000 }

const MAX_RETRY_AFTER_MS = 120_000

export class RateLimiter {
	private nextAt = 0
	private readonly minIntervalMs: number

	constructor(minIntervalMs: number) {
		this.minIntervalMs = minIntervalMs
	}

	/** Reserve the next slot. A stopped waiter keeps its reservation: pacing only errs on the slow side. */
	async acquire(signal?: AbortSignal): Promise<void> {
		const now = Date.now()
		const at = Math.max(now, this.nextAt)
		this.nextAt = at + this.minIntervalMs
		if (at > now) await sleep(at - now, signal)
	}
}

export type Limiters = Record<SourceName, RateLimiter>

/** Polite per-service rates: Ensembl 5/s, NCBI 2.5/s (no API key, shared IP), UniProt 2/s, BioMart 1/s. */
export function createLimiters(): Limiters {
	return {
		ensembl: new RateLimiter(200),
		ncbi: new RateLimiter(400),
		uniprot: new RateLimiter(500),
		biomart: new RateLimiter(1_000),
	}
}

/** Process-wide limiters, so concurrent runs (for example parallel codemode calls) share each budget. */
export const SHARED_LIMITERS: Limiters = createLimiters()

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(stoppedError())
		const onAbort = (): void => {
			clearTimeout(timer)
			reject(stoppedError())
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		signal?.addEventListener('abort', onAbort, { once: true })
	})
}

function stoppedError(): Error {
	return new Error('run stopped; request scheduling halted')
}

/** Retry-After as delay seconds or an HTTP-date; null when absent or invalid. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
	if (!value?.trim()) return null
	const seconds = Number(value)
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000)
	const date = Date.parse(value)
	return Number.isFinite(date) ? Math.max(0, date - now) : null
}

export interface ManifestEntry {
	key: string
	source: SourceName
	method: string
	url: string
	release?: string | null
	outcome: 'fetched' | 'cache' | 'failed'
	status?: number
	retrievedUtc?: string
	reason?: string
}

export interface FetchedResponse {
	state: 'ok'
	status: number
	contentType: string
	body: string
	retrievedUtc: string
	linkNext: string | null
}

export type FetchOutcome = FetchedResponse | { state: 'failed'; reason: string }

export interface FetchSpec {
	source: SourceName
	method: 'GET' | 'POST'
	url: string
	body?: string
	headers?: Record<string, string>
	expect: 'json' | 'tsv'
	/** Ensembl release observed for this run; part of the cache key */
	release?: string | null
	/** Hours a cached response may be reused; default unlimited (Ensembl entries are release-keyed) */
	maxAgeHours?: number
	/** Skip cache reads (responses are still written), for values that must be re-observed every run */
	bypassCacheRead?: boolean
	/**
	 * Semantic validation of the body. Failures retry like transport errors, and a cached body that
	 * fails validation is a miss, so a poisoned entry can never replay.
	 */
	validate?: (body: string) => string | null
}

export interface FetchServiceOptions {
	endpoints?: Endpoints
	retry?: Partial<RetryPolicy>
	limiters?: Limiters
	/** Stops scheduling and aborts in-flight requests (deadline or cancellation) */
	signal?: AbortSignal
}

type Attempt =
	| { kind: 'ok'; status: number; contentType: string; body: string; linkNext: string | null }
	| { kind: 'retry'; reason: string; retryAfterMs?: number | null }
	| { kind: 'fatal'; reason: string }

export class FetchService {
	readonly manifest: ManifestEntry[] = []
	readonly endpoints: Endpoints
	private readonly retry: RetryPolicy
	private readonly limiters: Limiters
	private readonly signal?: AbortSignal
	private readonly cache: ResponseCache

	constructor(cache: ResponseCache, options: FetchServiceOptions = {}) {
		this.cache = cache
		this.endpoints = options.endpoints ?? DEFAULT_ENDPOINTS
		this.retry = { ...DEFAULT_RETRY, ...options.retry }
		this.limiters = options.limiters ?? SHARED_LIMITERS
		this.signal = options.signal
	}

	async fetch(spec: FetchSpec): Promise<FetchOutcome> {
		const key = ResponseCache.keyOf(spec)
		const cached = spec.bypassCacheRead ? null : await this.cache.get(spec.source, key, spec.maxAgeHours ?? Number.POSITIVE_INFINITY)
		// A cached body that fails validation is treated as a miss and re-fetched.
		if (cached && !spec.validate?.(cached.responseBody)) {
			this.record(spec, key, { outcome: 'cache', status: cached.status, retrievedUtc: cached.retrievedUtc })
			return {
				state: 'ok',
				status: cached.status,
				contentType: cached.contentType,
				body: cached.responseBody,
				retrievedUtc: cached.retrievedUtc,
				linkNext: cached.linkNext ?? null,
			}
		}

		let reason = 'unknown error'
		for (let attempt = 1; attempt <= this.retry.attempts; attempt++) {
			let result: Attempt
			try {
				await this.limiters[spec.source].acquire(this.signal)
				result = await this.attemptOnce(spec)
			} catch {
				// Only the limiter and backoff throw, and only when the run stops.
				return this.fail(spec, key, 'run stopped')
			}

			if (result.kind === 'ok') return this.store(spec, key, result)
			reason = result.reason
			if (result.kind === 'fatal') return this.fail(spec, key, reason)
			if (attempt < this.retry.attempts) {
				try {
					await sleep(this.backoffMs(attempt, result.retryAfterMs), this.signal)
				} catch {
					return this.fail(spec, key, 'run stopped')
				}
			}
		}
		return this.fail(spec, key, `${reason} after ${this.retry.attempts} attempts`)
	}

	/** One request. The timeout and the stop signal cover the response body, not just the headers. */
	private async attemptOnce(spec: FetchSpec): Promise<Attempt> {
		const controller = new AbortController()
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			controller.abort()
		}, this.retry.timeoutMs)
		const onStop = (): void => controller.abort()
		this.signal?.addEventListener('abort', onStop, { once: true })
		const failure = (what: string, err: unknown): Attempt => {
			if (this.signal?.aborted) return { kind: 'fatal', reason: 'run stopped' }
			if (timedOut) return { kind: 'retry', reason: `timed out after ${this.retry.timeoutMs} ms while ${what}` }
			return { kind: 'retry', reason: `transport error while ${what}: ${err instanceof Error ? err.message : String(err)}` }
		}
		try {
			let res: Response
			try {
				res = await fetch(spec.url, { method: spec.method, body: spec.body, headers: spec.headers, signal: controller.signal })
			} catch (err) {
				return failure('connecting', err)
			}
			if (!res.ok) {
				await res.body?.cancel().catch(() => {})
				const retryable = res.status === 408 || res.status === 429 || res.status >= 500
				if (!retryable) return { kind: 'fatal', reason: `HTTP ${res.status} (not retried)` }
				return { kind: 'retry', reason: `HTTP ${res.status}`, retryAfterMs: parseRetryAfter(res.headers.get('retry-after')) }
			}
			let body: string
			try {
				body = await res.text()
			} catch (err) {
				return failure('reading the response body', err)
			}
			const malformed = sniffBody(body, spec.expect) ?? spec.validate?.(body) ?? null
			if (malformed) return { kind: 'retry', reason: malformed }
			return {
				kind: 'ok',
				status: res.status,
				contentType: res.headers.get('content-type') ?? '',
				body,
				linkNext: linkNext(res.headers.get('link')),
			}
		} finally {
			clearTimeout(timer)
			this.signal?.removeEventListener('abort', onStop)
		}
	}

	/** Exponential backoff with jitter, or the server's Retry-After when it gave one. */
	private backoffMs(attempt: number, retryAfterMs?: number | null): number {
		if (retryAfterMs !== null && retryAfterMs !== undefined) return Math.min(MAX_RETRY_AFTER_MS, retryAfterMs)
		const base = Math.min(60_000, this.retry.backoffBaseMs * 2 ** (attempt - 1))
		return Math.round(base * (0.75 + Math.random() * 0.5))
	}

	private async store(spec: FetchSpec, key: string, result: Extract<Attempt, { kind: 'ok' }>): Promise<FetchedResponse> {
		const retrievedUtc = new Date().toISOString()
		const entry: CacheEntry = {
			key,
			source: spec.source,
			method: spec.method,
			url: spec.url,
			body: spec.body,
			status: result.status,
			contentType: result.contentType,
			retrievedUtc,
			release: spec.release ?? null,
			linkNext: result.linkNext,
			responseBody: result.body,
		}
		await this.cache.put(spec.source, entry)
		this.record(spec, key, { outcome: 'fetched', status: result.status, retrievedUtc })
		return { state: 'ok', status: result.status, contentType: result.contentType, body: result.body, retrievedUtc, linkNext: result.linkNext }
	}

	private fail(spec: FetchSpec, key: string, reason: string): FetchOutcome {
		this.record(spec, key, { outcome: 'failed', reason })
		return { state: 'failed', reason: `${reason} (${spec.url})` }
	}

	private record(spec: FetchSpec, key: string, entry: Pick<ManifestEntry, 'outcome' | 'status' | 'retrievedUtc' | 'reason'>): void {
		this.manifest.push({ key, source: spec.source, method: spec.method, url: spec.url, release: spec.release ?? null, ...entry })
	}
}

function sniffBody(body: string, expect: 'json' | 'tsv'): string | null {
	if (body.trimStart().startsWith('<')) return `malformed response: HTML body where ${expect.toUpperCase()} was expected`
	if (expect === 'json') {
		try {
			JSON.parse(body)
		} catch {
			return 'malformed response: body is not valid JSON'
		}
	}
	return null
}

function linkNext(header: string | null): string | null {
	for (const part of header?.split(',') ?? []) {
		const match = part.match(/<([^>]+)>\s*;\s*rel="next"/)
		if (match) return match[1]!
	}
	return null
}
