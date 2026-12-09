import type { PayloadRequest, SanitizedConfig } from 'payload';
import { z } from 'zod';
import { decodeUpload, megabytes, UploadMediaError } from './decode';
import { createDocument } from './document';
import {
  apiKeyMayCreate,
  collectionSettingsLabel,
  getLocalization,
  jsonResult,
  localizedTool,
  mimeTypeParameter,
  type ResolvedOptions,
  textParameters,
  textsByLocale,
} from './options';

/** Refuses API keys without "<Collection>: create" */
export function checkApiKeyMayCreate(req: PayloadRequest, collection: string) {
  if (!apiKeyMayCreate(req, collection)) {
    throw new UploadMediaError(
      `This API key may not create documents in "${collection}". Enable ` +
        `"${collectionSettingsLabel(collection)}: create" on the key in the admin.`,
    );
  }
}

/** The `uploadMedia` tool: the file as base64 in the tool call */
export function createUploadMediaTool(options: ResolvedOptions) {
  return localizedTool(
    {
      name: options.name,
      handler: async (args: Record<string, unknown>, req: PayloadRequest) => {
        const { config } = req.payload;
        const localization = getLocalization(config);
        const parsed: Record<string, unknown> = z.object(parameters(config)).parse(args);

        checkApiKeyMayCreate(req, options.collection);
        const file = await decodeUpload(
          {
            data: String(parsed.data),
            filename: String(parsed.filename),
            mimeType: String(parsed.mimeType),
          },
          options,
        );

        return jsonResult(
          await createDocument({
            collection: options.collection,
            file,
            localization,
            req,
            texts: textsByLocale(options.fieldsFor(config), localization, parsed),
          }),
        );
      },
    },
    (config) => ({ description: options.descriptionFor(config), parameters: parameters(config) }),
  );

  function parameters(config: SanitizedConfig | undefined): z.ZodRawShape {
    return {
      data: z
        .string()
        .min(1)
        .describe(
          `The image file, base64-encoded (a data URL works too). At most ${megabytes(options.maxBytes)} before encoding.`,
        ),
      filename: z.string().min(1).describe('The file name, e.g. "photo.webp"'),
      mimeType: mimeTypeParameter(options),
      ...textParameters(options.fieldsFor(config), config && getLocalization(config)),
    };
  }
}
