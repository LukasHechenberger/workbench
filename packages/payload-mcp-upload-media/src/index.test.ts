import { describe, expect, mock, test } from 'bun:test';
import type { MCPAccessSettings } from '@payloadcms/plugin-mcp';
import type { PayloadRequest } from 'payload';
import { z } from 'zod';
import { mcpAccessSettingsContextKey, type UploadMediaOptions, withUploadMedia } from '.';
import { fieldsList } from './options';
import {
  base64,
  mcpRequest,
  mediaPluginOptions,
  mp4,
  collections,
  localized,
  notLocalized,
  rejectionMessage,
  setup,
} from './test-utilities';

const png = async (alt?: unknown) => ({
  data: await base64('png'),
  filename: 'shot.png',
  mimeType: 'image/png',
  ...(alt === undefined ? {} : { alt }),
});

/** The error of a call with these fields, on a config with these collections */
const refusal = async (fields: UploadMediaOptions['fields'], config: object = localized) =>
  rejectionMessage(setup({ fields }).call(await png(), mcpRequest({ config })));

const withField = (definition: object) => ({
  ...localized,
  collections: [{ slug: 'media', fields: [definition] }],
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
    expect(withTool.mcp?.tools?.map((tool) => tool.name)).toEqual([
      'other',
      'uploadMedia',
      'createMediaUpload',
      'completeMediaUpload',
    ]);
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
    expect(() => withUploadMedia(mediaPluginOptions, { mimeTypes: ['svg', '*/png'] })).toThrow(
      'not "svg", "*/png"',
    );
    expect(() => withUploadMedia(mediaPluginOptions, { mimeTypes: [] })).toThrow('`mimeTypes`');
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

    // The stored document, in case the storage adapter renamed the file
    expect(result).toStrictEqual({
      id: 7,
      url: '/api/media/file/shot-stored.png',
      filename: 'shot-stored.png',
      mimeType: 'image/png',
      width: 4,
      height: 4,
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

  test("returns the last write's result if the user may not read the document", async () => {
    const request = mcpRequest({ config: notLocalized });
    request.findByID.mockImplementation(async () => {
      throw new Error('You are not allowed to perform this action.');
    });

    const { result } = await setup().call(await png('A red bike'), request);
    expect(result).toMatchObject({ id: 7, url: '/api/media/file/shot.png' });
  });

  test('takes plain strings without localization', async () => {
    const request = mcpRequest({ config: notLocalized });

    const { parameters, result } = await setup().call(await png('A red bike'), request);

    // Read again after `create`, whose result has the file's name before the storage adapter ran
    expect(result).toMatchObject({ id: 7, url: '/api/media/file/shot-stored.png' });
    expect(request.findByID).toHaveBeenCalledWith({
      collection: 'media',
      id: 7,
      depth: 0,
      overrideAccess: false,
      user: request.user,
    });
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

  test('takes fields that are not localized once, with the create', async () => {
    const request = mcpRequest({ settings: { attachments: { create: true } } });
    const { tool, toolNamed, call } = setup(
      {
        collection: 'attachments',
        fields: [
          { name: 'organization', localized: false },
          { name: 'category', localized: false, required: false },
        ],
      },
      { collections: { attachments: { enabled: { create: true } } } },
    );

    const { parameters } = await call(
      { ...(await png()), organization: 'org-1', category: 'invoice' },
      request,
    );

    expect(request.create.mock.calls[0]?.[0]).toMatchObject({
      collection: 'attachments',
      data: { organization: 'org-1', category: 'invoice' },
      locale: 'en',
    });
    expect(request.update).not.toHaveBeenCalled();
    // One string each, not one per locale; only the required one must be given
    expect(parameters.safeParse({ ...(await png()), organization: 'org-1' }).success).toBe(true);
    expect(parameters.safeParse({ ...(await png()), organization: { en: 'org-1' } }).success).toBe(
      false,
    );
    expect(parameters.safeParse(await png()).success).toBe(false);
    expect(tool.description).toContain(
      'Upload an image to the "attachments" collection, with its `organization` and `category`.',
    );
    expect(toolNamed('createMediaUpload').description).toContain(
      'exact size in bytes, and its `organization` and `category`. Returns',
    );
  });

  test('mixes localized fields and fields that are not localized', async () => {
    const request = mcpRequest();
    const { tool, call } = setup({ fields: ['alt', { name: 'category', localized: false }] });

    await call({ ...(await png({ en: 'Bike', de: 'Fahrrad' })), category: 'receipt' }, request);

    expect(request.create.mock.calls[0]?.[0]).toMatchObject({
      data: { alt: 'Bike', category: 'receipt' },
      locale: 'en',
    });
    expect(request.update.mock.calls.map(([options]) => options.data)).toEqual([
      { alt: 'Fahrrad' },
    ]);
    expect(tool.description).toContain('with its `alt` per locale and its `category`.');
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

  test('takes other files, with MIME type patterns', async () => {
    const { tool, call } = setup({ mimeTypes: ['video/*'], fields: ['caption'] });

    expect(tool.description).toStartWith('Upload a file to the "media" collection');
    expect(tool.description).toContain('Takes video/* up to');
    // A pattern can't be an enum: the MIME type is a string, checked by the handler
    expect(z.object(tool.parameters).shape.mimeType).toBeInstanceOf(z.ZodString);
    expect(
      await call({
        data: mp4.toString('base64'),
        filename: 'clip.mp4',
        mimeType: 'video/mp4',
        caption: { en: 'A ride' },
      }),
    ).toBeDefined();
    expect(
      await rejectionMessage(
        call({
          data: mp4.toString('base64'),
          filename: 'x',
          mimeType: 'image/png',
          caption: { en: 'x' },
        }),
      ),
    ).toMatch('Unsupported MIME type "image/png"');
  });

  test("takes the fields' settings from the collection's field config", async () => {
    const request = mcpRequest({ settings: { attachments: { create: true } } });
    const { tool, call } = setup(
      { collection: 'attachments', fields: ['organization', 'category'] },
      { collections: { attachments: { enabled: { create: true } } } },
    );

    const { parameters } = await call(
      { ...(await png()), organization: 'org-1', category: 'invoice' },
      request,
    );

    // Neither is localized: one value each, set with the create
    expect(request.create.mock.calls[0]?.[0]).toMatchObject({
      data: { organization: 'org-1', category: 'invoice' },
      locale: 'en',
    });
    // `organization` is required, `category` isn't, and takes only its options
    expect(parameters.safeParse({ ...(await png()), organization: 'org-1' }).success).toBe(true);
    expect(parameters.safeParse(await png()).success).toBe(false);
    expect(
      parameters.safeParse({ ...(await png()), organization: 'org-1', category: 'contract' })
        .success,
    ).toBe(false);
    const shape = z.object(tool.parameters).shape;
    expect(shape.category?.description).toBe('The "category": one of "invoice", "receipt"');
    expect(shape.organization?.description).toBe(
      'The ID of a document in the "organizations" collection',
    );
    expect(tool.description).toContain('with its `organization` and `category`.');
  });

  test('lets the options override the field config', async () => {
    const request = mcpRequest();
    const { tool, call } = setup({
      fields: [
        { name: 'alt', localized: false, required: false, description: 'A short alt text' },
        { name: 'caption', required: true },
        { name: 'category', description: 'What the file is' },
      ],
    });

    const { parameters } = await call(
      { ...(await png()), alt: 'Bike', caption: { en: 'A bike' }, category: 'receipt' },
      request,
    );

    expect(request.create.mock.calls[0]?.[0]).toMatchObject({
      data: { alt: 'Bike', caption: 'A bike', category: 'receipt' },
    });
    expect(parameters.safeParse({ ...(await png()), caption: { en: 'A bike' } }).success).toBe(
      true,
    );
    expect(parameters.safeParse({ ...(await png()), alt: 'Bike' }).success).toBe(false);
    const shape = z.object(tool.parameters).shape;
    expect(shape.alt?.description).toBe('A short alt text');
    expect(shape.category?.description).toBe('What the file is');
    expect(tool.description).toContain(
      'with its `caption` per locale and its `alt` and `category`.',
    );
  });

  test('sends the ID of a collection with numeric IDs as a number', async () => {
    const config = {
      ...notLocalized,
      collections: [
        ...collections.filter((collection) => collection.slug !== 'organizations'),
        { slug: 'organizations', fields: [{ name: 'id', type: 'number' }] },
      ],
    };
    const request = mcpRequest({ config, settings: { attachments: { create: true } } });
    const { call } = setup(
      { collection: 'attachments', fields: ['organization'] },
      { collections: { attachments: { enabled: { create: true } } } },
    );

    const { parameters } = await call({ ...(await png()), organization: '42' }, request);

    expect(request.create.mock.calls[0]?.[0]).toMatchObject({ data: { organization: 42 } });
    expect(parameters.safeParse({ ...(await png()), organization: 'org-1' }).success).toBe(false);

    // The database's default ID type, without an `id` field
    const serial = mcpRequest({
      config: { ...notLocalized, db: { defaultIDType: 'number' } },
      settings: { attachments: { create: true } },
    });
    await call({ ...(await png()), organization: '43' }, serial);
    expect(serial.create.mock.calls[0]?.[0]).toMatchObject({ data: { organization: 43 } });
  });

  test('requires `alt` by default, also if the collection does not', async () => {
    const config = withField({ name: 'alt', type: 'text' });
    const { call } = setup();

    const { parameters } = await call(await png('Bike'), mcpRequest({ config }));
    expect(parameters.safeParse(await png()).success).toBe(false);
    const optional = setup({ fields: [{ name: 'alt', required: false }] });
    const result = await optional.call(await png(), mcpRequest({ config }));
    expect(result.parameters.safeParse(await png()).success).toBe(true);
  });

  test('fails only its own tools when a field does not fit the collection', async () => {
    const { withTool, tool, toolNamed } = setup({ fields: ['title'] });
    const request = mcpRequest();

    // `overrideAuth` runs for every MCP request: the other tools keep working
    expect(await withTool.overrideAuth?.(request.req, async () => request.accessSettings)).toBe(
      request.accessSettings,
    );
    expect(tool.description).toStartWith(
      'This tool is misconfigured and doesn\'t work: uploadMedia: the "media" collection has no field "title"',
    );
    expect(tool.parameters).toEqual({});
    expect(toolNamed('createMediaUpload').description).toStartWith('This tool is misconfigured');
    // The completion tool doesn't depend on the fields
    expect(toolNamed('completeMediaUpload').description).toStartWith('Step 2 of 2');
    expect(
      await rejectionMessage(Promise.resolve(tool.handler(await png(), request.req, {}))),
    ).toMatch('has no field "title"');
  });

  test("refuses fields the collection doesn't have, or that take other values", async () => {
    expect(await refusal(['title'])).toBe(
      'uploadMedia: the "media" collection has no field "title" (in `fields`). Its fields: ' +
        '"alt", "caption", "category".',
    );
    expect(await refusal(['alt'], { ...localized, collections: [] })).toBe(
      'uploadMedia: the config has no collection "media".',
    );
    expect(await refusal(['tags'], withField({ name: 'tags', type: 'json' }))).toStartWith(
      'uploadMedia: the field "tags" of "media" is a json field, which the tools can\'t fill.',
    );
    expect(
      await refusal(
        ['tags'],
        withField({ name: 'tags', type: 'select', hasMany: true, options: ['a'] }),
      ),
    ).toMatch('takes several values (`hasMany`)');
    expect(
      await refusal(
        ['owner'],
        withField({ name: 'owner', type: 'relationship', relationTo: ['organizations', 'users'] }),
      ),
    ).toMatch('relates to several collections');
  });

  test('describes its limits by default', () => {
    expect(setup({ maxBytes: 2 * 1024 * 1024 }).tool.description).toContain(
      'Takes image/jpeg, image/png, image/webp, image/gif, image/avif up to 2.0 MB',
    );
  });
});

const field = (name: string, isLocalized = false) => ({
  name,
  localized: isLocalized,
  required: true,
  description: '',
});

describe('fieldsList', () => {
  test('joins the names with commas and "and"', () => {
    expect(fieldsList([field('owner'), field('project'), field('category')])).toBe(
      'its `owner`, `project` and `category`',
    );
    expect(fieldsList([field('alt', true), field('caption', true), field('category')])).toBe(
      'its `alt` and `caption` per locale and its `category`',
    );
    expect(fieldsList([])).toBe('');
  });
});
