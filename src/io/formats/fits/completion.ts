import { computeRemainingBytes, FITS_BLOCK_SIZE, FITS_HEADER_CARD_SIZE, type FitsHeaderCard, type FitsHeaderKey, FitsKeywordReader, FitsKeywordWriter, isFits } from './fits'

// Completion of the primary header of an already encoded FITS file: adds (or replaces) header cards in
// the raw bytes without decoding pixels, for keywords the producer of the file could not write. Only the
// header is built anew; the data segment and every following HDU are returned as a view of the input, to be
// written after it, so a frame of hundreds of megabytes is never copied. The input buffer is never mutated,
// but the result shares its memory, so it must stay unchanged until the result was written.

// Options of completeFitsHeader and completeXisfHeader.
export interface FitsHeaderCompletionOptions {
	// Keywords whose present cards are replaced by the given card (and added when absent). Every other
	// keyword already present is left untouched. Names are matched case-insensitively.
	readonly replace?: readonly FitsHeaderKey[]
}

// A completed FITS file: header followed by body, which concatenated (or written one after the other, see
// writev) are the complete file.
export interface FitsHeaderCompletion {
	// The rewritten primary header, padded to whole 2880-byte blocks; a view of the input when nothing changed.
	readonly header: Buffer
	// The unchanged data segment and every following HDU: a view of the input, never a copy.
	readonly body: Buffer
	// Whether a CHECKSUM card was removed because the header it covered changed. DATASUM is kept,
	// because the data it covers is unchanged.
	readonly checksumRemoved: boolean
}

// Largest primary header searched for its END card, in bytes: 1024 blocks of 36 cards, far above any
// real header, so a file without END costs a bounded scan instead of a pass over its whole data.
export const FITS_MAX_COMPLETION_HEADER_SIZE = 1024 * FITS_BLOCK_SIZE

// Keywords that describe the layout of the HDU or the integrity of its bytes: a completion never adds,
// replaces, or removes them (except CHECKSUM, removed when the header changes), whatever it is asked.
const STRUCTURAL_FITS_KEYWORDS = new Set(['', 'SIMPLE', 'XTENSION', 'BITPIX', 'NAXIS', 'EXTEND', 'BZERO', 'BSCALE', 'BLANK', 'PCOUNT', 'GCOUNT', 'GROUPS', 'END', 'CONTINUE', 'CHECKSUM', 'DATASUM', 'ZIMAGE'])

// Matches the NAXISn axis length keywords.
const NAXIS_N_REGEX = /^NAXIS\d+$/

// ASCII space, the padding byte of a header block.
const FITS_HEADER_PADDING = 32

// True when `key` (upper case) is a structural keyword that a header completion must not touch:
// SIMPLE, XTENSION, BITPIX, NAXIS, NAXISn, EXTEND, BZERO, BSCALE, BLANK, PCOUNT, GCOUNT, GROUPS, END,
// CONTINUE, CHECKSUM, DATASUM, ZIMAGE, or the blank keyword.
export function isStructuralFitsKeyword(key: FitsHeaderKey) {
	return STRUCTURAL_FITS_KEYWORDS.has(key) || NAXIS_N_REGEX.test(key)
}

// A keyword card of the header with the CONTINUE cards of its long string value, as byte offsets into the file.
interface FitsCardRange {
	// Keyword, upper case.
	readonly key: FitsHeaderKey
	// Byte offset of the keyword card.
	readonly start: number
	// Exclusive byte offset after its last CONTINUE card.
	end: number
}

// Encodes one card (and the CONTINUE or commentary cards it spans) with the library card writer.
// Grows the scratch buffer while the writer reports that it does not fit, up to the completion header
// limit, so a malformed card cannot grow it without bound.
function encodeFitsCard(writer: FitsKeywordWriter, card: Readonly<FitsHeaderCard>) {
	let buffer = Buffer.allocUnsafe(FITS_HEADER_CARD_SIZE * 4)

	while (true) {
		try {
			return buffer.subarray(0, writer.write(card, buffer))
		} catch (error) {
			if (!(error instanceof RangeError) || buffer.byteLength >= FITS_MAX_COMPLETION_HEADER_SIZE) throw error
			buffer = Buffer.allocUnsafe(buffer.byteLength * 2)
		}
	}
}

