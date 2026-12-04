import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import type { PayloadRequest, SanitizedConfig } from 'payload';
import { z } from 'zod';
import { defaultMaxBytes, megabytes, supportedMimeTypes, type SupportedMimeType } from './decode';
import { routeStorage, type UploadStorage } from './storage';

/** A custom tool of `@payloadcms/plugin-mcp` (an entry of its `mcp.tools` option) */
export type MCPTool = NonNullable<NonNullable<MCPPluginConfig['mcp']>['tools']>[number];

/** A localized text field the tools fill, e.g. `alt` */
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
  /** The text fields to fill, per locale if the config is localized. Default: `['alt']` */
  fields?: UploadMediaField[];
  /** The accepted image formats. Default: JPEG, PNG, WebP, GIF and AVIF */
  mimeTypes?: SupportedMimeType[];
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

export type ResolvedField = { name: string; required: boolean; description: string };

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
  mimeTypes: readonly SupportedMimeType[];
  maxBytes: number;
  name: string;
  description: string;
  twoStep: ResolvedTwoStepOptions | undefined;
};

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
  if (!isPositive(maxBytes)) {
    throw new Error('uploadMedia: `maxBytes` must be a positive number.');
  }

  const twoStep = resolveTwoStep(options.twoStep);
  const fieldNames = fields.map((field) => `\`${field.name}\``).join(', ');
  const description =
    options.description ??
    `Upload an image to the "${collection}" collection, with its ${fieldNames} per locale. ` +
      `Returns the new document's id, to reference it in other documents, and its URL. Takes ` +
      `${mimeTypes.join(', ')} up to ${megabytes(maxBytes)}, as base64` +
      (twoStep
        ? `: only for small files (about 50 KB), since you write every base64 character. For ` +
          `bigger files, and any file on disk, use ${twoStep.createName} and ` +
          `${twoStep.completeName}, which upload the file with curl.`
        : '.') +
      ` Only for API keys with "${collectionSettingsLabel(collection)}: create".`;

  return { collection, fields, mimeTypes, maxBytes, name, description, twoStep };
}

const text = (description: string) => z.string().trim().min(1).describe(description);

/** The text field parameters, which depend on the config's locales */
export function textParameters(options: ResolvedOptions, localization: Localization) {
  const shape: z.ZodRawShape = {};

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

/** The `mimeType` parameter */
export function mimeTypeParameter(options: ResolvedOptions) {
  const [first, ...rest] = options.mimeTypes;
  if (!first) throw new Error('uploadMedia: `mimeTypes` is empty.');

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
    if (localization) {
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
