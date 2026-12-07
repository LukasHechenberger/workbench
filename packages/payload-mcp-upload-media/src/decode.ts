import path from 'node:path';
import { fileTypeFromBuffer, supportedMimeTypes as detectableMimeTypes } from 'file-type';

/** The MIME types the tools take by default: the common web image formats */
export const defaultMimeTypes = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;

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

/** How to make a file smaller, for messages */
export const shrinkHint = (mimeType: string) =>
  mimeType.startsWith('image/')
    ? 'Shrink the file first, e.g. scale it down or save it as WebP or JPEG at a lower quality.'
    : 'Shrink the file first, e.g. compress it or lower its resolution or bitrate.';

/** A MIME type, or a pattern such as `video/*` or `*\/*` */
const mimeTypePattern = /^([\w!#$&+.^-]+|\*)\/([\w!#$&+.^-]+|\*)$/;

/** Whether a value is a MIME type, or with `wildcards`, a pattern such as `video/*` */
export const isMimeType = (value: string, { wildcards = false } = {}) => {
  const match = mimeTypePattern.exec(value);
  if (!match) return false;
  return wildcards ? match[1] !== '*' || match[2] === '*' : !value.includes('*');
};

/** Other names of a format than the one `file-type` detects, e.g. `image/jpg` */
const aliases: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'video/x-m4v': 'video/mp4',
  'video/x-matroska': 'video/matroska',
  'video/avi': 'video/vnd.avi',
  'video/x-msvideo': 'video/vnd.avi',
  'audio/mp3': 'audio/mpeg',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/opus': 'audio/ogg',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/x-flac': 'audio/flac',
  'audio/x-aiff': 'audio/aiff',
};

/** A MIME type without parameters, in lower case, under the name `file-type` detects */
export const canonicalMimeType = (mimeType: string) => {
  const essence = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return aliases[essence] ?? essence;
};

const detectable = new Set([...detectableMimeTypes].map(canonicalMimeType));

/**
 * Formats that can run scripts when a browser opens them from the app's domain (stored XSS). A
 * pattern such as `image/*` or `*\/*` doesn't match them: they are accepted only when listed.
 */
export const scriptableMimeTypes: readonly string[] = [
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
];

/**
 * Whether a MIME type is one of the accepted ones, which may be patterns such as `video/*`.
 * Patterns don't match `scriptableMimeTypes`.
 */
export function matchesMimeType(mimeType: string, accepted: readonly string[]) {
  const canonical = canonicalMimeType(mimeType);
  const [type] = canonical.split('/');
  const scriptable = scriptableMimeTypes.includes(canonical);
  return accepted.some((pattern) => {
    const [patternType, patternSubtype] = pattern.toLowerCase().split('/');
    if (patternType === '*') return !scriptable;
    if (patternSubtype === '*') return !scriptable && patternType === type;
    return canonicalMimeType(pattern) === canonical;
  });
}

/**
 * Checks that a file's content is of the claimed MIME type, detected from its first bytes, so an
 * HTML file or a JPEG can't be uploaded as `image/png`. A format without a signature that can be
 * detected, such as SVG, CSV or plain text, is taken only if the bytes aren't a format that can be
 * detected. Throws an `UploadMediaError`.
 */
export async function checkFileContent(bytes: Uint8Array, mimeType: string) {
  const claimed = canonicalMimeType(mimeType);
  const detected = await fileTypeFromBuffer(bytes);
  const detectedMimeType = detected && canonicalMimeType(detected.mime);

  if (detectable.has(claimed)) {
    if (!detectedMimeType) {
      throw new UploadMediaError(
        `The file's content isn't ${mimeType}: its format wasn't recognized. Upload the actual ` +
          `file, not a link, a page or a preview of it.`,
      );
    }
    if (detectedMimeType !== claimed) {
      throw new UploadMediaError(
        `The file is ${detected.mime}, not ${mimeType}. Send its actual MIME type.`,
      );
    }
    return;
  }

  // An XML-based format (`image/svg+xml`) is detected as XML when it has an XML declaration
  const isXml = claimed.endsWith('+xml') || claimed.endsWith('/xml');
  if (detected && !(isXml && detectedMimeType === 'application/xml')) {
    throw new UploadMediaError(
      `The file is ${detected.mime}, not ${mimeType}. Send its actual MIME type.`,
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

/** Checks a claimed MIME type against the accepted ones (or patterns). Throws an `UploadMediaError`. */
export function checkMimeType(mimeType: string, mimeTypes: readonly string[]) {
  if (!isMimeType(canonicalMimeType(mimeType)) || !matchesMimeType(mimeType, mimeTypes)) {
    throw new UploadMediaError(
      `Unsupported MIME type "${mimeType}". Upload one of: ${mimeTypes.join(', ')}.`,
    );
  }
}

/** A file to check, e.g. in a `checkContent` option */
export type UploadedFile = { data: Buffer; filename: string; mimeType: string };

/**
 * An additional check of an uploaded file's content, after the built-in one (the format detected
 * from the bytes). Throw an `UploadMediaError` with a message for the agent to refuse the file.
 */
export type ContentCheck = (file: UploadedFile) => void | Promise<void>;

/** Runs the built-in check of a file's content, then `checkContent` */
export async function checkContent(file: UploadedFile, check?: ContentCheck) {
  await checkFileContent(file.data, file.mimeType);
  await check?.(file);
}

/** The limits `decodeUpload` checks */
export type DecodeUploadOptions = {
  /** The accepted MIME types, or patterns such as `video/*`. Default: `defaultMimeTypes` */
  mimeTypes?: readonly string[];
  /** The largest accepted file, in bytes (before base64). Default: `defaultMaxBytes` (3 MB) */
  maxBytes?: number;
  /** An additional check of the file's content */
  checkContent?: ContentCheck;
};

/** A decoded file, in the shape of the `file` option of Payload's `create` */
export type DecodedUpload = { data: Buffer; mimetype: string; name: string; size: number };

/**
 * Checks and decodes an uploaded file: base64 (or a data URL) of a file of an accepted MIME type,
 * at most `maxBytes`, whose content matches its MIME type. Keeps only the base name of
 * `filename`. Throws an `UploadMediaError` otherwise.
 */
export async function decodeUpload(
  { data, filename, mimeType }: { data: string; filename: string; mimeType: string },
  {
    mimeTypes = defaultMimeTypes,
    maxBytes = defaultMaxBytes,
    checkContent: check,
  }: DecodeUploadOptions = {},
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
      `The file is ${megabytes(size)}, but at most ${megabytes(maxBytes)} fit into a request. ${shrinkHint(mimeType)}`,
    );
  }

  const bytes = Buffer.from(base64, 'base64');
  if (bytes.byteLength === 0) throw new UploadMediaError('`data` is empty.');

  const name = checkFilename(filename);
  await checkContent({ data: bytes, filename: name, mimeType }, check);

  // Stored under its standard name, e.g. `image/jpeg` for `image/jpg`
  return { data: bytes, mimetype: canonicalMimeType(mimeType), name, size: bytes.byteLength };
}
