import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import type { PayloadRequest, SanitizedConfig } from 'payload';
import { z } from 'zod';
import {
  decodeUpload,
  defaultMaxBytes,
  megabytes,
  supportedMimeTypes,
  type SupportedMimeType,
  UploadMediaError,
} from './decode';

/** A custom tool of `@payloadcms/plugin-mcp` (an entry of its `mcp.tools` option) */
export type MCPTool = NonNullable<NonNullable<MCPPluginConfig['mcp']>['tools']>[number];

/** A localized text field the tool fills, e.g. `alt` */
export type UploadMediaField =
  | string
  | {
      /** The field's name in the collection, also the tool parameter's name */
      name: string;
      /** Whether the default locale's text is required. Default: `true` */
      required?: boolean;
      /** What the field holds, for the agent. Default: "The image's alt text" for `alt` */
      description?: string;
    };

/** Options of the `uploadMedia` tool */
export type UploadMediaOptions = {
  /** The slug of the upload collection. Default: `'media'` */
  collection?: string;
  /** The text fields to fill, per locale if the config is localized. Default: `['alt']` */
  fields?: UploadMediaField[];
  /** The accepted image formats. Default: JPEG, PNG, WebP, GIF and AVIF */
  mimeTypes?: SupportedMimeType[];
  /** The largest accepted file, in bytes (before base64). Default: 3 MB */
  maxBytes?: number;
  /** The tool's name. Default: `'uploadMedia'` */
  name?: string;
  /** The tool's description, for the agent. Default: generated from the other options */
  description?: string;
};

/** Where the access settings of the request's MCP API key are kept in `req.context` */
export const mcpAccessSettingsContextKey = 'mcpAccessSettings';

/** The parameters every upload has; text fields can't use these names */
const fileParameterNames = new Set(['data', 'filename', 'mimeType']);

/** The way `@payloadcms/plugin-mcp` names a slug in the API key's settings */
export const toCamelCase = (value: string) =>
  value
    .replaceAll(/[-_\s]+(.)?/g, (_, char?: string) => (char ? char.toUpperCase() : ''))
    .replace(/^(.)/, (char) => char.toLowerCase());

/** The label of a collection's settings on an API key in the admin, e.g. "Media" */
export const collectionSettingsLabel = (slug: string) =>
  `${slug.charAt(0).toUpperCase()}${toCamelCase(slug).slice(1)}`;

type ResolvedField = { name: string; required: boolean; description: string };

type ResolvedOptions = {
  collection: string;
  fields: ResolvedField[];
  mimeTypes: readonly SupportedMimeType[];
  maxBytes: number;
  name: string;
  description: string;
};

/** The locales of a config, `undefined` if it isn't localized */
type Localization = { locales: string[]; defaultLocale: string } | undefined;

export function getLocalization(config: Pick<SanitizedConfig, 'localization'>): Localization {
  const { localization } = config;
  if (!localization) return undefined;

  return { locales: localization.localeCodes, defaultLocale: localization.defaultLocale };
}

function resolveOptions(options: UploadMediaOptions): ResolvedOptions {
  const {
    collection = 'media',
    mimeTypes = [...supportedMimeTypes],
    maxBytes = defaultMaxBytes,
    name = 'uploadMedia',
  } = options;

  const fields = (options.fields ?? ['alt']).map((field): ResolvedField => {
    const {
      name: fieldName,
      required = true,
      description,
    } = typeof field === 'string' ? { name: field } : field;
    return {
      name: fieldName,
      required,
      description:
        description ?? (fieldName === 'alt' ? "The image's alt text" : `The "${fieldName}" text`),
    };
  });

  for (const field of fields) {
    if (fileParameterNames.has(field.name)) {
      throw new Error(`uploadMedia: the field name "${field.name}" is taken by a file parameter.`);
    }
  }
  if (new Set(fields.map((field) => field.name)).size !== fields.length) {
    throw new Error('uploadMedia: `fields` lists a field twice.');
  }
  const unsupported = mimeTypes.filter(
    (mimeType) => !(supportedMimeTypes as readonly string[]).includes(mimeType),
  );
  if (unsupported.length > 0 || mimeTypes.length === 0) {
    throw new Error(
      `uploadMedia: \`mimeTypes\` must be some of ${supportedMimeTypes.join(', ')}` +
        (unsupported.length > 0 ? `, not ${unsupported.join(', ')}.` : '.'),
    );
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('uploadMedia: `maxBytes` must be a positive number.');
  }

  const fieldNames = fields.map((field) => `\`${field.name}\``).join(', ');
  const description =
    options.description ??
    `Upload an image to the "${collection}" collection, with its ${fieldNames} per locale. ` +
      `Returns the new document's id, to reference it in other documents, and its URL. Takes ` +
      `${mimeTypes.join(', ')} up to ${megabytes(maxBytes)}, as base64. Only for API keys with ` +
      `"${collectionSettingsLabel(collection)}: create".`;

  return { collection, fields, mimeTypes, maxBytes, name, description };
}

const text = (description: string) => z.string().trim().min(1).describe(description);

