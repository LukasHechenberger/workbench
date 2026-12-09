import { mock } from 'bun:test';
import type { MCPAccessSettings, MCPPluginConfig } from '@payloadcms/plugin-mcp';
import type { PayloadRequest } from 'payload';
import sharp from 'sharp';
import { z } from 'zod';
import { type UploadMediaOptions, withUploadMedia } from '.';

/** A tiny image in the format */
export const image = (format: 'png' | 'jpeg' | 'webp' | 'avif', size = 4) =>
  sharp({ create: { width: size, height: size, channels: 3, background: '#0a84ff' } })
    .toFormat(format)
    .toBuffer();

/** A tiny image in the format, as base64 */
export const base64 = async (format: 'png' | 'jpeg' | 'webp' | 'avif') =>
  (await image(format)).toString('base64');

/** The start of an MP4 file: enough for its format to be detected */
export const mp4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypmp42'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from('mp42isom'),
]);

/** The message of the error a promise rejects with, `undefined` if it resolves */
export const rejectionMessage = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

const text = (name: string, settings: Record<string, unknown> = {}) => ({
  name,
  type: 'text',
  localized: true,
  ...settings,
});

/** The collections of the test configs, with the fields the tests fill */
export const collections = [
  {
    slug: 'media',
    fields: [
      text('alt', { required: true }),
      text('caption'),
      {
        name: 'category',
        type: 'select',
        options: ['invoice', { label: 'Receipt', value: 'receipt' }],
      },
    ],
  },
  { slug: 'photos', fields: [text('alt', { required: true })] },
  { slug: 'product-images', fields: [text('alt', { required: true }), text('caption')] },
  {
    slug: 'attachments',
    fields: [
      // Inside a row, as the admin shows it
      {
        type: 'row',
        fields: [
          {
            name: 'organization',
            type: 'relationship',
            relationTo: 'organizations',
            required: true,
          },
          { name: 'category', type: 'select', options: ['invoice', 'receipt'] },
        ],
      },
    ],
  },
  { slug: 'organizations', fields: [{ name: 'name', type: 'text' }] },
];

export const localized = {
  collections,
  localization: { localeCodes: ['en', 'de', 'fr', 'it'], defaultLocale: 'en' },
  routes: { api: '/api' },
};
export const notLocalized = { collections, localization: false, routes: { api: '/api' } };

export const mediaPluginOptions: MCPPluginConfig = { collections: { media: { enabled: true } } };

/** Payload's KV store, in memory */
export function memoryKv() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      store.set(key, structuredClone(value));
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    has: async (key: string) => store.has(key),
    keys: async () => [...store.keys()],
    clear: async () => store.clear(),
  };
}

/** A request of an MCP API key with these settings, recording the Local API calls */
export function mcpRequest({
  config = localized,
  settings = { id: 'key-1', media: { create: true } },
  failingLocale,
  kv = memoryKv(),
}: {
  config?: object;
  settings?: Record<string, unknown>;
  failingLocale?: string;
  kv?: ReturnType<typeof memoryKv>;
} = {}) {
  const user = { id: 'admin' };
  const create = mock(async (_options: Record<string, unknown>) => ({
    id: 7,
    url: '/api/media/file/shot.png',
    filename: 'shot.png',
    mimeType: 'image/png',
    width: 4,
    height: 4,
  }));
  const update = mock(async ({ locale }: Record<string, unknown>) => {
    if (locale === failingLocale) throw new Error('Database down');
    return {
      id: 7,
      url: `/api/media/file/shot-${String(locale)}.png`,
      filename: `shot-${String(locale)}.png`,
      mimeType: 'image/png',
      width: 4,
      height: 4,
    };
  });
  // The stored document: the storage adapter may have renamed the file after `create` returned
  const findByID = mock(async (_options: Record<string, unknown>) => ({
    id: 7,
    url: '/api/media/file/shot-stored.png',
    filename: 'shot-stored.png',
    mimeType: 'image/png',
    width: 4,
    height: 4,
  }));
  const payload = { config, create, update, findByID, kv, logger: { warn: mock() } };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with what the tools use
  const req = {
    payload,
    user,
    context: {},
    origin: 'https://cms.example.com',
  } as unknown as PayloadRequest;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the settings the tools read
  const accessSettings = { ...settings, user } as unknown as MCPAccessSettings;

  return { req, user, create, update, findByID, kv, accessSettings };
}

export type McpRequest = ReturnType<typeof mcpRequest>;

/**
 * The plugin options with the tools, and a way to call one as `@payloadcms/plugin-mcp` does:
 * first `overrideAuth`, then the tool's handler
 */
export function setup(options?: UploadMediaOptions, pluginOptions = mediaPluginOptions) {
  const withTool = withUploadMedia(pluginOptions, options);
  const toolNamed = (name: string) => {
    const found = withTool.mcp?.tools?.find((tool) => tool.name === name);
    if (!found) throw new Error(`No tool ${name}`);
    return found;
  };
  const tool = toolNamed(options?.name ?? 'uploadMedia');

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
    request: McpRequest = mcpRequest(),
  ) => {
    const named = toolNamed(name);
    await withTool.overrideAuth?.(request.req, async () => request.accessSettings);
    const parameters = z.object(named.parameters);
    const result = await named.handler(args, request.req, {});
    return { parameters, result: JSON.parse(result.content[0]?.text ?? 'null') as unknown };
  };
  const call = async (args: Record<string, unknown>, request?: McpRequest) =>
    callTool(tool.name, args, request);

  return { withTool, tool, toolNamed, call, callTool };
}
