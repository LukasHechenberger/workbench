import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { CollectionConfig, PayloadRequest } from 'payload';
import * as payloadModule from 'payload';
import { cleanupMediaUploads, UploadMediaError, type UploadStorage, withUploadMedia } from '.';
import {
  image,
  mcpRequest,
  type McpRequest,
  mediaPluginOptions,
  memoryKv,
  mp4,
  rejectionMessage,
  setup,
} from './test-utilities';

/** Whether the API key's user may create media, by the collection's own access control */
let userMayCreate = true;
await mock.module('payload', () => ({
  ...payloadModule,
  getAccessResults: async () => ({
    collections: Object.fromEntries(
      ['media', 'photos'].map((slug) => [
        slug,
        userMayCreate ? { create: true, fields: {} } : { fields: {} },
      ]),
    ),
  }),
}));
beforeEach(() => {
  userMayCreate = true;
});

const { receiveRouteUpload } = await import('./storage');

type Created = {
  uploadId: string;
  method: string;
  uploadUrl: string;
  headers: Record<string, string>;
  curl: string;
  expiresAt: string;
};

/** A storage that keeps the files in memory, all named `memory` */
function memoryStorage() {
  const staged = new Map<string, Buffer>();
  const removed: string[] = [];
  const storage: UploadStorage = {
    name: 'memory',
    maxBytes: 50 * 1024 * 1024,
    prepare: async ({ upload }) => ({
      target: { url: `https://storage.example.com/${upload.id}`, method: 'PUT', headers: {} },
      state: {},
    }),
    read: async ({ upload }) => staged.get(upload.id),
    remove: async ({ upload }) => {
      removed.push(upload.id);
      staged.delete(upload.id);
    },
  };
  return { storage, staged, removed };
}

