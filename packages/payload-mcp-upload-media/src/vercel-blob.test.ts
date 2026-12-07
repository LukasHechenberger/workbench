import { describe, expect, mock, test } from 'bun:test';
import * as blob from '@vercel/blob';

const deleted: string[] = [];
let getFails = false;
const stored = new Map<string, Buffer>();
/** A stand-in for the Blob API's signed token: a delegation of the requested scope */
const issueSignedToken = mock(async ({ token: _token, ...scope }: Record<string, unknown>) => ({
  delegationToken: `${Buffer.from(JSON.stringify({ ...scope, storeId: 'store123' })).toString('base64url')}.store-hmac`,
  clientSigningToken: 'signing-key',
  validUntil: Number(scope.validUntil),
}));
await mock.module('@vercel/blob', () => ({
  ...blob,
  issueSignedToken,
  get: async (pathname: string) => {
    if (getFails) throw new Error('Blob store suspended');
    const data = stored.get(pathname);
    if (!data) return null;
    return { statusCode: 200, stream: new Response(data).body, blob: { size: data.byteLength } };
  },
  del: async (pathname: string) => {
    deleted.push(pathname);
  },
}));
const { vercelBlobStorage } = await import('./vercel-blob');
const { rejectionMessage } = await import('./test-utilities');

// Made-up read-write token in Vercel Blob's format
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
  test('presigns a PUT URL bound to the path, size and expiry', async () => {
    const storage = vercelBlobStorage({ token });
    const { target, state } = await storage.prepare({ upload, req: unused, routeUrl: '' });

    const constraints = {
      pathname: 'mcp-uploads/abc.png',
      validUntil: upload.expiresAt,
      maximumSizeInBytes: 12_345,
    };
    expect(issueSignedToken).toHaveBeenCalledWith({ ...constraints, operations: ['put'], token });
    expect(state).toEqual({ pathname: 'mcp-uploads/abc.png' });
    expect(target.method).toBe('PUT');
    expect(target.headers).toEqual({ 'content-type': 'image/png' });

    // Signed by `presignUrl` with the issued token: the secret signing key isn't in the URL
    const url = new URL(target.url);
    expect(url.searchParams.get('pathname')).toBe('mcp-uploads/abc.png');
    expect(url.searchParams.get('vercel-blob-delegation')).toStartWith(
      Buffer.from('{"pathname":"mcp-uploads/abc.png"').toString('base64url').slice(0, 20),
    );
    expect(target.url).not.toContain('signing-key');
  });

  test('names the staged file by its MIME type, else by its own extension', async () => {
    const storage = vercelBlobStorage({ token });
    const pathnameFor = async (filename: string, mimeType: string) =>
      (
        await storage.prepare({
          upload: { ...upload, filename, mimeType },
          req: unused,
          routeUrl: '',
        })
      ).state.pathname;

    expect(await pathnameFor('clip.MOV', 'video/mp4')).toBe('mcp-uploads/abc.mp4');
    expect(await pathnameFor('track.FLAC', 'audio/flac')).toBe('mcp-uploads/abc.flac');
    expect(await pathnameFor('photo.jpeg', 'image/jpg')).toBe('mcp-uploads/abc.jpg');
    expect(await pathnameFor('notes', 'text/plain')).toBe('mcp-uploads/abc.txt');
    expect(await pathnameFor('model.STL', 'model/stl')).toBe('mcp-uploads/abc.stl');
    expect(await pathnameFor('blob', 'application/x-thing')).toBe('mcp-uploads/abc.bin');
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

  test('reports read errors other than a missing file', async () => {
    const storage = vercelBlobStorage({ token });
    getFails = true;
    try {
      expect(
        await rejectionMessage(
          storage.read({ upload, state: { pathname: 'mcp-uploads/abc.png' }, payload: unused }),
        ),
      ).toMatch('Reading the uploaded file from Vercel Blob failed: Blob store suspended.');
    } finally {
      getFails = false;
    }
  });

  test('reads and deletes the staged file', async () => {
    const storage = vercelBlobStorage({ token });
    const state = { pathname: 'mcp-uploads/abc.png' };
    const args = { upload, state, payload: unused };

    expect(await storage.read(args)).toBeUndefined();
    stored.set('mcp-uploads/abc.png', Buffer.from('file'));
    expect(await storage.read(args)).toEqual(Buffer.from('file'));

    await storage.remove(args);
    expect(deleted).toEqual(['mcp-uploads/abc.png']);
  });
});
