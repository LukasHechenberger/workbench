# @lhechenberger/payload-mcp-upload-media

Upload tools for [Payload](https://payloadcms.com)'s MCP plugin ([`@payloadcms/plugin-mcp`](https://payloadcms.com/docs/plugins/mcp)): an agent uploads an image, with its alt text per locale, to an upload collection. Images are the default; [videos, audio, PDFs and other files](#other-files-video-audio-pdf) work too.

The plugin's own `create<Collection>` tool has no file parameter, so an agent can't add files to the media library through it. This package adds:

- **`createMediaUpload` and `completeMediaUpload`**, a two-step upload for files on disk: the agent gets a short-lived upload URL, sends the file with `curl`, and then has the document created. The file's content never goes through the model.
- **`uploadMedia`**, which takes a small file as base64 in a single tool call.

Both check the file and create the document through Payload's access control and the collection's normal upload path.

## Installation

Needs Payload and `@payloadcms/plugin-mcp` 3.88 or newer, and `zod` 3 (the version the MCP plugin uses). [`@vercel/blob`](https://vercel.com/docs/vercel-blob) 2.4+ is only needed for [uploads straight to Vercel Blob](#uploads-straight-to-vercel-blob).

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
          // `create` must be among them: the tools check the key's "Media: create" setting.
          media: { enabled: true },
        },
        // ...your other plugin options, including your own `mcp.tools`, `overrideAuth` and
        // `overrideApiKeyCollection`
      }),
    ),
  ],
});
```

`withUploadMedia`:

- adds the three tools to `mcp.tools`,
- chains `overrideAuth`: it calls your own `overrideAuth` (or, without one, the plugin's default API key resolver) and keeps the key's access settings in `req.context`, since custom tools only get `req`,
- adds the upload route of the two-step upload to the MCP API keys collection, through `overrideApiKeyCollection` (yours runs first): `PUT /api/payload-mcp-api-keys/media-upload/:id`.

Then, on an MCP API key in the admin, enable **Media: create** and the tools' own checkboxes (**uploadMedia**, **createMediaUpload**, **completeMediaUpload**). The key's user also needs `create` access to the collection: the tools run with `overrideAccess: false` as that user.

### Migration

The MCP plugin gives every custom tool a checkbox on the API keys collection, `payload-mcp-tool.<toolName>`, stored in the column `payload_mcp_api_keys.payload_mcp_tool_<tool_name>` (`DEFAULT true`). On Postgres or SQLite, create a migration after adding the tools:

```sh
npx payload migrate:create mcp-upload-media-tools
```

It adds one column per tool:

```sql
ALTER TABLE "payload_mcp_api_keys" ADD COLUMN "payload_mcp_tool_upload_media" boolean DEFAULT true;
ALTER TABLE "payload_mcp_api_keys" ADD COLUMN "payload_mcp_tool_create_media_upload" boolean DEFAULT true;
ALTER TABLE "payload_mcp_api_keys" ADD COLUMN "payload_mcp_tool_complete_media_upload" boolean DEFAULT true;
```

Custom tool names change the column names. The two-step upload keeps its uploads in Payload's KV store (`payload.kv`): with the default database KV adapter, that's the `payload-kv` collection, which Payload 3.88+ already has.

## The two-step upload

An agent writes every tool argument itself, token by token. A screenshot of 1 MB is 1.3 MB of base64: slow and expensive to write, it fills the agent's context, and a truncated or mistyped character corrupts the file. So the file goes outside MCP:

1. **`createMediaUpload`** takes `filename`, `mimeType`, the exact `size` in bytes and the alt text per locale. It checks the API key ("Media: create"), the user's access to the collection, the MIME type and the size, and returns:

   ```json
   {
     "uploadId": "4f6c…",
     "method": "PUT",
     "uploadUrl": "https://cms.example.com/api/payload-mcp-api-keys/media-upload/4f6c…?token=…",
     "headers": { "content-type": "image/png" },
     "curl": "curl --fail-with-body -X PUT -H 'content-type: image/png' --data-binary @<path-to-file> 'https://cms.example.com/api/…'",
     "expiresAt": "2026-01-01T12:10:00.000Z",
     "next": "Run `curl` with the file's path in place of <path-to-file> (…), then call completeMediaUpload with uploadId \"4f6c…\"."
   }
   ```

2. **The agent runs the `curl` command** with the file's path. The bytes go from disk to the server, not through the model.
3. **`completeMediaUpload`** takes the `uploadId`. It checks that the upload belongs to the same API key and was uploaded before its URL expired, that the file's size matches, and that its content is of the announced type (detected from its bytes, not the claimed MIME type). Then it creates the document through the collection's normal upload path, sets the alt text per locale and returns `{ id, url, filename, mimeType }`, plus `width` and `height` for an image. The staged file is deleted afterwards, also when the file is refused.

Security:

- The upload URL works **once** and expires after **10 minutes** (`expiresIn`). It is bound to the upload's API key, file name, size and MIME type. Its token is random, and only its hash is stored.
- A file uploaded before the URL expired can still be completed for an **hour** afterwards, e.g. after a slow upload of a big file.
- A second `completeMediaUpload` of the same upload while the first still runs (e.g. a client's retry) is refused. Payload's KV store has no atomic compare-and-set, so two calls at the very same moment could still both get through; the same applies to two `PUT` requests with one route token.
- `completeMediaUpload` only completes uploads that the same API key created. For an upload of another collection's tools, the error names the completion tool to use.
- Files whose bytes aren't of the announced type (an HTML file, or a JPEG claimed as `image/png`) are refused and deleted.
- Abandoned uploads (never completed) are deleted, with their files, an hour after their URL expired, whenever a new upload starts. Without new uploads, they stay until then. You can also call `cleanupMediaUploads(payload)` yourself, best from a job that already runs (e.g. a daily one): each run queries the database (Payload's KV store), so a frequent job of its own keeps a scale-to-zero database awake. This matters with a public Vercel Blob store, where the staged file is reachable at its (unguessable) URL until it is deleted: see [Vercel Blob](#uploads-straight-to-vercel-blob).

If the Payload app is behind Vercel's Deployment Protection (e.g. preview deployments), the `curl` request needs the same bypass the MCP client uses, e.g. `-H 'x-vercel-protection-bypass: <secret>'`.

### Where the file goes

By default (`routeStorage()`), the upload URL is a route on the Payload server itself. It takes the raw file and keeps it in Payload's KV store until `completeMediaUpload`. This works with any database and storage adapter, also locally. On Vercel, the request body limit of 4.5 MB applies, so it takes files up to **4 MB**.

#### Uploads straight to Vercel Blob

With `vercelBlobStorage()`, the agent uploads straight to a Vercel Blob store, so the 4.5 MB limit doesn't apply (20 MB by default):

```ts
import { withUploadMedia } from '@lhechenberger/payload-mcp-upload-media';
import { vercelBlobStorage } from '@lhechenberger/payload-mcp-upload-media/vercel-blob';

