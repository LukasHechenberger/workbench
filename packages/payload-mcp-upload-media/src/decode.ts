import path from 'node:path';
import sharp from 'sharp';

/** The image formats the tool can take, by their MIME type */
export const supportedMimeTypes = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;

/** A MIME type the tool can take */
export type SupportedMimeType = (typeof supportedMimeTypes)[number];

/**
 * The default upper limit of a file's size: the tool call is a JSON body with the file as base64,
 * which is 4/3 of the file's size, and Vercel rejects request bodies above 4.5 MB.
 */
export const defaultMaxBytes = 3 * 1024 * 1024;

/** An invalid upload or a failed write, explained so an agent can fix it */
export class UploadMediaError extends Error {
  override name = 'UploadMediaError';
}

/** A file size in megabytes, for messages */
export const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const shrinkHint =
  'Shrink the file first, e.g. scale it down or save it as WebP or JPEG at a lower quality.';

/** The MIME type of the format sharp detects, `undefined` for one the tool doesn't take */
async function detectMimeType(bytes: Buffer): Promise<SupportedMimeType | undefined> {
  const metadata = await sharp(bytes)
    .metadata()
    .catch(() => undefined);

  switch (metadata?.format) {
    case 'jpeg':
    case 'png':
    case 'webp':
    case 'gif': {
      return `image/${metadata.format}`;
    }
    // libvips reads AVIF with its HEIF loader
    case 'heif': {
      return metadata.compression === 'av1' ? 'image/avif' : undefined;
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Checks that a file's content is an image of the claimed MIME type, detected from its bytes (an
 * SVG or HTML file, or a JPEG, claimed as `image/png` is refused). Throws an `UploadMediaError`.
 */
export async function checkImageContent(bytes: Buffer, mimeType: string) {
  const detectedMimeType = await detectMimeType(bytes);
  if (!detectedMimeType) {
    throw new UploadMediaError(
      `The file isn't a readable image of a supported format (${supportedMimeTypes.join(', ')}).`,
    );
  }
  if (detectedMimeType !== mimeType) {
    throw new UploadMediaError(
      `The file is ${detectedMimeType}, not ${mimeType}. Send its actual MIME type.`,
    );
  }
}

/** The base name of an uploaded file's name. Throws an `UploadMediaError` if there is none. */
export function checkFilename(filename: string) {
  const name = path.basename(filename.trim());
  if (!name || name === '.' || name === '..') {
    throw new UploadMediaError('`filename` must be a file name, e.g. "photo.webp".');
  }
  return name;
}

/** Checks a claimed MIME type against the accepted ones. Throws an `UploadMediaError`. */
export function checkMimeType(mimeType: string, mimeTypes: readonly string[]) {
  if (!mimeTypes.includes(mimeType)) {
    throw new UploadMediaError(
      `Unsupported MIME type "${mimeType}". Upload one of: ${mimeTypes.join(', ')}.`,
    );
  }
}

/** The limits `decodeUpload` checks */
export type DecodeUploadOptions = {
  /** The accepted MIME types. Default: all of `supportedMimeTypes` */
  mimeTypes?: readonly SupportedMimeType[];
  /** The largest accepted file, in bytes (before base64). Default: `defaultMaxBytes` (3 MB) */
  maxBytes?: number;
};

/** A decoded file, in the shape of the `file` option of Payload's `create` */
export type DecodedUpload = { data: Buffer; mimetype: string; name: string; size: number };

/**
 * Checks and decodes an uploaded file: base64 (or a data URL) of an image of an accepted format,
 * at most `maxBytes`, whose content matches its MIME type. Keeps only the base name of
 * `filename`. Throws an `UploadMediaError` otherwise.
 */
export async function decodeUpload(
  { data, filename, mimeType }: { data: string; filename: string; mimeType: string },
  { mimeTypes = supportedMimeTypes, maxBytes = defaultMaxBytes }: DecodeUploadOptions = {},
): Promise<DecodedUpload> {
  checkMimeType(mimeType, mimeTypes);

  // A data URL works too
  const base64 = data.replace(/^data:[^,]*;base64,/, '').replaceAll(/\s/g, '');
  if (!/^[\d+/A-Za-z]*={0,2}$/.test(base64) || base64.length % 4 === 1) {
    throw new UploadMediaError('`data` must be the file encoded as base64.');
  }

  // Checked before decoding, so an oversized file isn't held in memory twice
  const size = Math.floor((base64.length * 3) / 4) - (/=+$/.exec(base64)?.[0].length ?? 0);
  if (size > maxBytes) {
    throw new UploadMediaError(
      `The file is ${megabytes(size)}, but at most ${megabytes(maxBytes)} fit into a request. ${shrinkHint}`,
    );
  }

  const bytes = Buffer.from(base64, 'base64');
  if (bytes.byteLength === 0) throw new UploadMediaError('`data` is empty.');

  await checkImageContent(bytes, mimeType);
  const name = checkFilename(filename);

  return { data: bytes, mimetype: mimeType, name, size: bytes.byteLength };
}
