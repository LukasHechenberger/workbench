import { randomUUID } from 'node:crypto';
import { getAccessResults, type Payload, type PayloadRequest, type SanitizedConfig } from 'payload';
import { z } from 'zod';
import {
  canonicalMimeType,
  checkContent,
  checkFilename,
  checkMimeType,
  megabytes,
  shrinkHint,
  UploadMediaError,
} from './decode';
import { createDocument, errorMessage } from './document';
import {
  accessSettings,
  collectionSettingsLabel,
  fieldsList,
  getLocalization,
  jsonResult,
  localizedTool,
  mimeTypeParameter,
  type ResolvedOptions,
  type ResolvedTwoStepOptions,
  textParameters,
  textsByLocale,
} from './options';
import { deleteRecord, getRecord, recordIds, setRecord, type UploadRecord } from './records';
import { routeStorage, routeStorageName, type UploadStorage, type UploadTarget } from './storage';
import { checkApiKeyMayCreate } from './upload-media';

/** The path of the default upload route, on the MCP API keys collection */
export const uploadRoutePath = '/media-upload/:id';

/** The slug of the MCP API keys collection, which serves the upload route */
let apiKeysCollectionSlug = 'payload-mcp-api-keys';
export const setApiKeysCollectionSlug = (slug: string) => {
  apiKeysCollectionSlug = slug;
};

/** The default route, which takes over when a configured storage isn't available */
const fallbackStorage = routeStorage();

/**
 * The configured storage of every `withUploadMedia`, by the name of its completion tool, which each
 * upload record keeps: two configurations may use the same kind of storage with other options.
 */
const storagesByTool = new Map<string, UploadStorage>();

/** The first configured storage of each kind, for uploads of a tool that has been renamed */
const storagesByName = new Map<string, UploadStorage>();

/** The storage that keeps an upload's file */
function storageOf(record: UploadRecord) {
  const storage = storagesByTool.get(record.tools.complete);
  if (storage?.name === record.storage) return storage;
  if (record.storage === routeStorageName) return fallbackStorage;
  return storagesByName.get(record.storage);
}

/**
 * How long after its URL expired an uploaded file can still be completed, and is kept: the
 * upload itself had to finish before the expiry, the completion may come a bit later
 */
export const completionGraceMs = 60 * 60 * 1000;

/** How long a completion call keeps others from completing the same upload */
const completionClaimMs = 5 * 60 * 1000;

/** The storage to use now: the configured one, or the default route if it isn't available */
function currentStorage(twoStep: ResolvedTwoStepOptions) {
  const { storage } = twoStep;
  return storage.available?.() === false ? fallbackStorage : storage;
}

/** The largest file the two-step upload takes now */
const currentMaxBytes = (twoStep: ResolvedTwoStepOptions) => {
  const storage = currentStorage(twoStep);
  return Math.min(twoStep.maxBytes ?? storage.maxBytes, storage.maxBytes);
};

/** The id that binds an upload to the API key that created it */
function apiKeyId(req: PayloadRequest) {
  const id = accessSettings(req)?.id;
  if (typeof id === 'string' || typeof id === 'number') return `key:${id}`;
  return `user:${String(req.user?.id)}`;
}

