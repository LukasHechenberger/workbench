# @lhechenberger/payload-mcp-upload-media

An `uploadMedia` tool for [Payload](https://payloadcms.com)'s MCP plugin ([`@payloadcms/plugin-mcp`](https://payloadcms.com/docs/plugins/mcp)): an agent uploads an image, with its alt text per locale, to an upload collection.

The plugin's own `create<Collection>` tool has no file parameter, so an agent can't add images to the media library through it. `uploadMedia` takes the file as base64, checks it, and creates the document through Payload's access control and the collection's normal upload path.

## Installation

Needs Payload and `@payloadcms/plugin-mcp` 3.88 or newer, [`sharp`](https://sharp.pixelplumbing.com) (which Payload apps with image uploads usually have already) and `zod` 3 (the version the MCP plugin uses).

```sh
npm install @lhechenberger/payload-mcp-upload-media
# or
bun add @lhechenberger/payload-mcp-upload-media
```

## Setup

Wrap the MCP plugin's options with `withUploadMedia`:

```ts
// payload.config.ts
import { buildConfig } from 'payload';
import { mcpPlugin } from '@payloadcms/plugin-mcp';
import { withUploadMedia } from '@lhechenberger/payload-mcp-upload-media';

export default buildConfig({
  // ...
  localization: { locales: ['en', 'de'], defaultLocale: 'en' },
  plugins: [
    mcpPlugin(
      withUploadMedia({
        collections: {
          // `true` enables all operations, or pick them: `enabled: { find: true, create: true }`.
          // `create` must be among them: the tool checks the key's "Media: create" setting.
          media: { enabled: true },
        },
        // ...your other plugin options, including your own `mcp.tools` and `overrideAuth`
      }),
    ),
  ],
});
```

`withUploadMedia` adds the tool to `mcp.tools` and chains `overrideAuth`: it calls your own `overrideAuth` (or, without one, the plugin's default API key resolver) and keeps the key's access settings in `req.context`, since custom tools only get `req`.

Then, on an MCP API key in the admin, enable **Media: create** and the tool's own **uploadMedia** checkbox. The key's user also needs `create` access to the collection: the tool runs with `overrideAccess: false` as that user.

### Migration

The MCP plugin gives every custom tool a checkbox on the API keys collection, `payload-mcp-tool.<toolName>`, stored in the column `payload_mcp_api_keys.payload_mcp_tool_<tool_name>` (`DEFAULT true`). On Postgres or SQLite, create a migration after adding the tool:

```sh
npx payload migrate:create mcp-upload-media-tool
```

It adds one column, e.g.:

```sql
ALTER TABLE "payload_mcp_api_keys" ADD COLUMN "payload_mcp_tool_upload_media" boolean DEFAULT true;
```

A custom tool `name` changes the column's name.

## What the tool does

The agent calls it with:

| Parameter  | Content                                                                                                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data`     | The file, base64-encoded. A data URL (`data:image/png;base64,…`) works too.                                                                                                |
| `filename` | The file name. Only its base name is kept (`../../x.png` becomes `x.png`).                                                                                                 |
| `mimeType` | The file's MIME type: `image/jpeg`, `image/png`, `image/webp`, `image/gif` or `image/avif`.                                                                                |
| `alt`      | The alt text per locale, e.g. `{ "en": "A red bike", "de": "Ein rotes Fahrrad" }`. The default locale's is required. Without `localization` in the config, a plain string. |

It returns the new document's `{ id, url, filename, mimeType }`.

- **Checks the file.** sharp detects the real format, so the content must match `mimeType`: an SVG or HTML file sent as `image/png` is refused. (libvips reads AVIF as `heif` with `av1` compression; other HEIF files are refused.)
- **Checks the API key.** Its "\<Collection\>: create" setting must be on.
- **Creates the document in the default locale**, as the API key's user (`overrideAccess: false`), then **updates it once per other locale** that has a text. Those updates are made without `req`: cloud storage plugins keep the uploaded file in `req.context`, so an update on the same request would upload the file again under a new name (seen with Vercel Blob).
- **If a locale update fails**, the error names the created document's id, so the agent fixes that locale with an update instead of uploading the file again.
- **Returns the latest state**, since a storage adapter may rename the file on a write.

The locales and the default locale come from the config's `localization`, when the MCP endpoint handles a request.

### Storage adapters

The file goes through the collection's normal upload path (`payload.create` with `file`), so whatever stores the collection's files stores it: a storage adapter (`@payloadcms/storage-vercel-blob`, `@payloadcms/storage-s3`, …) or the local `staticDir`. Image sizes, `focalPoint` and the collection's hooks work as for an upload in the admin.

### Size limit

By default, files up to **3 MB** are accepted. The tool call is a JSON body with the file as base64, which is 4/3 of the file's size, and Vercel rejects function request bodies over 4.5 MB: a 3 MB file is a 4 MB call. The size is computed from the base64 length before decoding, so an oversized file isn't held in memory twice, and the error tells the agent to shrink the image (scale it down, or save it as WebP or JPEG at a lower quality). Raise `maxBytes` only if your host takes bigger bodies.

### No URL download

The tool doesn't download images from URLs: fetching an agent-supplied URL on the server would need a host allowlist against SSRF (requests to internal addresses). The agent downloads the image and sends its content.

## Options

`withUploadMedia(pluginOptions, options)`:

| Option        | Default                          | Description                                                                                                                                         |
| ------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collection`  | `'media'`                        | The upload collection's slug. It needs `create` enabled in the plugin's `collections` option (`enabled: true` or `enabled: { create: true }`).      |
| `fields`      | `['alt']`                        | The text fields to fill, per locale if the field is localized: a name, or `{ name, required?, description? }`. `required: false` makes it optional. |
| `mimeTypes`   | all five                         | The accepted formats, some of `image/jpeg`, `image/png`, `image/webp`, `image/gif` and `image/avif`.                                                |
| `maxBytes`    | `3 * 1024 * 1024`                | The largest accepted file, in bytes before base64.                                                                                                  |
| `name`        | `'uploadMedia'`                  | The tool's name. It also names the API key checkbox and its column.                                                                                 |
| `description` | generated from the other options | The tool's description for the agent.                                                                                                               |

With `localization`, list only localized fields: a field that isn't localized would be overwritten by each locale's update. For example, a `product-images` collection with an optional caption, and a second tool for it:

```ts
mcpPlugin(
  withUploadMedia(
    withUploadMedia(
      {
        collections: {
          media: { enabled: true },
          'product-images': { enabled: { create: true } },
        },
      },
      { collection: 'media' },
    ),
    {
      collection: 'product-images',
      name: 'uploadProductImage',
      fields: [
        'alt',
        { name: 'caption', required: false, description: 'The caption under the image' },
      ],
      mimeTypes: ['image/webp', 'image/jpeg'],
    },
  ),
);
```

The key then needs "ProductImages: create" (the plugin's label for the collection) and the `uploadProductImage` checkbox.

### Other exports

- `decodeUpload({ data, filename, mimeType }, { mimeTypes, maxBytes })`: the file checks alone; returns a `file` for `payload.create`.
- `UploadMediaError`: the error for invalid uploads and failed locale updates.
- `supportedMimeTypes`, `defaultMaxBytes`, `mcpAccessSettingsContextKey` (where the key's access settings are kept in `req.context`).

## License

[MIT](LICENSE)