mcpPlugin(
  withUploadMedia(mcpOptions, {
    twoStep: { storage: vercelBlobStorage() },
  }),
);
```

`createMediaUpload` then returns a presigned `PUT` URL ([Vercel Signed URLs](https://vercel.com/docs/vercel-blob/vercel-signed-urls)) that is bound to the upload's path, size and expiry. It doesn't restrict the content type: Blob would compare it with the type it derives from the path's extension, which can differ from the claimed one (e.g. `image/jpg`), and `completeMediaUpload` checks the content from its bytes anyway. The `curl` command stays the same: a plain `PUT` of the file. `completeMediaUpload` downloads the staged file from the store, creates the document (so the collection's own storage adapter stores it as usual, e.g. `@payloadcms/storage-vercel-blob`) and deletes the staged file. Without a token (`BLOB_READ_WRITE_TOKEN` or the `token` option), e.g. locally, the default route takes over.

| Option     | Default                             | Description                                               |
| ---------- | ----------------------------------- | --------------------------------------------------------- |
| `token`    | `process.env.BLOB_READ_WRITE_TOKEN` | The store's read-write token.                             |
| `access`   | `'public'`                          | The store's access: `'public'` or `'private'`.            |
| `prefix`   | `'mcp-uploads/'`                    | The folder of the staged files in the store.              |
| `maxBytes` | 20 MB                               | The largest file. Payload's `upload.limits` also applies. |

With a public store (the default), a staged file can be downloaded by anyone who has its URL, which has an unguessable random path, until `completeMediaUpload` deletes it. A file that is never completed stays until the cleanup: an hour after the upload URL expired at the earliest, and only when a new upload starts or `cleanupMediaUploads` runs. For files with personal data, use a private store (`access: 'private'`): its staged files can't be downloaded without the store's token, so no cleanup job is needed for privacy. Calling `cleanupMediaUploads` from a job that already runs (e.g. a daily one) removes leftovers sooner; a frequent job of its own isn't worth it, since each run queries the database and keeps a scale-to-zero database awake.

`completeMediaUpload` holds the whole file in the function's memory while the collection's storage adapter stores it, so raise `maxBytes` only as far as the function's memory allows, e.g. to a few hundred MB for videos. Much bigger files would need the document to reference the staged file without copying it, which this package doesn't do.

#### Other storages

A storage is an object with `name`, `maxBytes`, an optional `available()`, and `prepare`, `read` and `remove` (see the `UploadStorage` type). S3 or R2 presigned `PUT` URLs fit the same shape.

## `uploadMedia`: base64 in the tool call

For small files (about 50 KB, e.g. an icon), or agents that can't run `curl`:

| Parameter  | Content                                                                                                                                                                                   |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data`     | The file, base64-encoded. A data URL (`data:image/png;base64,…`) works too.                                                                                                               |
| `filename` | The file name. Only its base name is kept (`../../x.png` becomes `x.png`).                                                                                                                |
| `mimeType` | The file's MIME type, one of the accepted ones (by default `image/jpeg`, `image/png`, `image/webp`, `image/gif` or `image/avif`).                                                         |
| `alt`      | The alt text per locale, e.g. `{ "en": "A red bike", "de": "Ein rotes Fahrrad" }`, if the field is localized. The default locale's is required if the field is. Otherwise a plain string. |

