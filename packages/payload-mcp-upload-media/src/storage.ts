import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Payload, PayloadRequest } from 'payload';
import { megabytes } from './decode';
import { fileKey, getRecord, type PendingUpload, setRecord } from './records';

/** Where and how the agent sends the file */
export type UploadTarget = {
  url: string;
  method: 'PUT';
  /** Headers to send with the file */
  headers: Record<string, string>;
};

/** The arguments of a storage's `read` and `remove` */
export type StoredUploadArgs = {
  upload: PendingUpload;
  /** The state `prepare` returned */
  state: Record<string, unknown>;
  payload: Payload;
};

/**
 * Where a file goes between `createMediaUpload` and `completeMediaUpload`. `completeMediaUpload`
 * reads it, checks it and creates the document through the collection's normal upload path, so
 * the collection's own storage adapter stores the final file; the storage here only stages it.
 */
export type UploadStorage = {
  /** A unique name, kept with each upload */
  name: string;
  /** The largest file the storage takes, in bytes */
  maxBytes: number;
  /** Whether the storage can be used now; `false` falls back to `routeStorage()` */
  available?: () => boolean;
  /** Prepares an upload: where the agent sends the file, and state to keep until completion */
  prepare: (args: {
    upload: PendingUpload;
    req: PayloadRequest;
    /** The URL of this upload on the default route, without a token */
    routeUrl: string;
  }) => Promise<{ target: UploadTarget; state: Record<string, unknown> }>;
  /** The uploaded file, `undefined` if nothing has been uploaded */
  read: (args: StoredUploadArgs) => Promise<Buffer | undefined>;
  /** Deletes the uploaded file, if there is one */
  remove: (args: StoredUploadArgs) => Promise<void>;
};

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Whether a token matches a hash, in constant time */
function tokenMatches(token: string, tokenHash: unknown) {
  if (typeof tokenHash !== 'string') return false;
  const expected = Buffer.from(tokenHash, 'hex');
  const actual = Buffer.from(hash(token), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** The default limit of `routeStorage`: Vercel rejects function request bodies over 4.5 MB */
export const defaultRouteMaxBytes = 4 * 1024 * 1024;

export const routeStorageName = 'route';

/**
 * The default storage: a route on the Payload server, `PUT <api>/<api keys collection>/media-upload/<id>?token=…`,
 * that takes the raw file and keeps it in Payload's KV store until completion. Works with any
 * storage adapter and database. The token is single-use, and only its hash is stored.
 *
 * On Vercel, the request body limit of 4.5 MB applies.
 */
export function routeStorage({ maxBytes = defaultRouteMaxBytes }: { maxBytes?: number } = {}) {
  return {
    name: routeStorageName,
    maxBytes,
    prepare: async ({ routeUrl, upload }) => {
      const token = randomBytes(32).toString('base64url');
      const url = new URL(routeUrl);
      url.searchParams.set('token', token);

      return {
        target: { url: url.href, method: 'PUT', headers: { 'content-type': upload.mimeType } },
        state: { tokenHash: hash(token), used: false },
      };
    },
    read: async ({ upload, payload }) => {
      const data = await payload.kv.get<string>(fileKey(upload.id));
      return typeof data === 'string' ? Buffer.from(data, 'base64') : undefined;
    },
    remove: async ({ upload, payload }) => {
      await payload.kv.delete(fileKey(upload.id));
    },
  } satisfies UploadStorage;
}

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status });

/**
 * A request's body, `undefined` once it gets bigger than `limit`: without a `Content-Length`
 * (chunked), it is read as a stream, so a huge body isn't held in memory
 */
async function readBody(req: PayloadRequest, limit: number) {
  const stream = req.body;
  if (!stream) return Buffer.from((await req.arrayBuffer?.()) ?? new ArrayBuffer(0));

  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/**
 * The route of `routeStorage`: checks the token (single use, not expired) and the size, then keeps
 * the file. Its format is checked on completion.
 */
export async function receiveRouteUpload(req: PayloadRequest): Promise<Response> {
  const id = req.routeParams?.id;
  const token = req.searchParams?.get('token');
  if (typeof id !== 'string' || !token) {
    return json(400, { error: 'The upload URL needs its id and `token`.' });
  }

  const { payload } = req;
  const record = await getRecord(payload, id);
  if (record?.storage !== routeStorageName || !tokenMatches(token, record.state.tokenHash)) {
    return json(404, { error: 'Unknown upload. Create a new one with the MCP tool.' });
  }
  if (record.expiresAt < Date.now()) {
    return json(410, {
      error: `This upload URL has expired. Start a new one with ${record.tools.create}.`,
    });
  }
  if (record.state.used) {
    return json(409, {
      error: `This upload URL has been used. Start a new one with ${record.tools.create}.`,
    });
  }

  const announced = Number(req.headers.get('content-length'));
  if (Number.isFinite(announced) && announced > record.size) {
    return json(413, {
      error: `The file is ${announced} bytes, but the upload was created for ${record.size}.`,
    });
  }

  // Used up before the body is read, so a later request is refused. Not atomic (the KV store has
  // no compare-and-set): two requests at the same moment can both get here, the last one wins.
  await setRecord(payload, { ...record, state: { ...record.state, used: true } });

  const body = await readBody(req, record.size);
  if (body?.byteLength !== record.size) {
    return json(400, {
      error:
        `Received ${body ? body.byteLength : 'more'} bytes, but the upload was created for ${record.size} ` +
        `(${megabytes(record.size)}). Start a new one with ${record.tools.create} and the ` +
        "file's exact size.",
    });
  }

  await payload.kv.set(fileKey(id), body.toString('base64'));

  return json(200, {
    uploadId: id,
    size: body.byteLength,
    next: `Call ${record.tools.complete} with uploadId "${id}".`,
  });
}
