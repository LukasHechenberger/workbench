import { type FlattenedField, flattenAllFields, type SanitizedConfig } from 'payload';
import { z } from 'zod';
import type { UploadMediaField } from './options';

/** A field of the `fields` option, as given */
export type FieldOption = Exclude<UploadMediaField, string>;

/** A field the tools fill, with its parameter's settings */
export type ResolvedField = {
  name: string;
  required: boolean;
  description: string;
  localized: boolean;
  /** The accepted values of a select or radio field */
  values?: [string, ...string[]];
  /** Whether the value is the ID of a document with numeric IDs, so it's sent as a number */
  numericId?: boolean;
};

/** The field types whose value an agent can give as one string */
const supportedTypes = new Set<FlattenedField['type']>([
  'code',
  'date',
  'email',
  'radio',
  'relationship',
  'select',
  'text',
  'textarea',
  'upload',
]);

type FieldsConfig = Pick<SanitizedConfig, 'collections' | 'localization'> & {
  db?: { defaultIDType?: 'number' | 'text' };
};

/** A collection's fields, with the ones in rows, collapsibles and unnamed tabs at the top */
function collectionFields(config: FieldsConfig, slug: string): FlattenedField[] | undefined {
  const collection = config.collections?.find((candidate) => candidate.slug === slug);
  if (!collection) return undefined;

  return collection.flattenedFields ?? flattenAllFields({ fields: collection.fields });
}

/** Whether a collection's documents have numeric IDs (a custom `id` field or the database's) */
function hasNumericIds(config: FieldsConfig, slug: string) {
  const idField = collectionFields(config, slug)?.find((field) => field.name === 'id');
  if (idField) return idField.type === 'number';
  return config.db?.defaultIDType === 'number';
}

const quoted = (values: readonly string[]) => values.map((value) => `"${value}"`).join(', ');

/** Whether a field is required by default: `alt` always (as before 0.3), others as configured */
const requiredByDefault = (name: string, configured: boolean) => name === 'alt' || configured;

/**
 * A field's settings without the collection's config, e.g. for the description the plugin reads
 * when it starts: only what the options say, so it claims no locales the field may not have
 */
export function fieldFromOptions(option: FieldOption, kind: 'image' | 'file'): ResolvedField {
  const { name } = option;
  return {
    name,
    required: option.required ?? requiredByDefault(name, false),
    localized: option.localized === true,
    description:
      option.description ?? (name === 'alt' ? `The ${kind}'s alt text` : `The "${name}" value`),
  };
}

/**
 * A field's settings from the collection's field config: `localized`, `required`, a select's
 * values and a relationship's ID type. The options' `localized`, `required` and `description` win.
 */
export function resolveField(
  option: FieldOption,
  {
    collection,
    config,
    kind,
  }: { collection: string; config: FieldsConfig; kind: 'image' | 'file' },
): ResolvedField {
  const { name } = option;
  const fields = collectionFields(config, collection);
  if (!fields) {
    throw new Error(`uploadMedia: the config has no collection "${collection}".`);
  }
  const field = fields.find((candidate) => candidate.name === name);
  if (!field) {
    throw new Error(
      `uploadMedia: the "${collection}" collection has no field "${name}" (in \`fields\`). ` +
        `Its fields: ${quoted(fields.map((candidate) => candidate.name))}.`,
    );
  }
  if (!supportedTypes.has(field.type)) {
    throw new Error(
      `uploadMedia: the field "${name}" of "${collection}" is a ${field.type} field, which the ` +
        `tools can't fill. They take ${[...supportedTypes].join(', ')} fields.`,
    );
  }
  if ('hasMany' in field && field.hasMany === true) {
    throw new Error(
      `uploadMedia: the field "${name}" of "${collection}" takes several values (\`hasMany\`), ` +
        "which the tools don't support.",
    );
  }

  const localized = Boolean(config.localization) && (option.localized ?? field.localized === true);
  const required =
    option.required ?? requiredByDefault(name, 'required' in field && field.required === true);
  const base = { name, required, localized };

  switch (field.type) {
    case 'radio':
    case 'select': {
      const [first, ...rest] = field.options.map((value) =>
        typeof value === 'string' ? value : value.value,
      );
      if (!first)
        throw new Error(`uploadMedia: the field "${name}" of "${collection}" has no options.`);
      const values: [string, ...string[]] = [first, ...rest];
      return {
        ...base,
        values,
        description: option.description ?? `The "${name}": one of ${quoted(values)}`,
      };
    }
    case 'relationship':
    case 'upload': {
      const { relationTo } = field;
      if (typeof relationTo !== 'string') {
        throw new Error(
          `uploadMedia: the field "${name}" of "${collection}" relates to several collections, ` +
            "which the tools don't support.",
        );
      }
      return {
        ...base,
        numericId: hasNumericIds(config, relationTo),
        description: option.description ?? `The ID of a document in the "${relationTo}" collection`,
      };
    }
    default: {
      return {
        ...base,
        description:
          option.description ?? (name === 'alt' ? `The ${kind}'s alt text` : `The "${name}" text`),
      };
    }
  }
}

/** The schema of one value of a field */
export function valueSchema(field: ResolvedField, description: string) {
  if (field.values) return z.enum(field.values).describe(description);

  const text = z.string().trim().min(1);
  return (field.numericId ? text.regex(/^\d+$/, 'Expected a numeric ID') : text).describe(
    description,
  );
}

/** A value to write: a numeric ID as a number, anything else as the string it is */
export function fieldValue(field: ResolvedField, value: unknown) {
  if (typeof value !== 'string') return undefined;
  return field.numericId && /^\d+$/.test(value) ? Number(value) : value;
}
