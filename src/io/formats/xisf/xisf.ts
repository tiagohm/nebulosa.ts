import type { Image, ImageNormalization, ImageRawType, ImageSampleScale } from '../../../imaging/model/types'
import type { Size } from '../../../math/numerical/geometry'
import { clamp, type NumberArray } from '../../../math/numerical/math'
import { deflate, inflate } from '../../compression'
import { readUntil, writeFully } from '../../io'
import type { Source, Seekable, Sink } from '../../types'
import { SimpleXmlParser, type XmlNode } from '../../xml'
import type { Bitpix, FitsHeader, FitsHeaderValue } from '../fits/fits'
import { bitpixInBytes, formatFitsHeaderValue, unescapeQuotedText } from '../fits/util'

// https://pixinsight.com/doc/docs/XISF-1.0-spec/XISF-1.0-spec.html

// XISF reader/writer for the monolithic format: parses the XML header and attached image data blocks
// into FITS-compatible headers plus pixel buffers, and serializes images back out. Supports planar and
// normal pixel storage, big/little byte order, optional zlib/zstd compression with byte-shuffling, and
// 8/16/32-bit unsigned integer and 32/64-bit float samples. This is a Bun/Node runtime module (Buffer,
// Bun.zstd*), and interprets the shared SimpleXmlParser tree directly for header parsing.

// XISF pixel sample data type.
export type XisfSampleFormat = 'UInt8' | 'UInt16' | 'UInt32' | 'UInt64' | 'Float32' | 'Float64'

// Image color space (only Gray and RGB are handled by the reader).
export type XisfColorSpace = 'Gray' | 'RGB' | 'CIELab'

// Channel memory layout: Planar (channel-major) or Normal (pixel-interleaved).
export type XisfPixelStorageModel = 'Planar' | 'Normal'

// Semantic frame type declared by the image.
export type XisfImageType = 'Bias' | 'Dark' | 'Flat' | 'Light' | 'MasterBias' | 'MasterDark' | 'MasterFlat' | 'MasterLight' | 'DefectMap' | 'RejectionMapHigh' | 'RejectionMapLow' | 'BinaryRejectionMapHigh' | 'BinaryRejectionMapLow' | 'SlopeMap' | 'WeightMap'

// Supported compression codec name (only zlib and zstd are implemented for read/write).
export type XisfCompressionFormat = 'zlib' | 'lz4' | 'lz4hc' | 'zstd'

// Compression codec name with the '+sh' byte-shuffling suffix.
export type XisfShuffledCompressionFormat = `${XisfCompressionFormat}+sh`

// Byte order of multibyte samples in the data block.
export type XisfByteOrder = 'big' | 'little'

// Checksum algorithm names allowed by the spec.
export type XisfChecksumAlgorithm = 'sha-1' | 'sha-256' | 'sha-512' | 'sha3-256' | 'sha3-512' | 'sha1' | 'sha256' | 'sha512'

// Scalar property value type used in XISF property elements.
export type XisfPropertyType = 'UInt8' | 'UInt16' | 'UInt32' | 'UInt64' | 'Float32' | 'Float64' | 'Int8' | 'Int16' | 'Int32' | 'Int64' | 'Boolean' | 'String'

// "low:high" sample value range of a floating-point XISF image; every stored sample lies within it and low < high.
export type XisfImageBounds = `${number}:${number}`

// Magic signature at the start of a monolithic XISF file.
export const XISF_SIGNATURE = 'XISF0100'

// Maximum XML header length in bytes accepted by readXisf. Larger declared lengths are treated as invalid input.
export const XISF_MAX_HEADER_LENGTH = 8 * 1024 * 1024

// Returns true when the input begins with the XISF0100 signature.
export function isXisf(input: ArrayBufferLike | Buffer) {
	if (input.byteLength < XISF_SIGNATURE.length) return false

	const bytes = Buffer.isBuffer(input) ? input : new Uint8Array(input, 0, XISF_SIGNATURE.length)

	for (let i = 0; i < XISF_SIGNATURE.length; i++) {
		if (bytes[i] !== XISF_SIGNATURE.charCodeAt(i)) return false
	}

	return true
}

// A parsed XISF file as its list of supported images.
export interface Xisf {
	// Images decoded from the header, in document order.
	readonly images: readonly XisfImage[]
}

// A resolved XISF image: FITS-compatible header plus the data block location and decoding parameters.
export interface XisfImage extends Required<Pick<XisfParsedImage, 'byteOrder' | 'colorSpace' | 'imageType' | 'pixelStorage' | 'sampleFormat'>> {
	// FITS-style header synthesized from the image geometry and FITSKeyword elements.
	readonly header: FitsHeader
	// Offset/size of the attached pixel data block.
	readonly location: XisfLocation
	// Image dimensions and channel count.
	readonly geometry: XisfGeometry
	// Compression descriptor, present only when the block is compressed.
	readonly compression?: XisfCompression
	// Equivalent FITS BITPIX code for the sample format.
	readonly bitpix: Bitpix
}

// Compression descriptor parsed from an image's `compression` attribute.
export interface XisfCompression {
	// Codec used.
	readonly format: XisfCompressionFormat
	// Whether byte-shuffling was applied before compression.
	readonly shuffled: boolean
	// Size in bytes of the uncompressed data block.
	readonly uncompressedSize: number
	// Element size in bytes used by byte-shuffling (0 when not shuffled).
	readonly itemSize: number
}

// Compression options requested when writing.
export interface XisfWriteCompression {
	// Codec to use (only zlib and zstd are implemented).
	readonly format: XisfCompressionFormat
	// Whether to byte-shuffle multibyte samples before compressing.
	readonly shuffled?: boolean
	// Codec compression level.
	readonly level?: number
}

// Output format options for writeXisf.
export interface XisfWriteFormat {
	// Byte order for multibyte samples (default little).
	readonly byteOrder?: XisfByteOrder
	// Channel storage layout (default Planar).
	readonly pixelStorage?: XisfPixelStorageModel
	// Compression settings, or false for uncompressed output.
	readonly compression?: false | XisfWriteCompression
}

// Byte offset and length of an attached data block within the file.
export interface XisfLocation {
	// Byte offset of the data block from the start of the file.
	readonly offset: number
	// Length of the data block in bytes (compressed size when compressed).
	readonly size: number
}

// Image dimensions: width/height from Size plus channel count.
export interface XisfGeometry extends Readonly<Size> {
	// Number of channels (1 for gray, 3 for RGB).
	readonly channels: number
}

