import { type FitsHeaderCompletionOptions, isStructuralFitsKeyword } from '../fits/completion'
import { type FitsHeaderCard, type FitsHeaderKey, FitsKeywordWriter } from '../fits/fits'
import { formatFitsHeaderValue, isCommentKeyword } from '../fits/util'
import { escapeXml, isXisf, parseXisfHeader, XISF_MAX_HEADER_LENGTH } from './xisf'

// Completion of the FITS keywords of an already encoded monolithic XISF file: adds (or replaces)
// FITSKeyword elements of its first Image element in the raw bytes without decoding pixels. The XML
// header is edited as text, so everything else in it is kept as written; when its length changes, the
// attached data blocks move to a shifted position that keeps their alignment, and every attachment
// location of the header is rewritten. Only the preamble, the XML header, and the gap before the first
// data block are built anew; the data blocks are returned as a view of the input, to be written after it,
// so they are never copied. The input buffer is never mutated, but the result shares its memory, so it must
// stay unchanged until the result was written.

// A completed XISF file: header followed by body, which concatenated (or written one after the other, see
// writev) are the complete file.
export interface XisfHeaderCompletion {
	// The preamble, the rewritten XML header, and the zero-filled gap up to the first data block; a view of the
	// input when nothing changed.
	readonly header: Buffer
	// The unchanged data blocks and whatever follows them: a view of the input, never a copy.
	readonly body: Buffer
}

// Size in bytes of the monolithic XISF preamble: the signature, the XML header length, and a reserved field.
const XISF_PREAMBLE_SIZE = 16

// Largest power-of-two alignment, in bytes, that shifted data blocks keep: the default block alignment
// of PixInsight (XISF:BlockAlignmentSize). A file aligned to a larger power keeps this one.
const XISF_MAX_BLOCK_ALIGNMENT = 4096

// Upper bound of layout passes. Each pass only lengthens the rewritten positions, so the layout settles
// in two or three; the bound guarantees termination.
const XISF_MAX_LAYOUT_PASSES = 16

// Kind of an XML tag: a start tag, an end tag, or an empty-element tag.
type XmlTagKind = 'open' | 'close' | 'empty'

// One element tag of the XML header, as character offsets into the header text.
interface XmlTag {
	// Offset of the opening '<'.
	readonly start: number
	// Exclusive offset after the closing '>'.
	readonly end: number
	// Exclusive offset after the qualified element name.
	readonly nameEnd: number
	// Qualified element name, with its namespace prefix.
	readonly name: string
	// Element name without its namespace prefix.
	readonly localName: string
	// Start, end, or empty-element tag.
	readonly kind: XmlTagKind
}

// One attribute of a tag, as character offsets of its value into the header text.
interface XmlAttribute {
	// Attribute name.
	readonly name: string
	// Raw attribute value, with its entity references undecoded.
	readonly value: string
	// Offset of the first value character, after the opening quote.
	readonly start: number
	// Exclusive offset of the value, at the closing quote.
	readonly end: number
}

// A replacement of the header text range [start, end) by `text`.
interface XmlEdit {
	// Offset of the first replaced character.
	readonly start: number
	// Exclusive offset of the last replaced character; equal to start for an insertion.
	readonly end: number
	// Replacement text.
	readonly text: string
}

// A FITSKeyword element child of the first Image element.
interface XisfKeywordElement {
	// Keyword name, upper case.
	readonly key: FitsHeaderKey
	// Offset of the element start tag.
	readonly start: number
	// Exclusive offset after the element (its end tag when it has one).
	readonly end: number
}

// An "attachment:position:size" location attribute of the header.
interface XisfAttachment {
	// Offset of the attribute value in the header text.
	readonly start: number
	// Exclusive offset of the attribute value in the header text.
	readonly end: number
	// Byte offset of the data block from the start of the file.
	readonly position: number
	// Data block length in bytes.
	readonly size: number
}

// Matches one quoted attribute; values are consumed whole, so attribute-like text inside a value never matches.
const XML_ATTRIBUTE_REGEX = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

