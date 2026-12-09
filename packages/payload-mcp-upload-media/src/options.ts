import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import type { PayloadRequest, SanitizedConfig } from 'payload';
import { z } from 'zod';
import {
  type ContentCheck,
  defaultMaxBytes,
  defaultMimeTypes,
  isMimeType,
  megabytes,
  UploadMediaError,
} from './decode';
import {
  type FieldOption,
  fieldFromOptions,
  fieldValue,
  type ResolvedField,
  resolveField,
  valueSchema,
} from './fields';
import { routeStorage, type UploadStorage } from './storage';

export type { ResolvedField } from './fields';

/** A custom tool of `@payloadcms/plugin-mcp` (an entry of its `mcp.tools` option) */
export type MCPTool = NonNullable<NonNullable<MCPPluginConfig['mcp']>['tools']>[number];

/**
 * A field the tools fill, e.g. `alt`: a text, a select or a relationship (by its ID). Its
 * settings default to the collection's field config.
 */
export type UploadMediaField =
  | string
  | {
      /** The field's name in the collection, also the tool parameter's name */
      name: string;
      /**
       * Whether the (default locale's) value is required. Default: `true` for `alt`, the field's
       * `required` for other fields
       */
      required?: boolean;
      /**
       * What the field holds, for the agent. Default: "The image's alt text" for `alt`, a select's
       * options, or "The ID of a document in the <collection> collection" for a relationship
       */
      description?: string;
      /**
       * Whether the tools take one value per locale. `false` takes one value, set when the
       * document is created. Default: the field's `localized` (if the config is localized)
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
   * The fields to fill: texts, selects or relationships, per locale if they are localized.
   * Default: `['alt']`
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

export type ResolvedTwoStepOptions = {
  storage: UploadStorage;
  maxBytes: number | undefined;
  expiresIn: number;
  createName: string;
  completeName: string;
};

export type ResolvedOptions = {
  collection: string;
  fields: FieldOption[];
  /** The fields' settings for a config, from the collection's field config */
  fieldsFor: (config: SanitizedConfig | undefined) => ResolvedField[];
  /** The base64 tool's description for a config */
  descriptionFor: (config: SanitizedConfig | undefined) => string;
  mimeTypes: readonly string[];
  /** What the tools upload, for their descriptions: `'image'` if only images are accepted */
  kind: 'image' | 'file';
  checkContent: ContentCheck | undefined;
  maxBytes: number;
  name: string;
  twoStep: ResolvedTwoStepOptions | undefined;
};

/** Names joined with commas and "and", e.g. "`owner`, `project` and `category`" */
function listOf(fields: ResolvedField[]) {
  const names = fields.map((field) => `\`${field.name}\``);
  const last = names.pop();
  return names.length > 0 ? `${names.join(', ')} and ${last}` : (last ?? '');
}

/** The fields for the tools' descriptions, e.g. "its `alt` per locale and its `category`" */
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
  const fields = (options.fields ?? ['alt']).map((field): FieldOption =>
    typeof field === 'string' ? { name: field } : field,
  );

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

  const fieldsByConfig = new WeakMap<object, ResolvedField[]>();
  const fieldsFor = (config: SanitizedConfig | undefined) => {
    if (!config) return fields.map((field) => fieldFromOptions(field, kind));

    let resolved = fieldsByConfig.get(config);
    if (!resolved) {
      resolved = fields.map((field) => resolveField(field, { collection, config, kind }));
      fieldsByConfig.set(config, resolved);
    }
    return resolved;
  };
  const descriptionFor = (config: SanitizedConfig | undefined) => {
    if (options.description !== undefined) return options.description;

    const list = fieldsList(fieldsFor(config));
    return (
      `Upload ${kind === 'image' ? 'an image' : 'a file'} to the "${collection}" collection${list ? `, with ${list}` : ''}. ` +
      `Returns the new document's id, to reference it in other documents, and its URL. Takes ` +
      `${mimeTypes.join(', ')} up to ${megabytes(maxBytes)}, as base64` +
      (twoStep
        ? `: only for small files (about 50 KB), since you write every base64 character. For ` +
          `bigger files, and any file on disk, use ${twoStep.createName} and ` +
          `${twoStep.completeName}, which upload the file with curl.`
        : '.') +
      ` Only for API keys with "${collectionSettingsLabel(collection)}: create".`
    );
  };

  return {
    collection,
    fields,
    fieldsFor,
    descriptionFor,
    mimeTypes,
    kind,
    checkContent,
    maxBytes,
    name,
    twoStep,
  };
}

