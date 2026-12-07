import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import type { PayloadRequest, SanitizedConfig } from 'payload';
import { z } from 'zod';
import {
  type ContentCheck,
  defaultMaxBytes,
  defaultMimeTypes,
  isMimeType,
  megabytes,
} from './decode';
import { routeStorage, type UploadStorage } from './storage';

/** A custom tool of `@payloadcms/plugin-mcp` (an entry of its `mcp.tools` option) */
export type MCPTool = NonNullable<NonNullable<MCPPluginConfig['mcp']>['tools']>[number];

/** A text field the tools fill, e.g. `alt`: per locale if the config is localized */
export type UploadMediaField =
  | string
  | {
      /** The field's name in the collection, also the tool parameter's name */
      name: string;
      /** Whether the (default locale's) value is required. Default: `true` */
      required?: boolean;
      /** What the field holds, for the agent. Default: "The image's alt text" for `alt` */
      description?: string;
      /**
       * `false` for a field that isn't localized, such as a select or a relationship (by its id,
       * as a string): the tools then take one value, set when the document is created. Default:
       * `true`, one value per locale if the config is localized
       */
      localized?: boolean;
    };

/** Options of the two-step upload (`createMediaUpload`, then `completeMediaUpload`) */
export type TwoStepUploadOptions = {
  /**
   * Where the file goes between the two steps. Default: `routeStorage()`, a route on the Payload
   * server that keeps the file in Payload's KV store. `vercelBlobStorage()` (from
   * `@lhechenberger/payload-mcp-upload-media/vercel-blob`) uploads straight to Vercel Blob.
   */
  storage?: UploadStorage;
  /** The largest accepted file, in bytes. Default (and upper limit): the storage's `maxBytes` */
  maxBytes?: number;
  /** How long an upload URL is valid, in seconds. Default: 600 (10 minutes) */
  expiresIn?: number;
  /** The first tool's name. Default: `'createMediaUpload'` */
  createName?: string;
  /** The second tool's name. Default: `'completeMediaUpload'` */
  completeName?: string;
};

/** Options of the tools */
export type UploadMediaOptions = {
  /** The slug of the upload collection. Default: `'media'` */
  collection?: string;
  /**
   * The text fields to fill, per locale if the config is localized (unless a field is
   * `localized: false`). Default: `['alt']`
   */
  fields?: UploadMediaField[];
  /**
   * The accepted MIME types, or patterns such as `video/*` (`*\/*` for any). Default: JPEG, PNG,
   * WebP, GIF and AVIF images. The collection's own `upload.mimeTypes` still applies.
   */
  mimeTypes?: string[];
  /**
   * An additional check of each file's content, after the built-in one (the format detected from
   * its bytes must match the MIME type). Throw an `UploadMediaError` to refuse the file.
   */
  checkContent?: ContentCheck;
  /** The largest file `uploadMedia` takes as base64, in bytes (before base64). Default: 3 MB */
  maxBytes?: number;
  /** The base64 tool's name. Default: `'uploadMedia'` */
  name?: string;
  /** The base64 tool's description, for the agent. Default: generated from the other options */
  description?: string;
  /** The two-step upload for bigger files, or `false` for only `uploadMedia`. Default: on */
  twoStep?: TwoStepUploadOptions | false;
};

/** Where the access settings of the request's MCP API key are kept in `req.context` */
export const mcpAccessSettingsContextKey = 'mcpAccessSettings';

/** The parameters of the tools' files; text fields can't use these names */
const fileParameterNames = new Set(['data', 'filename', 'mimeType', 'size', 'uploadId']);

/** The way `@payloadcms/plugin-mcp` names a slug in the API key's settings */
export const toCamelCase = (value: string) =>
  value
    .replaceAll(/[-_\s]+(.)?/g, (_, char?: string) => (char ? char.toUpperCase() : ''))
    .replace(/^(.)/, (char) => char.toLowerCase());

/** The label of a collection's settings on an API key in the admin, e.g. "Media" */
export const collectionSettingsLabel = (slug: string) =>
  `${slug.charAt(0).toUpperCase()}${toCamelCase(slug).slice(1)}`;