/** The tool's parameters, which depend on the config's locales */
function buildParameters(options: ResolvedOptions, localization: Localization): z.ZodRawShape {
  const { maxBytes, mimeTypes } = options;
  const [first, ...rest] = mimeTypes;
  if (!first) throw new Error('uploadMedia: `mimeTypes` is empty.');
  const shape: z.ZodRawShape = {
    data: z
      .string()
      .min(1)
      .describe(
        `The image file, base64-encoded (a data URL works too). At most ${megabytes(maxBytes)} before encoding.`,
      ),
    filename: z.string().min(1).describe('The file name, e.g. "photo.webp"'),
    mimeType: z.enum([first, ...rest]).describe("The file's MIME type"),
  };

  for (const field of options.fields) {
    if (!localization) {
      shape[field.name] = field.required
        ? text(field.description)
        : text(field.description).optional();
      continue;
    }

    const { locales, defaultLocale } = localization;
    const perLocale = z
      .object(
        Object.fromEntries(
          locales.map((locale) => {
            const localeText = text(
              `${field.description} in "${locale}"${locale === defaultLocale ? ' (the default locale)' : ''}`,
            );
            return [
              locale,
              field.required && locale === defaultLocale ? localeText : localeText.optional(),
            ];
          }),
        ),
      )
      .strict()
      .describe(
        `${field.description} per locale (${locales.join(', ')}). ` +
          (field.required ? `"${defaultLocale}" is required; ` : '') +
          'locales left out are not set.',
      );
    shape[field.name] = field.required ? perLocale : perLocale.optional();
  }

  return shape;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Whether the request's MCP API key may create documents in the collection */
export function apiKeyMayCreate(req: PayloadRequest, collection: string) {
  const settings = req.context[mcpAccessSettingsContextKey];
  const collectionSettings = isRecord(settings) ? settings[toCamelCase(collection)] : undefined;

  return isRecord(collectionSettings) && collectionSettings.create === true;
}

/** What the tool returns */
export type UploadMediaResult = {
  id: number | string;
  url: string | null | undefined;
  filename: string | null | undefined;
  mimeType: string | null | undefined;
};

type UploadDoc = { id: number | string; url?: string | null; filename?: string | null } & {
  mimeType?: string | null;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Creates a document from an image file: the default locale's texts first, then one update per
 * other locale. Goes through Payload's access control as the API key's user, and through the
 * collection's upload path, so the collection's storage adapter stores the file.
 */
async function uploadMedia(
  options: ResolvedOptions,
  args: Record<string, unknown>,
  req: PayloadRequest,
): Promise<UploadMediaResult> {
  const { collection, fields } = options;
  const localization = getLocalization(req.payload.config);
  const parsed: Record<string, unknown> = z
    .object(buildParameters(options, localization))
    .parse(args);
  const { data, filename, mimeType, ...texts } = parsed;

  if (!apiKeyMayCreate(req, collection)) {
    throw new UploadMediaError(
      `This API key may not create documents in "${collection}". Enable ` +
        `"${collectionSettingsLabel(collection)}: create" on the key in the admin.`,
    );
  }

  const file = await decodeUpload(
    { data: String(data), filename: String(filename), mimeType: String(mimeType) },
    options,
  );
  const { payload, user } = req;

  // Per locale (or `undefined` without localization), the texts to write
  const textsByLocale = new Map<string | undefined, Record<string, string>>();
  const addText = (locale: string | undefined, field: string, value: unknown) => {
    if (typeof value !== 'string') return;
    textsByLocale.set(locale, { ...textsByLocale.get(locale), [field]: value });
  };
  for (const field of fields) {
    const value = texts[field.name];
    if (localization) {
      const perLocale = isRecord(value) ? value : {};
      for (const locale of localization.locales) addText(locale, field.name, perLocale[locale]);
    } else {
      addText(undefined, field.name, value);
    }
  }

  const firstLocale = localization?.defaultLocale;
  // Payload's own access control, as the API key's user
  const created = (await payload.create({
    collection,
    data: textsByLocale.get(firstLocale) ?? {},
    file,
    ...(firstLocale ? { locale: firstLocale } : {}),
    overrideAccess: false,
    req,
    user,
  })) as UploadDoc;

  // The latest state of the document: the storage adapter may rename the file on a write
  let result = created;
  for (const locale of localization?.locales ?? []) {
    const localeTexts = textsByLocale.get(locale);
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

  return {
    id: result.id,
    url: result.url,
    filename: result.filename,
    mimeType: result.mimeType,
  };
}

/**
 * The `uploadMedia` tool, plus `prepare`, which sets its parameters for a config's locales. The
 * plugin reads a tool's parameters on each request, after `overrideAuth`, which calls `prepare`.
 */
export function createUploadMediaTool(options: UploadMediaOptions = {}) {
  const resolved = resolveOptions(options);
  const parametersByConfig = new WeakMap<object, z.ZodRawShape>();
  let parameters = buildParameters(resolved, undefined);

  const tool = {
    name: resolved.name,
    description: resolved.description,
    get parameters() {
      return parameters;
    },
    handler: async (args: Record<string, unknown>, req: PayloadRequest) => {
      const result = await uploadMedia(resolved, args, req);

      return { content: [{ type: 'text' as const, text: JSON.stringify(result, undefined, 2) }] };
    },
  } satisfies MCPTool;

  const prepare = (config: SanitizedConfig) => {
    let configParameters = parametersByConfig.get(config);
    if (!configParameters) {
      configParameters = buildParameters(resolved, getLocalization(config));
      parametersByConfig.set(config, configParameters);
    }
    parameters = configParameters;
  };

  return { tool, prepare, options: resolved };
}