// Raw <Image> element as produced by the XML parser, with attributes as colon-delimited strings.
export interface XisfParsedImage {
	// Embedded FITS keyword element(s).
	readonly FITSKeyword?: XisfParsedFitsKeyword | readonly XisfParsedFitsKeyword[]
	// "width:height:channels" geometry string.
	readonly geometry: `${number}:${number}:${number}`
	// Sample data type.
	readonly sampleFormat: XisfSampleFormat
	// "low:high" sample value bounds (for floating-point images).
	readonly bounds: XisfImageBounds
	// Color space name.
	readonly colorSpace: XisfColorSpace
	// "attachment:offset:size" data block location.
	readonly location: `attachment:${number}:${number}`
	// Channel storage layout.
	readonly pixelStorage?: XisfPixelStorageModel
	// Semantic frame type.
	readonly imageType?: XisfImageType
	// Byte order of multibyte samples.
	readonly byteOrder?: XisfByteOrder
	// "algorithm:digest" checksum of the data block.
	readonly checksum?: `${XisfChecksumAlgorithm}:${string}`
	// "format:uncompressedSize[:itemSize]" compression descriptor.
	readonly compression?: `${XisfCompressionFormat | XisfShuffledCompressionFormat}:${string}`
}

// Raw <FITSKeyword> element from the XML header.
export interface XisfParsedFitsKeyword {
	// Keyword name.
	readonly name: string
	// Keyword value (still a raw string from XML).
	readonly value: FitsHeaderValue
	// Keyword comment.
	readonly comment: string
}

// Root <xisf> element as parsed, holding one or more images.
export interface XisfParsedHeader {
	// Parsed image element(s), if any.
	readonly Image?: XisfParsedImage | readonly XisfParsedImage[]
}

// Reads an XISF file from a seekable source: validates the signature, reads the XML header of the
// declared length, and parses it into images (data blocks are not read here). Returns undefined for
// non-XISF input or a declared header longer than XISF_MAX_HEADER_LENGTH.
export async function readXisf(source: Source & Seekable): Promise<Xisf | undefined> {
	const signatureData = Buffer.allocUnsafe(16)
	if ((await readUntil(source, signatureData, 16)) !== 16 || !isXisf(signatureData)) return undefined

	const headerLength = signatureData.readUint32LE(8)
	if (headerLength > XISF_MAX_HEADER_LENGTH) return undefined

	const headerData = Buffer.allocUnsafe(headerLength)
	if ((await readUntil(source, headerData, headerLength)) !== headerLength) return undefined

	const images = parseXisfHeader(headerData)

	return { images }
}

// FITS keywords that XISF encodes structurally; they are not re-emitted as FITSKeyword elements.
const RESERVED_FITS_KEYS = new Set(['SIMPLE', 'BITPIX', 'NAXIS', 'NAXIS1', 'NAXIS2', 'NAXIS3'])
// Default write format: little-endian, planar, uncompressed.
const DEFAULT_WRITE_XISF_FORMAT: Required<XisfWriteFormat> = { byteOrder: 'little', pixelStorage: 'Planar', compression: false }

// Maximum scratch-buffer size used for uncompressed XISF image I/O.
const XISF_IMAGE_IO_CHUNK_SIZE = 1024 * 1024

// Inclusive upper bound of the unsigned integer code range for each integer BITPIX.
const INTEGER_XISF_MAX: Readonly<Record<number, number>> = {
	8: 255,
	16: 65535,
	32: 4294967295,
}

// Computes the multiplier and offset (stored = sample * multiplier + offset, then integer quantization) that map
// normalized samples to XISF codes: the full unsigned range for integer BITPIX, identity for floating-point.
// With `normalization`, its min-max rescale (sample * range + minimum) is folded into the same affine map, so
// samples are written in the source scale without a restored copy.
function xisfWriteScaling(bitpix: Bitpix, normalization?: ImageNormalization) {
	const factor = INTEGER_XISF_MAX[bitpix] ?? 1
	if (normalization === undefined) return [factor, 0] as const
	return [normalization.range * factor, normalization.minimum * factor] as const
}

// Rounds and saturates a stored unsigned integer sample so BITPIX assignment cannot wrap.
function quantizeXisfIntegerSample(value: number, max: number) {
	return clamp(Math.round(value), 0, max)
}

// Per-image working state accumulated while writing: dimensions, declared format, FITSKeyword XML,
// source samples, and an encoded block only when compression requires its size before the header.
interface XisfWriteEntry {
	readonly bitpix: Bitpix
	readonly width: number
	readonly height: number
	readonly channels: number
	readonly sampleFormat: XisfSampleFormat
	readonly colorSpace: XisfColorSpace
	readonly fitsKeywords: readonly string[]
	readonly raw: ImageRawType
	// Min-max rescale undone while streaming uncompressed samples.
	readonly normalization?: ImageNormalization
	readonly dataSize: number
	readonly encoded?: XisfEncodedBlock
	// "low:high" bounds attribute of a floating-point image; undefined for integer samples.
	readonly bounds?: XisfImageBounds
}

// An image handed to writeXisf: its header and samples, plus the bounds a floating-point image declares.
export interface XisfWriteImage extends Readonly<Pick<Image, 'header' | 'raw'>> {
	// "low:high" range enclosing every stored floating-point sample (default 0:1); ignored for integer samples.
	readonly bounds?: XisfImageBounds
	// Min-max rescale undone while writing (sample * range + minimum), so the file keeps the source scale;
	// the samples themselves are not modified or copied. `bounds` should then enclose the restored range.
	readonly normalization?: ImageNormalization
}

// An encoded image data block plus its compression descriptor (absent when stored uncompressed).
interface XisfEncodedBlock {
	readonly data: Buffer
	readonly compression?: XisfCompression
}

// Typed numeric views constructed over XISF byte buffers; ordinary number arrays are never used here.
type XisfDataArray = Exclude<NumberArray, number[]>

// Builds a correctly aligned typed view over the backing XISF image buffer.
function xisfDataView(buffer: Buffer, bitpix: Bitpix): XisfDataArray {
	const byteLength = buffer.byteLength

	if (byteLength === 0) return new Uint8Array(0)

	const pixelInBytes = bitpixInBytes(bitpix)

	if (!(pixelInBytes >= 1) || byteLength % pixelInBytes !== 0) {
		throw new Error('invalid XISF image buffer size')
	}

	const { byteOffset } = buffer
	const length = byteLength / pixelInBytes

	switch (bitpix) {
		case 8:
			return new Uint8Array(buffer.buffer, byteOffset, length)
		case 16:
			return new Uint16Array(buffer.buffer, byteOffset, length)
		case 32:
			return new Uint32Array(buffer.buffer, byteOffset, length)
		case -32:
			return new Float32Array(buffer.buffer, byteOffset, length)
		case -64:
			return new Float64Array(buffer.buffer, byteOffset, length)
		default:
			throw new Error(`unsupported XISF BITPIX: ${bitpix}`)
	}
}