/** Starts an upload of the file with `createMediaUpload` (or another create tool) */
async function createUpload(
  tools: ReturnType<typeof setup>,
  file: Buffer,
  request: McpRequest,
  extra: Record<string, unknown> = {},
  tool = 'createMediaUpload',
) {
  const { result } = await tools.callTool(
    tool,
    {
      filename: 'screenshot.png',
      mimeType: 'image/png',
      size: file.byteLength,
      alt: { en: 'A red bike', de: 'Ein rotes Fahrrad' },
      ...extra,
    },
    request,
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the tool's documented result
  return result as Created;
}

/** Sends a file to the upload route, as `curl` does */
async function put(request: McpRequest, url: string, body: Buffer, length = body.byteLength) {
  const parsed = new URL(url);
  const id = decodeURIComponent(parsed.pathname.split('/').at(-1) ?? '');
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with what the route uses
  const req = {
    payload: request.req.payload,
    routeParams: { id },
    searchParams: parsed.searchParams,
    headers: new Headers({ 'content-length': String(length) }),
    arrayBuffer: async () => new Uint8Array(body).buffer,
  } as unknown as PayloadRequest;
  const response = await receiveRouteUpload(req);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route answers with JSON objects
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const complete = (tools: ReturnType<typeof setup>, uploadId: string, request: McpRequest) =>
  tools.callTool('completeMediaUpload', { uploadId }, request);

/** The KV keys of the uploads and their files */
const kvKeys = (request: McpRequest) => [...request.kv.store.keys()];

describe('the two-step upload', () => {
  test('creates the document from a file sent with curl', async () => {
    const tools = setup();
    const request = mcpRequest();
    const file = await image('png', 64);

    const created = await createUpload(tools, file, request);
    expect(created.method).toBe('PUT');
    expect(created.uploadUrl).toStartWith(
      `https://cms.example.com/api/payload-mcp-api-keys/media-upload/${created.uploadId}?token=`,
    );
    expect(created.headers).toEqual({ 'content-type': 'image/png' });
    expect(created.curl).toBe(
      `curl --fail-with-body -X PUT -H 'content-type: image/png' --data-binary @<path-to-file> '${created.uploadUrl}'`,
    );
    // Only the token's hash is stored
    const token = new URL(created.uploadUrl).searchParams.get('token') ?? '';
    expect(JSON.stringify([...request.kv.store.values()])).not.toContain(token);

    expect(await put(request, created.uploadUrl, file)).toEqual({
      status: 200,
      body: {
        uploadId: created.uploadId,
        size: file.byteLength,
        next: `Call completeMediaUpload with uploadId "${created.uploadId}".`,
      },
    });

    const { result } = await complete(tools, created.uploadId, request);
    expect(result).toEqual({
      id: 7,
      url: '/api/media/file/shot-stored.png',
      filename: 'shot-stored.png',
      mimeType: 'image/png',
      width: 4,
      height: 4,
    });
    expect(request.create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'media',
        data: { alt: 'A red bike' },
        file: { data: file, mimetype: 'image/png', name: 'screenshot.png', size: file.byteLength },
        locale: 'en',
        overrideAccess: false,
        req: request.req,
      }),
    );
    expect(request.update.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ data: { alt: 'Ein rotes Fahrrad' }, locale: 'de' }),
    );
    expect(request.update.mock.calls[0]?.[0]).not.toHaveProperty('req');
    // Nothing is left behind
    expect(kvKeys(request)).toEqual([]);
  });

  test('refuses a reused token and a completed upload', async () => {
    const tools = setup();
    const request = mcpRequest();
    const file = await image('png');
    const { uploadId, uploadUrl } = await createUpload(tools, file, request);

    expect((await put(request, uploadUrl, file)).status).toBe(200);
    expect(await put(request, uploadUrl, file)).toEqual({
      status: 409,
      body: { error: 'This upload URL has been used. Start a new one with createMediaUpload.' },
    });

    await complete(tools, uploadId, request);
    expect(await rejectionMessage(complete(tools, uploadId, request))).toMatch(
      /Unknown upload ".+": it doesn't exist, was completed already/,
    );
    expect((await put(request, uploadUrl, file)).status).toBe(404);
  });

  test('refuses a wrong token', async () => {
    const tools = setup();
    const request = mcpRequest();
    const file = await image('png');
    const { uploadUrl } = await createUpload(tools, file, request);

    const url = new URL(uploadUrl);
    url.searchParams.set('token', 'guessed');
    expect((await put(request, url.href, file)).status).toBe(404);
    expect((await put(request, uploadUrl, file)).status).toBe(200);
  });

  test('refuses an upload after its URL expired, and deletes it', async () => {
    const tools = setup({ twoStep: { expiresIn: 60 } });
    const request = mcpRequest();
    const file = await image('png');
    const { uploadId, uploadUrl } = await createUpload(tools, file, request);

    const now = Date.now;
    Date.now = () => now() + 61_000;
    try {
      expect((await put(request, uploadUrl, file)).status).toBe(410);
      expect(await rejectionMessage(complete(tools, uploadId, request))).toBe(
        `Upload "${uploadId}" has expired. Start a new one with createMediaUpload.`,
      );
    } finally {
      Date.now = now;
    }
    expect(kvKeys(request)).toEqual([]);
    expect(request.create).not.toHaveBeenCalled();
  });

  test('completes a file uploaded in time for an hour after the URL expired', async () => {
    const tools = setup({ twoStep: { expiresIn: 60 } });
    const request = mcpRequest();
    const file = await image('png');
    const late = await createUpload(tools, file, request);
    await put(request, late.uploadUrl, file);
    const tooLate = await createUpload(tools, file, request);
    await put(request, tooLate.uploadUrl, file);

    const now = Date.now;
    try {
      Date.now = () => now() + 30 * 60_000;
      expect((await complete(tools, late.uploadId, request)).result).toMatchObject({ id: 7 });

      Date.now = () => now() + 61 * 60_000 + 60_000;
      expect(await rejectionMessage(complete(tools, tooLate.uploadId, request))).toMatch(
        'has expired',
      );
    } finally {
      Date.now = now;
    }
    expect(kvKeys(request)).toEqual([]);
  });

  test('refuses a second completion while the first is still running', async () => {
    const staged = memoryStorage();
    const reading = Promise.withResolvers<void>();
    const slow: UploadStorage = {
      ...staged.storage,
      read: async (args) => {
        await reading.promise;
        return staged.storage.read(args);
      },
    };
    const tools = setup({ twoStep: { storage: slow } });
    const request = mcpRequest();
    const file = await image('png');
    const { uploadId } = await createUpload(tools, file, request);
    staged.staged.set(uploadId, file);

    const first = complete(tools, uploadId, request);
    // Let the first call claim the upload and start reading
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await rejectionMessage(complete(tools, uploadId, request))).toBe(
      `Upload "${uploadId}" is being completed by another call. Wait for its result.`,
    );
    reading.resolve();
    expect((await first).result).toMatchObject({ id: 7 });
    expect(request.create).toHaveBeenCalledTimes(1);
  });

  test('keeps the upload when reading the staged file fails, so it can be retried', async () => {
    const staged = memoryStorage();
    let failing = true;
    const flaky: UploadStorage = {
      ...staged.storage,
      read: async (args) => {
        if (failing) throw new UploadMediaError('Storage down');
        return staged.storage.read(args);
      },
    };
    const tools = setup({ twoStep: { storage: flaky } });
    const request = mcpRequest();
    const file = await image('png');
    const { uploadId } = await createUpload(tools, file, request);
    staged.staged.set(uploadId, file);

    expect(await rejectionMessage(complete(tools, uploadId, request))).toBe('Storage down');
    failing = false;
    expect((await complete(tools, uploadId, request)).result).toMatchObject({ id: 7 });
  });

  test('refuses a file of another size', async () => {
    const tools = setup();
    const request = mcpRequest();
    const file = await image('png');

    const tooBig = await createUpload(tools, file, request, { size: file.byteLength - 1 });
    expect((await put(request, tooBig.uploadUrl, file)).status).toBe(413);

    const tooSmall = await createUpload(tools, file, request, { size: file.byteLength + 1 });
    const { status, body } = await put(request, tooSmall.uploadUrl, file, 0);
    expect(status).toBe(400);
    expect(body.error).toMatch(/^Received \d+ bytes, but the upload was created for \d+/);
  });

  test('stops reading a body without Content-Length once it is too big', async () => {
    const tools = setup();
    const request = mcpRequest();
    const file = await image('png');
    const { uploadUrl } = await createUpload(tools, file, request);
    const parsed = new URL(uploadUrl);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a chunked request, no length
    const req = {
      payload: request.req.payload,
      routeParams: { id: decodeURIComponent(parsed.pathname.split('/').at(-1) ?? '') },
      searchParams: parsed.searchParams,
      headers: new Headers(),
      body: new Response(Buffer.concat([file, Buffer.alloc(10)])).body,
    } as unknown as PayloadRequest;

    const response = await receiveRouteUpload(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('Received more bytes, but the upload was created for'),
    });
  });

  test('refuses files over the limit before they are uploaded', async () => {
    const tools = setup({ twoStep: { maxBytes: 1000 } });

    expect(await rejectionMessage(createUpload(tools, Buffer.alloc(1001), mcpRequest()))).toMatch(
      /The file is 0\.0 MB, but at most 0\.0 MB can be uploaded\. Shrink the file first/,
    );
    // The route's own limit (Vercel's request body limit) caps the option
    expect(
      await rejectionMessage(
        createUpload(
          setup({ twoStep: { maxBytes: 100 * 1024 * 1024 } }),
          Buffer.alloc(5 * 1024 * 1024),
          mcpRequest(),
        ),
      ),
    ).toMatch(/at most 4\.0 MB/);
  });

  test("checks the content, not the claimed type, and deletes what doesn't match", async () => {
    const tools = setup();
    const request = mcpRequest();

    const jpeg = await image('jpeg');
    const disguised = await createUpload(tools, jpeg, request);
    await put(request, disguised.uploadUrl, jpeg);
    expect(await rejectionMessage(complete(tools, disguised.uploadId, request))).toBe(
      'The file is image/jpeg, not image/png. Send its actual MIME type.',
    );

    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const page = await createUpload(tools, html, request);
    await put(request, page.uploadUrl, html);
    expect(await rejectionMessage(complete(tools, page.uploadId, request))).toMatch(
      "The file's content isn't image/png: its format wasn't recognized.",
    );

    expect(request.create).not.toHaveBeenCalled();
    expect(kvKeys(request)).toEqual([]);
  });

  test('takes MIME type patterns, and runs `checkContent` on the uploaded file', async () => {
    const checkContent = mock(({ data }: { data: Buffer }) => {
      if (data.byteLength > 24) throw new UploadMediaError('Only short clips.');
    });
    const tools = setup({ mimeTypes: ['video/*'], checkContent });
    const request = mcpRequest();

    expect(await rejectionMessage(createUpload(tools, mp4, request))).toMatch(
      'Unsupported MIME type "image/png". Upload one of: video/*.',
    );

    const clip = await createUpload(tools, mp4, request, {
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
    });
    await put(request, clip.uploadUrl, mp4);
    expect(await complete(tools, clip.uploadId, request)).toBeDefined();
    expect(checkContent).toHaveBeenCalledWith({
      data: mp4,
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
    });

    const long = Buffer.concat([mp4, Buffer.alloc(8)]);
    const refused = await createUpload(tools, long, request, { mimeType: 'video/mp4' });
    await put(request, refused.uploadUrl, long);
    expect(await rejectionMessage(complete(tools, refused.uploadId, request))).toBe(
      'Only short clips.',
    );
    expect(request.create).toHaveBeenCalledTimes(1);
  });

  test('keeps the storages of two collections apart, even of the same kind', async () => {
    const media = memoryStorage();
    const photos = memoryStorage();
    const tools = setup(
      { twoStep: { storage: media.storage } },
      withUploadMedia(
        { collections: { media: { enabled: true }, photos: { enabled: true } } },
        {
          collection: 'photos',
          name: 'uploadPhoto',
          twoStep: {
            storage: photos.storage,
            createName: 'createPhotoUpload',
            completeName: 'completePhotoUpload',
          },
        },
      ),
    );
    const request = mcpRequest({
      settings: { id: 'key-1', media: { create: true }, photos: { create: true } },
    });
    const file = await image('png');

    const photo = await createUpload(tools, file, request, {}, 'createPhotoUpload');
    photos.staged.set(photo.uploadId, file);
    const { result } = await tools.callTool(
      'completePhotoUpload',
      { uploadId: photo.uploadId },
      request,
    );
    expect(result).toMatchObject({ id: 7 });
    expect(request.create).toHaveBeenCalledWith(expect.objectContaining({ collection: 'photos' }));
    expect(photos.removed).toEqual([photo.uploadId]);
    expect(media.removed).toEqual([]);

    // A media upload can't be completed with the photos tool
    const medium = await createUpload(tools, file, request);
    media.staged.set(medium.uploadId, file);
    expect(
      await rejectionMessage(
        tools.callTool('completePhotoUpload', { uploadId: medium.uploadId }, request),
      ),
    ).toMatch(
      `Upload "${medium.uploadId}" is an upload to the "media" collection: complete it with ` +
        'completeMediaUpload, not completePhotoUpload.',
    );
    expect(await complete(tools, medium.uploadId, request)).toBeDefined();
    expect(media.removed).toEqual([medium.uploadId]);
  });

  test('waits for the file when completed too early', async () => {
    const tools = setup();
    const request = mcpRequest();
    const file = await image('png');
    const { uploadId, uploadUrl } = await createUpload(tools, file, request);

    expect(await rejectionMessage(complete(tools, uploadId, request))).toMatch(
      /Nothing has been uploaded for ".+" yet\. Run the `curl` command/,
    );
    await put(request, uploadUrl, file);
    expect((await complete(tools, uploadId, request)).result).toMatchObject({ id: 7 });
  });

  test('needs "Media: create", create access, and the API key that started the upload', async () => {
    const tools = setup();
    const file = await image('png');

    expect(
      await rejectionMessage(
        createUpload(tools, file, mcpRequest({ settings: { id: 'key-1', media: { find: true } } })),
      ),
    ).toMatch('Enable "Media: create" on the key in the admin.');

    userMayCreate = false;
    expect(await rejectionMessage(createUpload(tools, file, mcpRequest()))).toMatch(
      `The API key's user may not create documents in "media"`,
    );
    userMayCreate = true;

    const kv = memoryKv();
    const owner = mcpRequest({ kv });
    const { uploadId, uploadUrl } = await createUpload(tools, file, owner);
    await put(owner, uploadUrl, file);
    const otherKey = mcpRequest({ kv, settings: { id: 'key-2', media: { create: true } } });
    expect(await rejectionMessage(complete(tools, uploadId, otherKey))).toMatch(
      /created with another API key/,
    );
    expect((await complete(tools, uploadId, owner)).result).toMatchObject({ id: 7 });
  });

  test('cleans up abandoned uploads with their files', async () => {
    const tools = setup({ twoStep: { expiresIn: 60 } });
    const request = mcpRequest();
    const file = await image('png');
    const abandoned = await createUpload(tools, file, request);
    await put(request, abandoned.uploadUrl, file);
    const pending = await createUpload(tools, file, request);
    expect(kvKeys(request)).toHaveLength(3);

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake has the KV store
    const payload = request.req.payload as never;
    expect(await cleanupMediaUploads(payload)).toEqual({ deleted: 0 });
    // Kept for an hour after the URL expired, so a file uploaded in time can still be completed
    expect(await cleanupMediaUploads(payload, { now: Date.now() + 61_000 })).toEqual({
      deleted: 0,
    });
    expect(await cleanupMediaUploads(payload, { now: Date.now() + 61 * 60_000 + 61_000 })).toEqual({
      deleted: 2,
    });
    expect(kvKeys(request)).toEqual([]);
    expect((await put(request, pending.uploadUrl, file)).status).toBe(404);
  });

  test('cleans up expired uploads when a new one starts', async () => {
    const tools = setup({ twoStep: { expiresIn: 60 } });
    const request = mcpRequest();
    const file = await image('png');
    const old = await createUpload(tools, file, request);
    await put(request, old.uploadUrl, file);

    const now = Date.now;
    Date.now = () => now() + 61 * 60_000 + 61_000;
    try {
      const fresh = await createUpload(tools, file, request);
      expect(kvKeys(request)).toEqual([`payload-mcp-upload-media:upload:${fresh.uploadId}`]);
    } finally {
      Date.now = now;
    }
  });

  test('uses another storage, or the route when it is unavailable', async () => {
    const staged = new Map<string, Buffer>();
    const removed: string[] = [];
    let available = true;
    const storage: UploadStorage = {
      name: 'memory',
      maxBytes: 50 * 1024 * 1024,
      available: () => available,
      prepare: async ({ upload }) => ({
        target: {
          url: `https://storage.example.com/${upload.id}`,
          method: 'PUT',
          headers: { authorization: 'Bearer upload-token' },
        },
        state: { key: upload.id },
      }),
      read: async ({ upload }) => staged.get(upload.id),
      remove: async ({ upload }) => {
        removed.push(upload.id);
        staged.delete(upload.id);
      },
    };
    const tools = setup({ twoStep: { storage } });
    const request = mcpRequest();
    const file = await image('png');

    const direct = await createUpload(tools, file, request);
    expect(direct.uploadUrl).toBe(`https://storage.example.com/${direct.uploadId}`);
    expect(direct.curl).toContain(`-H 'authorization: Bearer upload-token'`);
    // A file bigger than the route takes
    const big = await createUpload(tools, file, request, { size: 10 * 1024 * 1024 });
    expect(big.uploadUrl).toStartWith('https://storage.example.com/');

    staged.set(direct.uploadId, Buffer.concat([file, Buffer.from('x')]));
    expect(await rejectionMessage(complete(tools, direct.uploadId, request))).toMatch(
      /The uploaded file is \d+ bytes, not the \d+ announced/,
    );
    expect(removed).toEqual([direct.uploadId]);

    available = false;
    const fallback = await createUpload(tools, file, request);
    expect(fallback.uploadUrl).toStartWith('https://cms.example.com/api/');
  });
});

