"use client";

/**
 * AUDIO DEVICES — which microphone records and which speaker or headset plays.
 *
 * Device ids belong to one browser profile on one machine (Chrome and the
 * desktop app see different ids for the same headset), so the choice lives in
 * localStorage, not in the server settings record. Everything that captures
 * or plays audio goes through the two helpers below:
 *
 *   openMicrophone(extra)    getUserMedia with the chosen input
 *   routeToSpeaker(audio)    setSinkId on an <audio> element
 *
 * A device that is no longer plugged in silently falls back to the system
 * default, so a missing headset never breaks recording.
 */

import { useCallback, useEffect, useState } from "react";

const INPUT_KEY = "lh.audio.input";
const OUTPUT_KEY = "lh.audio.output";
const CHANGE_EVENT = "lh:audio-devices-changed";

function read(key: string): string {
	try {
		return window.localStorage.getItem(key) ?? "";
	} catch {
		return "";
	}
}

function write(key: string, value: string) {
	try {
		if (value) window.localStorage.setItem(key, value);
		else window.localStorage.removeItem(key);
	} catch {
		/* private window: the choice holds for this page only */
	}
	window.dispatchEvent(new Event(CHANGE_EVENT));
}

export const preferredInput = () => read(INPUT_KEY);
export const preferredOutput = () => read(OUTPUT_KEY);
export const setPreferredInput = (deviceId: string) => write(INPUT_KEY, deviceId);
export const setPreferredOutput = (deviceId: string) => write(OUTPUT_KEY, deviceId);

/** Can this browser send audio to a chosen output? (Chrome and Electron can.) */
export function canChooseOutput(): boolean {
	return typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
}

/** getUserMedia on the chosen microphone; the system default if it is gone. */
export async function openMicrophone(extra: MediaTrackConstraints = {}): Promise<MediaStream> {
	const constraints = { channelCount: 1, echoCancellation: true, noiseSuppression: true, ...extra };
	const deviceId = preferredInput();
	if (deviceId) {
		try {
			return await navigator.mediaDevices.getUserMedia({ audio: { ...constraints, deviceId: { exact: deviceId } } });
		} catch (cause) {
			const name = (cause as { name?: string }).name;
			// Unplugged or renamed device: use the default. Permission errors still surface.
			if (name !== "OverconstrainedError" && name !== "NotFoundError") throw cause;
		}
	}
	return navigator.mediaDevices.getUserMedia({ audio: constraints });
}

/** Send this element's sound to the chosen output; the default if that fails. */
export async function routeToSpeaker(audio: HTMLMediaElement): Promise<void> {
	const deviceId = preferredOutput();
	if (!deviceId || !canChooseOutput()) return;
	try {
		await (audio as HTMLMediaElement & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
	} catch {
		/* unplugged headset: play on the default output */
	}
}

export interface AudioDeviceList {
	inputs: MediaDeviceInfo[];
	outputs: MediaDeviceInfo[];
	/** Browsers hide device names until the microphone has been allowed once. */
	labelled: boolean;
	input: string;
	output: string;
	setInput: (deviceId: string) => void;
	setOutput: (deviceId: string) => void;
	/** Ask for the microphone once so the device names become visible. */
	reveal: () => Promise<void>;
	error: string | null;
}

export function useAudioDevices(): AudioDeviceList {
	const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
	const [input, setInput] = useState("");
	const [output, setOutput] = useState("");
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		setInput(preferredInput());
		setOutput(preferredOutput());
		if (!navigator.mediaDevices?.enumerateDevices) return;
		try {
			setDevices(await navigator.mediaDevices.enumerateDevices());
			setError(null);
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		}
	}, []);

	useEffect(() => {
		void refresh();
		navigator.mediaDevices?.addEventListener?.("devicechange", refresh);
		window.addEventListener(CHANGE_EVENT, refresh);
		return () => {
			navigator.mediaDevices?.removeEventListener?.("devicechange", refresh);
			window.removeEventListener(CHANGE_EVENT, refresh);
		};
	}, [refresh]);

	const reveal = useCallback(async () => {
		setError(null);
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			stream.getTracks().forEach((track) => track.stop());
			await refresh();
		} catch (cause) {
			setError((cause as { name?: string }).name ?? "Error");
		}
	}, [refresh]);

	// "default" and "communications" are Windows aliases of real devices; listing
	// them twice confuses more than it helps, and the empty choice already means default.
	const real = devices.filter((device) => device.deviceId && device.deviceId !== "default" && device.deviceId !== "communications");
	return {
		inputs: real.filter((device) => device.kind === "audioinput"),
		outputs: real.filter((device) => device.kind === "audiooutput"),
		labelled: devices.some((device) => device.label),
		input,
		output,
		setInput: setPreferredInput,
		setOutput: setPreferredOutput,
		reveal,
		error,
	};
}