// Uses the caller-provided buffer when aligned, otherwise allocates an aligned scratch buffer.
function xisfBufferView(buffer: Buffer | undefined, size: number, bitpix: Bitpix): Buffer {
	if (buffer === undefined) return Buffer.allocUnsafe(size)
	if (buffer.byteLength < size) throw new Error('XISF image buffer is too small')

	const view = buffer.subarray(0, size)
	const pixelInBytes = bitpixInBytes(bitpix)

	if (size === 0 || pixelInBytes <= 1 || view.byteOffset % pixelInBytes === 0) return view

	return Buffer.allocUnsafe(size)
}

// Returns an image I/O chunk size aligned to complete XISF samples, validating the total byte size.
function xisfImageChunkSize(size: number, bitpix: Bitpix) {
	const pixelInBytes = bitpixInBytes(bitpix)

	if (!(pixelInBytes >= 1) || size % pixelInBytes !== 0) throw new Error('invalid XISF image buffer size')
	if (size === 0) return 0

	const target = Math.min(size, XISF_IMAGE_IO_CHUNK_SIZE)
	return target - (target % pixelInBytes)
}

// Uncompressed pixel-block byte length implied by geometry and BITPIX, or undefined when the product is not a safe positive integer.
function xisfPixelBlockBytes(geometry: XisfGeometry, bitpix: Bitpix) {
	const pixelInBytes = bitpixInBytes(bitpix)
	if (pixelInBytes < 1) return undefined

	const size = geometry.width * geometry.height * geometry.channels * pixelInBytes
	if (!Number.isSafeInteger(size) || size <= 0) return undefined

	return size
}

// Decodes byte-shuffled samples directly into their final interleaved output positions, avoiding an
// unshuffled full-image buffer. Returns false when geometry and the decompressed block size disagree.
function readShuffledXisfSamples(input: Buffer, output: ImageRawType, bitpix: Bitpix, byteOrder: XisfByteOrder, pixelStorage: XisfPixelStorageModel, geometry: XisfGeometry, sampleScale: ImageSampleScale) {
	const pixelInBytes = bitpixInBytes(bitpix)
	const { width, height, channels } = geometry
	const numberOfPixels = width * height
	const total = numberOfPixels * channels
	if (pixelInBytes < 1 || pixelInBytes > 8 || input.byteLength !== total * pixelInBytes) return false

	const factor = bitpix > 0 && sampleScale === 'normalized' ? 1 / (2 ** (8 * pixelInBytes) - 1) : 1
	const little = byteOrder !== 'big'
	const planar = pixelStorage === 'Planar'
	const bits = new DataView(new ArrayBuffer(8))
	let index = 0
	let pixel = 0
	let channel = 0

	for (let stored = 0; stored < total; stored++) {
		const target = planar ? index : stored
		let sample = 0

		if (pixelInBytes === 1) {
			sample = input[stored]
		} else if (pixelInBytes === 2) {
			const lo = little ? input[stored] : input[total + stored]
			const hi = little ? input[total + stored] : input[stored]
			sample = (hi << 8) | lo
		} else if (pixelInBytes === 4) {
			const b0 = little ? input[stored] : input[total * 3 + stored]
			const b1 = little ? input[total + stored] : input[total * 2 + stored]
			const b2 = little ? input[total * 2 + stored] : input[total + stored]
			const b3 = little ? input[total * 3 + stored] : input[stored]
			const word = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0
			if (bitpix > 0) sample = word
			else {
				bits.setUint32(0, word, true)
				sample = bits.getFloat32(0, true)
			}
		} else {
			bits.setUint8(0, input[stored])
			bits.setUint8(1, input[total + stored])
			bits.setUint8(2, input[total * 2 + stored])
			bits.setUint8(3, input[total * 3 + stored])
			bits.setUint8(4, input[total * 4 + stored])
			bits.setUint8(5, input[total * 5 + stored])
			bits.setUint8(6, input[total * 6 + stored])
			bits.setUint8(7, input[total * 7 + stored])
			sample = bits.getFloat64(0, little)
		}

		output[target] = sample * factor

		if (planar) {
			if (++pixel === numberOfPixels) {
				pixel = 0
				index = ++channel
			} else {
				index += channels
			}
		}
	}

	return true
}

// Converts interleaved normalized samples directly into XISF byte planes in serialized byte order,
// avoiding a separate native-layout image buffer and subsequent shuffle pass. `normalization` is undone
// on the fly, as in xisfWriteScaling.
function writeShuffledXisfSamples(input: ImageRawType, output: Buffer, bitpix: Bitpix, byteOrder: XisfByteOrder, pixelStorage: XisfPixelStorageModel, geometry: XisfGeometry, normalization?: ImageNormalization) {
	const pixelInBytes = bitpixInBytes(bitpix)
	const { width, height, channels } = geometry
	const numberOfPixels = width * height
	const total = numberOfPixels * channels
	if (output.byteLength !== total * pixelInBytes) throw new Error('invalid XISF image buffer size')

	const max = INTEGER_XISF_MAX[bitpix]
	const [multiplier, offset] = xisfWriteScaling(bitpix, normalization)
	const identity = multiplier === 1 && offset === 0
	const little = byteOrder !== 'big'
	const planar = pixelStorage === 'Planar'
	const bits = new DataView(new ArrayBuffer(8))
	let index = 0
	let pixel = 0
	let channel = 0

	for (let stored = 0; stored < total; stored++) {
		const source = planar ? index : stored
		const value = identity ? input[source] : input[source] * multiplier + offset

		if (pixelInBytes === 1) {
			output[stored] = quantizeXisfIntegerSample(value, max ?? 255)
		} else if (pixelInBytes === 2) {
			const code = quantizeXisfIntegerSample(value, max ?? 65535)
			const lo = code & 0xff
			const hi = code >>> 8
			output[stored] = little ? lo : hi
			output[total + stored] = little ? hi : lo
		} else if (pixelInBytes === 4 && max !== undefined) {
			const code = quantizeXisfIntegerSample(value, max) >>> 0
			const b0 = code & 0xff
			const b1 = (code >>> 8) & 0xff
			const b2 = (code >>> 16) & 0xff
			const b3 = code >>> 24
			output[stored] = little ? b0 : b3
			output[total + stored] = little ? b1 : b2
			output[total * 2 + stored] = little ? b2 : b1
			output[total * 3 + stored] = little ? b3 : b0
		} else if (pixelInBytes === 4) {
			bits.setFloat32(0, value, true)
			const b0 = bits.getUint8(0)
			const b1 = bits.getUint8(1)
			const b2 = bits.getUint8(2)
			const b3 = bits.getUint8(3)
			output[stored] = little ? b0 : b3
			output[total + stored] = little ? b1 : b2
			output[total * 2 + stored] = little ? b2 : b1
			output[total * 3 + stored] = little ? b3 : b0
		} else if (pixelInBytes === 8 && bitpix < 0) {
			bits.setFloat64(0, value, little)
			output[stored] = bits.getUint8(0)
			output[total + stored] = bits.getUint8(1)
			output[total * 2 + stored] = bits.getUint8(2)
			output[total * 3 + stored] = bits.getUint8(3)
			output[total * 4 + stored] = bits.getUint8(4)
			output[total * 5 + stored] = bits.getUint8(5)
			output[total * 6 + stored] = bits.getUint8(6)
			output[total * 7 + stored] = bits.getUint8(7)
		} else {
			throw new Error(`unsupported XISF BITPIX: ${bitpix}`)
		}

		if (planar) {
			if (++pixel === numberOfPixels) {
				pixel = 0
				index = ++channel
			} else {
				index += channels
			}
		}
	}
}

