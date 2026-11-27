import { VoiceError } from "./voice-capability.ts";

interface Box { type: string; body: number; end: number }
const invalid = () => new VoiceError("invalid_audio", "MP4/M4A 容器结构无效。", 415);

/** Walk only box headers in bounded, already size-checked uploads, never mdat. */
function boxes(bytes: Buffer, start: number, end: number): Box[] {
	const result: Box[] = [];
	while (start < end) {
		if (end - start < 8) throw invalid();
		let size = bytes.readUInt32BE(start), header = 8;
		if (size === 1) {
			if (end - start < 16) throw invalid();
			const extended = bytes.readBigUInt64BE(start + 8);
			if (extended > BigInt(end - start)) throw invalid();
			size = Number(extended); header = 16;
		} else if (size === 0) size = end - start;
		if (size < header || size > end - start) throw invalid();
		result.push({ type: bytes.toString("ascii", start + 4, start + 8), body: start + header, end: start + size });
		start += size;
	}
	return result;
}

/** Only self-contained AAC/ALAC tracks may use the seekable MOV input path. */
export function movAudioDecoder(bytes: Buffer): "aac" | "alac" {
	const children = (box: Box) => boxes(bytes, box.body, box.end);
	const child = (box: Box, type: string) => children(box).find(b => b.type === type);
	const moov = boxes(bytes, 0, bytes.length).find(b => b.type === "moov");
	if (!moov) throw invalid();
	const codecs = new Set<"aac" | "alac">();
	for (const track of children(moov).filter(b => b.type === "trak")) {
		const mdia = child(track, "mdia"), minf = mdia && child(mdia, "minf");
		if (!mdia || !minf) throw invalid();
		const dinf = child(minf, "dinf"), dref = dinf && child(dinf, "dref");
		if (!dref || dref.end - dref.body < 8) throw invalid();
		const references = boxes(bytes, dref.body + 8, dref.end);
		if (!references.length || references.length !== bytes.readUInt32BE(dref.body + 4)) throw invalid();
		// Reject external references before ffmpeg, including otherwise playable
		// files containing an external dref alongside their local media payload.
		if (references.some(ref => ref.type !== "url " || ref.end - ref.body !== 4 || bytes.readUInt32BE(ref.body) !== 1)) {
			throw new VoiceError("external_reference", "音频包含外部媒体引用，请导出为独立的 MP4/M4A 文件。", 415);
		}
		const handler = child(mdia, "hdlr");
		if (!handler || handler.end - handler.body < 12) throw invalid();
		if (bytes.toString("ascii", handler.body + 8, handler.body + 12) !== "soun") throw new VoiceError("non_audio_track", "请上传仅含音频轨道的 MP4/M4A 文件。", 415);
		const stbl = child(minf, "stbl"), stsd = stbl && child(stbl, "stsd");
		if (!stsd || stsd.end - stsd.body < 8) throw invalid();
		const descriptions = boxes(bytes, stsd.body + 8, stsd.end);
		if (!descriptions.length || descriptions.length !== bytes.readUInt32BE(stsd.body + 4)) throw invalid();
		for (const entry of descriptions) {
			if (entry.end - entry.body < 8) throw invalid();
			const reference = bytes.readUInt16BE(entry.body + 6);
			if (reference < 1 || reference > references.length) throw invalid();
			if (entry.type === "mp4a") codecs.add("aac");
			else if (entry.type === "alac") codecs.add("alac");
			else throw new VoiceError("unsupported_codec", "MP4/M4A 仅支持 AAC 或 ALAC 音频。", 415);
		}
	}
	if (codecs.size !== 1) throw new VoiceError("unsupported_codec", "MP4/M4A 需要使用同一种 AAC 或 ALAC 音频编码。", 415);
	return [...codecs][0]!;
}
