import path from 'node:path';
import { del, get, issueSignedToken, presignUrl } from '@vercel/blob';
import { canonicalMimeType, UploadMediaError } from './decode';
import { errorMessage } from './document';
import type { UploadStorage } from './storage';

/** Options of `vercelBlobStorage` */
export type VercelBlobStorageOptions = {
  /** The store's read-write token. Default: `process.env.BLOB_READ_WRITE_TOKEN` */
  token?: string;
  /** The store's access: `'public'` or `'private'`. Default: `'public'` */
  access?: 'public' | 'private';
  /** The folder of the staged files in the store. Default: `'mcp-uploads/'` */
  prefix?: string;
  /**
   * The largest file, in bytes. Default: 20 MB. `completeMediaUpload` holds the whole file in the
   * function's memory while it creates the document, so keep it well below the function's memory.
   */
  maxBytes?: number;
};

/** The file extension of common MIME types, so the staged file is served with its type */
const extensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/zip': 'zip',
};

/** The staged file's extension: by its MIME type, else its name's, else `bin` */
function extensionOf(upload: { filename: string; mimeType: string }) {
  const known = extensions[canonicalMimeType(upload.mimeType)];
  if (known) return known;
  const fromName = path.extname(upload.filename).slice(1).toLowerCase();
  return /^[\da-z]{1,10}$/.test(fromName) ? fromName : 'bin';
}

const pathnameOf = (state: Record<string, unknown>) =>
  typeof state.pathname === 'string' ? state.pathname : undefined;

/**
 * Stages the files of the two-step upload in Vercel Blob: the agent uploads straight to the store
 * with a presigned `PUT` URL ([Vercel Signed URLs](https://vercel.com/docs/vercel-blob/vercel-signed-urls))
 * that is bound to the path, the maximum size, the MIME type and the expiry, so the 4.5 MB request
 * body limit of Vercel Functions doesn't apply. `completeMediaUpload` downloads the staged file,
 * creates the document through the collection's upload path, and deletes the staged file.
 *
 * Without a token (e.g. locally), the two-step upload falls back to the default route.
 */
export function vercelBlobStorage(options: VercelBlobStorageOptions = {}) {
  const { access = 'public', prefix = 'mcp-uploads/', maxBytes = 20 * 1024 * 1024 } = options;
  const token = () => options.token ?? process.env.BLOB_READ_WRITE_TOKEN;
  const readWriteToken = () => {
    const value = token();
    if (!value) throw new Error('vercelBlobStorage: no `token` and no BLOB_READ_WRITE_TOKEN.');
    return value;
  };

  return {
    name: 'vercel-blob',
    maxBytes,
    available: () => Boolean(token()),
    prepare: async ({ upload }) => {
      const pathname = `${prefix}${upload.id}.${extensionOf(upload)}`;
      // No `allowedContentTypes`: Blob compares them with the type it derives from the path's
      // extension, which can differ from the claimed type (e.g. `image/jpg`). The content is
      // checked on completion anyway, from its bytes.
      const constraints = {
        pathname,
        validUntil: upload.expiresAt,
        maximumSizeInBytes: upload.size,
      };
      const signedToken = await issueSignedToken({
        ...constraints,
        operations: ['put'],
        token: readWriteToken(),
      });
      const { presignedUrl } = await presignUrl(signedToken, {
        ...constraints,
        operation: 'put',
        access,
        addRandomSuffix: false,
        allowOverwrite: false,
      });

      return {
        target: { url: presignedUrl, method: 'PUT', headers: { 'content-type': upload.mimeType } },
        state: { pathname },
      };
    },
    read: async ({ state }) => {
      const pathname = pathnameOf(state);
      if (!pathname) return undefined;

      // The presigned URL caps the size at the announced one. `get` answers `null` for a file
      // that isn't there; other errors (token, network) must not read as "not uploaded yet".
      const result = await get(pathname, {
        access,
        token: readWriteToken(),
        useCache: false,
      }).catch((error: unknown) => {
        throw new UploadMediaError(
          `Reading the uploaded file from Vercel Blob failed: ${errorMessage(error)}. Call ` +
            'the completion tool again later; the file is kept until the upload expires.',
          { cause: error },
        );
      });
      if (result?.statusCode !== 200) return undefined;

      return Buffer.from(await new Response(result.stream).arrayBuffer());
    },
    remove: async ({ state }) => {
      const pathname = pathnameOf(state);
      if (pathname) await del(pathname, { token: readWriteToken() }).catch(() => undefined);
    },
  } satisfies UploadStorage;
}