// Maps a supported FITS BITPIX code to the corresponding XISF sample format (UInt8/16/32 or
// Float32/64). BITPIX 64 is XISF UInt64, which this writer does not encode.
function sampleFormatFromBitpix(bitpix: Bitpix): XisfSampleFormat {
	switch (bitpix) {
		case 8:
			return 'UInt8'
		case 16:
			return 'UInt16'
		case 32:
			return 'UInt32'
		case -32:
			return 'Float32'
		case -64:
			return 'Float64'
		default:
			throw new Error(`unsupported XISF BITPIX: ${bitpix}`)
	}
}

// Type guard for sample formats the reader can decode.
function isSupportedSampleFormat(sampleFormat: string): sampleFormat is XisfSampleFormat {
	return sampleFormat === 'UInt8' || sampleFormat === 'UInt16' || sampleFormat === 'UInt32' || sampleFormat === 'UInt64' || sampleFormat === 'Float32' || sampleFormat === 'Float64'
}

// Type guard for compression codecs the reader and writer can decode and encode.
function isReadableCompressionFormat(format: string): format is 'zlib' | 'zstd' {
	return format === 'zlib' || format === 'zstd'
}

// Compresses a buffer with the requested codec (zstd or zlib), or undefined for unsupported codecs.
function compress(input: ArrayBuffer | Buffer | NodeJS.TypedArray, compression: XisfWriteCompression) {
	if (compression.format === 'zstd') return Bun.zstdCompress(input, compression)
	else if (compression.format === 'zlib') return deflate(input, compression)
	return undefined
}

