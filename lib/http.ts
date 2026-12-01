/**
 * HTTP layer: per-source rate limiting, bounded retries with backoff and
 * Retry-After, per-attempt timeouts, deadline-aware aborts, malformed-response
 * detection (HTML where JSON/TSV is expected, invalid JSON), and transparent
 * response caching. Only successful responses are cached; failures and
 * malformed bodies are retried up to the attempt limit and then reported as
 * `failed` — never as an empty result.
 */

import { type CacheEntry, ResponseCache } from './cache.ts'
import type { SourceName } from './types.ts'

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
	/** Ensembl release observed for this run; part of the cache key for Ensembl requests */
	release?: string | null
	/** Hours a cached response may be reused; default unlimited (Ensembl is release-keyed) */
	maxAgeHours?: number
	/** Skip cache reads (responses are still written); for discovery that must be re-observed every run */
	bypassCacheRead?: boolean
	/**
	 * Semantic validation of the body. Failures retry like transport errors,
	 * and a cached body that fails validation is treated as a miss so a
	 * poisoned entry can never replay.
	 */
	validate?: (body: string) => string | null
}

export class RateLimiter {
	private nextAt = 0
	private readonly minIntervalMs: number

	constructor(minIntervalMs: number) {
		this.minIntervalMs = minIntervalMs
	}
	async acquire(signal?: AbortSignal): Promise<void> {
		const now = Date.now()
		const at = Math.max(now, this.nextAt)
		this.nextAt = at + this.minIntervalMs
		const wait = at - now
		if (wait > 0) await sleep(wait, signal)
	}
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortError())
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		function onAbort(): void {
			clearTimeout(timer)
			reject(abortError())
		}
		signal?.addEventListener('abort', onAbort, { once: true })
	})
}

function abortError(): Error {
	const err = new Error('deadline reached; request scheduling stopped')
	err.name = 'DeadlineAborted'
	return err
}

export interface FetchOptions {
	attempts?: number
	timeoutMs?: number
	signal?: AbortSignal
}

export class FetchService {
	readonly manifest: ManifestEntry[] = []
	private readonly attempts: number
	private readonly timeoutMs: number
	private readonly cache: ResponseCache
	private readonly limiters: Record<SourceName, RateLimiter>
	private readonly options: FetchOptions

	constructor(cache: ResponseCache, limiters: Record<SourceName, RateLimiter>, options: FetchOptions = {}) {
		this.cache = cache
		this.limiters = limiters
		this.options = options
		this.attempts = options.attempts ?? (Number(process.env.GENE_ANNOTATION_ATTEMPTS) || 6)
		this.timeoutMs = options.timeoutMs ?? 30_000
	}

	private get signal(): AbortSignal | undefined {
		return this.options.signal
	}

