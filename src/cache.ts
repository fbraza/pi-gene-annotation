/**
 * Persistent response cache. Stores only successful HTTP responses, keyed by a
 * hash of the request identity (method, URL, body, and — for Ensembl — the
 * release the run observed, so responses never bleed across releases). Every
 * entry records its original retrieval time; replayed responses report that
 * time, not the time the cache was read.
 *
 * Failed responses are never stored: a retry must not reproduce a transient
 * failure forever. Freshness: Ensembl entries live as long as their release is
 * current (release is part of the key); NCBI/UniProt/BioMart entries default to
 * a 24-hour reuse window (an engineering default, not a scientific guarantee —
 * recorded in the provenance sidecar).
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface CacheEntry {
	key: string
	source: string
	method: string
	url: string
	body?: string
	status: number
	contentType: string
	retrievedUtc: string
	release?: string | null
	linkNext?: string | null
	responseBody: string
}

export class ResponseCache {
	readonly stats = { hits: 0, misses: 0, writes: 0 }
	private readonly root: string

	constructor(root: string) {
		this.root = root
	}

	static keyOf(parts: { source: string; method: string; url: string; body?: string; release?: string | null }): string {
		return createHash('sha256')
			.update(`${parts.source}|${parts.method}|${parts.url}|${parts.body ?? ''}|${parts.release ?? ''}`)
			.digest('hex')
	}

	private pathFor(source: string, key: string): string {
		return join(this.root, source, `${key}.json`)
	}

	async get(source: string, key: string, maxAgeHours: number): Promise<CacheEntry | null> {
		let entry: CacheEntry | null = null
		try {
			const path = this.pathFor(source, key)
			entry = JSON.parse(await readFile(path, 'utf8')) as CacheEntry
		} catch {
			entry = null
		}
		if (!entry || entry.key !== key) {
			this.stats.misses++
			return null
		}
		if (Number.isFinite(maxAgeHours)) {
			const ageHours = (Date.now() - Date.parse(entry.retrievedUtc)) / 3_600_000
			if (!Number.isFinite(ageHours) || ageHours > maxAgeHours) {
				this.stats.misses++
				return null
			}
		}
		this.stats.hits++
		return entry
	}

	async put(source: string, entry: CacheEntry): Promise<void> {
		const dir = join(this.root, source)
		await mkdir(dir, { recursive: true })
		const final = this.pathFor(source, entry.key)
		const tmp = join(dir, `.tmp-${randomUUID()}.json`)
		await writeFile(tmp, JSON.stringify(entry), 'utf8')
		await rename(tmp, final)
		this.stats.writes++
	}
}