/** The URL of an upload on the default route */
function routeUrl(req: PayloadRequest, id: string) {
  const { config } = req.payload;
  const origin = config.serverURL || req.origin || new URL(req.url ?? 'http://localhost').origin;
  const path = uploadRoutePath.replace(':id', encodeURIComponent(id));
  return `${origin}${config.routes.api}/${apiKeysCollectionSlug}${path}`;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`;

/** The curl command that sends a file to an upload target */
export const curlCommand = (target: UploadTarget, path = '<path-to-file>') =>
  [
    'curl --fail-with-body -X',
    target.method,
    ...Object.entries(target.headers).map(
      ([name, value]) => `-H ${shellQuote(`${name}: ${value}`)}`,
    ),
    `--data-binary @${path === '<path-to-file>' ? path : shellQuote(path)}`,
    shellQuote(target.url),
  ].join(' ');

/** Deletes an upload's file and record */
async function discard(payload: Payload, record: UploadRecord) {
  const storage = storageOf(record);
  await storage?.remove({ upload: record, state: record.state, payload });
  await deleteRecord(payload, record.id);
}

/**
 * Deletes the uploads that were never completed, with their files, an hour (`completionGraceMs`)
 * after their URL expired. `createMediaUpload` runs it on every call; call it from a scheduled job
 * to clean up sooner.
 */
export async function cleanupMediaUploads(payload: Payload, { now = Date.now() } = {}) {
  const ids = await recordIds(payload);
  const records = await Promise.all(ids.map(async (id) => getRecord(payload, id)));
  const expired = records.filter(
    (record): record is UploadRecord =>
      record !== null && record.expiresAt + completionGraceMs < now,
  );

  await Promise.all(expired.map(async (record) => discard(payload, record)));
  return { deleted: expired.length };
}

/** Refuses users whose own access control doesn't let them create documents in the collection */
async function checkUserMayCreate(req: PayloadRequest, collection: string) {
  const permissions = await getAccessResults({ req });
  if (!permissions.collections?.[collection]?.create) {
    throw new UploadMediaError(
      `The API key's user may not create documents in "${collection}" (the collection's access control).`,
    );
  }
}

/** `createMediaUpload` and `completeMediaUpload`, for files that don't go through the tool call */
export function createTwoStepTools(options: ResolvedOptions, twoStep: ResolvedTwoStepOptions) {
  const { collection, mimeTypes } = options;
  const { createName, completeName } = twoStep;
  storagesByTool.set(completeName, twoStep.storage);
  if (!storagesByName.has(twoStep.storage.name)) {
    storagesByName.set(twoStep.storage.name, twoStep.storage);
  }

  const maxBytes = currentMaxBytes(twoStep);
  const minutes = Math.round(twoStep.expiresIn / 60);
  const createDescription = (config: SanitizedConfig | undefined) => {
    const fields = fieldsList(options.fieldsFor(config));
    return (
      `Step 1 of 2 to upload ${options.kind === 'image' ? 'an image' : 'a'} file to the "${collection}" collection, without sending ` +
      `its content through a tool call. Give the file's name, MIME type and exact size in bytes` +
      `${fields ? `, and ${fields}` : ''}. Returns an upload URL that is valid for ${minutes} ` +
      `minutes and works once, and a \`curl\` command: run it with the file's path to upload the ` +
      `raw file. Then call ${completeName} with the \`uploadId\`. Takes ${mimeTypes.join(', ')} ` +
      `up to ${megabytes(maxBytes)}. Only for API keys with ` +
      `"${collectionSettingsLabel(collection)}: create".`
    );
  };

  const create = localizedTool(
    {
      name: createName,
      handler: async (args: Record<string, unknown>, req: PayloadRequest) => {
        const { payload } = req;
        const { config } = payload;
        const localization = getLocalization(config);
        const parsed: Record<string, unknown> = z.object(createParameters(config)).parse(args);
        const size = Number(parsed.size);

        checkMimeType(String(parsed.mimeType), mimeTypes);
        // Its standard name, e.g. `image/jpeg` for `image/jpg`, for the storage and the document
        const mimeType = canonicalMimeType(String(parsed.mimeType));
        checkApiKeyMayCreate(req, collection);
        await checkUserMayCreate(req, collection);
        const filename = checkFilename(String(parsed.filename));
        const storage = currentStorage(twoStep);
        const limit = currentMaxBytes(twoStep);
        if (size > limit) {
          throw new UploadMediaError(
            `The file is ${megabytes(size)}, but at most ${megabytes(limit)} can be uploaded. ` +
              shrinkHint(mimeType),
          );
        }

        try {
          await cleanupMediaUploads(payload);
        } catch (error) {
          payload.logger.warn(
            `Cleaning up abandoned MCP media uploads failed: ${errorMessage(error)}`,
          );
        }

        const id = randomUUID();
        const upload = {
          id,
          collection,
          filename,
          mimeType,
          size,
          expiresAt: Date.now() + twoStep.expiresIn * 1000,
        };
        const { target, state } = await storage.prepare({
          upload,
          req,
          routeUrl: routeUrl(req, id),
        });
        await setRecord(payload, {
          ...upload,
          apiKey: apiKeyId(req),
          texts: textsByLocale(options.fieldsFor(config), localization, parsed),
          storage: storage.name,
          state,
          tools: { create: createName, complete: completeName },
        });

        return jsonResult({
          uploadId: id,
          method: target.method,
          uploadUrl: target.url,
          headers: target.headers,
          curl: curlCommand(target),
          expiresAt: new Date(upload.expiresAt).toISOString(),
          next:
            `Run \`curl\` with the file's path in place of <path-to-file> (it sends exactly ` +
            `${size} bytes), then call ${completeName} with uploadId "${id}".`,
        });
      },
    },
    (config) => ({ description: createDescription(config), parameters: createParameters(config) }),
  );

  const complete = localizedTool(
    {
      name: completeName,
      handler: async (args: Record<string, unknown>, req: PayloadRequest) => {
        const { payload } = req;
        const { uploadId } = z.object({ uploadId: z.string().min(1) }).parse(args);

        const record = await getRecord(payload, uploadId);
        if (record && record.apiKey === apiKeyId(req) && record.collection !== collection) {
          throw new UploadMediaError(
            `Upload "${uploadId}" is an upload to the "${record.collection}" collection: ` +
              `complete it with ${record.tools.complete}, not ${completeName}.`,
          );
        }
        if (!record || record.apiKey !== apiKeyId(req)) {
          throw new UploadMediaError(
            `Unknown upload "${uploadId}": it doesn't exist, was completed already, or was ` +
              `created with another API key. Start a new one with ${createName}.`,
          );
        }
        const storage = storageOf(record);
        if (!storage) {
          throw new UploadMediaError(`The upload's storage "${record.storage}" isn't configured.`);
        }
        const now = Date.now();
        const expired = () =>
          new UploadMediaError(
            `Upload "${uploadId}" has expired. Start a new one with ${createName}.`,
          );
        if (record.expiresAt + completionGraceMs < now) {
          await discard(payload, record);
          throw expired();
        }
        // A second call, e.g. a retry while the first is still downloading the file. Not atomic
        // (the KV store has no compare-and-set), but it closes the window down to two KV calls.
        if (
          record.completingSince !== undefined &&
          now - record.completingSince < completionClaimMs
        ) {
          throw new UploadMediaError(
            `Upload "${uploadId}" is being completed by another call. Wait for its result.`,
          );
        }
        const { completingSince: _, ...unclaimed } = record;
        await setRecord(payload, { ...unclaimed, completingSince: now });

        const stored = { upload: record, state: record.state, payload };
        const bytes = await storage.read(stored).catch(async (error: unknown) => {
          await setRecord(payload, unclaimed);
          throw error;
        });
        if (!bytes) {
          // The upload had to finish before its URL expired
          if (record.expiresAt < now) {
            await discard(payload, record);
            throw expired();
          }
          await setRecord(payload, unclaimed);
          throw new UploadMediaError(
            `Nothing has been uploaded for "${uploadId}" yet. Run the \`curl\` command from ` +
              `${createName} first, then call ${completeName} again.`,
          );
        }

        // Single use: from here on, the upload is gone whatever happens
        await deleteRecord(payload, record.id);
        try {
          if (bytes.byteLength !== record.size) {
            throw new UploadMediaError(
              `The uploaded file is ${bytes.byteLength} bytes, not the ${record.size} announced. ` +
                `Start a new upload with ${createName} and the file's exact size.`,
            );
          }
          await checkContent(
            { data: bytes, filename: record.filename, mimeType: record.mimeType },
            options.checkContent,
          );
          checkApiKeyMayCreate(req, collection);

          return jsonResult(
            await createDocument({
              collection,
              file: {
                data: bytes,
                mimetype: record.mimeType,
                name: record.filename,
                size: bytes.byteLength,
              },
              localization: getLocalization(payload.config),
              req,
              texts: record.texts,
            }),
          );
        } finally {
          // The collection's own storage keeps the file now, or it was refused
          await storage.remove(stored);
        }
      },
    },
    () => ({
      description:
        `Step 2 of 2 of an upload to the "${collection}" collection: after the file has been ` +
        `uploaded with the \`curl\` command from ${createName}, checks it and creates the document. ` +
        `Returns the new document's id, to reference it in other documents, its URL, and for an image its width and height.`,
      parameters: {
        uploadId: z.string().min(1).describe(`The \`uploadId\` that ${createName} returned`),
      },
    }),
  );

  return [create, complete];

  function createParameters(config: SanitizedConfig | undefined): z.ZodRawShape {
    return {
      filename: z.string().min(1).describe('The file name, e.g. "photo.webp"'),
      mimeType: mimeTypeParameter(options),
      size: z
        .number()
        .int()
        .positive()
        .describe(`The file's exact size in bytes, at most ${maxBytes}`),
      ...textParameters(options.fieldsFor(config), config && getLocalization(config)),
    };
  }
}
