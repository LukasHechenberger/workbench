import { describe, expect, mock, test } from 'bun:test';
import type { MCPAccessSettings, MCPPluginConfig } from '@payloadcms/plugin-mcp';
import type { PayloadRequest } from 'payload';
import { z } from 'zod';
import { mcpAccessSettingsContextKey, type UploadMediaOptions, withUploadMedia } from '.';
import { base64, rejectionMessage } from './test-utilities';

const localized = {
  localization: { localeCodes: ['en', 'de', 'fr', 'it'], defaultLocale: 'en' },
};
const notLocalized = { localization: false };

const mediaPluginOptions: MCPPluginConfig = { collections: { media: { enabled: true } } };

/** A request of an MCP API key with these settings, recording the Local API calls */
function mcpRequest({
  config = localized,
  settings = { media: { create: true } },
  failingLocale,
}: {
  config?: object;
  settings?: Record<string, unknown>;
  failingLocale?: string;
} = {}) {
  const user = { id: 'admin' };
  const create = mock(async (_options: Record<string, unknown>) => ({
    id: 7,
    url: '/api/media/file/shot.png',
    filename: 'shot.png',
    mimeType: 'image/png',
  }));
  const update = mock(async ({ locale }: Record<string, unknown>) => {
    if (locale === failingLocale) throw new Error('Database down');
    return {
      id: 7,
      url: `/api/media/file/shot-${String(locale)}.png`,
      filename: `shot-${String(locale)}.png`,
      mimeType: 'image/png',
    };
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with what the tool uses
  const req = {
    payload: { config, create, update },
    user,
    context: {},
  } as unknown as PayloadRequest;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the settings the tool reads
  const accessSettings = { ...settings, user } as unknown as MCPAccessSettings;

  return { req, user, create, update, accessSettings };
}

/**
 * The plugin options with the tool, and a way to call it as `@payloadcms/plugin-mcp` does: first
 * `overrideAuth`, then the tool's handler
 */
function setup(options?: UploadMediaOptions, pluginOptions = mediaPluginOptions) {
  const withTool = withUploadMedia(pluginOptions, options);
  const tool = withTool.mcp?.tools?.at(-1);
  if (!tool) throw new Error('No tool');

  const call = async (args: Record<string, unknown>, request = mcpRequest()) => {
    await withTool.overrideAuth?.(request.req, async () => request.accessSettings);
    const parameters = z.object(tool.parameters);
    const result = await tool.handler(args, request.req, {});
    return { parameters, result: JSON.parse(result.content[0]?.text ?? 'null') as unknown };
  };

  return { withTool, tool, call };
}

const png = async (alt?: unknown) => ({
  data: await base64('png'),
  filename: 'shot.png',
  mimeType: 'image/png',
  ...(alt === undefined ? {} : { alt }),
});

describe('withUploadMedia', () => {
  test('adds the tool, keeping the other options and tools', () => {
    const other = {
      name: 'other',
      description: 'Another tool',
      parameters: {},
      handler: () => ({ content: [] }),
    };
    const { withTool } = setup(undefined, {
      ...mediaPluginOptions,
      userCollection: 'admins',
      mcp: { tools: [other], serverOptions: { instructions: 'Be nice' } },
    });

    expect(withTool.userCollection).toBe('admins');
    expect(withTool.mcp?.serverOptions).toEqual({ instructions: 'Be nice' });
    expect(withTool.mcp?.tools?.map((tool) => tool.name)).toEqual(['other', 'uploadMedia']);
  });

  test('keeps the access settings of your own `overrideAuth` in `req.context`', async () => {
    const { req, accessSettings } = mcpRequest();
    const getDefault = mock(async () => accessSettings);
    const overrideAuth = mock(
      async (_req: PayloadRequest, _getDefault: () => Promise<MCPAccessSettings>) => accessSettings,
    );
    const { withTool } = setup(undefined, { ...mediaPluginOptions, overrideAuth });

    expect(await withTool.overrideAuth?.(req, getDefault)).toBe(accessSettings);
    expect(overrideAuth).toHaveBeenCalledWith(req, getDefault);
    expect(getDefault).not.toHaveBeenCalled();
    expect(req.context[mcpAccessSettingsContextKey]).toBe(accessSettings);
  });

  test("uses the plugin's default API key resolver without `overrideAuth`", async () => {
    const { req, accessSettings } = mcpRequest();
    const getDefault = mock(async () => accessSettings);

    expect(await setup().withTool.overrideAuth?.(req, getDefault)).toBe(accessSettings);
    expect(getDefault).toHaveBeenCalled();
    expect(req.context[mcpAccessSettingsContextKey]).toBe(accessSettings);
  });

  test('requires "create" enabled for the collection, and a free tool name', () => {
    expect(() => withUploadMedia({})).toThrow(/enable "create" for the "media" collection/);
    expect(() => withUploadMedia({ collections: { media: { enabled: { find: true } } } })).toThrow(
      /enable "create"/,
    );
    expect(() =>
      withUploadMedia({ collections: { media: { enabled: { create: true } } } }),
    ).not.toThrow();
    expect(() => withUploadMedia(withUploadMedia(mediaPluginOptions))).toThrow(
      'there already is an MCP tool named "uploadMedia"',
    );
  });

  test('refuses invalid options', () => {
    expect(() => withUploadMedia(mediaPluginOptions, { fields: ['data'] })).toThrow(
      'the field name "data" is taken',
    );
    expect(() =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an unsupported type on purpose
      withUploadMedia(mediaPluginOptions, { mimeTypes: ['image/svg+xml' as never] }),
    ).toThrow(/not image\/svg\+xml/);
    expect(() => withUploadMedia(mediaPluginOptions, { maxBytes: 0 })).toThrow('`maxBytes`');
  });
});

describe('uploadMedia', () => {
  test('creates the document in the default locale, then sets the other alt texts', async () => {
    const request = mcpRequest();
    const { req, user, create, update } = request;

    const { result } = await setup().call(
      await png({ en: 'A red bike', de: 'Ein rotes Fahrrad', fr: 'Un vélo rouge' }),
      request,
    );

    // The latest document, in case the storage adapter renamed the file
    expect(result).toStrictEqual({
      id: 7,
      url: '/api/media/file/shot-fr.png',
      filename: 'shot-fr.png',
      mimeType: 'image/png',
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'media',
        data: { alt: 'A red bike' },
        file: expect.objectContaining({ name: 'shot.png', mimetype: 'image/png' }),
        locale: 'en',
        overrideAccess: false,
        req,
        user,
      }),
    );
    expect(update.mock.calls.map(([options]) => options)).toEqual([
      {
        collection: 'media',
        id: 7,
        data: { alt: 'Ein rotes Fahrrad' },
        locale: 'de',
        overrideAccess: false,
        user,
      },
      {
        collection: 'media',
        id: 7,
        data: { alt: 'Un vélo rouge' },
        locale: 'fr',
        overrideAccess: false,
        user,
      },
    ]);
    // A shared request would make the storage plugin upload the file again
    for (const [options] of update.mock.calls) expect(options).not.toHaveProperty('req');
  });

  test("advertises the config's locales, requiring the default locale", async () => {
    const { tool, call } = setup();
    const { parameters } = await call(await png({ en: 'Bike' }));

    expect(Object.keys(z.object(tool.parameters).shape)).toEqual([
      'data',
      'filename',
      'mimeType',
      'alt',
    ]);
    expect(parameters.safeParse(await png({ en: 'Bike', it: 'Bicicletta' })).success).toBe(true);
    expect(parameters.safeParse(await png({ de: 'Fahrrad' })).success).toBe(false);
    expect(parameters.safeParse(await png({ en: 'Bike', nl: 'Fiets' })).success).toBe(false);
  });

  test('requires the default locale', async () => {
    const request = mcpRequest();

    expect(await rejectionMessage(setup().call(await png({ de: 'Fahrrad' }), request))).toMatch(
      /"path": \[\s*"alt",\s*"en"\s*\]/,
    );
    expect(request.create).not.toHaveBeenCalled();
  });

  test('refuses API keys without "Media: create"', async () => {
    const request = mcpRequest({ settings: { media: { create: false } } });

    expect(await rejectionMessage(setup().call(await png({ en: 'Bike' }), request))).toMatch(
      'Enable "Media: create" on the key in the admin.',
    );
    expect(request.create).not.toHaveBeenCalled();
  });

  test('names the created document when a locale update fails', async () => {
    const request = mcpRequest({ failingLocale: 'it' });

    expect(
      await rejectionMessage(
        setup().call(
          {
            data: await base64('jpeg'),
            filename: 'x.jpg',
            mimeType: 'image/jpeg',
            alt: { en: 'Bike', it: 'Bicicletta' },
          },
          request,
        ),
      ),
    ).toMatch(/Created media document 7 .* "it" texts failed: Database down/);
  });

  test('takes plain strings without localization', async () => {
    const request = mcpRequest({ config: notLocalized });

    const { parameters, result } = await setup().call(await png('A red bike'), request);

    expect(result).toMatchObject({ id: 7, url: '/api/media/file/shot.png' });
    expect(request.create.mock.calls[0]?.[0]).toMatchObject({ data: { alt: 'A red bike' } });
    expect(request.create.mock.calls[0]?.[0]).not.toHaveProperty('locale');
    expect(request.update).not.toHaveBeenCalled();
    expect(parameters.safeParse(await png({ en: 'A red bike' })).success).toBe(false);
  });

  test('takes another collection and other fields', async () => {
    const request = mcpRequest({ settings: { productImages: { create: true } } });
    const { call } = setup(
      { collection: 'product-images', fields: ['alt', { name: 'caption', required: false }] },
      { collections: { 'product-images': { enabled: { create: true } } } },
    );

    await call(
      { ...(await png({ en: 'Shoe' })), caption: { en: 'Our shoe', de: 'Unser Schuh' } },
      request,
    );

    expect(request.create.mock.calls[0]?.[0]).toMatchObject({
      collection: 'product-images',
      data: { alt: 'Shoe', caption: 'Our shoe' },
    });
    expect(request.update.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ collection: 'product-images', data: { caption: 'Unser Schuh' } }),
    ]);

    // Optional fields can be left out; the key needs "ProductImages: create"
    const withoutCaption = mcpRequest({ settings: { productImages: { create: true } } });
    await call(await png({ en: 'Shoe' }), withoutCaption);
    expect(withoutCaption.create.mock.calls[0]?.[0]).toMatchObject({ data: { alt: 'Shoe' } });
    expect(await rejectionMessage(call(await png({ en: 'Shoe' })))).toMatch(
      '"ProductImages: create"',
    );
  });

  test('takes a name, a description, MIME types and a size limit', async () => {
    const { tool, call } = setup({
      name: 'uploadPhoto',
      description: 'Upload a photo',
      mimeTypes: ['image/webp'],
      maxBytes: 1024,
    });

    expect(tool.name).toBe('uploadPhoto');
    expect(tool.description).toBe('Upload a photo');
    expect(await rejectionMessage(call(await png({ en: 'Bike' })))).toMatch(/"image\/webp"/);
    expect(
      await call({
        data: await base64('webp'),
        filename: 'x.webp',
        mimeType: 'image/webp',
        alt: { en: 'Bike' },
      }),
    ).toBeDefined();
  });

  test('describes its limits by default', () => {
    expect(setup({ maxBytes: 2 * 1024 * 1024 }).tool.description).toContain(
      'Takes image/jpeg, image/png, image/webp, image/gif, image/avif up to 2.0 MB',
    );
  });
});