// Lists the element tags of an XML document in order, skipping comments, CDATA sections, processing
// instructions, and declarations. Quoted attribute values may hold '>'. Returns undefined when a tag or
// a skipped construct is not terminated.
function scanXmlTags(xml: string) {
	const tags: XmlTag[] = []
	let index = xml.indexOf('<')

	while (index >= 0) {
		let skip: string | undefined

		if (xml.startsWith('<!--', index)) skip = '-->'
		else if (xml.startsWith('<![CDATA[', index)) skip = ']]>'
		else if (xml.startsWith('<?', index)) skip = '?>'
		else if (xml.startsWith('<!', index)) skip = '>'

		if (skip !== undefined) {
			const end = xml.indexOf(skip, index + 2)
			if (end < 0) return undefined
			index = xml.indexOf('<', end + skip.length)
			continue
		}

		let quote = 0
		let close = index + 1

		for (; close < xml.length; close++) {
			const code = xml.charCodeAt(close)
			if (quote !== 0) {
				if (code === quote) quote = 0
			} else if (code === 34 || code === 39) quote = code
			else if (code === 62) break
		}

		if (close >= xml.length) return undefined

		const closing = xml.charCodeAt(index + 1) === 47
		const nameStart = closing ? index + 2 : index + 1
		let nameEnd = nameStart

		while (nameEnd < close && !/[\s/>]/.test(xml[nameEnd])) nameEnd++

		const name = xml.slice(nameStart, nameEnd)
		const kind: XmlTagKind = closing ? 'close' : xml.charCodeAt(close - 1) === 47 ? 'empty' : 'open'
		tags.push({ start: index, end: close + 1, nameEnd, name, localName: name.slice(name.indexOf(':') + 1), kind })
		index = xml.indexOf('<', close + 1)
	}

	return tags
}

// Lists the attributes of a start or empty-element tag.
function tagAttributes(xml: string, tag: XmlTag) {
	const attributes: XmlAttribute[] = []
	const text = xml.slice(tag.start, tag.end)
	XML_ATTRIBUTE_REGEX.lastIndex = tag.nameEnd - tag.start

	for (let match = XML_ATTRIBUTE_REGEX.exec(text); match !== null; match = XML_ATTRIBUTE_REGEX.exec(text)) {
		const value = match[2] ?? match[3]
		const end = tag.start + match.index + match[0].length - 1
		attributes.push({ name: match[1], value, start: end - value.length, end })
	}

	return attributes
}

// Decodes the five predefined XML entities of an attribute value.
function unescapeXml(text: string) {
	return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')
}

// The first Image element child of the root element, with its FITSKeyword children.
interface XisfFirstImage {
	// The start tag, or the empty-element tag of an Image without children.
	readonly open: XmlTag
	// The end tag; undefined for an empty-element tag.
	readonly close?: XmlTag
	// FITSKeyword element children in document order.
	readonly keywords: readonly XisfKeywordElement[]
}

// Finds the first Image element child of the root xisf element. Returns undefined when the root is not
// xisf, has no Image child, or the Image element is not closed.
function findFirstImage(xml: string, tags: readonly XmlTag[]): XisfFirstImage | undefined {
	let depth = 0
	let index = 0

	for (; index < tags.length; index++) {
		const tag = tags[index]

		if (tag.kind === 'close') {
			depth--
			continue
		}

		if (depth === 0 && tag.localName !== 'xisf') return undefined
		if (depth === 1 && tag.localName === 'Image') break
		if (tag.kind === 'open') depth++
	}

	const open = tags[index]
	if (open === undefined) return undefined
	if (open.kind === 'empty') return { open, keywords: [] }

	const keywords: XisfKeywordElement[] = []
	let keyword: XmlTag | undefined
	depth = 1

	for (let i = index + 1; i < tags.length; i++) {
		const tag = tags[i]

		if (tag.kind === 'close') {
			if (--depth === 0) return { open, close: tag, keywords }

			if (depth === 1 && keyword !== undefined) {
				keywords.push(keywordElement(xml, keyword, tag.end))
				keyword = undefined
			}
		} else {
			if (depth === 1 && tag.localName === 'FITSKeyword') {
				if (tag.kind === 'empty') keywords.push(keywordElement(xml, tag, tag.end))
				else keyword = tag
			}

			if (tag.kind === 'open') depth++
		}
	}

	return undefined
}