// Escapes the five XML special characters for safe inclusion in attribute values.
export function escapeXml(text: string) {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

// Converts and writes an uncompressed image through a bounded buffer, preserving planar or interleaved
// sample order and the requested byte order, undoing `normalization` on the fly as in xisfWriteScaling.
// Returns the number of pixel-block bytes written.
async function writeUncompressedXisfImage(sink: Sink, input: ImageRawType, bitpix: Bitpix, width: number, height: number, channels: number, byteOrder: XisfByteOrder, pixelStorage: XisfPixelStorageModel, normalization?: ImageNormalization) {
	const pixelInBytes = bitpixInBytes(bitpix)
	const numberOfPixels = width * height
	const total = numberOfPixels * channels
	const size = total * pixelInBytes
	const buffer = xisfBufferView(undefined, xisfImageChunkSize(size, bitpix), bitpix)
	const data = xisfDataView(buffer, bitpix)
	const max = INTEGER_XISF_MAX[bitpix]
	const [multiplier, offset] = xisfWriteScaling(bitpix, normalization)
	const float = max === undefined
	const identity = float && multiplier === 1 && offset === 0
	if (total > 0 && data.length === 0) return 0

	let written = 0

	if (pixelStorage === 'Planar') {
		for (let channel = 0; channel < channels; channel++) {
			for (let startPixel = 0; startPixel < numberOfPixels;) {
				const count = Math.min(data.length, numberOfPixels - startPixel)
				const byteCount = count * pixelInBytes
				const chunk = byteCount === buffer.length ? buffer : buffer.subarray(0, byteCount)
				let source = startPixel * channels + channel

				if (identity && channels === 1) data.set(input.subarray(startPixel, startPixel + count))
				else if (identity) for (let i = 0; i < count; i++, source += channels) data[i] = input[source]
				else if (float) for (let i = 0; i < count; i++, source += channels) data[i] = input[source] * multiplier + offset
				else for (let i = 0; i < count; i++, source += channels) data[i] = quantizeXisfIntegerSample(input[source] * multiplier + offset, max)
				if (byteOrder === 'big') {
					if (pixelInBytes === 2) chunk.swap16()
					else if (pixelInBytes === 4) chunk.swap32()
					else if (pixelInBytes === 8) chunk.swap64()
				}

				written += await writeFully(sink, chunk)
				startPixel += count
			}
		}
	} else {
		for (let start = 0; start < total;) {
			const count = Math.min(data.length, total - start)
			const byteCount = count * pixelInBytes
			const chunk = byteCount === buffer.length ? buffer : buffer.subarray(0, byteCount)

			if (identity) data.set(input.subarray(start, start + count))
			else if (float) for (let i = 0; i < count; i++) data[i] = input[start + i] * multiplier + offset
			else for (let i = 0; i < count; i++) data[i] = quantizeXisfIntegerSample(input[start + i] * multiplier + offset, max)
			if (byteOrder === 'big') {
				if (pixelInBytes === 2) chunk.swap16()
				else if (pixelInBytes === 4) chunk.swap32()
				else if (pixelInBytes === 8) chunk.swap64()
			}

			written += await writeFully(sink, chunk)
			start += count
		}
	}

	return written
}

// Writes images to `sink` as a monolithic XISF file: compressed blocks are staged to determine their
// sizes, while uncompressed blocks are streamed after the XML offsets stabilize. Returns total bytes.
export async function writeXisf(sink: Sink, images: readonly XisfWriteImage[], format: XisfWriteFormat = DEFAULT_WRITE_XISF_FORMAT) {
	const options = { ...DEFAULT_WRITE_XISF_FORMAT, ...format }
	const entries: XisfWriteEntry[] = []

	for (const image of images) {
		const { header } = image
		const bitpix = (header.BITPIX as Bitpix) || -64
		const width = +header.NAXIS1! || 0
		const height = +header.NAXIS2! || 0
		const channels = +header.NAXIS3! || 1
		const sampleFormat = sampleFormatFromBitpix(bitpix)
		const colorSpace: XisfColorSpace = channels >= 3 ? 'RGB' : 'Gray'
		const fitsKeywords: string[] = []

		for (const key in header) {
			const value = header[key]
			if (value === undefined || RESERVED_FITS_KEYS.has(key)) continue
			fitsKeywords.push(`<FITSKeyword name="${escapeXml(key)}" value="${escapeXml(formatFitsHeaderValue(value))}" comment=""/>`)
		}

		const { raw, normalization } = image
		const encoded = options.compression ? await new XisfImageWriter({ byteOrder: options.byteOrder, pixelStorage: options.pixelStorage, bitpix, geometry: { width, height, channels } }, options.compression).encode(raw, normalization) : undefined
		const dataSize = encoded?.data.byteLength ?? width * height * channels * bitpixInBytes(bitpix)
		const bounds = bitpix === -64 || bitpix === -32 ? (image.bounds ?? '0:1') : undefined
		entries.push({ bitpix, width, height, channels, sampleFormat, colorSpace, fitsKeywords, raw, normalization, dataSize, encoded, bounds })
	}

	const buildHeader = (offset: number) => {
		let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<xisf version="1.0">'

		for (const entry of entries) {
			const bounds = entry.bounds ? ` bounds="${entry.bounds}"` : ''
			const byteOrder = entry.bitpix === 8 ? '' : ` byteOrder="${options.byteOrder}"`
			const compression = entry.encoded?.compression ? ` compression="${formatCompression(entry.encoded.compression)}"` : ''
			xml += `<Image geometry="${entry.width}:${entry.height}:${entry.channels}" sampleFormat="${entry.sampleFormat}" colorSpace="${entry.colorSpace}" location="attachment:${offset}:${entry.dataSize}" pixelStorage="${options.pixelStorage}"${byteOrder}${bounds}${compression}>`
			if (entry.fitsKeywords.length > 0) xml += entry.fitsKeywords.join('')
			xml += '</Image>'
			offset += entry.dataSize
		}

		xml += '</xisf>'

		return Buffer.from(xml)
	}

	let firstDataOffset = 16
	let headerData = buildHeader(firstDataOffset)

	for (let i = 0; i < 8; i++) {
		const nextOffset = 16 + headerData.byteLength
		if (nextOffset === firstDataOffset) break
		firstDataOffset = nextOffset
		headerData = buildHeader(firstDataOffset)
	}

	const signatureData = Buffer.allocUnsafe(16)
	signatureData.write(XISF_SIGNATURE, 0, 8, 'ascii')
	signatureData.writeUInt32LE(headerData.byteLength, 8)
	// XISF 1.0 reserved field (bytes 12-15) must be zero; allocUnsafe does not clear it.
	signatureData.writeUInt32LE(0, 12)

	let size = await writeFully(sink, signatureData)
	size += await writeFully(sink, headerData)

	for (const entry of entries) {
		if (entry.encoded) size += await writeFully(sink, entry.encoded.data)
		else size += await writeUncompressedXisfImage(sink, entry.raw, entry.bitpix, entry.width, entry.height, entry.channels, options.byteOrder, options.pixelStorage, entry.normalization)
	}

	return size
}

// Returns the local portion of an XML element name while leaving namespace handling out of the
// generic parser.
function xmlLocalName(name: string) {
	const separator = name.indexOf(':')
	return separator < 0 ? name : name.slice(separator + 1)
}

// Projects one FITSKeyword element into the legacy parsed-keyword shape. Elements without a keyword
// name are ignored because they cannot contribute to a FITS header.
function parsedFitsKeywordFromXmlNode(node: XmlNode): XisfParsedFitsKeyword | undefined {
	const { name, value, comment } = node.attributes
	if (name === undefined) return undefined
	return { name, value, comment }
}

// Projects the attributes and direct FITSKeyword children of one Image element into the legacy
// parsed-image shape consumed by the existing XISF validation and FITS-header logic.
function parsedImageFromXmlNode(node: XmlNode): XisfParsedImage {
	const { geometry, sampleFormat, bounds, colorSpace, location, pixelStorage, imageType, byteOrder, checksum, compression } = node.attributes
	const keywords: XisfParsedFitsKeyword[] = []

	for (const child of node.children) {
		if (xmlLocalName(child.name) !== 'FITSKeyword') continue
		const keyword = parsedFitsKeywordFromXmlNode(child)
		if (keyword) keywords.push(keyword)
	}

	return {
		geometry,
		sampleFormat,
		bounds,
		colorSpace,
		location,
		pixelStorage,
		imageType,
		byteOrder,
		checksum,
		compression,
		FITSKeyword: keywords.length > 0 ? keywords : undefined,
	} as XisfParsedImage
}

// Parses the XISF XML header buffer into the list of supported images, skipping any image whose location
// is not an attachment, whose color space is not Gray/RGB, whose sample format is unsupported, or whose
// geometry/location/compression metadata is invalid. A missing colorSpace attribute is treated as Gray
// (XISF 1.0 §11.5.2); CIELab and unknown values remain skipped.
export function parseXisfHeader(data: Buffer) {
	const nodes = new SimpleXmlParser().parse(data)
	const root = nodes.find((node) => xmlLocalName(node.name) === 'xisf')
	if (!root) return []

	const images: XisfImage[] = []

	for (const node of root.children) {
		if (xmlLocalName(node.name) !== 'Image') continue
		const image = parsedImageFromXmlNode(node)
		if (typeof image.location !== 'string' || !image.location.startsWith('attachment:')) continue
		if (typeof image.geometry !== 'string') continue
		const colorSpace = image.colorSpace ?? 'Gray'
		if (colorSpace !== 'Gray' && colorSpace !== 'RGB') continue
		if (!isSupportedSampleFormat(image.sampleFormat) || image.sampleFormat === 'UInt64') continue

		const geometry = parseGeometry(image.geometry)
		const location = parseLocation(image.location)
		if (!geometry || !location) continue

		const compression = image.compression ? parseCompression(image.compression) : undefined
		if (image.compression && !compression) continue

		const header = makeFitsHeaderFromParsedImage(image, geometry)
		const sampleFormat = image.sampleFormat
		const byteOrder = image.byteOrder === 'big' ? 'big' : 'little'
		const imageType = image.imageType ?? 'Light'
		const pixelStorage = image.pixelStorage === 'Normal' ? 'Normal' : 'Planar'

		images.push({ header, location, geometry, compression, colorSpace, sampleFormat, bitpix: header.BITPIX as Bitpix, byteOrder, imageType, pixelStorage })
	}

	return images
}

// Matches FITS numeric values, including scientific notation such as `1.5e-10`,
// `3E+8`, or `1e21`. The full-string anchors keep quoted string values (which the
// writer wraps in `'...'`) from being misread as numbers.
const NUMERIC_VALUE_REGEX = /^[-+]?([0-9]*\.[0-9]+|[0-9]+)([eE][-+]?[0-9]+)?$/

// Builds a FITS-style header from a parsed image: synthesizes the structural keywords from the geometry
// and merges the FITSKeyword elements, inferring each value's type (logical, quoted string, number, or text).
function makeFitsHeaderFromParsedImage(image: XisfParsedImage, geometry: XisfGeometry = parseGeometry(image.geometry)!) {
	const header: FitsHeader = { SIMPLE: true, BITPIX: bitpixFromSampleFormat(image.sampleFormat), NAXIS: geometry.channels >= 3 ? 3 : 2, NAXIS1: geometry.width, NAXIS2: geometry.height }

	if (geometry.channels >= 3) header.NAXIS3 = geometry.channels

	if (image.FITSKeyword) {
		const keywords = image.FITSKeyword instanceof Array ? image.FITSKeyword : [image.FITSKeyword]

		for (const keyword of keywords) {
			if (keyword.name in header) continue

			const value = (keyword.value as string | undefined)?.trim()

			if (value === '' || value === undefined || value === null) continue
			else if (value === 'T') header[keyword.name] = true
			else if (value === 'F') header[keyword.name] = false
			else if (value.startsWith("'") && value.endsWith("'")) header[keyword.name] = unescapeQuotedText(value.slice(1, value.length - 1).trim())
			else if (NUMERIC_VALUE_REGEX.test(value)) header[keyword.name] = +value
			else header[keyword.name] = value
		}
	}

	return header
}

// Parses an "attachment:offset:size" location string into offset/size, or undefined when malformed.
function parseLocation(location: XisfParsedImage['location']): XisfLocation | undefined {
	const start = location.indexOf(':')
	const end = location.indexOf(':', start + 1)
	if (start < 0 || end < 0 || end + 1 >= location.length) return undefined

	const offset = +location.slice(start + 1, end)
	const size = +location.slice(end + 1)

	if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(size) || size <= 0) return undefined

	return { offset, size }
}

