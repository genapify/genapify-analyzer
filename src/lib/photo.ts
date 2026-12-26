// A picture from disk, cut to a square and small enough to keep with an account.

import { api } from './ipc';

/** The kind of picture the bytes are, by their first bytes. */
function imageType(bytes: Uint8Array): string | null {
  const starts = (offset: number, ...signature: number[]) => signature.every((byte, i) => bytes[offset + i] === byte);
  if (starts(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  // A WebP file is a RIFF container whose form is spelled out at the start of the data.
  if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** Reads the picture at `path` and returns its middle square as a data URL. */
export async function squarePhoto(path: string, size = 192): Promise<string> {
  const bytes = new Uint8Array(await api.readImage(path));
  const type = imageType(bytes);
  if (!type) throw new Error('That file is not a picture Analyzer can use.');
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Analyzer cannot draw that picture.');
    context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}