// Describes a FITSKeyword element from its start tag and the end offset of the whole element.
function keywordElement(xml: string, tag: XmlTag, end: number): XisfKeywordElement {
	const name = tagAttributes(xml, tag).find((attribute) => attribute.name === 'name')
	return { key: name === undefined ? '' : unescapeXml(name.value).trim().toUpperCase(), start: tag.start, end }
}

// Lists every attachment location of the header. Inline and embedded locations need no rewrite.
// Returns undefined for a url() or path() location of a distributed unit, or a malformed location.
function findAttachments(xml: string, tags: readonly XmlTag[]) {
	const attachments: XisfAttachment[] = []

	for (const tag of tags) {
		if (tag.kind === 'close') continue

		for (const attribute of tagAttributes(xml, tag)) {
			if (attribute.name !== 'location') continue

			const { value } = attribute

			if (value.startsWith('attachment:')) {
				const parts = value.split(':')
				if (parts.length !== 3) return undefined

				const position = +parts[1]
				const size = +parts[2]
				if (!Number.isSafeInteger(position) || !Number.isSafeInteger(size) || position < 0 || size < 0) return undefined

				attachments.push({ start: attribute.start, end: attribute.end, position, size })
			} else if (!value.startsWith('inline:') && value !== 'embedded') {
				return undefined
			}
		}
	}

	return attachments
}

// Formats a card as a FITSKeyword element the way writeXisf does: values in FITS card syntax (strings
// quoted with doubled quotes, logicals as T/F), the comment defaulting to the keyword dictionary, and
// COMMENT/HISTORY text in the comment attribute with an empty value.
function formatFitsKeywordElement(prefix: string, key: FitsHeaderKey, card: Readonly<FitsHeaderCard>) {
	const [, value, comment] = card
	const commentary = isCommentKeyword(key)
	const text = commentary || value === undefined ? '' : formatFitsHeaderValue(value)
	const note = commentary ? (value !== undefined ? `${value}` : (comment ?? '')) : (comment ?? FitsKeywordWriter.keywords[key]?.comment ?? '')
	return `<${prefix}FITSKeyword name="${escapeXml(key)}" value="${escapeXml(text)}" comment="${escapeXml(note)}"/>`
}

// Applies non-overlapping edits, sorted by start and then end, to the header text.
function applyEdits(xml: string, edits: readonly XmlEdit[]) {
	let text = ''
	let offset = 0

	for (const edit of edits) {
		text += xml.slice(offset, edit.start) + edit.text
		offset = edit.end
	}

	return text + xml.slice(offset)
}

// Largest power of two, up to XISF_MAX_BLOCK_ALIGNMENT, that divides the byte offset `position`.
function blockAlignment(position: number) {
	let alignment = 1
	while (alignment < XISF_MAX_BLOCK_ALIGNMENT && position % (alignment * 2) === 0) alignment *= 2
	return alignment
}