It returns the same as `completeMediaUpload`. Its description points agents to the two-step upload for anything bigger.

By default, it takes files up to **3 MB**: the tool call is a JSON body with the file as base64, which is 4/3 of the file's size, and Vercel rejects function request bodies over 4.5 MB. The size is computed from the base64 length before decoding, so an oversized file isn't held in memory twice, and the error tells the agent to shrink the file (for an image: scale it down, or save it as WebP or JPEG at a lower quality).

## What all tools do

- **Check the file.** [`file-type`](https://github.com/sindresorhus/file-type) detects the real format from the first bytes, so the content must match `mimeType`: an SVG or HTML file sent as `image/png` is refused. Common other names of a format count as the same (`image/jpg` for `image/jpeg`, `audio/x-wav` for `audio/wav`, …). Formats without a signature to detect (SVG, CSV, plain text) are taken only if the bytes aren't a format that can be detected. The file is stored under the standard name of its type. Then your own `checkContent` runs, if any.
- **Keep scripts out.** Formats that can run scripts when a browser opens them (SVG, HTML, XHTML, XML, JavaScript) are accepted only when `mimeTypes` lists them: patterns such as `image/*` or `*/*` don't match them. Served from the app's own domain, such a file could run scripts in an admin's session (stored XSS). List `image/svg+xml` only if the uploads are trusted or the files are served from another domain.
- **Check the API key.** Its "\<Collection\>: create" setting must be on.
- **Create the document in the default locale**, as the API key's user (`overrideAccess: false`), then **update it once per other locale** that has a text. Those updates are made without `req`: cloud storage plugins keep the uploaded file in `req.context`, so an update on the same request would upload the file again under a new name (seen with Vercel Blob).
- **If a locale update fails**, the error names the created document's id, so the agent fixes that locale with an update instead of uploading the file again.
- **Return the latest state**, since a storage adapter may rename the file on a write.

The locales and the default locale come from the config's `localization`, when the MCP endpoint handles a request.

The file goes through the collection's normal upload path (`payload.create` with `file`), so whatever stores the collection's files stores it: a storage adapter (`@payloadcms/storage-vercel-blob`, `@payloadcms/storage-s3`, …) or the local `staticDir`. Image sizes, `focalPoint` and the collection's hooks work as for an upload in the admin.

The tools don't download files from URLs: fetching an agent-supplied URL on the server would need a host allowlist against SSRF (requests to internal addresses). The agent downloads the file and uploads it.

## Options

`withUploadMedia(pluginOptions, options)`:

| Option         | Default                          | Description                                                                                                                                                                                                          |
| -------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collection`   | `'media'`                        | The upload collection's slug. It needs `create` enabled in the plugin's `collections` option (`enabled: true` or `enabled: { create: true }`).                                                                       |
| `fields`       | `['alt']`                        | The fields to fill (texts, selects, relationships): a name, or `{ name, required?, description?, localized? }`. The settings default to the collection's field config ([see below](#fields)).                        |
| `mimeTypes`    | five image formats               | The accepted MIME types, or patterns such as `video/*` (`*/*` for any). Patterns don't match formats that can run scripts, such as SVG. Default: `image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif`. |
| `checkContent` | none                             | `({ data, filename, mimeType }) => void`, an additional check of each file after the built-in one. Throw an `UploadMediaError` to refuse the file.                                                                   |
| `maxBytes`     | `3 * 1024 * 1024`                | The largest file `uploadMedia` takes, in bytes before base64.                                                                                                                                                        |
| `name`         | `'uploadMedia'`                  | The base64 tool's name. It also names the API key checkbox and its column.                                                                                                                                           |
| `description`  | generated from the other options | The base64 tool's description for the agent.                                                                                                                                                                         |
| `twoStep`      | on                               | The two-step upload's options (below), or `false` for only `uploadMedia`.                                                                                                                                            |

`twoStep`:

| Option         | Default                 | Description                                                                           |
| -------------- | ----------------------- | ------------------------------------------------------------------------------------- |
| `storage`      | `routeStorage()`        | Where the file goes between the two steps: `routeStorage()` or `vercelBlobStorage()`. |
| `maxBytes`     | the storage's limit     | The largest file, in bytes. The storage's own limit caps it.                          |
| `expiresIn`    | `600`                   | How long an upload URL is valid, in seconds.                                          |
| `createName`   | `'createMediaUpload'`   | The first tool's name.                                                                |
| `completeName` | `'completeMediaUpload'` | The second tool's name.                                                               |

For example, a `product-images` collection with a caption, with its own tools:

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
      twoStep: {
        createName: 'createProductImageUpload',
        completeName: 'completeProductImageUpload',
      },
      fields: ['alt', { name: 'caption', description: 'The caption under the image' }],
      mimeTypes: ['image/webp', 'image/jpeg'],
    },
  ),
);
```

The key then needs "ProductImages: create" (the plugin's label for the collection) and the checkboxes of the new tools. Each `withUploadMedia` can use its own `twoStep.storage`, also of the same kind (e.g. two Vercel Blob stores, or a public and a private one).

### Fields

Each entry of `fields` is a field of the collection. When the MCP endpoint handles a request, the tools read the field's config and derive their parameters from it:

- **`localized`**: a localized field (with `localization` in the config) takes one value per locale, e.g. `{ "en": "A red bike", "de": "Ein rotes Fahrrad" }`. Any other field takes one value, set when the document is created.
- **`required`**: a required field's value (the default locale's, if localized) must be given; the others can be left out. `alt` is required by default, also if the collection doesn't require it (as in 0.2); `{ name: 'alt', required: false }` makes it optional.
- **Select and radio fields** take one of their options' values (an `enum` in the tool's schema), and the default description lists them.
- **Relationship and upload fields** take the ID of a document of the related collection, and the default description says so ("The ID of a document in the "organizations" collection"). If that collection has numeric IDs (a `number` `id` field, or the database's default, e.g. Postgres's `serial`), the ID must be numeric and is sent as a number.
- Text, textarea, email, code and date fields take a string.