describe('withUploadMedia', () => {
  const apiKeys: CollectionConfig = { slug: 'payload-mcp-api-keys', fields: [] };

  test('adds the upload route to the API keys collection once', () => {
    const options = withUploadMedia(
      withUploadMedia(
        { collections: { media: { enabled: true }, photos: { enabled: true } } },
        {
          collection: 'photos',
          name: 'uploadPhoto',
          twoStep: { createName: 'createPhotoUpload', completeName: 'completePhotoUpload' },
        },
      ),
    );

    const endpoints = options.overrideApiKeyCollection?.(apiKeys).endpoints;
    expect(endpoints).toEqual([
      { path: '/media-upload/:id', method: 'put', handler: expect.any(Function) },
    ]);
  });

  test('keeps your own `overrideApiKeyCollection`', () => {
    const options = withUploadMedia({
      ...mediaPluginOptions,
      overrideApiKeyCollection: (collection) => ({
        ...collection,
        labels: { singular: 'Key', plural: 'Keys' },
      }),
    });

    expect(options.overrideApiKeyCollection?.(apiKeys)).toMatchObject({
      labels: { singular: 'Key', plural: 'Keys' },
      endpoints: [expect.objectContaining({ path: '/media-upload/:id' })],
    });
  });

  test('adds only `uploadMedia` with `twoStep: false`', () => {
    const options = withUploadMedia(mediaPluginOptions, { twoStep: false });

    expect(options.mcp?.tools?.map((tool) => tool.name)).toEqual(['uploadMedia']);
    expect(options.overrideApiKeyCollection?.(apiKeys).endpoints).toBeUndefined();
    expect(options.mcp?.tools?.[0]?.description).not.toContain('createMediaUpload');
  });

  test('points `uploadMedia` to the two-step upload for bigger files', () => {
    expect(setup().tool.description).toContain(
      'only for small files (about 50 KB), since you write every base64 character. For bigger ' +
        'files, and any file on disk, use createMediaUpload and completeMediaUpload',
    );
  });
});
