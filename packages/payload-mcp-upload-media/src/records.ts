import type { Payload } from 'payload';
import type { TextsByLocale } from './options';

const prefix = 'payload-mcp-upload-media:';
const recordPrefix = `${prefix}upload:`;

/** An upload between `createMediaUpload` and `completeMediaUpload`, as a storage sees it */
export type PendingUpload = {
  /** The upload's id, random, also used in URLs and storage paths */
  id: string;
  /** The upload collection */
  collection: string;
  /** The file name (its base name) */
  filename: string;
  /** The claimed MIME type, checked against the content on completion */
  mimeType: string;
  /** The announced size in bytes */
  size: number;
  /** When the upload URL expires, in milliseconds since the epoch */
  expiresAt: number;
};

/** An upload as kept in Payload's KV store */
export type UploadRecord = PendingUpload & {
  /** The id of the API key that created the upload (or its user's, without one) */
  apiKey: string;
  /** The texts to write, per locale */
  texts: TextsByLocale;
  /** The name of the storage the file goes to */
  storage: string;
  /** The storage's own state, e.g. a token hash or a path */
  state: Record<string, unknown>;
  /** The names of the two tools, for messages */
  tools: { create: string; complete: string };
  /** When a completion call started working on the upload, so a second call waits for it */
  completingSince?: number;
};

export const recordKey = (id: string) => `${recordPrefix}${id}`;

/** The KV key of a file the default route stores */
export const fileKey = (id: string) => `${prefix}file:${id}`;

export const getRecord = (payload: Payload, id: string) =>
  payload.kv.get<UploadRecord>(recordKey(id));

export const setRecord = (payload: Payload, record: UploadRecord) =>
  payload.kv.set(recordKey(record.id), record);

export const deleteRecord = (payload: Payload, id: string) => payload.kv.delete(recordKey(id));

/** The ids of all uploads in the KV store */
export async function recordIds(payload: Payload) {
  const keys = await payload.kv.keys();
  return keys
    .filter((key) => key.startsWith(recordPrefix))
    .map((key) => key.slice(recordPrefix.length));
}