/** The field parameters, which depend on the config's locales and the fields' config */
export function textParameters(fields: ResolvedField[], localization: Localization) {
  const shape: z.ZodRawShape = {};

  for (const field of fields) {
    const text = (description: string) => valueSchema(field, description);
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

/** The values to write, per locale (`unlocalized` without localization), from parsed arguments */
export type TextsByLocale = Record<string, Record<string, number | string>>;

/** The key of the texts without localization */
export const unlocalized = '';

export function textsByLocale(
  fields: ResolvedField[],
  localization: Localization,
  args: Record<string, unknown>,
): TextsByLocale {
  const texts: TextsByLocale = {};
  const add = (locale: string, field: ResolvedField, value: unknown) => {
    const written = fieldValue(field, value);
    if (written !== undefined) texts[locale] = { ...texts[locale], [field.name]: written };
  };

  for (const field of fields) {
    const value = args[field.name];
    if (localization && !field.localized) {
      // Set with the create, which writes the default locale
      add(localization.defaultLocale, field, value);
    } else if (localization) {
      const perLocale = isRecord(value) ? value : {};
      for (const locale of localization.locales) add(locale, field, perLocale[locale]);
    } else {
      add(unlocalized, field, value);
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

/** A tool's description and parameters for a config */
type ToolDefinition = { description: string; parameters: z.ZodRawShape };

/**
 * A tool whose description and parameters depend on the config (its locales and the collection's
 * fields), plus `prepare`, which sets them for a config. The plugin reads a tool's description and
 * parameters on each request, after `overrideAuth`, which calls `prepare`.
 */
export function localizedTool(
  tool: Omit<MCPTool, 'description' | 'parameters'>,
  definitionFor: (config: SanitizedConfig | undefined) => ToolDefinition,
) {
  const definitionsByConfig = new WeakMap<object, ToolDefinition | Error>();
  let definition = definitionFor(undefined);

  /** The tool's definition for a config, or the error of a `fields` entry that doesn't fit it */
  const definitionOf = (config: SanitizedConfig) => {
    let configDefinition = definitionsByConfig.get(config);
    if (!configDefinition) {
      try {
        configDefinition = definitionFor(config);
      } catch (error) {
        configDefinition = error instanceof Error ? error : new Error(String(error));
      }
      definitionsByConfig.set(config, configDefinition);
    }
    return configDefinition;
  };

  return {
    tool: {
      ...tool,
      // A misconfigured tool fails on its own calls only, not the whole MCP endpoint
      handler: async (args, req, extra) => {
        const configDefinition = definitionOf(req.payload.config);
        if (configDefinition instanceof Error) {
          throw new UploadMediaError(configDefinition.message, { cause: configDefinition });
        }
        return tool.handler(args, req, extra);
      },
      get description() {
        return definition.description;
      },
      get parameters() {
        return definition.parameters;
      },
    } satisfies MCPTool,
    prepare: (config: SanitizedConfig) => {
      const configDefinition = definitionOf(config);
      definition =
        configDefinition instanceof Error
          ? {
              description: `This tool is misconfigured and doesn't work: ${configDefinition.message}`,
              parameters: {},
            }
          : configDefinition;
    },
  };
}

/** A tool result: the value as JSON text */
export const jsonResult = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, undefined, 2) }],
});