// Parses a "width:height:channels" geometry string into positive integers, or undefined when malformed.
function parseGeometry(geometry: XisfParsedImage['geometry']): XisfGeometry | undefined {
	const first = geometry.indexOf(':')
	const second = geometry.indexOf(':', first + 1)
	if (first <= 0 || second <= first + 1 || second + 1 >= geometry.length) return undefined

	const width = +geometry.slice(0, first)
	const height = +geometry.slice(first + 1, second)
	const channels = +geometry.slice(second + 1)

	if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0 || !Number.isInteger(channels) || channels <= 0) return undefined

	return { width, height, channels }
}

// Parses a "format[+sh]:uncompressedSize[:itemSize]" compression string into a descriptor, or undefined when malformed.
function parseCompression(compression: NonNullable<XisfParsedImage['compression']>): XisfCompression | undefined {
	const first = compression.indexOf(':')
	if (first <= 0) return undefined

	const token = compression.slice(0, first)
	const shuffled = token.endsWith('+sh')
	const format = shuffled ? token.slice(0, token.length - 3) : token
	if (!isReadableCompressionFormat(format)) return undefined

	const second = compression.indexOf(':', first + 1)
	const uncompressedSize = +(second < 0 ? compression.slice(first + 1) : compression.slice(first + 1, second))
	if (!Number.isInteger(uncompressedSize) || uncompressedSize <= 0) return undefined

	const itemSize = shuffled ? +(second < 0 ? '' : compression.slice(second + 1)) : 0
	if (shuffled && (!Number.isInteger(itemSize) || itemSize <= 0)) return undefined

	return { format, shuffled, uncompressedSize, itemSize }
}

// Serializes a compression descriptor back into its XISF attribute string form.
function formatCompression(compression: XisfCompression) {
	if (compression.shuffled) return `${compression.format}+sh:${compression.uncompressedSize}:${compression.itemSize}`
	return `${compression.format}:${compression.uncompressedSize}`
}

// Maps an XISF sample format to the equivalent FITS BITPIX code.
export function bitpixFromSampleFormat(sampleFormat: XisfSampleFormat): Bitpix {
	switch (sampleFormat) {
		case 'UInt8':
			return 8
		case 'UInt16':
			return 16
		case 'UInt32':
			return 32
		case 'UInt64':
			return 64
		case 'Float32':
			return -32
		case 'Float64':
			return -64
		default:
			throw new Error(`unsupported XISF sample format: ${sampleFormat}`)
	}
}

// Decompresses a buffer with the given codec (zstd or zlib), or undefined for unsupported codecs.
function decompress(input: ArrayBuffer | Buffer | NodeJS.TypedArray, format: XisfCompressionFormat) {
	if (format === 'zstd') return Bun.zstdDecompress(input)
	else if (format === 'zlib') return inflate(input)
	return undefined
}

// Reads an XISF image's pixel block into interleaved normalized or digital samples.
export class XisfImageReader {
	readonly #buffer?: Buffer
	readonly #compressed?: Buffer

	// Prepares to read `image`; an optional caller `buffer` is reused as scratch storage when alignment allows.
	constructor(
		readonly image: Pick<XisfImage, 'bitpix' | 'location' | 'compression' | 'byteOrder' | 'pixelStorage' | 'geometry'>,
		buffer?: Buffer,
	) {
		const { bitpix, location, compression, geometry } = image
		const expectedSize = xisfPixelBlockBytes(geometry, bitpix)
		const uncompressedSize = compression?.uncompressedSize ?? location.size
		if (expectedSize === undefined || uncompressedSize !== expectedSize) return

		const bufferSize = !compression && buffer === undefined ? xisfImageChunkSize(expectedSize, bitpix) : expectedSize
		const directShuffle = compression?.shuffled && compression.itemSize === bitpixInBytes(bitpix)
		this.#buffer = !compression || (compression.shuffled && !directShuffle) ? xisfBufferView(buffer, bufferSize, bitpix) : undefined
		this.#compressed = compression ? Buffer.allocUnsafe(location.size) : undefined
	}

