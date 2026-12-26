// A picture from disk, cut to a square.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from './ipc';
import { squarePhoto } from './photo';

vi.mock('./ipc', () => ({ api: { readImage: vi.fn() } }));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const TEXT = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]);

/** Stands in for a picture the browser can decode. */
class FakeImage {
  static broken = false;
  naturalWidth = 320;
  naturalHeight = 200;
  src = '';
  async decode(): Promise<void> {
    if (FakeImage.broken) throw new Error('The image could not be decoded.');
  }
}

const drawImage = vi.fn();
const context = { drawImage } as unknown as CanvasRenderingContext2D;

beforeEach(() => {
  FakeImage.broken = false;
  vi.stubGlobal('Image', FakeImage);
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:picture'), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,RESULT');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a profile photo', () => {
  it('is the middle square of the picture, at the size asked for', async () => {
    vi.mocked(api.readImage).mockResolvedValue(PNG.buffer);
    const canvas = document.createElement('canvas');
    const made = vi.spyOn(document, 'createElement').mockReturnValue(canvas);
    expect(await squarePhoto('/Users/ada/photo.png')).toBe('data:image/png;base64,RESULT');
    expect(api.readImage).toHaveBeenCalledWith('/Users/ada/photo.png');
    expect(canvas.width).toBe(192);
    expect(canvas.height).toBe(192);
    // 320 by 200 gives a square of 200, taken from the middle: 60 in from the left.
    expect(drawImage).toHaveBeenCalledWith(expect.any(FakeImage), 60, 0, 200, 200, 0, 0, 192, 192);
    made.mockRestore();
  });

  it('is taken at another size when one is asked for', async () => {
    vi.mocked(api.readImage).mockResolvedValue(PNG.buffer);
    const canvas = document.createElement('canvas');
    const made = vi.spyOn(document, 'createElement').mockReturnValue(canvas);
    await squarePhoto('/Users/ada/photo.png', 96);
    expect(canvas.width).toBe(96);
    expect(drawImage).toHaveBeenCalledWith(expect.any(FakeImage), 60, 0, 200, 200, 0, 0, 96, 96);
    made.mockRestore();
  });

  it('is told apart by its first bytes', async () => {
    for (const [bytes, type] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [GIF, 'image/gif'], [WEBP, 'image/webp']] as const) {
      vi.mocked(api.readImage).mockResolvedValue(bytes.buffer.slice(0));
      await squarePhoto('/Users/ada/photo');
      expect(URL.createObjectURL).toHaveBeenLastCalledWith(expect.objectContaining({ type }));
    }
  });

  it('is refused when the file is not a picture', async () => {
    vi.mocked(api.readImage).mockResolvedValue(TEXT.buffer);
    await expect(squarePhoto('/Users/ada/notes.txt')).rejects.toThrow('That file is not a picture Analyzer can use.');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('is refused when the picture cannot be decoded', async () => {
    vi.mocked(api.readImage).mockResolvedValue(PNG.buffer);
    FakeImage.broken = true;
    await expect(squarePhoto('/Users/ada/broken.png')).rejects.toThrow('The image could not be decoded.');
  });

  it('is refused when the picture cannot be drawn', async () => {
    vi.mocked(api.readImage).mockResolvedValue(PNG.buffer);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    await expect(squarePhoto('/Users/ada/photo.png')).rejects.toThrow('Analyzer cannot draw that picture.');
  });

  it('lets go of the copy it made for the browser', async () => {
    vi.mocked(api.readImage).mockResolvedValue(PNG.buffer);
    await squarePhoto('/Users/ada/photo.png');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:picture');
    vi.mocked(api.readImage).mockRejectedValue(new Error('cannot read /Users/ada/photo.png: No such file'));
    await expect(squarePhoto('/Users/ada/photo.png')).rejects.toThrow('cannot read /Users/ada/photo.png: No such file');
  });
});
