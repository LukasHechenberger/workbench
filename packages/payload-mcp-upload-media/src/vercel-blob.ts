import { del, get } from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';
import type { UploadStorage } from './storage';

/** Options of `vercelBlobStorage` */
export type VercelBlobStorageOptions = {
  /** The store's read-write token. Default: `process.env.BLOB_READ_WRITE_TOKEN` */
  token?: string;
  /** The store's access, as for `put`. Default: `'public'` */
  access?: 'public' | 'private';
  /** The folder of the staged files in the store. Default: `'mcp-uploads/'` */
  prefix?: string;
  /** The largest file, in bytes. Default: 20 MB */
  maxBytes?: number;
  /** The Blob API version the upload request names. Default: `'12'` (`@vercel/blob` 2) */
  apiVersion?: string;
};

const pathnameOf = (state: Record<string, unknown>) =>
  typeof state.pathname === 'string' ? state.pathname : undefined;

/** The URL of Vercel Blob's upload API, which `put` from `@vercel/blob` uses */
const blobApiUrl = 'https://vercel.com/api/blob/';

/**
 * Stages the files of the two-step upload in Vercel Blob: the agent uploads straight to the store
 * with a client token that is bound to the path, the size and the MIME type, so the 4.5 MB request
 * body limit of Vercel Functions doesn't apply. `completeMediaUpload` downloads the staged file,
 * creates the document through the collection's upload path, and deletes the staged file.
 *
 * Without a token (e.g. locally), the two-step upload falls back to the default route.
 */
export function vercelBlobStorage(options: VercelBlobStorageOptions = {}) {
  const {
    access = 'public',
    prefix = 'mcp-uploads/',
    maxBytes = 20 * 1024 * 1024,
    apiVersion = '12',
  } = options;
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
      const pathname = `${prefix}${upload.id}`;
      const clientToken = await generateClientTokenFromReadWriteToken({
        token: readWriteToken(),
        pathname,
        maximumSizeInBytes: upload.size,
        allowedContentTypes: [upload.mimeType],
        validUntil: upload.expiresAt,
        addRandomSuffix: false,
      });

      return {
        target: {
          url: `${blobApiUrl}?${new URLSearchParams({ pathname }).toString()}`,
          method: 'PUT',
          headers: {
            authorization: `Bearer ${clientToken}`,
            'x-api-version': apiVersion,
            'x-vercel-blob-access': access,
            'x-content-type': upload.mimeType,
            'x-add-random-suffix': '0',
          },
        },
        state: { pathname },
      };
    },
    read: async ({ state }) => {
      const pathname = pathnameOf(state);
      if (!pathname) return undefined;

      // The client token caps the size at the announced one, so this stays small
      const result = await get(pathname, {
        access,
        token: readWriteToken(),
        useCache: false,
      }).catch(() => null);
      if (result?.statusCode !== 200) return undefined;

      return Buffer.from(await new Response(result.stream).arrayBuffer());
    },
    remove: async ({ state }) => {
      const pathname = pathnameOf(state);
      if (pathname) await del(pathname, { token: readWriteToken() }).catch(() => undefined);
    },
  } satisfies UploadStorage;
}