	// Reads XISF samples into an interleaved buffer using the requested sample scale.
	async read(source: Source & Seekable, output: ImageRawType, sampleScale: ImageSampleScale = 'normalized') {
		const { bitpix, pixelStorage, geometry, location, compression } = this.image
		const expectedSize = xisfPixelBlockBytes(geometry, bitpix)
		if (expectedSize === undefined) return false

		if (!compression) {
			if (location.size !== expectedSize || this.#buffer === undefined) return false
			return await this.#readUncompressed(source, output, sampleScale)
		}

		if (compression.uncompressedSize !== expectedSize) return false
		if (compression.format !== 'zstd' && compression.format !== 'zlib') return false

		const input = this.#compressed
		if (input === undefined) return false

		source.seek(location.offset)
		if ((await readUntil(source, input, location.size, 0)) !== location.size) return false
		let buffer = this.#buffer

		const decompressed = await decompress(input.subarray(0, location.size), compression.format)
		if (decompressed === undefined || decompressed.byteLength !== expectedSize) return false
		const pixelInBytes = bitpixInBytes(bitpix)

		if (compression.shuffled) {
			if (compression.itemSize <= 0) return false
			if (compression.itemSize === pixelInBytes) return readShuffledXisfSamples(decompressed, output, bitpix, this.image.byteOrder, pixelStorage, geometry, sampleScale)
			if (buffer === undefined) return false
			byteUnshuffle(decompressed, buffer, compression.itemSize)
		} else {
			buffer = decompressed
		}
		if (buffer === undefined) return false

		if (pixelInBytes > 1 && this.image.byteOrder === 'big') {
			if (pixelInBytes === 2) buffer.swap16()
			else if (pixelInBytes === 4) buffer.swap32()
			else if (pixelInBytes === 8) buffer.swap64()
		}

		const data = xisfDataView(buffer, bitpix)
		const { width, height, channels } = geometry
		const numberOfPixels = width * height
		const factor = bitpix > 0 && sampleScale === 'normalized' ? 1 / (2 ** (8 * pixelInBytes) - 1) : 1

		if (factor === 1 && (pixelStorage === 'Normal' || channels === 1)) {
			output.set(data.subarray(0, numberOfPixels * channels))
		} else if (pixelStorage === 'Planar') {
			for (let i = 0, p = 0; i < numberOfPixels; i++) {
				for (let c = 0, m = i; c < channels; c++, m += numberOfPixels) {
					output[p++] = data[m] * factor
				}
			}
		} else {
			const total = numberOfPixels * channels

			for (let i = 0; i < total; i++) {
				output[i] = data[i] * factor
			}
		}

		return true
	}

	// Reads an uncompressed pixel block through the bounded scratch buffer and converts each chunk directly
	// into its final interleaved output positions.
	async #readUncompressed(source: Source & Seekable, output: ImageRawType, sampleScale: ImageSampleScale) {
		const { bitpix, pixelStorage, geometry, location } = this.image
		const buffer = this.#buffer!
		const data = xisfDataView(buffer, bitpix)
		const pixelInBytes = bitpixInBytes(bitpix)
		const { width, height, channels } = geometry
		const numberOfPixels = width * height
		const factor = bitpix > 0 && sampleScale === 'normalized' ? 1 / (2 ** (8 * pixelInBytes) - 1) : 1
		if (numberOfPixels > 0 && data.length === 0) return false
		source.seek(location.offset)

		if (pixelStorage === 'Planar') {
			for (let channel = 0; channel < channels; channel++) {
				for (let startPixel = 0; startPixel < numberOfPixels;) {
					const count = Math.min(data.length, numberOfPixels - startPixel)
					const byteCount = count * pixelInBytes
					const chunk = byteCount === buffer.length ? buffer : buffer.subarray(0, byteCount)

					if ((await readUntil(source, chunk, byteCount, 0)) !== byteCount) return false
					if (pixelInBytes > 1 && this.image.byteOrder === 'big') {
						if (pixelInBytes === 2) chunk.swap16()
						else if (pixelInBytes === 4) chunk.swap32()
						else if (pixelInBytes === 8) chunk.swap64()
					}

					if (factor === 1 && channels === 1) output.set(data.subarray(0, count), startPixel)
					else {
						let target = startPixel * channels + channel
						for (let i = 0; i < count; i++, target += channels) output[target] = data[i] * factor
					}
					startPixel += count
				}
			}
		} else {
			const total = numberOfPixels * channels

			for (let start = 0; start < total;) {
				const count = Math.min(data.length, total - start)
				const byteCount = count * pixelInBytes
				const chunk = byteCount === buffer.length ? buffer : buffer.subarray(0, byteCount)

				if ((await readUntil(source, chunk, byteCount, 0)) !== byteCount) return false
				if (pixelInBytes > 1 && this.image.byteOrder === 'big') {
					if (pixelInBytes === 2) chunk.swap16()
					else if (pixelInBytes === 4) chunk.swap32()
					else if (pixelInBytes === 8) chunk.swap64()
				}

				if (factor === 1) output.set(data.subarray(0, count), start)
				else for (let i = 0; i < count; i++) output[start + i] = data[i] * factor
				start += count
			}
		}

		return true
	}
}

// Encodes a channel-interleaved image into an XISF data block: lays it out per the pixel-storage model,
// maps floats to the integer range, swaps byte order, and optionally byte-shuffles and compresses it.
export class XisfImageWriter {
	readonly #buffer?: Buffer
	readonly #shuffled?: Buffer
	readonly #data?: XisfDataArray

	// Prepares to encode an image of the given format; an optional caller `buffer` is reused when aligned.
	constructor(
		readonly xisf: Pick<XisfImage, 'byteOrder' | 'bitpix' | 'geometry' | 'pixelStorage' | 'compression'>,
		readonly compression: XisfWriteFormat['compression'] = xisf.compression,
		buffer?: Buffer,
	) {
		const { bitpix, geometry } = xisf
		const { width, height, channels } = geometry
		const pixelInBytes = bitpixInBytes(bitpix)
		const size = width * height * channels * pixelInBytes
		const shuffled = compression !== false && compression !== undefined && compression.shuffled && pixelInBytes > 1
		this.#buffer = shuffled ? undefined : xisfBufferView(buffer, size, bitpix)
		this.#data = this.#buffer ? xisfDataView(this.#buffer, bitpix) : undefined
		this.#shuffled = shuffled ? xisfBufferView(buffer, size, 8) : undefined
	}

