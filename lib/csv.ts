/**
 * Minimal RFC 4180 CSV reader/writer. Only what the tool needs: full-grid parse
 * with quoting rules, one-column extraction with strict header validation, and
 * minimal-quoting serialization for output.
 */

export function parseCsv(text: string): string[][] {
	const rows: string[][] = []
	let row: string[] = []
	let field = ''
	let inQuotes = false
	let i = 0
	const n = text.length
	while (i < n) {
		const ch = text[i]
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"'
					i += 2
					continue
				}
				inQuotes = false
				i++
				continue
			}
			field += ch
			i++
			continue
		}
		if (ch === '"') {
			inQuotes = true
			i++
			continue
		}
		if (ch === ',') {
			row.push(field)
			field = ''
			i++
			continue
		}
		if (ch === '\n' || ch === '\r') {
			if (ch === '\r' && text[i + 1] === '\n') i++
			row.push(field)
			field = ''
			rows.push(row)
			row = []
			i++
			continue
		}
		field += ch
		i++
	}
	if (field.length > 0 || row.length > 0) {
		row.push(field)
		rows.push(row)
	}
	return rows
}

export interface ExtractedColumn {
	/** values in file order, one per data row (1-based data-row numbers in errors) */
	values: string[]
	totalDataRows: number
}

export function extractColumn(text: string, column: string): ExtractedColumn {
	const rows = parseCsv(text)
	if (rows.length === 0) throw new Error('CSV is empty')
	const header = rows[0]
	const indexes = header.map((h, idx) => (h.trim() === column ? idx : -1)).filter((idx) => idx >= 0)
	if (indexes.length === 0) {
		throw new Error(`Column '${column}' not found. Available columns: ${header.map((h) => h.trim()).join(', ')}`)
	}
	if (indexes.length > 1) {
		throw new Error(`Column '${column}' appears ${indexes.length} times in the header; column names must be unique`)
	}
	const idx = indexes[0]
	const values: string[] = []
	rows.slice(1).forEach((row, i) => {
		const value = (row[idx] ?? '').trim()
		if (!value) {
			throw new Error(`Blank cell in column '${column}' at data row ${i + 1}`)
		}
		values.push(value)
	})
	if (values.length === 0) throw new Error(`CSV has no data rows below the header`)
	return { values, totalDataRows: values.length }
}

export function csvField(value: string): string {
	if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`
	return value
}

export function writeCsv(rows: string[][]): string {
	return rows.map((row) => row.map(csvField).join(',')).join('\n') + '\n'
}
