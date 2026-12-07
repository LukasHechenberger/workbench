# @lhechenberger/payload-mcp-upload-media

## 0.2.0

### Minor Changes

- [#33](https://github.com/LukasHechenberger/workbench/pull/33) [`dde1f8c`](https://github.com/LukasHechenberger/workbench/commit/dde1f8c4a9dbe75d9db7f071715bf69b508ff49b) - Take fields that aren't localized (`localized: false`), e.g. a select or a relationship by its id: one value, set when the document is created

## 0.1.0

### Minor Changes

- [#31](https://github.com/LukasHechenberger/workbench/pull/31) [`cf978aa`](https://github.com/LukasHechenberger/workbench/commit/cf978aac027c1541331fa5606af04d0ff8478308) - Initial release: upload tools for `@payloadcms/plugin-mcp`, added with `withUploadMedia(options)`. `createMediaUpload` and `completeMediaUpload` let an agent upload a file with `curl` (to a route on the Payload server, or straight to Vercel Blob), so its content never goes through the model; `uploadMedia` takes small files as base64. Images by default, or any MIME types and patterns such as `video/*`. The files' formats are detected from their bytes, and they go through the collection's normal upload path, with their alt text (or other texts) per locale.
