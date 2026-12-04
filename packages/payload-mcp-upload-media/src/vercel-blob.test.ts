import { describe, expect, mock, test } from 'bun:test';
import * as blob from '@vercel/blob';
import { getPayloadFromClientToken } from '@vercel/blob/client';

const deleted: string[] = [];
const stored = new Map<string, Buffer>();
await mock.module('@vercel/blob', () => ({
  ...blob,
  get: async (pathname: string) => {
    const data = stored.get(pathname);
    if (!data) return null;
    return { statusCode: 200, stream: new Response(data).body, blob: { size: data.byteLength } };
  },
  del: async (pathname: string) => {
    deleted.push(pathname);
  },
}));
const { vercelBlobStorage } = await import('./vercel-blob');

// A made-up read-write token in Vercel Blob's format
const token = 'vercel_blob_rw_store123_secret';
const upload = {
  id: 'abc',
  collection: 'media',
  filename: 'photo.png',
  mimeType: 'image/png',
  size: 12_345,
  expiresAt: Date.now() + 600_000,
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- not used by this storage
const unused = {} as never;

describe('vercelBlobStorage', () => {
  test('issues a client token bound to the path, size, type and expiry', async () => {
    const storage = vercelBlobStorage({ token });
    const { target, state } = await storage.prepare({ upload, req: unused, routeUrl: '' });

    expect(state).toEqual({ pathname: 'mcp-uploads/abc' });
    expect(target.url).toBe('https://vercel.com/api/blob/?pathname=mcp-uploads%2Fabc');
    expect(target.headers).toMatchObject({
      'x-api-version': '12',
      'x-vercel-blob-access': 'public',
      'x-content-type': 'image/png',
      'x-add-random-suffix': '0',
    });

    const clientToken = target.headers.authorization?.replace('Bearer ', '') ?? '';
    expect(clientToken).toStartWith('vercel_blob_client_store123_');
    expect(getPayloadFromClientToken(clientToken)).toMatchObject({
      pathname: 'mcp-uploads/abc',
      maximumSizeInBytes: 12_345,
      allowedContentTypes: ['image/png'],
      validUntil: upload.expiresAt,
      addRandomSuffix: false,
    });
  });

  test('is unavailable without a token, so the route takes over', () => {
    const previous = process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.BLOB_READ_WRITE_TOKEN;
    try {
      expect(vercelBlobStorage().available()).toBe(false);
      expect(vercelBlobStorage({ token }).available()).toBe(true);
    } finally {
      if (previous !== undefined) process.env.BLOB_READ_WRITE_TOKEN = previous;
    }
  });

  test('reads and deletes the staged file', async () => {
    const storage = vercelBlobStorage({ token });
    const state = { pathname: 'mcp-uploads/abc' };
    const args = { upload, state, payload: unused };

    expect(await storage.read(args)).toBeUndefined();
    stored.set('mcp-uploads/abc', Buffer.from('file'));
    expect(await storage.read(args)).toEqual(Buffer.from('file'));

    await storage.remove(args);
    expect(deleted).toEqual(['mcp-uploads/abc']);
  });
});