	async fetch(spec: FetchSpec): Promise<FetchOutcome> {
		const key = ResponseCache.keyOf(spec)
		const maxAgeHours = spec.maxAgeHours ?? Number.POSITIVE_INFINITY
		if (!spec.bypassCacheRead) {
			const cached = await this.cache.get(spec.source, key, maxAgeHours)
			if (cached) {
				if (!spec.validate || !spec.validate(cached.responseBody)) {
					this.manifest.push({
						key,
						source: spec.source,
						method: spec.method,
						url: spec.url,
						release: spec.release ?? null,
						outcome: 'cache',
						status: cached.status,
						retrievedUtc: cached.retrievedUtc,
					})
					return {
						state: 'ok',
						status: cached.status,
						contentType: cached.contentType,
						body: cached.responseBody,
						retrievedUtc: cached.retrievedUtc,
						linkNext: cached.linkNext ?? null,
					}
				}
				// Cached body fails semantic validation: poisoned entry, re-fetch.
			}
		}

		let lastReason = 'unknown error'
		for (let attempt = 1; attempt <= this.attempts; attempt++) {
			let outcome:
				| { kind: 'ok'; status: number; contentType: string; body: string; link: string | null }
				| { kind: 'retry'; reason: string }
				| { kind: 'fatal'; reason: string }
				| null = null
			try {
				await this.limiters[spec.source].acquire(this.signal)
				outcome = await this.attemptOnce(spec)
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err)
				if (err instanceof Error && (err.name === 'DeadlineAborted' || this.signal?.aborted)) {
					this.manifest.push(this.failedEntry(spec, key, 'deadline reached'))
					return { state: 'failed', reason: `deadline reached while fetching ${spec.url}` }
				}
				outcome = { kind: 'retry', reason: `transport error: ${message}` }
			}
			if (!outcome) outcome = { kind: 'retry', reason: 'no response' }

			if (outcome.kind === 'ok') {
				const retrievedUtc = new Date().toISOString()
				const entry: CacheEntry = {
					key,
					source: spec.source,
					method: spec.method,
					url: spec.url,
					body: spec.body,
					status: outcome.status,
					contentType: outcome.contentType,
					retrievedUtc,
					release: spec.release ?? null,
					linkNext: outcome.link,
					responseBody: outcome.body,
				}
				await this.cache.put(spec.source, entry)
				this.manifest.push({
					key,
					source: spec.source,
					method: spec.method,
					url: spec.url,
					release: spec.release ?? null,
					outcome: 'fetched',
					status: outcome.status,
					retrievedUtc,
				})
				return {
					state: 'ok',
					status: outcome.status,
					contentType: outcome.contentType,
					body: outcome.body,
					retrievedUtc,
					linkNext: outcome.link,
				}
			}

			lastReason = outcome.reason
			if (outcome.kind === 'fatal') {
				this.manifest.push(this.failedEntry(spec, key, lastReason))
				return { state: 'failed', reason: `${lastReason} (${spec.url})` }
			}
			// retryable: backoff before the next attempt, unless the deadline fires first
			if (attempt < this.attempts && !this.signal?.aborted) {
				const backoff = backoffMs(attempt, outcome.reason)
				try {
					await sleep(backoff, this.signal)
				} catch {
					this.manifest.push(this.failedEntry(spec, key, 'deadline reached'))
					return { state: 'failed', reason: `deadline reached while retrying ${spec.url}` }
				}
			}
		}
		this.manifest.push(this.failedEntry(spec, key, `${lastReason} after ${this.attempts} attempts`))
		return { state: 'failed', reason: `${lastReason} after ${this.attempts} attempts (${spec.url})` }
	}

	private failedEntry(spec: FetchSpec, key: string, reason: string): ManifestEntry {
		return {
			key,
			source: spec.source,
			method: spec.method,
			url: spec.url,
			release: spec.release ?? null,
			outcome: 'failed',
			reason,
		}
	}

	private async attemptOnce(
		spec: FetchSpec,
	): Promise<
		| { kind: 'ok'; status: number; contentType: string; body: string; link: string | null }
		| { kind: 'retry'; reason: string }
		| { kind: 'fatal'; reason: string }
	> {
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), this.timeoutMs)
		const onDeadline = (): void => controller.abort()
		this.signal?.addEventListener('abort', onDeadline, { once: true })
		let res: Response
		try {
			res = await fetch(spec.url, {
				method: spec.method,
				body: spec.body,
				headers: spec.headers,
				signal: controller.signal,
			})
		} catch (err) {
			if (this.signal?.aborted) return { kind: 'fatal', reason: 'deadline reached' }
			const message = err instanceof Error ? err.message : String(err)
			return { kind: 'retry', reason: `transport error: ${message}` }
		} finally {
			clearTimeout(timer)
			this.signal?.removeEventListener('abort', onDeadline)
		}

		const retryableStatus = res.status === 408 || res.status === 429 || res.status >= 500
		if (!retryableStatus && (res.status < 200 || res.status >= 300)) {
			return { kind: 'fatal', reason: `HTTP ${res.status} (not retried)` }
		}
		const body = await res.text()
		const contentType = res.headers.get('content-type') ?? ''
		const link = linkNext(res.headers.get('link'))

		if (res.ok) {
			const sniffed = sniffBody(body, spec.expect)
			if (sniffed) return { kind: 'retry', reason: sniffed }
			if (spec.validate) {
				const invalid = spec.validate(body)
				if (invalid) return { kind: 'retry', reason: invalid }
			}
			return { kind: 'ok', status: res.status, contentType, body, link }
		}
		const retryAfterHint = res.headers.get('retry-after')
		return { kind: 'retry', reason: `HTTP ${res.status}${retryAfterHint ? ` (Retry-After: ${retryAfterHint})` : ''}` }
	}
}

function sniffBody(body: string, expect: 'json' | 'tsv'): string | null {
	const trimmed = body.trimStart()
	if (trimmed.startsWith('<')) {
		return `malformed response: HTML body where ${expect.toUpperCase()} was expected`
	}
	if (expect === 'json') {
		try {
			JSON.parse(body)
		} catch {
			return 'malformed response: body is not valid JSON'
		}
	}
	return null
}

function linkNext(linkHeader: string | null): string | null {
	if (!linkHeader) return null
	for (const part of linkHeader.split(',')) {
		const match = part.match(/<([^>]+)>\s*;\s*rel="next"/)
		if (match) return match[1]
	}
	return null
}

/** Exponential backoff with jitter; honors a numeric Retry-After embedded in the reason. */
function backoffMs(attempt: number, reason: string): number {
	const retryAfter = reason.match(/Retry-After: (\d+)/)
	if (retryAfter) return Math.min(120_000, Number(retryAfter[1]) * 1000)
	// Base interval is 1s; the env override exists for tests and tight loops only.
	const baseInterval = Number(process.env.GENE_ANNOTATION_BACKOFF_BASE_MS) > 0 ? Number(process.env.GENE_ANNOTATION_BACKOFF_BASE_MS) : 1000
	const base = Math.min(60_000, baseInterval * 2 ** (attempt - 1))
	const jitter = 0.75 + Math.random() * 0.5
	return Math.round(base * jitter)
}
