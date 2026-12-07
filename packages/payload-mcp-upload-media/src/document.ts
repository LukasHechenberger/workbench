import type { PayloadRequest } from 'payload';
import { type DecodedUpload, UploadMediaError } from './decode';
import { type Localization, type TextsByLocale, unlocalized } from './options';

/** What the tools return for a created document */
export type UploadMediaResult = {
  id: number | string;
  url: string | null | undefined;
  filename: string | null | undefined;
  mimeType: string | null | undefined;
  /** An image's width, as the collection stores it */
  width?: number;
  /** An image's height, as the collection stores it */
  height?: number;
};

type UploadDoc = {
  id: number | string;
  url?: string | null;
  filename?: string | null;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
};

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Creates a document from an uploaded file: the default locale's texts first, then one update per
 * other locale. Goes through Payload's access control as the API key's user, and through the
 * collection's upload path, so the collection's hooks, image sizes and storage adapter run.
 */
export async function createDocument({
  collection,
  file,
  localization,
  req,
  texts,
}: {
  collection: string;
  file: DecodedUpload;
  localization: Localization;
  req: PayloadRequest;
  texts: TextsByLocale;
}): Promise<UploadMediaResult> {
  const { payload, user } = req;
  const firstLocale = localization?.defaultLocale;

  // Payload's own access control, as the API key's user
  const created = (await payload.create({
    collection,
    data: texts[firstLocale ?? unlocalized] ?? {},
    file,
    ...(firstLocale ? { locale: firstLocale } : {}),
    overrideAccess: false,
    req,
    user,
  })) as UploadDoc;

  // The latest state of the document: the storage adapter may rename the file on a write
  let result = created;
  for (const locale of localization?.locales ?? []) {
    const localeTexts = texts[locale];
    if (locale === firstLocale || !localeTexts) continue;

    try {
      // Without `req`: cloud storage plugins keep the created file in `req.context`, and an update
      // on the same request would upload it again under a new name (seen with Vercel Blob)
      // oxlint-disable-next-line no-await-in-loop -- one locale after the other, like the admin
      result = await payload.update({
        collection,
        id: created.id,
        data: localeTexts,
        locale,
        overrideAccess: false,
        user,
      });
    } catch (error) {
      throw new UploadMediaError(
        `Created ${collection} document ${created.id} (${created.url}), but setting its ` +
          `"${locale}" texts failed: ${errorMessage(error)}. Update that document instead of ` +
          'uploading the file again.',
        { cause: error },
      );
    }
  }

  // `create` returns the document as it was before the storage adapter's hooks ran, which may
  // rename the file (Vercel Blob adds a random suffix), so its URL may not exist. The stored
  // document has the final name; without read access, the last write's result is what's left.
  const stored = await payload
    .findByID({ collection, id: created.id, depth: 0, overrideAccess: false, user })
    .catch(() => undefined);
  if (stored) result = stored;

  return {
    id: result.id,
    url: result.url,
    filename: result.filename,
    mimeType: result.mimeType,
    // Payload stores the dimensions of images only
    ...(typeof result.width === 'number' ? { width: result.width } : {}),
    ...(typeof result.height === 'number' ? { height: result.height } : {}),
  };
}