export type ResolvedField = {
  name: string;
  required: boolean;
  description: string;
  localized: boolean;
};

export type ResolvedTwoStepOptions = {
  storage: UploadStorage;
  maxBytes: number | undefined;
  expiresIn: number;
  createName: string;
  completeName: string;
};

export type ResolvedOptions = {
  collection: string;
  fields: ResolvedField[];
  mimeTypes: readonly string[];
  /** What the tools upload, for their descriptions: `'image'` if only images are accepted */
  kind: 'image' | 'file';
  checkContent: ContentCheck | undefined;
  maxBytes: number;
  name: string;
  description: string;
  twoStep: ResolvedTwoStepOptions | undefined;
};

const listOf = (fields: ResolvedField[]) => fields.map((field) => `\`${field.name}\``).join(', ');

/** The fields for the tools' descriptions, e.g. "its `alt` per locale and its `kind`" */
export function fieldsList(fields: ResolvedField[]) {
  const localized = fields.filter((field) => field.localized);
  const other = fields.filter((field) => !field.localized);
  const parts = [
    ...(localized.length > 0 ? [`its ${listOf(localized)} per locale`] : []),
    ...(other.length > 0 ? [`its ${listOf(other)}`] : []),
  ];
  return parts.join(' and ');
}

/** The locales of a config, `undefined` if it isn't localized */
export type Localization = { locales: string[]; defaultLocale: string } | undefined;

export function getLocalization(config: Pick<SanitizedConfig, 'localization'>): Localization {
  const { localization } = config;
  if (!localization) return undefined;

  return { locales: localization.localeCodes, defaultLocale: localization.defaultLocale };
}

const isPositive = (value: number) => Number.isFinite(value) && value > 0;

function resolveTwoStep(options: TwoStepUploadOptions | false | undefined) {
  if (options === false) return undefined;

  const {
    storage = routeStorage(),
    maxBytes,
    expiresIn = 600,
    createName = 'createMediaUpload',
    completeName = 'completeMediaUpload',
  } = options ?? {};
  if (maxBytes !== undefined && !isPositive(maxBytes)) {
    throw new Error('uploadMedia: `twoStep.maxBytes` must be a positive number.');
  }
  if (!isPositive(expiresIn)) {
    throw new Error('uploadMedia: `twoStep.expiresIn` must be a positive number of seconds.');
  }

  return { storage, maxBytes, expiresIn, createName, completeName };
}