// Adds `cards` to the primary header of the FITS file in `data`. A card whose keyword is absent is added
// before END; a card whose keyword is present is skipped, unless the keyword is listed in `replace`, in
// which case the first present card (with its CONTINUE cards) is replaced in place and any repeated one
// is removed. Structural keywords (see isStructuralFitsKeyword) are skipped silently, and only the first
// card of a repeated keyword in `cards` is used. Cards are formatted by FitsKeywordWriter, including long
// strings and default comments. When the header changes, a CHECKSUM card is removed; DATASUM is kept.
// The header keeps its size when the cards fit in the padding of its last block, and otherwise grows by
// whole blocks, the following bytes kept unchanged as a view of the input (body). Returns views of the
// input when nothing changes, and undefined when `data` is not a plain FITS file: its primary HDU is tile-compressed (ZIMAGE = T) or holds
// no image (NAXIS = 0, as before a tile-compressed extension), whose header readers take from the
// extension instead, or no END card lies within FITS_MAX_COMPLETION_HEADER_SIZE and the file.
export function completeFitsHeader(data: Buffer, cards: readonly Readonly<FitsHeaderCard>[], options: FitsHeaderCompletionOptions = {}): FitsHeaderCompletion | undefined {
	if (!isFits(data)) return undefined

	const reader = new FitsKeywordReader()
	const limit = Math.min(data.byteLength, FITS_MAX_COMPLETION_HEADER_SIZE)
	const ranges: FitsCardRange[] = []
	const present = new Set<FitsHeaderKey>()
	let endOffset = -1
	let continued = false
	let naxis = 0

	for (let offset = 0; offset + FITS_HEADER_CARD_SIZE <= limit; offset += FITS_HEADER_CARD_SIZE) {
		// A one-card view keeps the reader's search for '=' from running into the following bytes.
		const [key, value] = reader.read(data.subarray(offset, offset + FITS_HEADER_CARD_SIZE))
		const continues = typeof value === 'string' && value.endsWith('&')

		if (key === 'END') {
			endOffset = offset
			break
		} else if (key === 'CONTINUE' && continued) {
			ranges.at(-1)!.end = offset + FITS_HEADER_CARD_SIZE
		} else {
			if (key === 'ZIMAGE' && value === true) return undefined
			if (key === 'NAXIS' && typeof value === 'number') naxis = value
			ranges.push({ key, start: offset, end: offset + FITS_HEADER_CARD_SIZE })
			present.add(key)
		}

		continued = continues
	}

	if (endOffset < 0 || !(naxis > 0)) return undefined

	const headerSize = endOffset + FITS_HEADER_CARD_SIZE + computeRemainingBytes(endOffset + FITS_HEADER_CARD_SIZE)
	// The header block holding END is truncated, so the file has no data segment to keep.
	if (headerSize > data.byteLength) return undefined

	const replace = new Set(options.replace?.map((key) => key.trim().toUpperCase()))
	const writer = new FitsKeywordWriter()
	const handled = new Set<FitsHeaderKey>()
	const replacements = new Map<FitsHeaderKey, Buffer>()
	const additions: Buffer[] = []

	for (const card of cards) {
		const key = card[0].trim().toUpperCase()
		if (handled.has(key) || isStructuralFitsKeyword(key)) continue
		handled.add(key)

		const exists = present.has(key)
		if (exists && !replace.has(key)) continue

		const encoded = encodeFitsCard(writer, key === card[0] ? card : [key, card[1], card[2]])
		if (exists) replacements.set(key, encoded)
		else additions.push(encoded)
	}

	const body = data.subarray(headerSize)
	if (replacements.size === 0 && additions.length === 0) return { header: data.subarray(0, headerSize), body, checksumRemoved: false }

	let cardsSize = FITS_HEADER_CARD_SIZE

	for (const range of ranges) {
		if (range.key !== 'CHECKSUM' && !replacements.has(range.key)) cardsSize += range.end - range.start
	}

	for (const encoded of replacements.values()) cardsSize += encoded.byteLength
	for (const encoded of additions) cardsSize += encoded.byteLength

	const newHeaderSize = cardsSize + computeRemainingBytes(cardsSize)
	const output = Buffer.allocUnsafe(newHeaderSize)
	const written = new Set<FitsHeaderKey>()
	let checksumRemoved = false
	let offset = 0

	for (const range of ranges) {
		if (range.key === 'CHECKSUM') {
			checksumRemoved = true
		} else if (!replacements.has(range.key)) {
			offset += data.copy(output, offset, range.start, range.end)
		} else if (!written.has(range.key)) {
			offset += replacements.get(range.key)!.copy(output, offset)
			written.add(range.key)
		}
	}

	for (const encoded of additions) offset += encoded.copy(output, offset)

	offset += data.copy(output, offset, endOffset, endOffset + FITS_HEADER_CARD_SIZE)
	output.fill(FITS_HEADER_PADDING, offset, newHeaderSize)

	return { header: output, body, checksumRemoved }
}