The options' `localized`, `required` and `description` win over the field config. An upload collection whose documents belong to an organization and have an optional category:

```ts
withUploadMedia(mcpOptions, {
  collection: 'attachments',
  name: 'uploadAttachment',
  twoStep: {
    createName: 'createAttachmentUpload',
    completeName: 'completeAttachmentUpload',
  },
  // `organization`: a required relationship; `category`: a select ("invoice", "receipt")
  fields: ['organization', { name: 'category', description: 'What the file is' }],
});
```

A field the collection doesn't have, a type the tools can't fill (rich text, JSON, arrays, groups, …), a field with `hasMany`, or a relationship to several collections makes the tools that take it fail: their description says they are misconfigured and why, and calls return that error. The rest of the MCP endpoint keeps working. Until the first MCP request, e.g. in the API key checkbox's description in the admin, the tools' descriptions only know what the options say about the fields. Payload's validation and access control still apply: the user must be allowed to create the document with those values.

## Other files (video, audio, PDF)

Set `mimeTypes` to the types to accept, and `fields` to texts that fit them. A `videos` collection, uploading straight to Vercel Blob:

```ts
withUploadMedia(mcpOptions, {
  collection: 'videos',
  name: 'uploadVideo',
  mimeTypes: ['video/mp4', 'video/webm', 'video/quicktime'],
  fields: [{ name: 'title', description: "The video's title" }],
  twoStep: {
    storage: vercelBlobStorage({ maxBytes: 200 * 1024 * 1024 }),
    createName: 'createVideoUpload',
    completeName: 'completeVideoUpload',
  },
});
```