export function resolveOptions(options: UploadMediaOptions): ResolvedOptions {
  const {
    collection = 'media',
    mimeTypes = [...defaultMimeTypes],
    checkContent,
    maxBytes = defaultMaxBytes,
    name = 'uploadMedia',
  } = options;

  const kind = mimeTypes.every((mimeType) => mimeType.toLowerCase().startsWith('image/'))
    ? 'image'
    : 'file';
  const fields = (options.fields ?? ['alt']).map((field): ResolvedField => {
    const {
      name: fieldName,
      required = true,
      description,
      localized = true,
    } = typeof field === 'string' ? { name: field } : field;
    return {
      name: fieldName,
      required,
      description:
        description ??
        (fieldName === 'alt'
          ? `The ${kind}'s alt text`
          : `The "${fieldName}" ${localized ? 'text' : 'value'}`),
      localized,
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
  const invalid = mimeTypes.filter((mimeType) => !isMimeType(mimeType, { wildcards: true }));
  if (invalid.length > 0 || mimeTypes.length === 0) {
    throw new Error(
      'uploadMedia: `mimeTypes` must list MIME types such as "image/png" or patterns such as ' +
        `"video/*"${invalid.length > 0 ? `, not ${invalid.map((value) => `"${value}"`).join(', ')}` : ''}.`,
    );
  }
  if (!isPositive(maxBytes)) {
    throw new Error('uploadMedia: `maxBytes` must be a positive number.');
  }

  const twoStep = resolveTwoStep(options.twoStep);
  const description =
    options.description ??
    `Upload ${kind === 'image' ? 'an image' : 'a file'} to the "${collection}" collection${fieldsList(fields) ? `, with ${fieldsList(fields)}` : ''}. ` +
      `Returns the new document's id, to reference it in other documents, and its URL. Takes ` +
      `${mimeTypes.join(', ')} up to ${megabytes(maxBytes)}, as base64` +
      (twoStep
        ? `: only for small files (about 50 KB), since you write every base64 character. For ` +
          `bigger files, and any file on disk, use ${twoStep.createName} and ` +
          `${twoStep.completeName}, which upload the file with curl.`
        : '.') +
      ` Only for API keys with "${collectionSettingsLabel(collection)}: create".`;

  return {
    collection,
    fields,
    mimeTypes,
    kind,
    checkContent,
    maxBytes,
    name,
    description,
    twoStep,
  };
}

const text = (description: string) => z.string().trim().min(1).describe(description);

/** The text field parameters, which depend on the config's locales */
export function textParameters(options: ResolvedOptions, localization: Localization) {
  const shape: z.ZodRawShape = {};

  for (const field of options.fields) {
    if (!localization || !field.localized) {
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

/** The `mimeType` parameter: a choice of the accepted ones, or a string if they are patterns */
export function mimeTypeParameter(options: ResolvedOptions) {
  const [first, ...rest] = options.mimeTypes;
  if (!first) throw new Error('uploadMedia: `mimeTypes` is empty.');

  if (options.mimeTypes.some((mimeType) => mimeType.includes('*'))) {
    return z
      .string()
      .min(1)
      .describe(
        `The file's MIME type, e.g. "video/mp4". Accepted: ${options.mimeTypes.join(', ')}`,
      );
  }
  return z.enum([first, ...rest]).describe("The file's MIME type");
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** The texts to write, per locale (`undefined` without localization), from parsed arguments */
export type TextsByLocale = Record<string, Record<string, string>>;

/** The key of the texts without localization */
export const unlocalized = '';

export function textsByLocale(
  options: ResolvedOptions,
  localization: Localization,
  args: Record<string, unknown>,
): TextsByLocale {
  const texts: TextsByLocale = {};
  const add = (locale: string, field: string, value: unknown) => {
    if (typeof value === 'string') texts[locale] = { ...texts[locale], [field]: value };
  };

  for (const field of options.fields) {
    const value = args[field.name];
    if (localization && !field.localized) {
      // Set with the create, which writes the default locale
      add(localization.defaultLocale, field.name, value);
    } else if (localization) {
      const perLocale = isRecord(value) ? value : {};
      for (const locale of localization.locales) add(locale, field.name, perLocale[locale]);
    } else {
      add(unlocalized, field.name, value);
    }
  }

  return texts;
}

/** The MCP API key's access settings of the request, kept by `overrideAuth` */
export function accessSettings(req: PayloadRequest) {
  const settings = req.context[mcpAccessSettingsContextKey];
  return isRecord(settings) ? settings : undefined;
}

/** Whether the request's MCP API key may create documents in the collection */
export function apiKeyMayCreate(req: PayloadRequest, collection: string) {
  const collectionSettings = accessSettings(req)?.[toCamelCase(collection)];

  return isRecord(collectionSettings) && collectionSettings.create === true;
}

/**
 * A tool whose parameters depend on the config's locales, plus `prepare`, which sets them for a
 * config. The plugin reads a tool's parameters on each request, after `overrideAuth`, which calls
 * `prepare`.
 */
export function localizedTool(
  tool: Omit<MCPTool, 'parameters'>,
  parametersFor: (localization: Localization) => z.ZodRawShape,
) {
  const parametersByConfig = new WeakMap<object, z.ZodRawShape>();
  let parameters = parametersFor(undefined);

  return {
    tool: {
      ...tool,
      get parameters() {
        return parameters;
      },
    } satisfies MCPTool,
    prepare: (config: SanitizedConfig) => {
      let configParameters = parametersByConfig.get(config);
      if (!configParameters) {
        configParameters = parametersFor(getLocalization(config));
        parametersByConfig.set(config, configParameters);
      }
      parameters = configParameters;
    },
  };
}

/** A tool result: the value as JSON text */
export const jsonResult = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, undefined, 2) }],
});