	// Encodes XISF-format image from RGB-interleaved array into a block buffer. With `normalization`, its
	// min-max rescale is undone on the fly (sample * range + minimum) without modifying or copying `input`.
	async encode(input: ImageRawType, normalization?: ImageNormalization): Promise<XisfEncodedBlock> {
		const { bitpix, geometry, byteOrder, pixelStorage } = this.xisf
		const { width, height, channels } = geometry
		const pixelInBytes = bitpixInBytes(bitpix)
		const numberOfPixels = width * height
		const total = numberOfPixels * channels

		if (this.#shuffled) {
			const compression = this.compression
			if (!compression || (compression.format !== 'zstd' && compression.format !== 'zlib')) {
				throw new Error(`unsupported XISF compression format: ${compression && compression.format}`)
			}

			writeShuffledXisfSamples(input, this.#shuffled, bitpix, byteOrder, pixelStorage, geometry, normalization)
			const compressed = await compress(this.#shuffled, compression)

			return {
				data: compressed!,
				compression: {
					format: compression.format,
					shuffled: true,
					uncompressedSize: this.#shuffled.byteLength,
					itemSize: pixelInBytes,
				},
			}
		}

		const max = INTEGER_XISF_MAX[bitpix]
		const [multiplier, offset] = xisfWriteScaling(bitpix, normalization)
		const identity = max === undefined && multiplier === 1 && offset === 0
		const data = this.#data!

		if (identity && (pixelStorage === 'Normal' || channels === 1)) {
			data.set(input.subarray(0, total))
		} else if (pixelStorage === 'Planar') {
			for (let c = 0, p = 0; c < channels; c++) {
				for (let i = 0, m = c; i < numberOfPixels; i++, m += channels) {
					data[p++] = identity ? input[m] : max === undefined ? input[m] * multiplier + offset : quantizeXisfIntegerSample(input[m] * multiplier + offset, max)
				}
			}
		} else if (max === undefined) {
			for (let i = 0; i < total; i++) data[i] = input[i] * multiplier + offset
		} else {
			for (let i = 0; i < total; i++) {
				data[i] = quantizeXisfIntegerSample(input[i] * multiplier + offset, max)
			}
		}

		// little-endian to big-endian
		if (byteOrder === 'big') {
			if (pixelInBytes === 2) this.#buffer!.swap16()
			else if (pixelInBytes === 4) this.#buffer!.swap32()
			else if (pixelInBytes === 8) this.#buffer!.swap64()
		}

		if (!this.compression) return { data: this.#buffer! }
		if (this.compression.format !== 'zstd' && this.compression.format !== 'zlib') throw new Error(`unsupported XISF compression format: ${this.compression.format}`)

		const compressed = await compress(this.#buffer!, this.compression)

		return {
			data: compressed!,
			compression: {
				format: this.compression.format,
				shuffled: false,
				uncompressedSize: this.#buffer!.byteLength,
				itemSize: 0,
			},
		}
	}

	// Writes XISF-format image from RGB-interleaved array into sink, undoing `normalization` as in encode.
	async write(input: ImageRawType, sink: Sink, normalization?: ImageNormalization) {
		const encoded = await this.encode(input, normalization)
		return await writeFully(sink, encoded.data)
	}
}

// For data blocks structured as contiguous sequences of 16-bit or larger integer
// or floating point numbers, a reversible byte shuffling routine can greatly improve
// compression ratios by increasing data locality, i.e. by redistributing the
// sequence such that similar byte values tend to be placed close together.

// Reversibly reorders the bytes of fixed-size items so the i-th byte of every item is grouped together,
// improving compression locality. `itemSize` is bytes per sample; trailing bytes that do not fill a full
// item are copied verbatim. Writes into `output` (must be at least input length).
export function byteShuffle(input: Int8Array | Uint8Array | Buffer, output: Int8Array | Uint8Array | Buffer, itemSize: number) {
	const inputSize = input.byteLength
	if (!Number.isInteger(itemSize) || !(itemSize > 0)) throw new Error('invalid byte shuffle item size')
	if (output.byteLength < inputSize) throw new Error('byte shuffle output is too small')
	const numberOfItems = Math.trunc(inputSize / itemSize)
	const copyLength = inputSize % itemSize

	if (itemSize === 1) {
		output.set(input.subarray(0, inputSize))
		return
	} else if (itemSize === 2) {
		for (let i = 0; i < numberOfItems; i++) {
			const source = i * 2
			output[i] = input[source]
			output[numberOfItems + i] = input[source + 1]
		}
	} else if (itemSize === 4) {
		const plane2 = numberOfItems * 2
		const plane3 = numberOfItems * 3

		for (let i = 0; i < numberOfItems; i++) {
			const source = i * 4
			output[i] = input[source]
			output[numberOfItems + i] = input[source + 1]
			output[plane2 + i] = input[source + 2]
			output[plane3 + i] = input[source + 3]
		}
	} else if (itemSize === 8) {
		const plane2 = numberOfItems * 2
		const plane3 = numberOfItems * 3
		const plane4 = numberOfItems * 4
		const plane5 = numberOfItems * 5
		const plane6 = numberOfItems * 6
		const plane7 = numberOfItems * 7

		for (let i = 0; i < numberOfItems; i++) {
			const source = i * 8
			output[i] = input[source]
			output[numberOfItems + i] = input[source + 1]
			output[plane2 + i] = input[source + 2]
			output[plane3 + i] = input[source + 3]
			output[plane4 + i] = input[source + 4]
			output[plane5 + i] = input[source + 5]
			output[plane6 + i] = input[source + 6]
			output[plane7 + i] = input[source + 7]
		}
	} else {
		let target = 0

		for (let j = 0; j < itemSize; j++) {
			let source = j

			for (let i = 0; i < numberOfItems; i++) {
				output[target++] = input[source]
				source += itemSize
			}
		}
	}

	if (copyLength > 0) output.set(input.subarray(numberOfItems * itemSize, inputSize), numberOfItems * itemSize)
}

// Inverse of byteShuffle: restores the original interleaved byte layout of fixed-size items.
export function byteUnshuffle(input: Int8Array | Uint8Array | Buffer, output: Int8Array | Uint8Array | Buffer, itemSize: number) {
	const inputSize = input.byteLength
	if (!Number.isInteger(itemSize) || !(itemSize > 0)) throw new Error('invalid byte shuffle item size')
	if (output.byteLength < inputSize) throw new Error('byte shuffle output is too small')
	const numberOfItems = Math.trunc(inputSize / itemSize)
	const copyLength = inputSize % itemSize

	if (itemSize === 1) {
		output.set(input.subarray(0, inputSize))
		return
	} else if (itemSize === 2) {
		for (let i = 0; i < numberOfItems; i++) {
			const target = i * 2
			output[target] = input[i]
			output[target + 1] = input[numberOfItems + i]
		}
	} else if (itemSize === 4) {
		const plane2 = numberOfItems * 2
		const plane3 = numberOfItems * 3

		for (let i = 0; i < numberOfItems; i++) {
			const target = i * 4
			output[target] = input[i]
			output[target + 1] = input[numberOfItems + i]
			output[target + 2] = input[plane2 + i]
			output[target + 3] = input[plane3 + i]
		}
	} else if (itemSize === 8) {
		const plane2 = numberOfItems * 2
		const plane3 = numberOfItems * 3
		const plane4 = numberOfItems * 4
		const plane5 = numberOfItems * 5
		const plane6 = numberOfItems * 6
		const plane7 = numberOfItems * 7

		for (let i = 0; i < numberOfItems; i++) {
			const target = i * 8
			output[target] = input[i]
			output[target + 1] = input[numberOfItems + i]
			output[target + 2] = input[plane2 + i]
			output[target + 3] = input[plane3 + i]
			output[target + 4] = input[plane4 + i]
			output[target + 5] = input[plane5 + i]
			output[target + 6] = input[plane6 + i]
			output[target + 7] = input[plane7 + i]
		}
	} else {
		let source = 0

		for (let j = 0; j < itemSize; j++) {
			let target = j

			for (let i = 0; i < numberOfItems; i++) {
				output[target] = input[source++]
				target += itemSize
			}
		}
	}

	if (copyLength > 0) output.set(input.subarray(numberOfItems * itemSize, inputSize), numberOfItems * itemSize)
}