// Adds `cards` as FITSKeyword elements of the first Image element of the monolithic XISF file in `data`.
// A card whose keyword is absent from that Image is added after its last FITSKeyword element; a card
// whose keyword is present is skipped, unless the keyword is listed in `replace`, in which case the first
// present element is replaced in place and any repeated one is removed. Structural keywords (see
// isStructuralFitsKeyword) are skipped silently, and only the first card of a repeated keyword in `cards`
// is used. When the XML header no longer fits before the first data block, every data block is shifted by
// the same multiple of their largest power-of-two alignment (up to XISF_MAX_BLOCK_ALIGNMENT), the gap is
// zero-filled, and every attachment location is rewritten; data block checksums stay valid, since the
// blocks are unchanged and returned as a view of the input (body). Returns views of the input when nothing
// changes, and undefined when `data` is not a
// monolithic XISF file, its header has a url() or path() location or cannot be parsed, an attachment
// overlaps the header, or the root element has no Image child.
export function completeXisfHeader(data: Buffer, cards: readonly Readonly<FitsHeaderCard>[], options: FitsHeaderCompletionOptions = {}): XisfHeaderCompletion | undefined {
	if (data.byteLength < XISF_PREAMBLE_SIZE || !isXisf(data)) return undefined

	const headerLength = data.readUInt32LE(8)
	if (headerLength > XISF_MAX_HEADER_LENGTH || XISF_PREAMBLE_SIZE + headerLength > data.byteLength) return undefined

	const headerEnd = XISF_PREAMBLE_SIZE + headerLength
	let xmlEnd = headerEnd

	// Zero padding counted in the declared header length is not part of the XML.
	while (xmlEnd > XISF_PREAMBLE_SIZE && data[xmlEnd - 1] === 0) xmlEnd--

	const xmlData = data.subarray(XISF_PREAMBLE_SIZE, xmlEnd)

	try {
		parseXisfHeader(xmlData)
	} catch {
		return undefined
	}

	const xml = xmlData.toString('utf8')
	const tags = scanXmlTags(xml)
	if (tags === undefined) return undefined

	const image = findFirstImage(xml, tags)
	if (image === undefined) return undefined

	const attachments = findAttachments(xml, tags)
	if (attachments === undefined) return undefined

	const replace = new Set(options.replace?.map((key) => key.trim().toUpperCase()))
	const prefix = image.open.name.slice(0, image.open.name.length - image.open.localName.length)
	const handled = new Set<FitsHeaderKey>()
	const edits: XmlEdit[] = []
	let additions = ''

	for (const card of cards) {
		const key = card[0].trim().toUpperCase()
		if (handled.has(key) || isStructuralFitsKeyword(key)) continue
		handled.add(key)

		const present = image.keywords.filter((keyword) => keyword.key === key)
		if (present.length > 0 && !replace.has(key)) continue

		const element = formatFitsKeywordElement(prefix, key, card)

		if (present.length === 0) additions += element
		else for (let i = 0; i < present.length; i++) edits.push({ start: present[i].start, end: present[i].end, text: i === 0 ? element : '' })
	}

	if (edits.length === 0 && additions.length === 0) return { header: data.subarray(0, headerEnd), body: data.subarray(headerEnd) }

	if (additions.length > 0) {
		const { open, close, keywords } = image

		if (close === undefined) edits.push({ start: open.end - 2, end: open.end, text: `>${additions}</${open.name}>` })
		else {
			const at = keywords.length > 0 ? keywords.at(-1)!.end : close.start
			edits.push({ start: at, end: at, text: additions })
		}
	}

	// Without attachments, whatever follows the header is kept after it unaligned.
	let firstBlock = attachments.length > 0 ? Number.POSITIVE_INFINITY : headerEnd
	let alignment = 1

	for (const attachment of attachments) {
		if (attachment.position < headerEnd) return undefined
		firstBlock = Math.min(firstBlock, attachment.position)
		alignment = Math.max(alignment, blockAlignment(attachment.position))
	}

	let shift = 0

	for (let pass = 0; pass < XISF_MAX_LAYOUT_PASSES; pass++) {
		const layout = edits.concat(attachments.map(({ start, end, position, size }) => ({ start, end, text: `attachment:${position + shift}:${size}` })))
		layout.sort((a, b) => a.start - b.start || a.end - b.end)

		const header = Buffer.from(applyEdits(xml, layout))
		const required = XISF_PREAMBLE_SIZE + header.byteLength - firstBlock

		if (required <= shift) {
			const start = firstBlock + shift
			const output = Buffer.allocUnsafe(start)
			data.copy(output, 0, 0, XISF_PREAMBLE_SIZE)
			output.writeUInt32LE(header.byteLength, 8)
			header.copy(output, XISF_PREAMBLE_SIZE)
			output.fill(0, XISF_PREAMBLE_SIZE + header.byteLength, start)
			return { header: output, body: data.subarray(firstBlock) }
		}

		shift = Math.ceil(required / alignment) * alignment
	}

	return undefined
}
