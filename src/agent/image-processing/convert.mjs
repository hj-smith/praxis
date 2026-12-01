// Ported from @earendil-works/pi-coding-agent 1.1.0, dist/utils/image-convert.js (MIT).
// Only inline-image conversion is retained; terminal/Kitty registration is not used.
import { applyExifOrientation } from "./exif-orientation.mjs";
import { loadPhoton } from "./photon.mjs";

export async function convertImageBytesToPng(bytes) {
    const photon = await loadPhoton();
    const rawImage = photon.PhotonImage.new_from_byteslice(bytes);
    let image = rawImage;
    try {
        image = applyExifOrientation(photon, rawImage, bytes);
        return new Uint8Array(image.get_bytes());
    } finally {
        if (image !== rawImage) image.free();
        rawImage.free();
    }
}