- The tools' descriptions say "file" instead of "image" when not only images are accepted. With patterns (`video/*`), the `mimeType` parameter is a string instead of a choice, checked by the tools.
- Only the two-step upload fits files of this size: `uploadMedia` stays limited to small files, and the default route to 4 MB on Vercel. See [the memory limit](#uploads-straight-to-vercel-blob) of `completeMediaUpload`.
- The collection's own `upload.mimeTypes` and `upload.limits` still apply.

### Other exports

- `cleanupMediaUploads(payload)`: deletes expired, never completed uploads and their files.
- `routeStorage({ maxBytes })`, the `UploadStorage` type, and `vercelBlobStorage(options)` from `@lhechenberger/payload-mcp-upload-media/vercel-blob`.
- `decodeUpload({ data, filename, mimeType }, { mimeTypes, maxBytes, checkContent })`, `checkFileContent(bytes, mimeType)` and `matchesMimeType(mimeType, accepted)`: the file checks alone.
- `UploadMediaError`: the error for invalid uploads and failed writes.
- `defaultMimeTypes`, `scriptableMimeTypes` (the formats patterns don't match), `defaultMaxBytes`, `defaultRouteMaxBytes`, `mcpAccessSettingsContextKey` (where the key's access settings are kept in `req.context`).

## License

[MIT](LICENSE)
