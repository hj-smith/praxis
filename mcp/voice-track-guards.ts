import { VoiceError } from "./voice-capability.ts";

const invalid = () => new VoiceError("invalid_audio", "音频容器结构无效。", 415);
const nonAudio = () => new VoiceError("non_audio_track", "请上传仅含音频轨道的录音文件。", 415);

/** Walk EBML metadata, skipping media payload; unknown Segment sizes are legal. */
function* elements(bytes: Buffer, start: number, end: number): Generator<{ id: number; body: number; end: number }> {
	while (start < end) {
		const idWidth = Math.clz32(bytes[start] ?? 0) - 23;
		if (idWidth < 1 || idWidth > 4 || start + idWidth >= end) throw invalid();
		let id = 0;
		for (let i = 0; i < idWidth; i++) id = id * 256 + bytes[start + i]!;
		const sizeStart = start + idWidth, first = bytes[sizeStart]!, width = Math.clz32(first) - 23;
		if (width < 1 || width > 8 || sizeStart + width > end) throw invalid();
		const mask = (1 << (8 - width)) - 1;
		let size = BigInt(first & mask), unknown = (first & mask) === mask;
		for (let i = 1; i < width; i++) { const b = bytes[sizeStart + i]!; size = size * 256n + BigInt(b); unknown &&= b === 255; }
		const body = sizeStart + width;
		if (!unknown && size > BigInt(end - body)) throw invalid();
		const finish = unknown ? end : body + Number(size);
		yield { id, body, end: finish }; start = finish;
	}
}

export function assertAudioOnlyWebm(bytes: Buffer) {
	let tracks = 0;
	for (const segment of elements(bytes, 0, bytes.length)) {
		if (segment.id !== 0x18538067) continue;
		for (const entry of elements(bytes, segment.body, segment.end)) {
			if (entry.id !== 0x1654ae6b) continue;
			for (const track of elements(bytes, entry.body, entry.end)) {
				if (track.id !== 0xae) continue;
				tracks++;
				for (const property of elements(bytes, track.body, track.end)) {
					if (property.id === 0x86 && bytes.toString("ascii", property.body, property.end).startsWith("V_")) throw nonAudio();
					if (property.id === 0x83 && (property.end - property.body !== 1 || bytes[property.body] !== 2)) throw nonAudio();
				}
			}
		}
	}
	if (!tracks) throw invalid();
}

/** Ogg BOS identification packets must belong to the two supported audio codecs. */
export function assertAudioOnlyOgg(bytes: Buffer) {
	let streams = 0;
	for (let offset = 0; offset < bytes.length;) {
		if (bytes.length - offset < 27 || bytes.toString("ascii", offset, offset + 4) !== "OggS") throw invalid();
		const count = bytes[offset + 26]!, body = offset + 27 + count;
		if (body > bytes.length) throw invalid();
		let length = 0;
		for (let i = 0; i < count; i++) length += bytes[offset + 27 + i]!;
		if (body + length > bytes.length) throw invalid();
		if (bytes[offset + 5]! & 2) {
			streams++;
			if (!(bytes.toString("ascii", body, body + 8) === "OpusHead" || (bytes[body] === 1 && bytes.toString("ascii", body + 1, body + 7) === "vorbis"))) throw nonAudio();
		}
		offset = body + length;
	}
	if (!streams) throw invalid();
}
